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

import java.util.Arrays;

/**
 * Builds the run list of one x,z column, fed block by block from the top down.
 * <p>
 * A run is {@value #RUN} ints: top y, bottom y (inclusive), packed RGBA (r in the low byte),
 * light just above the top and light just below the bottom (each packed as sky &lt;&lt; 4 | block).
 * A solid segment between air gaps holds up to {@value #MAX_LAYERS} color layers; after
 * {@value #MAX_SEGMENTS} segments everything below joins the last run.
 */
public class LodColumnBuilder {

    // top, bottom, rgba, light above, light below, side rgba
    public static final int RUN = 6;
    public static final int MAX_SEGMENTS = 8;
    public static final int MAX_LAYERS = 3;
    public static final int COLOR_JOIN = 40;
    public static final int FULL_LIGHT = 15 << 4;

    private int[] runs = new int[RUN * 16];
    private int length;
    private int segments, layers, currentColor;
    private boolean inRun;
    private int lightAbove;

    public void reset() {
        length = 0;
        segments = 0;
        layers = 0;
        inRun = false;
        lightAbove = FULL_LIGHT;
    }

    /**
     * @param y the block's y, called for every y from the top down without gaps
     * @param color packed RGBA, 0 for "not part of a run"
     * @param sideColor packed RGBA of the block's sides; a run keeps the one of its top block
     * @param light packed light of this block
     * @param sealed true if this is enclosed air that should be filled (cave below the surface)
     */
    public void add(int y, int color, int sideColor, int light, boolean sealed) {
        if (color == 0) {
            if (length > 0 && sealed) {
                extend(y);
            } else {
                setLightBelow(y, light);
                inRun = false;
            }
            lightAbove = light;
            return;
        }

        if (!inRun) {
            if (segments >= MAX_SEGMENTS) {
                extend(y);
            } else {
                setLightBelow(y, light);
                push(y, color, sideColor);
                segments++;
                layers = 1;
                currentColor = color;
                inRun = true;
            }
        } else if ((colorDistance(currentColor, color) < COLOR_JOIN && (currentColor >>> 24) == (color >>> 24)) || layers >= MAX_LAYERS) {
            extend(y);
        } else {
            setLightBelow(y, light);
            push(y, color, sideColor);
            layers++;
            currentColor = color;
        }

        lightAbove = light;
    }

    // a run's light below comes from the first block under it that doesn't join it, or stays 0 at the column's end
    private void extend(int y) {
        runs[length - RUN + 1] = y;
        runs[length - RUN + 4] = 0;
    }

    private void setLightBelow(int y, int light) {
        if (length > 0 && runs[length - RUN + 1] == y + 1) runs[length - RUN + 4] = light;
    }

    private void push(int y, int color, int sideColor) {
        if (length + RUN > runs.length) runs = Arrays.copyOf(runs, runs.length * 2);
        runs[length] = y;
        runs[length + 1] = y;
        runs[length + 2] = color;
        runs[length + 3] = lightAbove;
        runs[length + 4] = 0;
        runs[length + 5] = sideColor;
        length += RUN;
    }

    /**
     * @return the finished runs, or null if the column is empty
     */
    public int[] build() {
        return length == 0 ? null : Arrays.copyOf(runs, length);
    }

    static int colorDistance(int a, int b) {
        return Math.abs((a & 255) - (b & 255)) +
                Math.abs(((a >>> 8) & 255) - ((b >>> 8) & 255)) +
                Math.abs(((a >>> 16) & 255) - ((b >>> 16) & 255));
    }

}
