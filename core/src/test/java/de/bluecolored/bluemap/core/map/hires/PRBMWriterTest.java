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

import org.junit.jupiter.api.Test;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;

import static org.junit.jupiter.api.Assertions.*;

public class PRBMWriterTest {

    // bytes per vertex of position, normal, color, uv, ao, blocklight, sunlight
    private static final int[] WIDTH = { 12, 3, 3, 8, 1, 1, 1 };

    @Test
    public void testVersion2() throws IOException {
        // write a bigger tile first, so the reused per-thread buffers hold longer, different data
        ArrayTileModel big = new ArrayTileModel(8);
        big.add(8);
        for (int f = 0; f < 8; f++) triangle(big, f, f % 3, f,0,0, f,1,0, f,1,1);
        write(big, true);

        ArrayTileModel model = new ArrayTileModel(4);
        model.add(4);
        // a quad as two triangles (a,b,c),(a,c,d)
        triangle(model, 0, 1, 0,0,0, 1,0,0, 1,0,1);
        triangle(model, 1, 1, 0,0,0, 1,0,1, 0,0,1);
        // the same quad again, but the second half has another material, so it can not be paired
        triangle(model, 2, 1, 0,1,0, 1,1,0, 1,1,1);
        triangle(model, 3, 2, 0,1,0, 1,1,1, 0,1,1);

        byte[] v1 = write(model, false), v2 = write(model, true);
        ByteBuffer in = ByteBuffer.wrap(v2).order(ByteOrder.LITTLE_ENDIAN);

        assertEquals(2, in.get());
        assertEquals(v1[1] - 1, in.get()); // sunlight and blocklight are one attribute
        int vertices = (in.get() & 0xFF) | (in.get() & 0xFF) << 8 | (in.get() & 0xFF) << 16;
        assertEquals(12, vertices);
        assertEquals(0, in.getShort() | in.get());

        // version 1 attributes
        byte[][] a1 = new byte[WIDTH.length][];
        int v1Pos = 8;
        for (int a = 0; a < WIDTH.length; a++) {
            v1Pos = skipHeader(v1, v1Pos);
            a1[a] = Arrays.copyOfRange(v1, v1Pos, v1Pos += WIDTH[a] * 12);
        }

        // version 1 vertex rows that make up the 12 version 2 vertices
        int[] rows = { 0, 1, 2, 5, 6, 7, 8, 8, 9, 10, 11, 11 };

        // positions: grid steps x, y, z, 0 (unsigned 16-bit) above the lowest whole block, which comes first with the step
        assertEquals("position", name(in));
        assertEquals(0x38, in.get());
        in.position((in.position() + 3) & ~3);
        int[] origin = { in.getInt(), in.getInt(), in.getInt() };
        float[] step = { in.getFloat(), in.getFloat(), in.getFloat() };
        assertArrayEquals(new int[] { 0, 0, 0 }, origin);
        assertArrayEquals(new float[] { 1 / 1024f, 1 / 512f, 1 / 1024f }, step);
        ByteBuffer grid = ByteBuffer.wrap(lanes(in, 8, vertices)).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer position1 = ByteBuffer.wrap(a1[0]).order(ByteOrder.LITTLE_ENDIAN);

        byte[] normal = attribute(in, "normal", 3, vertices), color = attribute(in, "color", 3, vertices),
                uv = attribute(in, "uv", 4, vertices), ao = attribute(in, "ao", 1, vertices),
                light = attribute(in, "light", 1, vertices);
        ByteBuffer uv1 = ByteBuffer.wrap(a1[3]).order(ByteOrder.LITTLE_ENDIAN), uv2 = ByteBuffer.wrap(uv).order(ByteOrder.LITTLE_ENDIAN);
        for (int v = 0; v < vertices; v++) {
            int r = rows[v];
            for (int c = 0; c < 3; c++)
                assertEquals(position1.getFloat((r * 3 + c) * 4), origin[c] + (grid.getShort(v * 8 + c * 2) & 0xFFFF) * step[c]);
            assertEquals(0, grid.getShort(v * 8 + 6));
            assertArrayEquals(Arrays.copyOfRange(a1[1], r * 3, r * 3 + 3), Arrays.copyOfRange(normal, v * 3, v * 3 + 3));
            assertArrayEquals(Arrays.copyOfRange(a1[2], r * 3, r * 3 + 3), Arrays.copyOfRange(color, v * 3, v * 3 + 3));
            assertEquals(a1[4][r], ao[v]);
            for (int c = 0; c < 2; c++)
                assertEquals(Math.round(uv1.getFloat(r * 8 + c * 4) * 32768), uv2.getShort(v * 4 + c * 2) & 0xFFFF, "uv of vertex " + v);
            assertEquals(a1[6][r] << 4 | a1[5][r], light[v] & 0xFF, "light of vertex " + v);
        }

        // groups count indices: 2 quads of material 1, 1 quad of material 2
        in.position((in.position() + 3) & ~3);
        assertArrayEquals(new int[] { 1, 0, 12, 2, 12, 6, -1 }, new int[] {
                in.getInt(), in.getInt(), in.getInt(), in.getInt(), in.getInt(), in.getInt(), in.getInt()
        });
        assertFalse(in.hasRemaining());
    }

    @Test
    public void testVersion2GridPositions() throws IOException {
        // off the grid, below y = 0 and on both sides of a tile edge: rounded to the same grid in every tile
        float[] positions = {
                -0.3f, -64.0004f, 31.99951f,
                32.0004f, -63.001f, 0.000488f,
                5.00049f, 20.5f, -0.9999f
        };
        assertArrayEquals(round(positions), positions(write(model(positions), true)));

        // 200 blocks high does not fit 16 bits: rounded float positions
        positions[4] = 136.3f;
        byte[] v2 = write(model(positions), true);
        assertEquals(0x21, v2[8 + "position".length() + 1]);
        assertArrayEquals(round(positions), positions(v2));
    }

    @Test
    public void testVersion2OutOfRange() throws IOException {
        ArrayTileModel model = new ArrayTileModel(1);
        model.add(1);
        triangle(model, 0, 0, 0,0,0, 1,0,0, 1,0,1);
        model.setUvs(0, -0.5f, 0, 2.5f, 1, 0.25f, 0);
        model.setSunlight(0, 20);
        model.setBlocklight(0, -1);

        ByteBuffer in = ByteBuffer.wrap(write(model, true)).order(ByteOrder.LITTLE_ENDIAN);
        in.position(skipHeader(in.array(), 8) + 24); // position: the grid's origin and step, then its lanes
        lanes(in, 8, 4);
        attribute(in, "normal", 3, 4);
        attribute(in, "color", 3, 4);

        // uvs that don't fit a uint16 are float32, still in steps of 1/32768
        assertEquals("uv", name(in));
        assertEquals(0x10 | 1, in.get());
        byte[] uv = lanes(in, 8, 4);
        ByteBuffer floats = ByteBuffer.wrap(uv).order(ByteOrder.LITTLE_ENDIAN);
        float[] expected = { -0.5f, 0, 2.5f, 1, 0.25f, 0, 0.25f, 0 };
        for (int i = 0; i < 8; i++) assertEquals(expected[i] * 32768, floats.getFloat(i * 4));

        attribute(in, "ao", 1, 4);
        byte[] light = attribute(in, "light", 1, 4);
        assertEquals(0xF0, light[0] & 0xFF); // sunlight 20 and blocklight -1 are clamped to 15 and 0
    }

    @Test
    public void testConvertVersion1() throws IOException {
        ArrayTileModel model = new ArrayTileModel(4);
        model.add(4);
        triangle(model, 0, 1, 0,0,0, 1,0,0, 1,0,1);
        triangle(model, 1, 1, 0,0,0, 1,0,1, 0,0,1);
        triangle(model, 2, 2, 0,1,0, 1,1,0, 1,1,1);
        assertArrayEquals(write(model, true), PRBMConverter.toVersion2(write(model, false)));

        ArrayTileModel empty = new ArrayTileModel(0);
        assertArrayEquals(write(empty, true), PRBMConverter.toVersion2(write(empty, false)));
    }

    @Test
    public void testEmptyModel() throws IOException {
        byte[] v2 = write(new ArrayTileModel(0), true);
        ByteBuffer in = ByteBuffer.wrap(v2).order(ByteOrder.LITTLE_ENDIAN);
        assertEquals(2, in.get());
        assertEquals(6, in.get());
        assertEquals(0, in.getShort() | in.getInt());
        for (String name : new String[] { "position", "normal", "color", "uv", "ao", "light" }) {
            assertEquals(name, name(in));
            in.get();
            in.position((in.position() + 3) & ~3);
        }
        assertEquals(-1, in.getInt());
        assertFalse(in.hasRemaining());
    }

    private static ArrayTileModel model(float... p) {
        ArrayTileModel model = new ArrayTileModel(1);
        model.add(1);
        triangle(model, 0, 0, p);
        return model;
    }

    private static float[] round(float[] p) {
        float[] rounded = new float[p.length];
        double[] grid = { 1024, 512, 1024 };
        for (int i = 0; i < p.length; i++) rounded[i] = (float) (Math.rint(p[i] * grid[i % 3]) / grid[i % 3]);
        return rounded;
    }

    // the first 3 positions of a version 2 file, decoded to floats
    private static float[] positions(byte[] v2) {
        ByteBuffer in = ByteBuffer.wrap(v2).order(ByteOrder.LITTLE_ENDIAN);
        int flags = v2[8 + "position".length() + 1];
        in.position(skipHeader(v2, 8));
        float[] p = new float[9];
        if (flags == 0x21) {
            byte[] bytes = lanes(in, 12, 4);
            ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer().get(p);
            return p;
        }
        int[] origin = { in.getInt(), in.getInt(), in.getInt() };
        float[] step = { in.getFloat(), in.getFloat(), in.getFloat() };
        ByteBuffer grid = ByteBuffer.wrap(lanes(in, 8, 4)).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 9; i++)
            p[i] = (float) (origin[i % 3] + (grid.getShort(i / 3 * 8 + i % 3 * 2) & 0xFFFF) * (double) step[i % 3]);
        return p;
    }

    private static void triangle(ArrayTileModel model, int face, int material, float... p) {
        model.setPositions(face, p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8]);
        model.setUvs(face, p[0], p[2] * 0.25f, p[3], p[5] * 0.25f, p[6], p[8] * 0.25f);
        model.setAOs(face, 1, 1, 1);
        model.setColor(face, 1, 1, 1);
        model.setSunlight(face, 12);
        model.setBlocklight(face, material);
        model.setMaterialIndex(face, material);
    }

    private static byte[] write(ArrayTileModel model, boolean quads) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (PRBMWriter writer = new PRBMWriter(out, quads)) {
            writer.write(model);
        }
        return out.toByteArray();
    }

    private static int skipHeader(byte[] file, int pos) {
        while (file[pos++] != 0); // name
        return (pos + 1 + 3) & ~3; // flags and padding
    }

    private static String name(ByteBuffer in) {
        StringBuilder name = new StringBuilder();
        for (byte b = in.get(); b != 0; b = in.get()) name.append((char) b);
        return name.toString();
    }

    // reads the next version 2 attribute, returns its values vertex by vertex
    private static byte[] attribute(ByteBuffer in, String name, int width, int vertices) {
        assertEquals(name, name(in));
        in.get(); // flags
        return lanes(in, width, vertices);
    }

    private static byte[] lanes(ByteBuffer in, int width, int vertices) {
        in.position((in.position() + 3) & ~3);
        byte[] values = new byte[width * vertices];
        for (int lane = 0; lane < width; lane++) {
            byte value = 0;
            for (int v = 0; v < vertices; v++) values[v * width + lane] = value += in.get();
        }
        return values;
    }

}
