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

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * The 2x2 merge from one LOD level to the next.
 * A y level is solid in the parent column if at least half of the child columns that have data are solid there.
 * Gaps thinner than one parent column are closed, so coarse levels don't fill up with slivers.
 */
public final class LodMerge {

    private static final int RUN = LodColumnBuilder.RUN;

    private LodMerge() {}

    public static int maxRuns(int level) {
        return Math.max(3, LodColumnBuilder.MAX_SEGMENTS - level);
    }

    /**
     * @param children up to 4 run arrays (null entries for missing columns)
     * @param step the size of one parent column in blocks (2^level of the parent)
     */
    public static int[] mergeColumns(int[][] children, int step, int maxRuns) {
        int present = 0, events = 0;
        for (int[] c : children) {
            if (c == null) continue;
            present++;
            events += c.length / RUN * 2;
        }
        if (present == 0) return null;
        int need = Math.max(1, (present + 1) / 2);

        // events: block boundary y and delta, sweep top-down; a run [bottom, top] starts at top + 1 and ends at bottom
        long[] ev = new long[events];
        int e = 0;
        for (int[] c : children) {
            if (c == null) continue;
            for (int i = 0; i < c.length; i += RUN) {
                ev[e++] = event(c[i] + 1, -1);
                ev[e++] = event(c[i + 1], 1);
            }
        }
        Arrays.sort(ev);

        List<int[]> intervals = new ArrayList<>();
        int count = 0;
        boolean open = false;
        int start = 0;
        for (int k = 0; k < ev.length;) {
            int y = eventY(ev[k]);
            while (k < ev.length && eventY(ev[k]) == y) {
                count -= eventDelta(ev[k]);
                k++;
            }
            if (count >= need && !open) {
                start = y - 1;
                open = true;
            } else if (count < need && open) {
                intervals.add(new int[]{start, y});
                open = false;
            }
        }

        List<int[]> merged = new ArrayList<>();
        for (int[] v : intervals) {
            int[] m = merged.isEmpty() ? null : merged.getLast();
            if (m != null && m[1] - v[0] - 1 < step) m[1] = v[1];
            else merged.add(new int[]{v[0], v[1]});
        }

        // Translucent runs (alpha < 255: water, ice, glass) stay their own run on top of the floor below them, so the
        // viewer can draw them in a see-through pass at every level. Their color only averages translucent children.
        Output out = new Output(merged.size() * 2, maxRuns);
        Average wet = new Average(), floor = new Average(), dry = new Average();
        int[] lightBelow = new int[4], wetBelow = new int[4];
        for (int[] v : merged) {
            int top = v[0], bottom = v[1];
            int n = 0, wetCount = 0, wetBottomSum = 0;
            wet.reset();
            floor.reset();
            dry.reset();
            for (int[] col : children) {
                if (col == null) continue;
                int first = -1, last = -1;
                for (int i = 0; i < col.length; i += RUN) {
                    if (col[i + 1] <= top && col[i] >= bottom) {
                        if (first < 0) first = i;
                        last = i;
                    }
                }
                if (first < 0) continue;
                lightBelow[n] = col[last + 4];
                n++;

                if (translucent(col[first + 2])) {
                    wet.add(col, first);
                    int i = first;
                    while (i + RUN <= last && translucent(col[i + RUN + 2])) i += RUN;
                    wetBottomSum += Math.max(col[i + 1], bottom);
                    wetBelow[wetCount++] = col[i + 4];
                    i += RUN;
                    if (i <= last) floor.add(col, i);
                }

                // the topmost opaque run, else the top run
                int k = first;
                while (k < last && translucent(col[k + 2])) k += RUN;
                dry.add(col, k);
            }
            if (n == 0) continue;

            if (wetCount * 2 >= n) {
                int wetBottom = round(wetBottomSum, wetCount);
                if (floor.n > 0 && wetBottom > bottom) {
                    out.push(top, wetBottom, wet.color(), wet.light(), averageLight(wetBelow, wetCount), wet.side());
                    out.push(wetBottom - 1, bottom, floor.color(), floor.light(), averageLight(lightBelow, n), floor.side());
                } else {
                    out.push(top, bottom, wet.color(), wet.light(), averageLight(lightBelow, n), wet.side());
                }
            } else {
                out.push(top, bottom, dry.color(), dry.light(), averageLight(lightBelow, n), dry.side());
            }
        }

        return out.build();
    }

    private static boolean translucent(int rgba) {
        return rgba >>> 24 < 255;
    }

    private static class Output {
        private final int maxRuns;
        private int[] runs;
        private int len;

        Output(int capacity, int maxRuns) {
            this.runs = new int[Math.max(1, capacity) * RUN];
            this.maxRuns = maxRuns;
        }

        void push(int top, int bottom, int rgba, int lightAbove, int lightBelow, int side) {
            if (len / RUN >= maxRuns) {
                runs[len - RUN + 1] = bottom;
                runs[len - RUN + 4] = lightBelow;
                return;
            }
            if (len + RUN > runs.length) runs = Arrays.copyOf(runs, runs.length * 2);
            runs[len] = top;
            runs[len + 1] = bottom;
            runs[len + 2] = rgba;
            runs[len + 3] = lightAbove;
            runs[len + 4] = lightBelow;
            runs[len + 5] = side;
            len += RUN;
        }

        int[] build() {
            return len == 0 ? null : Arrays.copyOf(runs, len);
        }
    }

    // color, side color and light above of up to 4 runs
    private static class Average {
        private final int[] colors = new int[4], sides = new int[4], lights = new int[4];
        private int n;

        void reset() { n = 0; }

        void add(int[] col, int run) {
            colors[n] = col[run + 2];
            lights[n] = col[run + 3];
            sides[n] = col[run + 5];
            n++;
        }

        int color() {
            return average(colors);
        }

        int side() {
            return average(sides);
        }

        private int average(int[] values) {
            int r = 0, g = 0, b = 0, a = 0;
            for (int i = 0; i < n; i++) {
                int c = values[i];
                r += c & 255;
                g += (c >>> 8) & 255;
                b += (c >>> 16) & 255;
                a += c >>> 24;
            }
            return (round(a, n) << 24) | (round(b, n) << 16) | (round(g, n) << 8) | round(r, n);
        }

        int light() {
            return averageLight(lights, n);
        }
    }


    // sorted ascending, so the y is stored negated (top-down sweep) and the delta so that -1 sorts before +1
    private static long event(int y, int delta) {
        return ((long) -y << 1) | (delta < 0 ? 0 : 1);
    }

    private static int eventY(long event) {
        return (int) -(event >> 1);
    }

    private static int eventDelta(long event) {
        return (event & 1) == 0 ? -1 : 1;
    }

    private static int round(int sum, int n) {
        return Math.round(sum / (float) n);
    }

    private static int averageLight(int[] lights, int n) {
        int sky = 0, block = 0;
        for (int i = 0; i < n; i++) {
            sky += lights[i] >> 4;
            block += lights[i] & 15;
        }
        return (round(sky, n) << 4) | round(block, n);
    }

}
