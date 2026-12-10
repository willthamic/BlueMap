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

// Fetches one LOD section, decompresses it and builds a box mesh from its column runs, off the main thread.
//
// Section format (LOD2): "LOD2", level u8, pad, sx i32, sz i32, 66x66 run counts (u8, 1-column border),
// then runs: top i16, bottom i16, rgba u32, lightAbove u8, lightBelow u8 (light = sky << 4 | block).
//
// Face shade (fixed sun direction, like the hires shader) and Minecraft-style corner AO are baked into the
// vertex colors. Sky and block light go out as a separate attribute so the shader can apply the map's
// sunlight and ambient light the same way hires does.

const S = 64, B = 66, RUN_BYTES = 10;
const LIGHT_DIR = [1 / Math.sqrt(1.25), 0.5 / Math.sqrt(1.25)];
const SHADE_TOP = 1.0, SHADE_BOTTOM = 0.4;
const SHADE_X = 1 - LIGHT_DIR[0] * 0.4, SHADE_Z = 1 - LIGHT_DIR[1] * 0.4;
const AO = [0.5, 0.65, 0.82, 1.0];
const SIDE_AO = 0.72;

self.onmessage = async (e) => {
    const { id, url } = e.data;
    try {
        const res = await fetch(url);
        if (res.status === 204 || res.status === 404) {
            self.postMessage({ id, ok: true, quads: 0, bytes: 0 });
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
        const mesh = build(data);
        self.postMessage({ id, ok: true, ...mesh, bytes }, [mesh.pos.buffer, mesh.col.buffer, mesh.light.buffer, mesh.idx.buffer]);
    } catch (err) {
        self.postMessage({ id, ok: false, error: String(err) });
    }
};

function build(buf) {
    const dv = new DataView(buf);
    const counts = new Uint8Array(buf, 16, B * B);
    const offs = new Uint32Array(B * B + 1);
    for (let i = 0; i < B * B; i++) offs[i + 1] = offs[i] + counts[i];
    const base = 16 + B * B;
    const top = (r) => dv.getInt16(base + r * RUN_BYTES, true);
    const bot = (r) => dv.getInt16(base + r * RUN_BYTES + 2, true);
    const rgb = (r) => dv.getUint32(base + r * RUN_BYTES + 4, true) & 0xFFFFFF;
    const lA = (r) => dv.getUint8(base + r * RUN_BYTES + 8);
    const lB = (r) => dv.getUint8(base + r * RUN_BYTES + 9);

    let cap = 4096, n = 0; // quads
    let pos = new Int16Array(cap * 12), col = new Uint8Array(cap * 16), lig = new Uint8Array(cap * 8);
    let minY = 32767, maxY = -32768;
    const aoTmp = [1, 1, 1, 1];

    // positions of 4 vertices, c = rgb, f = face shade, l = packed light, a0..a3 = per-vertex AO multipliers
    function quad(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, c, f, l, a0, a1, a2, a3) {
        if (n === cap) {
            cap *= 2;
            const p2 = new Int16Array(cap * 12); p2.set(pos); pos = p2;
            const c2 = new Uint8Array(cap * 16); c2.set(col); col = c2;
            const l2 = new Uint8Array(cap * 8); l2.set(lig); lig = l2;
        }
        const p = n * 12;
        pos[p] = ax; pos[p + 1] = ay; pos[p + 2] = az;
        pos[p + 3] = bx; pos[p + 4] = by; pos[p + 5] = bz;
        pos[p + 6] = cx; pos[p + 7] = cy; pos[p + 8] = cz;
        pos[p + 9] = dx; pos[p + 10] = dy; pos[p + 11] = dz;
        const r = (c & 255) * f, g = ((c >>> 8) & 255) * f, b = ((c >>> 16) & 255) * f;
        const q = n * 16;
        aoTmp[0] = a0; aoTmp[1] = a1; aoTmp[2] = a2; aoTmp[3] = a3;
        for (let k = 0; k < 4; k++) {
            col[q + k * 4] = Math.min(255, r * aoTmp[k]);
            col[q + k * 4 + 1] = Math.min(255, g * aoTmp[k]);
            col[q + k * 4 + 2] = Math.min(255, b * aoTmp[k]);
            col[q + k * 4 + 3] = 255;
            lig[n * 8 + k * 2] = l >> 4;
            lig[n * 8 + k * 2 + 1] = l & 15;
        }
        n++;
    }

    // is block y solid in bordered column ci (runs are top-down)
    function solidAt(ci, y) {
        for (let k = offs[ci]; k < offs[ci + 1]; k++) {
            if (y > top(k)) return 0;
            if (y >= bot(k)) return 1;
        }
        return 0;
    }

    // Exposed spans of run r's side [bot, top+1) against neighbour column ni.
    // emit(lo, hi, light, aoFlags): light of the neighbour's air there; aoFlags bit0 = neighbour solid right under
    // the span (crease at the foot of a wall), bit1 = neighbour solid right over it (crease under an overhang).
    function sides(r, ni, emit) {
        const lo = bot(r), hi = top(r) + 1;
        const s = offs[ni], e = offs[ni + 1];
        let cur = hi;
        let ceil = solidAt(ni, hi) === 1;
        for (let k = s; k < e && cur > lo; k++) {
            const nt = top(k) + 1, nb = bot(k);
            if (nb >= cur) continue;
            if (nt < cur) {
                // air gap [max(nt, lo), cur): light is sampled at its floor (above neighbour run k) and its ceiling
                // (below neighbour run k-1, or open sky); use the brighter so deep but open walls don't go black
                const floor = nt > lo;
                const lf = lA(k), lc = k > s ? lB(k - 1) : 0xF0;
                const l = (Math.max(lf >> 4, lc >> 4) << 4) | Math.max(lf & 15, lc & 15);
                emit(Math.max(nt, lo), cur, l, (floor ? 1 : 0) | (ceil ? 2 : 0));
            }
            cur = Math.min(cur, nb);
            ceil = true;
        }
        if (cur > lo) emit(lo, cur, e > s ? lB(e - 1) : 0xF0, ceil ? 2 : 0);
    }

    for (let z = 0; z < S; z++) {
        // ---- tops: greedy along x for faces with no corner AO; AO'd faces are emitted one by one ----
        let open = new Map();
        for (let x = 0; x <= S; x++) {
            const next = new Map();
            if (x < S) {
                const ci = (z + 1) * B + (x + 1);
                for (let r = offs[ci]; r < offs[ci + 1]; r++) {
                    const t = top(r);
                    if (r > offs[ci] && bot(r - 1) === t + 1) continue; // covered by the run above
                    const y = t + 1, c = rgb(r), l = lA(r);
                    if (y > maxY) maxY = y;
                    // corner occluders at height y (vanilla-style: two sides block the corner fully)
                    const sW = solidAt(ci - 1, y), sE = solidAt(ci + 1, y), sN = solidAt(ci - B, y), sS = solidAt(ci + B, y);
                    const aNW = (sW && sN) ? AO[0] : AO[3 - (sW + sN + solidAt(ci - B - 1, y))];
                    const aSW = (sW && sS) ? AO[0] : AO[3 - (sW + sS + solidAt(ci + B - 1, y))];
                    const aSE = (sE && sS) ? AO[0] : AO[3 - (sE + sS + solidAt(ci + B + 1, y))];
                    const aNE = (sE && sN) ? AO[0] : AO[3 - (sE + sN + solidAt(ci - B + 1, y))];
                    if (aNW === 1 && aSW === 1 && aSE === 1 && aNE === 1) {
                        const k = ((t + 128) * 256 + l) * 16777216 + c;
                        if (open.has(k)) { next.set(k, open.get(k)); open.delete(k); } else next.set(k, x);
                    } else {
                        quad(x, y, z, x, y, z + 1, x + 1, y, z + 1, x + 1, y, z, c, SHADE_TOP, l, aNW, aSW, aSE, aNE);
                    }
                }
            }
            for (const [k, sx] of open) {
                const c = k % 16777216, rest = Math.floor(k / 16777216), l = rest % 256, t = Math.floor(rest / 256) - 128;
                const y = t + 1;
                quad(sx, y, z, sx, y, z + 1, x, y, z + 1, x, y, z, c, SHADE_TOP, l, 1, 1, 1, 1);
            }
            open = next;
        }

        // ---- undersides of overhangs ----
        for (let x = 0; x < S; x++) {
            const ci = (z + 1) * B + (x + 1);
            const last = offs[ci + 1] - 1;
            for (let r = offs[ci]; r <= last; r++) {
                const b = bot(r);
                if (b < minY) minY = b;
                if (r < last && top(r + 1) !== b - 1) {
                    quad(x, b, z, x + 1, b, z, x + 1, b, z + 1, x, b, z + 1, rgb(r), SHADE_BOTTOM, lB(r), 1, 1, 1, 1);
                }
            }
        }
    }

    // ---- sides, greedy along each face line: key (lo, hi, light, ao, rgb) -> start ----
    const K = (lo, hi, l, ao, c) => ((((lo + 128) * 512 + (hi + 128)) * 256 + l) * 4 + ao) * 16777216 + c;
    for (let dir = 0; dir < 4; dir++) {
        const alongZ = dir < 2;
        const nOff = dir === 0 ? 1 : dir === 1 ? -1 : dir === 2 ? B : -B;
        const shade = alongZ ? SHADE_X : SHADE_Z;
        for (let line = 0; line < S; line++) {
            let open = new Map();
            for (let t = 0; t <= S; t++) {
                const next = new Map();
                if (t < S) {
                    const x = alongZ ? line : t, z = alongZ ? t : line;
                    const ci = (z + 1) * B + (x + 1), ni = ci + nOff;
                    if (counts[ni] > 0) { // no data next door: leave the edge open instead of a wall to bedrock
                        for (let r = offs[ci]; r < offs[ci + 1]; r++) {
                            const c = rgb(r);
                            sides(r, ni, (lo, hi, l, ao) => {
                                const k = K(lo, hi, l, ao, c);
                                if (open.has(k)) { next.set(k, open.get(k)); open.delete(k); } else next.set(k, t);
                            });
                        }
                    }
                }
                for (const [k, st] of open) {
                    const c = k % 16777216;
                    let a = Math.floor(k / 16777216);
                    const ao = a % 4; a = Math.floor(a / 4);
                    const l = a % 256; a = Math.floor(a / 256);
                    const hi = (a % 512) - 128, lo = Math.floor(a / 512) - 128;
                    const f = shade;
                    const aLo = (ao & 1) ? SIDE_AO : 1, aHi = (ao & 2) ? SIDE_AO : 1;
                    const s0 = st, s1 = t; // span [s0, s1) along the line
                    if (dir === 0) quad(line + 1, lo, s0, line + 1, hi, s0, line + 1, hi, s1, line + 1, lo, s1, c, f, l, aLo, aHi, aHi, aLo);
                    else if (dir === 1) quad(line, lo, s1, line, hi, s1, line, hi, s0, line, lo, s0, c, f, l, aLo, aHi, aHi, aLo);
                    else if (dir === 2) quad(s1, lo, line + 1, s1, hi, line + 1, s0, hi, line + 1, s0, lo, line + 1, c, f, l, aLo, aHi, aHi, aLo);
                    else quad(s0, lo, line, s0, hi, line, s1, hi, line, s1, lo, line, c, f, l, aLo, aHi, aHi, aLo);
                }
                open = next;
            }
        }
    }

    const verts = n * 4;
    const idx = verts > 65535 ? new Uint32Array(n * 6) : new Uint16Array(n * 6);
    for (let i = 0, v = 0, j = 0; i < n; i++, v += 4, j += 6) {
        idx[j] = v; idx[j + 1] = v + 1; idx[j + 2] = v + 2;
        idx[j + 3] = v; idx[j + 4] = v + 2; idx[j + 5] = v + 3;
    }
    return {
        pos: pos.slice(0, n * 12), col: col.slice(0, n * 16), light: lig.slice(0, n * 8), idx,
        quads: n, minY: n ? minY : 0, maxY: n ? maxY : 0,
    };
}
