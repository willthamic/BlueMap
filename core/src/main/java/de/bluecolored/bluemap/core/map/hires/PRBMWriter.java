/*
 * This file is part of BlueMap, licensed under the MIT License (MIT).
 *
 * Copyright (c) Blue (Lukas Rieger) <https://bluecolored.de>
 * Copyright (c) contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
package de.bluecolored.bluemap.core.map.hires;

import de.bluecolored.bluemap.core.util.math.VectorM3f;
import de.bluecolored.bluemap.core.util.stream.CountingOutputStream;

import java.io.Closeable;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

@SuppressWarnings("unused")
public class PRBMWriter implements Closeable {

    private static final int FORMAT_VERSION = 1;
    private static final int FORMAT_VERSION_QUADS = 2;
    private static final int HEADER_BITS = 0b0_0_0_00111; // indexed (no) _ indices-type (-) _ endianness (little) _ attribute-nr (7)

    // version 2 stores uv as multiples of 1/UV_STEPS, which keeps the texel edges of power-of-two textures up to 32768 px exact
    private static final int UV_STEPS = 32768;

    // bytes per value, by attribute encoding
    private static final int[] ENCODING_SIZE = { 0, 4, 0, 1, 2, 0, 4, 1, 2, 0, 4 };

    private static final int ATTRIBUTE_TYPE_FLOAT = 0;
    private static final int ATTRIBUTE_TYPE_INTEGER = 1 << 7;

    private static final int ATTRIBUTE_NOT_NORMALIZED = 0;
    private static final int ATTRIBUTE_NORMALIZED = 1 << 6;

    private static final int ATTRIBUTE_CARDINALITY_SCALAR = 0;
    private static final int ATTRIBUTE_CARDINALITY_2D_VEC = 1 << 4;
    private static final int ATTRIBUTE_CARDINALITY_3D_VEC = 2 << 4;
    private static final int ATTRIBUTE_CARDINALITY_4D_VEC = 3 << 4;

    private static final int ATTRIBUTE_ENCODING_SIGNED_32BIT_FLOAT = 1;
    private static final int ATTRIBUTE_ENCODING_SIGNED_8BIT_INT = 3;
    private static final int ATTRIBUTE_ENCODING_SIGNED_16BIT_INT = 4;
    private static final int ATTRIBUTE_ENCODING_SIGNED_32BIT_INT = 6;
    private static final int ATTRIBUTE_ENCODING_UNSIGNED_8BIT_INT = 7;
    private static final int ATTRIBUTE_ENCODING_UNSIGNED_16BIT_INT = 8;
    private static final int ATTRIBUTE_ENCODING_UNSIGNED_32BIT_INT = 10;

    // version 2 positions are rounded to steps of 1/1024 block (x, z) and 1/512 block (y), the same grid for every tile,
    // so neighbouring tiles still share their edge vertices exactly; 1/512 keeps liquid faces (inset by 0.001) off the faces behind them
    private static final double[] POSITION_GRID = { 1024, 512, 1024 };

    // reused per render-thread: version 2 needs a version 1 copy and index arrays of the whole tile, fresh ones per tile churn the GC
    // shortcut: keeps the largest tile seen (about 110 B per triangle) per thread; drop it if that memory ever matters
    private static final ThreadLocal<Scratch> SCRATCH = ThreadLocal.withInitial(Scratch::new);

    private final CountingOutputStream out;
    private final boolean quads;

    public PRBMWriter(OutputStream out) {
        this(out, false);
    }

    /**
     * @param quads write format version 2 (see {@link #writeVersion2(byte[])}), which older webapps can not read
     */
    public PRBMWriter(OutputStream out, boolean quads) {
        this.out = new CountingOutputStream(out);
        this.quads = quads;
    }

    public void write(ArrayTileModel model) throws IOException {
        if (quads) {
            Bytes version1 = SCRATCH.get().version1;
            version1.reset(model.size * 3 * 28 + 1024); // at most 28 bytes per vertex
            try (PRBMWriter writer = new PRBMWriter(version1)) {
                writer.writeVersion1(model, true);
            }
            writeVersion2(version1.bytes);
            return;
        }

        writeVersion1(model, false);
    }

    /**
     * @param packed write the attributes of version 2: uv in steps of 1/{@value UV_STEPS} and sunlight and blocklight
     *               in one byte (see HiresVertexShader.js)
     */
    private void writeVersion1(ArrayTileModel model, boolean packed) throws IOException {
        out.write(FORMAT_VERSION); // version - 1 byte
        out.write(packed ? HEADER_BITS - 1 : HEADER_BITS); // format info - 1 byte
        write3byteValue(model.size * 3); // number of values - 3 bytes
        write3byteValue(0); // number of indices (0 for non-indexed) - 3 bytes

        writePositionArray(model);
        writeNormalArray(model);
        writeColorArray(model);
        if (packed) {
            writeUvStepArray(model);
            writeAoArray(model);
            writeLightArray(model);
        } else {
            writeUvArray(model);
            writeAoArray(model);
            writeBlocklightArray(model);
            writeSunlightArray(model);
        }

        writeMaterialGroups(model);
    }

    /**
     * Writes a version 1 file, as {@link #writeVersion1(ArrayTileModel, boolean)} creates it, as version 2.<br>
     * Two neighbouring triangles (a,b,c),(a,c,d) become the 4 vertices a,b,c,d if they have the same material
     * and their shared corners a and c are byte-identical in every attribute (the normal included).
     * Every other triangle becomes a,b,c,c. The webapp draws the vertices 4q to 4q+3 as the triangles 0,1,2 and
     * 0,2,3, preserving the triangles before the position rounding below (padding adds a zero-area triangle).
     * Each attribute is then stored byte lane by byte lane (all first bytes, then all second bytes, ...),
     * each byte as the difference to the same byte of the previous vertex, which gzip compresses much better.
     * Positions are rounded to {@link #POSITION_GRID} first. If the tile fits (64 blocks wide, 128 high), they are
     * stored as the grid steps x, y, z, 0 above the tile's lowest whole block instead (unsigned 16-bit, the zero because
     * Direct3D has no 3 x 16-bit vertex format), with that block (3 int32) and the step (3 float32) in front of the lanes.
     * Material groups count indices, 6 per 4 vertices.
     */
    void writeVersion2(byte[] v1) throws IOException {
        ByteBuffer in = ByteBuffer.wrap(v1).order(ByteOrder.LITTLE_ENDIAN);
        if (v1[0] != FORMAT_VERSION || (v1[1] & 0xE0) != 0)
            throw new IOException("Expected a little-endian, non-indexed version 1 file");

        int attributeCount = v1[1] & 0x1F;
        int values = (v1[2] & 0xFF) | (v1[3] & 0xFF) << 8 | (v1[4] & 0xFF) << 16;
        int triangles = values / 3;

        // attribute headers and data
        int[] headerStart = new int[attributeCount], headerEnd = new int[attributeCount];
        int[] dataStart = new int[attributeCount], width = new int[attributeCount];
        int pos = 8;
        for (int a = 0; a < attributeCount; a++) {
            headerStart[a] = pos;
            while (v1[pos++] != 0); // name
            int flags = v1[pos++] & 0xFF;
            headerEnd[a] = pos;
            width[a] = ENCODING_SIZE[flags & 0x0F] * (((flags >> 4) & 0x3) + 1);
            pos = (pos + 3) & ~3;
            dataStart[a] = pos;
            pos += width[a] * values;
        }

        // material groups: material, start, count, ... -1
        int groups = (pos + 3) & ~3, groupCount = 0;
        while (in.getInt(groups + groupCount * 12) != -1) groupCount++;
        Scratch scratch = SCRATCH.get();
        if (scratch.groupOf.length < triangles) scratch.groupOf = new int[triangles];
        if (scratch.rows.length < triangles * 4) scratch.rows = new int[triangles * 4];
        int[] groupOf = scratch.groupOf, rows = scratch.rows;
        for (int g = 0; g < groupCount; g++) {
            int start = in.getInt(groups + g * 12 + 4) / 3, count = in.getInt(groups + g * 12 + 8) / 3;
            Arrays.fill(groupOf, start, start + count, g);
        }

        // pair triangles into quads, rows[v] is the version 1 vertex that becomes vertex v
        int[] quadsInGroup = new int[groupCount];
        int vertexCount = 0;
        for (int t = 0; t < triangles; ) {
            int r = t * 3;
            boolean quad = t + 1 < triangles && groupOf[t] == groupOf[t + 1] &&
                    sameVertex(v1, dataStart, width, r, r + 3) &&
                    sameVertex(v1, dataStart, width, r + 2, r + 4);
            rows[vertexCount++] = r;
            rows[vertexCount++] = r + 1;
            rows[vertexCount++] = r + 2;
            rows[vertexCount++] = quad ? r + 5 : r + 2;
            quadsInGroup[groupOf[t]]++;
            t += quad ? 2 : 1;
        }

        out.write(FORMAT_VERSION_QUADS);
        out.write(v1[1]);
        write3byteValue(vertexCount);
        write3byteValue(0);

        if (scratch.deltas.length < vertexCount) scratch.deltas = new byte[vertexCount];
        if (scratch.grid.length < values * 8) scratch.grid = new byte[values * 8];
        byte[] deltas = scratch.deltas;
        for (int a = 0; a < attributeCount; a++) {
            byte[] src = v1;
            int w = width[a], data = dataStart[a];
            int[] origin = a == 0 ? toGrid(in, data, values, scratch.grid) : null;
            if (origin != null) {
                out.write(v1, headerStart[a], headerEnd[a] - headerStart[a] - 1); // name
                out.write(
                        ATTRIBUTE_TYPE_FLOAT |
                        ATTRIBUTE_NOT_NORMALIZED |
                        ATTRIBUTE_CARDINALITY_4D_VEC |
                        ATTRIBUTE_ENCODING_UNSIGNED_16BIT_INT
                );
                writePadding();
                for (int c = 0; c < 3; c++) write4byteValue(origin[c]);
                for (int c = 0; c < 3; c++) writeFloat((float) (1 / POSITION_GRID[c]));
                src = scratch.grid;
                w = 8;
                data = 0;
            } else {
                out.write(v1, headerStart[a], headerEnd[a] - headerStart[a]);
                writePadding();
            }

            for (int lane = 0; lane < w; lane++) {
                byte last = 0;
                for (int v = 0; v < vertexCount; v++) {
                    byte b = src[data + rows[v] * w + lane];
                    deltas[v] = (byte) (b - last);
                    last = b;
                }
                out.write(deltas, 0, vertexCount);
            }
        }

        writePadding();
        for (int g = 0, start = 0; g < groupCount; g++) {
            write4byteValue(in.getInt(groups + g * 12));
            write4byteValue(start);
            write4byteValue(quadsInGroup[g] * 6);
            start += quadsInGroup[g] * 6;
        }
        write4byteValue(-1);
    }

    /**
     * Rounds the version 1 positions at {@code data} to {@link #POSITION_GRID} in place.
     * Then puts the grid steps x, y, z, 0 above the tile's lowest whole block, as unsigned 16-bit integers,
     * into {@code grid} (8 bytes per version 1 row), and returns that block; or null if the tile does not fit.
     */
    private static int[] toGrid(ByteBuffer in, int data, int values, byte[] grid) {
        if (values == 0) return null;

        double[] min = { Double.POSITIVE_INFINITY, Double.POSITIVE_INFINITY, Double.POSITIVE_INFINITY };
        for (int i = 0; i < values * 3; i++) {
            float rounded = (float) (Math.rint(in.getFloat(data + i * 4) * POSITION_GRID[i % 3]) / POSITION_GRID[i % 3]);
            in.putFloat(data + i * 4, rounded);
            min[i % 3] = Math.min(min[i % 3], rounded);
        }
        int[] origin = { (int) Math.floor(min[0]), (int) Math.floor(min[1]), (int) Math.floor(min[2]) };

        ByteBuffer out = ByteBuffer.wrap(grid).order(ByteOrder.LITTLE_ENDIAN);
        for (int r = 0; r < values; r++) {
            for (int c = 0; c < 3; c++) {
                double step = Math.rint((in.getFloat(data + (r * 3 + c) * 4) - (double) origin[c]) * POSITION_GRID[c]);
                if (!(step >= 0 && step <= 0xFFFF)) return null; // also NaN
                out.putShort(r * 8 + c * 2, (short) step);
            }
            out.putShort(r * 8 + 6, (short) 0);
        }
        return origin;
    }

    private static class Scratch {
        final Bytes version1 = new Bytes();
        int[] groupOf = new int[0], rows = new int[0];
        byte[] deltas = new byte[0], grid = new byte[0];
    }

    // a growing byte array; unlike ByteArrayOutputStream not synchronized, the version 1 writer writes byte by byte
    private static class Bytes extends OutputStream {

        private byte[] bytes = new byte[0];
        private int size;

        void reset(int capacity) {
            if (bytes.length < capacity) bytes = new byte[capacity];
            size = 0;
        }

        @Override
        public void write(int b) {
            if (size == bytes.length) bytes = Arrays.copyOf(bytes, size * 2);
            bytes[size++] = (byte) b;
        }

    }

    private static boolean sameVertex(byte[] v1, int[] dataStart, int[] width, int row1, int row2) {
        for (int a = 0; a < dataStart.length; a++) {
            int w = width[a], from1 = dataStart[a] + row1 * w, from2 = dataStart[a] + row2 * w;
            if (!Arrays.equals(v1, from1, from1 + w, v1, from2, from2 + w)) return false;
        }
        return true;
    }

    @Override
    public void close() throws IOException {
        out.close();
    }

    private void writePositionArray(ArrayTileModel model) throws IOException {
        float[] position = model.position;

        writeString("position");
        out.write(
                ATTRIBUTE_TYPE_FLOAT |
                ATTRIBUTE_NOT_NORMALIZED |
                ATTRIBUTE_CARDINALITY_3D_VEC |
                ATTRIBUTE_ENCODING_SIGNED_32BIT_FLOAT
        );

        writePadding();

        int posSize = model.size * ArrayTileModel.FI_POSITION;
        for (int i = 0; i < posSize; i++) {
            writeFloat(position[i]);
        }
    }

    private void writeNormalArray(ArrayTileModel model) throws IOException {
        VectorM3f normal = new VectorM3f(0, 0, 0);
        float[] position = model.position;

        writeString("normal");
        out.write(
                ATTRIBUTE_TYPE_FLOAT |
                ATTRIBUTE_NORMALIZED |
                ATTRIBUTE_CARDINALITY_3D_VEC |
                ATTRIBUTE_ENCODING_SIGNED_8BIT_INT
        );

        writePadding();

        int pi, i, j;
        for (i = 0; i < model.size; i++) {
            pi = i * ArrayTileModel.FI_POSITION;
            calculateSurfaceNormal(
                    position[pi], position[pi + 1], position[pi + 2],
                    position[pi + 3], position[pi + 4], position[pi + 5],
                    position[pi + 6], position[pi + 7], position[pi + 8],
                    normal
            );

            for (j = 0; j < 3; j++) { // all 3 points
                writeNormalizedSignedByteValue(normal.x);
                writeNormalizedSignedByteValue(normal.y);
                writeNormalizedSignedByteValue(normal.z);
            }
        }
    }

    private void writeColorArray(ArrayTileModel model) throws IOException {
        float[] color = model.color;

        writeString("color");
        out.write(
                ATTRIBUTE_TYPE_FLOAT |
                ATTRIBUTE_NORMALIZED |
                ATTRIBUTE_CARDINALITY_3D_VEC |
                ATTRIBUTE_ENCODING_UNSIGNED_8BIT_INT
        );

        writePadding();

        int colorSize = model.size * ArrayTileModel.FI_COLOR, i, j;
        for (i = 0; i < colorSize; i += 3) {
            for (j = 0; j < 3; j++) {
                writeNormalizedUnsignedByteValue(color[i]);
                writeNormalizedUnsignedByteValue(color[i + 1]);
                writeNormalizedUnsignedByteValue(color[i + 2]);
            }
        }
    }

    private void writeUvArray(ArrayTileModel model) throws IOException {
        float[] uv = model.uv;

        writeString("uv");
        out.write(
                ATTRIBUTE_TYPE_FLOAT |
                ATTRIBUTE_NOT_NORMALIZED |
                ATTRIBUTE_CARDINALITY_2D_VEC |
                ATTRIBUTE_ENCODING_SIGNED_32BIT_FLOAT
        );

        writePadding();

        int uvSize = model.size * ArrayTileModel.FI_UV;
        for (int i = 0; i < uvSize; i++) {
            writeFloat(uv[i]);
        }
    }

    private void writeUvStepArray(ArrayTileModel model) throws IOException {
        float[] uv = model.uv;
        int uvSize = model.size * ArrayTileModel.FI_UV, i;

        // uint16 if every value fits (always for uvs from 0 to 1), otherwise float32 in the same unit
        boolean fits = true;
        for (i = 0; i < uvSize && fits; i++) {
            int steps = Math.round(uv[i] * UV_STEPS);
            fits = steps >= 0 && steps <= 0xFFFF;
        }

        writeString("uv");
        out.write(
                ATTRIBUTE_TYPE_FLOAT |
                ATTRIBUTE_NOT_NORMALIZED |
                ATTRIBUTE_CARDINALITY_2D_VEC |
                (fits ? ATTRIBUTE_ENCODING_UNSIGNED_16BIT_INT : ATTRIBUTE_ENCODING_SIGNED_32BIT_FLOAT)
        );

        writePadding();

        for (i = 0; i < uvSize; i++) {
            if (fits) write2byteValue(Math.round(uv[i] * UV_STEPS));
            else writeFloat(uv[i] * UV_STEPS);
        }
    }

    private void writeAoArray(ArrayTileModel model) throws IOException {
        float[] ao = model.ao;

        writeString("ao");
        out.write(
                ATTRIBUTE_TYPE_FLOAT |
                ATTRIBUTE_NORMALIZED |
                ATTRIBUTE_CARDINALITY_SCALAR |
                ATTRIBUTE_ENCODING_UNSIGNED_8BIT_INT
        );

        writePadding();

        int uvSize = model.size * ArrayTileModel.FI_AO;
        for (int i = 0; i < uvSize; i++) {
            writeNormalizedUnsignedByteValue(ao[i]);
        }
    }

    private void writeBlocklightArray(ArrayTileModel model) throws IOException {
        byte[] blocklight = model.blocklight;

        writeString("blocklight");
        out.write(
                ATTRIBUTE_TYPE_FLOAT |
                ATTRIBUTE_NOT_NORMALIZED |
                ATTRIBUTE_CARDINALITY_SCALAR |
                ATTRIBUTE_ENCODING_SIGNED_8BIT_INT
        );

        writePadding();

        int blSize = model.size * ArrayTileModel.FI_BLOCKLIGHT;
        for (int i = 0; i < blSize; i++) {
            out.write(blocklight[i]);
            out.write(blocklight[i]);
            out.write(blocklight[i]);
        }
    }

    private void writeSunlightArray(ArrayTileModel model) throws IOException {
        byte[] sunlight = model.sunlight;

        writeString("sunlight");
        out.write(
                ATTRIBUTE_TYPE_FLOAT |
                ATTRIBUTE_NOT_NORMALIZED |
                ATTRIBUTE_CARDINALITY_SCALAR |
                ATTRIBUTE_ENCODING_SIGNED_8BIT_INT
        );

        writePadding();

        int slSize = model.size * ArrayTileModel.FI_SUNLIGHT;
        for (int i = 0; i < slSize; i++) {
            out.write(sunlight[i]);
            out.write(sunlight[i]);
            out.write(sunlight[i]);
        }
    }

    private void writeLightArray(ArrayTileModel model) throws IOException {
        byte[] sunlight = model.sunlight, blocklight = model.blocklight;

        writeString("light");
        out.write(
                ATTRIBUTE_TYPE_FLOAT |
                ATTRIBUTE_NOT_NORMALIZED |
                ATTRIBUTE_CARDINALITY_SCALAR |
                ATTRIBUTE_ENCODING_UNSIGNED_8BIT_INT
        );

        writePadding();

        for (int i = 0; i < model.size; i++) {
            int light = Math.clamp(sunlight[i], 0, 15) << 4 | Math.clamp(blocklight[i], 0, 15);
            out.write(light);
            out.write(light);
            out.write(light);
        }
    }

    private void writeMaterialGroups(ArrayTileModel model) throws IOException {

        writePadding();

        if (model.size > 0) {
            int[] materialIndex = model.materialIndex;

            int     miSize = model.size * ArrayTileModel.FI_MATERIAL_INDEX,
                    lastMaterial = materialIndex[0],
                    material = lastMaterial, groupStart = 0;

            write4byteValue(material);
            write4byteValue(0);

            for (int i = 1; i < miSize; i++) {
                material = materialIndex[i];

                if (material != lastMaterial) {
                    write4byteValue((i - groupStart) * 3);

                    groupStart = i;

                    write4byteValue(material);
                    write4byteValue(groupStart * 3);
                }

                lastMaterial = material;
            }

            write4byteValue((miSize - groupStart) * 3);

        }

        write4byteValue(-1);

    }

    private void writePadding() throws IOException {
        int paddingBytes = (int) (-out.getCount() & 0x3);
        for (int i = 0; i < paddingBytes; i++) {
            out.write(0);
        }
    }

    private void write2byteValue(int value) throws IOException {
        if (value > 0xFFFF) throw new IOException("Value too high: " + value);
        out.write(value & 0xFF);
        out.write((value >> 8) & 0xFF);
    }

    private void write3byteValue(int value) throws IOException {
        if (value > 0xFFFFFF) throw new IOException("Value too high: " + value);
        out.write(value & 0xFF);
        out.write((value >> 8) & 0xFF);
        out.write((value >> 16) & 0xFF);
    }

    private void write4byteValue(int value) throws IOException {
        out.write(value & 0xFF);
        out.write((value >> 8) & 0xFF);
        out.write((value >> 16) & 0xFF);
        out.write((value >> 24) & 0xFF);
    }

    private void writeFloat(float value) throws IOException {
        write4byteValue(Float.floatToIntBits(value));
    }

    private void writeNormalizedSignedByteValue(float value) throws IOException {
        byte normalized = (byte) (value * 0x80 - 0.5);
        out.write(normalized & 0xFF);
    }

    private void writeNormalizedUnsignedByteValue(float value) throws IOException {
        int normalized = (int) (value * 0xFF);
        out.write(normalized & 0xFF);
    }

    private void writeString(String value) throws IOException {
        out.write(value.getBytes(StandardCharsets.US_ASCII));
        out.write(0);
    }

    private void calculateSurfaceNormal(
            float p1x, float p1y, float p1z,
            float p2x, float p2y, float p2z,
            float p3x, float p3y, float p3z,
            VectorM3f target
    ){
        p2x -= p1x; p2y -= p1y; p2z -= p1z;
        p3x -= p1x; p3y -= p1y; p3z -= p1z;

        p1x = p2y * p3z - p2z * p3y;
        p1y = p2z * p3x - p2x * p3z;
        p1z = p2x * p3y - p2y * p3x;

        float length = (float) Math.sqrt(p1x * p1x + p1y * p1y + p1z * p1z);
        p1x /= length;
        p1y /= length;
        p1z /= length;

        target.set(p1x, p1y, p1z);
    }

}
