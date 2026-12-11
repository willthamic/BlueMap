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
package de.bluecolored.bluemap.core.map.lod;

import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.function.BiFunction;

/**
 * One 64x64 column section of one LOD level.
 * <p>
 * File format (LOD3, little endian, gzipped by the storage):
 * <pre>
 * 0  "LOD3"
 * 4  u8 level, 3 bytes padding
 * 8  i32 section x, i32 section z
 * 16 u8[66 * 66] run count per column, including a 1-column border from the neighbours, row-major z then x
 * .. per run in column order: i16 top, i16 bottom, u32 rgba (r in the low byte), u8 light above, u8 light below,
 *    u32 side rgba
 * </pre>
 * LOD2 is the same without the side color; it is still read, with the side color set to the top color.
 */
public class LodSection {

    public static final int SIZE = 64;
    public static final int BORDERED = SIZE + 2;
    private static final int HEADER = 16;
    private static final int RUN_BYTES = 14;
    private static final int RUN = LodColumnBuilder.RUN;
    private static final byte[] MAGIC = "LOD3".getBytes(StandardCharsets.US_ASCII);
    private static final byte[] MAGIC_V2 = "LOD2".getBytes(StandardCharsets.US_ASCII);

    private final int x, z;
    private final int[][] columns = new int[SIZE * SIZE][];
    private boolean modified, edgeModified;

    public LodSection(int x, int z) {
        this.x = x;
        this.z = z;
    }

    public int getX() { return x; }
    public int getZ() { return z; }

    public int[] get(int cx, int cz) {
        return columns[cz * SIZE + cx];
    }

    public synchronized void set(int cx, int cz, int[] runs) {
        int i = cz * SIZE + cx;
        if (runs == null && columns[i] == null) return;
        if (runs != null && columns[i] != null && java.util.Arrays.equals(runs, columns[i])) return;
        columns[i] = runs;
        modified = true;
        if (cx == 0 || cz == 0 || cx == SIZE - 1 || cz == SIZE - 1) edgeModified = true;
    }

    public boolean isEmpty() {
        for (int[] c : columns) if (c != null) return false;
        return true;
    }

    public boolean isModified() { return modified; }
    public boolean isEdgeModified() { return edgeModified; }
    public void markModified() { modified = true; }
    public void clearModified() { modified = false; edgeModified = false; }

    /**
     * @param neighbour returns the section at the given section coordinates, or null
     */
    public synchronized void write(OutputStream out, int level, BiFunction<Integer, Integer, LodSection> neighbour) throws IOException {
        int[][] bordered = new int[BORDERED * BORDERED][];
        LodSection[] around = new LodSection[9];
        int runCount = 0;
        for (int bz = -1; bz <= SIZE; bz++) {
            for (int bx = -1; bx <= SIZE; bx++) {
                int dx = Math.floorDiv(bx, SIZE), dz = Math.floorDiv(bz, SIZE);
                int[] col;
                if (dx == 0 && dz == 0) {
                    col = columns[bz * SIZE + bx];
                } else {
                    int k = (dz + 1) * 3 + dx + 1;
                    if (around[k] == null) {
                        LodSection n = neighbour.apply(x + dx, z + dz);
                        around[k] = n != null ? n : new LodSection(x + dx, z + dz);
                    }
                    col = around[k].get(Math.floorMod(bx, SIZE), Math.floorMod(bz, SIZE));
                }
                bordered[(bz + 1) * BORDERED + bx + 1] = col;
                if (col != null) runCount += col.length / RUN;
            }
        }

        ByteBuffer buf = ByteBuffer.allocate(HEADER + BORDERED * BORDERED + runCount * RUN_BYTES).order(ByteOrder.LITTLE_ENDIAN);
        buf.put(MAGIC);
        buf.put((byte) level);
        buf.put(new byte[3]);
        buf.putInt(x);
        buf.putInt(z);
        for (int[] col : bordered) buf.put((byte) (col == null ? 0 : col.length / RUN));
        for (int[] col : bordered) {
            if (col == null) continue;
            for (int i = 0; i < col.length; i += RUN) {
                buf.putShort((short) col[i]);
                buf.putShort((short) col[i + 1]);
                buf.putInt(col[i + 2]);
                buf.put((byte) col[i + 3]);
                buf.put((byte) col[i + 4]);
                buf.putInt(col[i + 5]);
            }
        }
        out.write(buf.array());
    }

    /**
     * Reads a section, dropping its border.
     */
    public static LodSection read(InputStream in, int x, int z) throws IOException {
        byte[] bytes = new DataInputStream(in).readAllBytes();
        ByteBuffer buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN);
        LodSection section = new LodSection(x, z);
        boolean v3 = startsWith(buf, MAGIC);
        if (!v3 && !startsWith(buf, MAGIC_V2)) return section; // unknown format: start fresh
        int[] counts = new int[BORDERED * BORDERED];
        buf.position(HEADER);
        for (int i = 0; i < counts.length; i++) counts[i] = buf.get() & 255;
        for (int bz = 0; bz < BORDERED; bz++) {
            for (int bx = 0; bx < BORDERED; bx++) {
                int n = counts[bz * BORDERED + bx];
                if (n == 0) continue;
                int[] col = new int[n * RUN];
                for (int i = 0; i < col.length; i += RUN) {
                    col[i] = buf.getShort();
                    col[i + 1] = buf.getShort();
                    col[i + 2] = buf.getInt();
                    col[i + 3] = buf.get() & 255;
                    col[i + 4] = buf.get() & 255;
                    col[i + 5] = v3 ? buf.getInt() : col[i + 2];
                }
                int cx = bx - 1, cz = bz - 1;
                if (cx >= 0 && cz >= 0 && cx < SIZE && cz < SIZE) section.columns[cz * SIZE + cx] = col;
            }
        }
        return section;
    }

    private static boolean startsWith(ByteBuffer buf, byte[] magic) {
        if (buf.limit() < magic.length) return false;
        for (int i = 0; i < magic.length; i++) {
            if (buf.get(i) != magic[i]) return false;
        }
        return true;
    }

}
