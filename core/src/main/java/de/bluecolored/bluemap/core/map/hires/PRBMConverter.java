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

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

/**
 * Rewrites a saved version 1 tile as version 2, so existing maps don't need a re-render.
 * Gives the same bytes as rendering the tile in version 2.
 */
public class PRBMConverter {

    public static byte[] toVersion2(byte[] v1) throws IOException {
        if (v1[0] == 2) return v1;
        if (v1[0] != 1 || v1[1] != 7) throw new IOException("Not a version 1 hires tile");

        ByteBuffer in = ByteBuffer.wrap(v1).order(ByteOrder.LITTLE_ENDIAN);
        int values = (v1[2] & 0xFF) | (v1[3] & 0xFF) << 8 | (v1[4] & 0xFF) << 16;

        ByteArrayOutputStream packed = new ByteArrayOutputStream(v1.length);
        packed.write(1);
        packed.write(6);
        packed.write(v1, 2, 6);

        // position, normal and color are the same in both versions
        int pos = 8;
        int[] widths = {12, 3, 3};
        for (int width : widths) {
            pos = dataStart(v1, pos) + width * values;
        }
        packed.write(v1, 8, pos - 8);

        int uv = dataStart(v1, pos);
        int ao = dataStart(v1, uv + 8 * values);
        int blocklight = dataStart(v1, ao + values);
        int sunlight = dataStart(v1, blocklight + values);
        int groups = (sunlight + values + 3) & ~3;

        boolean fits = true;
        for (int i = 0; i < values * 2 && fits; i++) {
            int steps = Math.round(in.getFloat(uv + i * 4) * PRBMWriter.UV_STEPS);
            fits = steps >= 0 && steps <= 0xFFFF;
        }
        header(packed, "uv", fits ? 0x18 : 0x11);
        ByteBuffer uvs = ByteBuffer.allocate(values * (fits ? 4 : 8)).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < values * 2; i++) {
            float value = in.getFloat(uv + i * 4) * PRBMWriter.UV_STEPS;
            if (fits) uvs.putShort((short) Math.round(value));
            else uvs.putFloat(value);
        }
        packed.write(uvs.array());

        header(packed, "ao", 0x47);
        packed.write(v1, ao, values);

        header(packed, "light", 0x07);
        for (int i = 0; i < values; i++) {
            packed.write(Math.clamp(v1[sunlight + i], 0, 15) << 4 | Math.clamp(v1[blocklight + i], 0, 15));
        }

        pad(packed);
        packed.write(v1, groups, v1.length - groups);

        ByteArrayOutputStream out = new ByteArrayOutputStream(v1.length / 3);
        try (PRBMWriter writer = new PRBMWriter(out)) {
            writer.writeVersion2(packed.toByteArray());
        }
        return out.toByteArray();
    }

    private static int dataStart(byte[] v1, int pos) {
        while (v1[pos++] != 0); // name
        pos++; // type
        return (pos + 3) & ~3;
    }

    private static void header(ByteArrayOutputStream out, String name, int type) {
        out.writeBytes(name.getBytes(StandardCharsets.US_ASCII));
        out.write(0);
        out.write(type);
        pad(out);
    }

    private static void pad(ByteArrayOutputStream out) {
        while (out.size() % 4 != 0) out.write(0);
    }

}
