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

// Fetches one LOD section, decompresses it and builds box meshes from its column runs, off the main thread.
//
// Section format (LOD3): "LOD3", level u8, pad, sx i32, sz i32, 66x66 run counts (u8, 1-column border),
// then runs: top i16, bottom i16, rgba u32, lightAbove u8, lightBelow u8 (light = sky << 4 | block), side rgba u32.
// LOD2 is the same without the side color.
//
// Two meshes per section: opaque runs, and translucent runs (alpha < 255: water, ice, glass) for a see-through
// pass. Opaque faces behind translucent runs are kept so lake beds and shore walls show through the water.
// Face shade (fixed sun direction, like the hires shader) and Minecraft-style corner AO are baked into the
// vertex colors. Sky and block light go out as a separate attribute so the shader can apply the map's
// sunlight and ambient light the same way hires does.

const S = 64, B = 66;
const LIGHT_DIR = [1 / Math.sqrt(1.25), 0.5 / Math.sqrt(1.25)];
const SHADE_TOP = 1.0, SHADE_BOTTOM = 0.4;
const SHADE_X = 1 - LIGHT_DIR[0] * 0.4, SHADE_Z = 1 - LIGHT_DIR[1] * 0.4;
// hires AO: 0.25 darker per occluding neighbor, at most 3. Weaker values made LOD look flat next to hires.
const AO = [0.25, 0.5, 0.75, 1.0];
// a wall's foot touches two occluders in hires (the block in front below and its diagonal)
const SIDE_AO = 0.5;
// full sky light, no block light
const SKY_LIT = 0xF0;
// how many blocks of a side at the edge of the data have the color of the blocks at the top, see edgeSide()
const EDGE_SOIL = 4;
// how much darker translucent runs 15 or more blocks deep get, see build()
const WATER_DEEP_SHADE = 0.06;
// Coarser levels have no corner AO on tops, so the dark crease at the foot of each step is put on the wall's foot
// instead, darker than SIDE_AO to make up for the missing top part; 0.3 matched hires brightness on a stepped hill.
// Walls are still whole blocks high there, so this needs no extra triangles for one-block steps.
const COARSE_SIDE_AO = 0.3;

self.onmessage = async (e) => {
    const { id, url, revalidate, closeEdges } = e.data;
    try {
        // the webserver lets browsers cache map files for a day, so check with it once per session, like the tiles
        const res = await fetch(url, { cache: revalidate ? "no-cache" : "default" });
        if (res.status === 204 || res.status === 404) {
            self.postMessage({ id, ok: true, opaque: null, water: null, bytes: 0 });
            return;
        }
        if (!res.ok) throw new Error(res.status + " " + url);
        let data = await res.arrayBuffer();
        const bytes = data.byteLength;
        // the webserver may already have decoded it (Content-Encoding), a static host serves the raw .gz
        const head = new Uint8Array(data, 0, Math.min(2, data.byteLength));
        if (head[0] === 0x1f && head[1] === 0x8b) {
            data = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
        }
        const { opaque, water } = build(data, closeEdges);
        const transfer = [];
        for (const m of [opaque, water]) if (m) transfer.push(m.pos.buffer, m.col.buffer);
        self.postMessage({ id, ok: true, opaque, water, bytes }, transfer);
    } catch (err) {
        self.postMessage({ id, ok: false, error: String(err) });
    }
};

/**
 * @param closeEdges whether to draw opaque sides where there is no data next door. Only good if lowres is drawn there as
 *      terrain that hides them, see LodCoverage.known. Water always has its sides there, or the bed under it shows bare
 *      along the edge, looking dark and too low.
 */
function build(buf, closeEdges) {
    const dv = new DataView(buf);
    const counts = new Uint8Array(buf, 16, B * B);
    const offs = new Uint32Array(B * B + 1);
    for (let i = 0; i < B * B; i++) offs[i + 1] = offs[i] + counts[i];
    const runCount = offs[B * B];
    const base = 16 + B * B;
    // corner AO only at full detail: on coarser levels a column is several blocks wide, the darkening would
    // smear across them, and it keeps faces from merging
    const useAo = dv.getUint8(4) === 0;
    const v3 = String.fromCharCode(...new Uint8Array(buf, 0, 4)) === "LOD3";
    const RUN_BYTES = v3 ? 14 : 10;
    const T = new Int16Array(runCount), Bo = new Int16Array(runCount), C = new Uint32Array(runCount);
    const SC = new Uint32Array(runCount);
    const LA = new Uint8Array(runCount), LB = new Uint8Array(runCount);
    for (let r = 0; r < runCount; r++) {
        const p = base + r * RUN_BYTES;
        T[r] = dv.getInt16(p, true);
        Bo[r] = dv.getInt16(p + 2, true);
        C[r] = dv.getUint32(p + 4, true);
        LA[r] = dv.getUint8(p + 8);
        LB[r] = dv.getUint8(p + 9);
        // Deep water came out about 10% brighter than hires (shallow water matched), which made hires tiles look like
        // darker squares in the open sea
        const a = C[r] >>> 24;
        if (a < 255) {
            const k = 1 - WATER_DEEP_SHADE * Math.min(1, Math.max(0, (T[r] - Bo[r] - 3) / 12));
            C[r] = ((a << 24) | (Math.round(((C[r] >>> 16) & 255) * k) << 16) | (Math.round(((C[r] >>> 8) & 255) * k) << 8)
                | Math.round((C[r] & 255) * k)) >>> 0;
        }
        // side faces: the side color with the run's own alpha
        SC[r] = ((C[r] & 0xFF000000) | ((v3 ? dv.getUint32(p + 10, true) : C[r]) & 0xFFFFFF)) >>> 0;
    }

    // color of the ground deeper down: the average of the lowest runs in this section, one for all, so a cut through it
    // has no stripes
    let groundColor = 0;
    if (closeEdges) {
        let count = 0, red = 0, green = 0, blue = 0;
        for (let ci = 0; ci < B * B; ci++) {
            const c = SC[offs[ci + 1] - 1];
            if (!counts[ci] || c >>> 24 < 255) continue;
            count++;
            red += c & 255;
            green += (c >>> 8) & 255;
            blue += (c >>> 16) & 255;
        }
        if (count) groundColor = (0xFF000000 | (Math.round(blue / count) << 16) | (Math.round(green / count) << 8) | Math.round(red / count)) >>> 0;
    }

    // a run set: per bordered column, the indices of its runs that pass the filter, top-down
    const subset = (keep) => {
        const so = new Uint32Array(B * B + 1), list = [];
        for (let ci = 0; ci < B * B; ci++) {
            for (let r = offs[ci]; r < offs[ci + 1]; r++) if (keep(r)) list.push(r);
            so[ci + 1] = list.length;
        }
        return { offs: so, list };
    };
    const all = { offs, list: Array.from({ length: runCount }, (_, i) => i) };
    const opaqueRuns = subset(r => C[r] >>> 24 === 255);
    const waterRuns = subset(r => C[r] >>> 24 < 255);

    return {
        opaque: mesh(opaqueRuns, opaqueRuns, true),
        water: waterRuns.list.length ? mesh(waterRuns, all, false) : null,
    };

    // draws the runs in set; occ decides what hides their faces. Bottoms only for the opaque mesh.
    function mesh(set, occ, bottoms) {
        let cap = 4096, n = 0; // quads
        // 4 values per vertex: x, y, z and light, since GPUs want each vertex aligned to 4 bytes
        let pos = new Int16Array(cap * 16), col = new Uint8Array(cap * 16);
        let minY = 32767, maxY = -32768;
        const aoTmp = [1, 1, 1, 1];

        // positions of 4 vertices, c = rgba, f = face shade, l = packed light, a0..a3 = per-vertex AO multipliers
        function quad(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, c, f, l, a0, a1, a2, a3) {
            if (n === cap) {
                cap *= 2;
                const p2 = new Int16Array(cap * 16); p2.set(pos); pos = p2;
                const c2 = new Uint8Array(cap * 16); c2.set(col); col = c2;
            }
            const p = n * 16;
            pos[p] = ax; pos[p + 1] = ay; pos[p + 2] = az; pos[p + 3] = l;
            pos[p + 4] = bx; pos[p + 5] = by; pos[p + 6] = bz; pos[p + 7] = l;
            pos[p + 8] = cx; pos[p + 9] = cy; pos[p + 10] = cz; pos[p + 11] = l;
            pos[p + 12] = dx; pos[p + 13] = dy; pos[p + 14] = dz; pos[p + 15] = l;
            const r = (c & 255) * f, g = ((c >>> 8) & 255) * f, b = ((c >>> 16) & 255) * f, a = c >>> 24;
            const q = n * 16;
            aoTmp[0] = a0; aoTmp[1] = a1; aoTmp[2] = a2; aoTmp[3] = a3;
            // opaque faces send AO in alpha, so the shader can soften it where steps shrink to a pixel and flicker
            const aoInAlpha = a === 255;
            for (let k = 0; k < 4; k++) {
                const shadeAo = aoInAlpha ? 1 : aoTmp[k];
                col[q + k * 4] = Math.min(255, r * shadeAo);
                col[q + k * 4 + 1] = Math.min(255, g * shadeAo);
                col[q + k * 4 + 2] = Math.min(255, b * shadeAo);
                col[q + k * 4 + 3] = aoInAlpha ? Math.round(255 * aoTmp[k]) : a;
            }
            n++;
        }

        // is block y covered by an occluding run in bordered column ci
        function solidAt(ci, y) {
            for (let j = occ.offs[ci]; j < occ.offs[ci + 1]; j++) {
                const k = occ.list[j];
                if (y > T[k]) return 0;
                if (y >= Bo[k]) return 1;
            }
            return 0;
        }

        // light just below the lowest run of column ci (any run, water too) that reaches up to y or above, full sky if
        // none.
        // The opaque mesh doesn't see water runs, so without this a wall under water would count as open to the sky.
        function lightAbove(ci, y) {
            let l = 0xF0;
            for (let r = offs[ci]; r < offs[ci + 1] && T[r] >= y; r++) l = LB[r];
            return l;
        }

        // Exposed spans of run r's side [bot, top+1) against neighbour column ni.
        // emit(lo, hi, light, aoFlags): light of the neighbour's air there; aoFlags bit0 = neighbour solid right under
        // the span (crease at the foot of a wall), bit1 = neighbour solid right over it (crease under an overhang).
        function sides(r, ni, emit) {
            const lo = Bo[r], hi = T[r] + 1;
            const s = occ.offs[ni], e = occ.offs[ni + 1];
            let cur = hi;
            let ceil = solidAt(ni, hi) === 1;
            for (let j = s; j < e && cur > lo; j++) {
                const k = occ.list[j];
                const nt = T[k] + 1, nb = Bo[k];
                if (nb >= cur) continue;
                if (nt < cur) {
                    // air gap [max(nt, lo), cur): light is sampled at its floor (above neighbour run k) and its ceiling
                    // (below the run above it, or open sky); use the brighter so deep but open walls don't go black
                    // nt === lo is a crease too: the neighbour ends right under this run, e.g. under a grass block on dirt
                    const floor = nt >= lo;
                    const lf = LA[k], lc = j > s ? LB[occ.list[j - 1]] : lightAbove(ni, cur);
                    const l = (Math.max(lf >> 4, lc >> 4) << 4) | Math.max(lf & 15, lc & 15);
                    emit(Math.max(nt, lo), cur, l, (floor ? 1 : 0) | (ceil ? 2 : 0));
                }
                cur = Math.min(cur, nb);
                ceil = true;
            }
            if (cur > lo) emit(lo, cur, e > s ? LB[occ.list[e - 1]] : lightAbove(ni, cur), ceil ? 2 : 0);
        }

        // Side of run r where there is no data next door, with the run above it or -1. Dark gaps above it, caves, are
        // closed as well, so the edge of the data is a solid cut and nobody looks into the ground from outside.
        // A run only knows the color of its top blocks, so further down it gets the color of the ground.
        function edgeSide(r, above, emit) {
            const lo = Bo[r], hi = T[r] + 1, soil = Math.max(lo, hi - EDGE_SOIL);
            emit(soil, hi, SKY_LIT, 0, SC[r]);
            if (soil > lo) emit(lo, soil, SKY_LIT, 0, groundColor || SC[r]);
            if (above >= 0 && Bo[above] > hi && LA[r] >> 4 === 0) emit(hi, Bo[above], SKY_LIT, 0, groundColor || SC[r]);
        }

        // top rectangles with no corner AO: key "sx,ex,top,light,rgba" -> first row
        let rects = new Map(), rowRects = new Map();
        function flushTops(done, z1) {
            for (const [rk, z0] of done) {
                const [sx, ex, t, l, c] = rk.split(",").map(Number);
                const y = t + 1;
                quad(sx, y, z0, sx, y, z1, ex, y, z1, ex, y, z0, c, SHADE_TOP, l, 1, 1, 1, 1);
            }
        }

        for (let z = 0; z < S; z++) {
            // ---- tops: greedy along x, then strips merge across rows, for faces with no corner AO; AO'd faces
            // are emitted one by one ----
            let open = new Map();
            for (let x = 0; x <= S; x++) {
                const next = new Map();
                if (x < S) {
                    const ci = (z + 1) * B + (x + 1);
                    for (let j = set.offs[ci]; j < set.offs[ci + 1]; j++) {
                        const r = set.list[j];
                        const t = T[r];
                        const y = t + 1, c = C[r], l = LA[r];
                        if (solidAt(ci, y)) continue; // covered by the run above
                        if (y > maxY) maxY = y;
                        // corner occluders at height y (vanilla-style: two sides block the corner fully)
                        const sW = useAo && solidAt(ci - 1, y), sE = useAo && solidAt(ci + 1, y);
                        const sN = useAo && solidAt(ci - B, y), sS = useAo && solidAt(ci + B, y);
                        const aNW = !useAo ? 1 : (sW && sN) ? AO[0] : AO[3 - (sW + sN + solidAt(ci - B - 1, y))];
                        const aSW = !useAo ? 1 : (sW && sS) ? AO[0] : AO[3 - (sW + sS + solidAt(ci + B - 1, y))];
                        const aSE = !useAo ? 1 : (sE && sS) ? AO[0] : AO[3 - (sE + sS + solidAt(ci + B + 1, y))];
                        const aNE = !useAo ? 1 : (sE && sN) ? AO[0] : AO[3 - (sE + sN + solidAt(ci - B + 1, y))];
                        if (aNW === 1 && aSW === 1 && aSE === 1 && aNE === 1) {
                            const k = `${t},${l},${c}`;
                            if (open.has(k)) { next.set(k, open.get(k)); open.delete(k); } else next.set(k, x);
                        } else {
                            quad(x, y, z, x, y, z + 1, x + 1, y, z + 1, x + 1, y, z, c, SHADE_TOP, l, aNW, aSW, aSE, aNE);
                        }
                    }
                }
                // a finished strip [sx, x) continues the same strip from the row before, or starts a rectangle
                for (const [k, sx] of open) {
                    const rk = `${sx},${x},${k}`;
                    rowRects.set(rk, rects.has(rk) ? rects.get(rk) : z);
                    rects.delete(rk);
                }
                open = next;
            }
            flushTops(rects, z);
            rects = rowRects;
            rowRects = new Map();

            if (z === S - 1) flushTops(rects, S);

            // ---- undersides of overhangs ----
            if (bottoms) {
                for (let x = 0; x < S; x++) {
                    const ci = (z + 1) * B + (x + 1);
                    const last = set.offs[ci + 1] - 1;
                    for (let j = set.offs[ci]; j <= last; j++) {
                        const r = set.list[j];
                        const b = Bo[r];
                        if (b < minY) minY = b;
                        if (j < last && T[set.list[j + 1]] !== b - 1) {
                            quad(x, b, z, x + 1, b, z, x + 1, b, z + 1, x, b, z + 1, C[r], SHADE_BOTTOM, LB[r], 1, 1, 1, 1);
                        }
                    }
                }
            } else {
                for (let x = 0; x < S; x++) {
                    const ci = (z + 1) * B + (x + 1);
                    for (let j = set.offs[ci]; j < set.offs[ci + 1]; j++) minY = Math.min(minY, Bo[set.list[j]]);
                }
            }
        }

        // ---- sides, greedy along each face line: key (lo, hi, light, ao, rgba) -> start ----
        function wallQuad(dir, line, s0, s1, lo, hi, c, shade, l, aLo, aHi) {
            if (dir === 0) quad(line + 1, lo, s0, line + 1, hi, s0, line + 1, hi, s1, line + 1, lo, s1, c, shade, l, aLo, aHi, aHi, aLo);
            else if (dir === 1) quad(line, lo, s1, line, hi, s1, line, hi, s0, line, lo, s0, c, shade, l, aLo, aHi, aHi, aLo);
            else if (dir === 2) quad(s1, lo, line + 1, s1, hi, line + 1, s0, hi, line + 1, s0, lo, line + 1, c, shade, l, aLo, aHi, aHi, aLo);
            else quad(s0, lo, line, s0, hi, line, s1, hi, line, s1, lo, line, c, shade, l, aLo, aHi, aHi, aLo);
        }
        for (let dir = 0; dir < 4; dir++) {
            const alongZ = dir < 2;
            const nOff = dir === 0 ? 1 : dir === 1 ? -1 : dir === 2 ? B : -B;
            const nSide = dir % 2 ? -1 : 1;
            const shade = alongZ ? SHADE_X : SHADE_Z;
            for (let line = 0; line < S; line++) {
                let open = new Map();
                for (let t = 0; t <= S; t++) {
                    const next = new Map();
                    if (t < S) {
                        const x = alongZ ? line : t, z = alongZ ? t : line;
                        const ci = (z + 1) * B + (x + 1), ni = ci + nOff;
                        for (let j = set.offs[ci]; j < set.offs[ci + 1]; j++) {
                            const r = set.list[j];
                            const c = SC[r];
                            const emit = (lo, hi, l, ao, color = c) => {
                                const k = `${lo},${hi},${l},${ao},${color}`;
                                if (open.has(k)) { next.set(k, open.get(k)); open.delete(k); } else next.set(k, t);
                            };
                            if (counts[ni] > 0 || !bottoms) sides(r, ni, emit);
                            else if (closeEdges) {
                                edgeSide(r, j > set.offs[ci] ? set.list[j - 1] : -1, emit);
                                // Through the water one can look past the edge from inside as well. The bed goes up to the
                                // surface there, so it seems to continue.
                                const water = r - 1;
                                if (water >= offs[ci] && C[water] >>> 24 < 255 && Bo[water] <= T[r] + 1) {
                                    wallQuad(dir ^ 1, line + nSide, t, t + 1, T[r] + 1, T[water] + 1, C[r], SHADE_TOP, LA[r], 1, 1);
                                }
                            }
                        }
                    }
                    for (const [k, st] of open) {
                        const [lo, hi, l, ao, c] = k.split(",").map(Number);
                        const s0 = st, s1 = t; // span [s0, s1) along the line
                        const wall = (lo, hi, aLo, aHi) => {
                            wallQuad(dir, line, s0, s1, lo, hi, c, shade, l, aLo, aHi);
                        };
                        // AO fades out within one block of the crease, like vanilla; stretched over a tall wall it
                        // would darken the whole wall towards its foot
                        const foot = useAo ? SIDE_AO : COARSE_SIDE_AO;
                        let a = lo, b = hi;
                        if ((ao & 1) && b - a > 1) { wall(a, a + 1, foot, 1); a++; }
                        if ((ao & 2) && b - a > 1) { wall(b - 1, b, 1, foot); b--; }
                        wall(a, b, (ao & 1) && a === lo ? foot : 1, (ao & 2) && b === hi ? foot : 1);
                    }
                    open = next;
                }
            }
        }

        if (!n) return null;
        return {
            pos: pos.slice(0, n * 16), col: col.slice(0, n * 16),
            quads: n, minY, maxY,
        };
    }
}
