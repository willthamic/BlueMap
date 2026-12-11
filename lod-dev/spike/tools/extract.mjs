// Read a Minecraft world's region files and write DH-style LOD sections.
//
// Level 0: one column per block. Each column is a short list of solid vertical runs
// (top, bottom, rgba), topmost first. Level L: 2x2 merge of level L-1, one column per 2^L blocks.
// Sections are 64x64 columns plus a 1-column border from the neighbours, gzipped.
//
// Usage: node tools/extract.mjs <world/region dir> <colors.json> <out dir> [minX minZ maxX maxZ]

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const [regionDir, colorsPath, outDir, ...boundsArgs] = process.argv.slice(2);
const SECTION = 64;
const BORDERED = SECTION + 2;
const MAX_RUNS_L0 = +(process.env.MAX_RUNS ?? 8); // solid segments per column
const MAX_LAYERS = 3; // color layers per segment
const COLOR_JOIN = 40;
const MIN_ALPHA = 64;
const FILL_CAVES = process.env.CAVES !== "keep";

const bounds = boundsArgs.length === 4 ? boundsArgs.map(Number) : null;

// ---------- colors ----------
const colorTable = JSON.parse(fs.readFileSync(colorsPath, "utf8"));
const nameToColor = new Map(), nameToTint = new Map();
for (const [name, c] of Object.entries(colorTable.blocks)) {
    if (c[3] < MIN_ALPHA) continue;
    nameToColor.set("minecraft:" + name, ((c[3] << 24) | (c[2] << 16) | (c[1] << 8) | c[0]) >>> 0);
    if (c[4]) nameToTint.set("minecraft:" + name, c[4]);
}
// biome -> [grass, foliage, water] as 0xRRGGBB; unknown biomes fall back to plains
const biomeTints = new Map(Object.entries(colorTable.biomes));
const DEFAULT_TINT = biomeTints.get("minecraft:plains") ?? [0x91BD59, 0x77AB2F, 0x3F76E4];
function tint(c, t) {
    const r = Math.round((c & 255) * ((t >> 16) & 255) / 255);
    const g = Math.round(((c >>> 8) & 255) * ((t >> 8) & 255) / 255);
    const b = Math.round(((c >>> 16) & 255) * (t & 255) / 255);
    return ((c & 0xFF000000) | (b << 16) | (g << 8) | r) >>> 0;
}
function unpack(data, bits, count, out, map) {
    const perLong = Math.floor(64 / bits), mask = (1 << bits) - 1;
    for (let i = 0; i < count; i++) {
        const li = Math.floor(i / perLong), off = (i % perLong) * bits;
        const hi = data[li * 2], lo = data[li * 2 + 1];
        let v;
        if (off + bits <= 32) v = (lo >>> off) & mask;
        else if (off >= 32) v = (hi >>> (off - 32)) & mask;
        else v = ((lo >>> off) | (hi << (32 - off))) & mask;
        out[i] = map(v);
    }
}

// ---------- NBT ----------
function readNbt(buf) {
    let p = 0;
    const u8 = () => buf[p++];
    const i16 = () => { const v = buf.readInt16BE(p); p += 2; return v; };
    const i32 = () => { const v = buf.readInt32BE(p); p += 4; return v; };
    const str = () => { const n = buf.readUInt16BE(p); p += 2; const s = buf.toString("utf8", p, p + n); p += n; return s; };
    function payload(t) {
        switch (t) {
            case 1: return buf.readInt8(p++);
            case 2: return i16();
            case 3: return i32();
            case 4: { const hi = buf.readInt32BE(p), lo = buf.readUInt32BE(p + 4); p += 8; return hi * 4294967296 + lo; }
            case 5: { const v = buf.readFloatBE(p); p += 4; return v; }
            case 6: { const v = buf.readDoubleBE(p); p += 8; return v; }
            case 7: { const n = i32(); const v = buf.subarray(p, p + n); p += n; return v; }
            case 8: return str();
            case 9: { const et = u8(); const n = i32(); const a = new Array(n); for (let i = 0; i < n; i++) a[i] = payload(et); return a; }
            case 10: { const o = {}; for (;;) { const tt = u8(); if (tt === 0) return o; const k = str(); o[k] = payload(tt); } }
            case 11: { const n = i32(); const a = new Int32Array(n); for (let i = 0; i < n; i++) a[i] = i32(); return a; }
            case 12: { const n = i32(); const a = new Uint32Array(n * 2); for (let i = 0; i < n * 2; i++) { a[i] = buf.readUInt32BE(p); p += 4; } return a; } // hi,lo pairs
            default: throw new Error("bad nbt tag " + t);
        }
    }
    const t = u8(); str();
    return payload(t);
}

// ---------- level 0 storage ----------
// sections: key "sx,sz" -> { counts: Uint8Array(4096), runs: array per column of [top,bottom,rgba,...] }
const level0 = new Map();
const key = (x, z) => x + "," + z;

function getSection(map, sx, sz) {
    const k = key(sx, sz);
    let s = map.get(k);
    if (!s) { s = { sx, sz, cols: new Array(SECTION * SECTION).fill(null) }; map.set(k, s); }
    return s;
}

function colorDist(a, b) {
    const dr = (a & 255) - (b & 255), dg = ((a >>> 8) & 255) - ((b >>> 8) & 255), db = ((a >>> 16) & 255) - ((b >>> 16) & 255);
    return Math.abs(dr) + Math.abs(dg) + Math.abs(db);
}

// ---------- chunk -> columns ----------
const column = new Uint32Array(4096); // colors from top down, temp
function processChunk(nbt, cx, cz) {
    const status = nbt.Status;
    if (status && !String(status).endsWith("full")) return 0;
    const sections = nbt.sections;
    if (!Array.isArray(sections)) return 0;

    // decode each section into a flat palette-index array
    const decoded = [];
    let minSecY = Infinity, maxSecY = -Infinity;
    for (const s of sections) {
        const bs = s.block_states;
        if (!bs || !bs.palette) continue;
        // palette entries: {Name, Properties} up to 1.21.4; since then a plain name or {id, properties}, and a
        // mixed list stores plain names as {"": name}
        const names = bs.palette.map(e => typeof e === "string" ? e : e.Name ?? e.id ?? e[""]);
        const pal = names.map(n => nameToColor.get(n) ?? 0);
        if (pal.every(c => c === 0)) continue;
        const palTint = names.map(n => nameToTint.get(n) ?? 0);
        const out = new Uint32Array(4096);
        let tints = null;
        if (pal.length === 1 || !bs.data) {
            out.fill(pal[0]);
            if (palTint[0]) tints = new Uint8Array(4096).fill(palTint[0]);
        } else {
            const bits = Math.max(4, Math.ceil(Math.log2(pal.length)));
            const idx = new Uint16Array(4096);
            unpack(bs.data, bits, 4096, idx, v => v);
            for (let i = 0; i < 4096; i++) out[i] = pal[idx[i]] ?? 0;
            if (palTint.some(Boolean)) { tints = new Uint8Array(4096); for (let i = 0; i < 4096; i++) tints[i] = palTint[idx[i]] ?? 0; }
        }
        // biomes: 4x4x4 cells, each -> [grass, foliage, water]
        let biomes = null;
        if (tints && s.biomes && s.biomes.palette) {
            const bp = s.biomes.palette.map(n => biomeTints.get(n) ?? DEFAULT_TINT);
            biomes = new Array(64);
            if (bp.length === 1 || !s.biomes.data) biomes.fill(bp[0]);
            else unpack(s.biomes.data, Math.ceil(Math.log2(bp.length)), 64, biomes, v => bp[v] ?? DEFAULT_TINT);
        }
        if (tints) for (let i = 0; i < 4096; i++) {
            const k = tints[i];
            if (!k) continue;
            const b = biomes ? biomes[((i >> 10) << 4) | (((i >> 6) & 3) << 2) | ((i >> 2) & 3)] : DEFAULT_TINT;
            out[i] = tint(out[i], b[k - 1]);
        }
        decoded.push({ y: s.Y, data: out, sky: s.SkyLight ?? null });
        minSecY = Math.min(minSecY, s.Y); maxSecY = Math.max(maxSecY, s.Y);
    }
    if (!decoded.length) return 0;
    const byY = new Map(decoded.map(d => [d.y, d.data]));
    const skyByY = new Map(sections.filter(s => s.SkyLight).map(s => [s.Y, s.SkyLight]));
    const minSkyY = Math.min(...skyByY.keys());
    const blockByY = new Map(sections.filter(s => s.BlockLight).map(s => [s.Y, s.BlockLight]));
    // Paper (Moonrise/Starlight) saves isLightOn as false but still writes SkyLight, so trust the arrays instead
    const hasLight = skyByY.size > 0;
    const nib = (arr, i) => { const v = arr[i >> 1] & 255; return (i & 1) ? (v >> 4) : (v & 15); };
    // packed light of the block at y: sky << 4 | block
    const lightAt = (y, lx, lz) => {
        const sy = Math.floor(y / 16), i = ((y - sy * 16) << 8) | (lz << 4) | lx;
        const sk = skyByY.get(sy), bl = blockByY.get(sy);
        const sky = sk ? nib(sk, i) : !hasLight ? 15 : sy < minSkyY ? 0 : 15;
        return (sky << 4) | (bl ? nib(bl, i) : 0);
    };
    // sealed air (sky light 0) below the surface is treated as solid: hidden caves would only add geometry
    const sealed = (sy, i) => {
        if (!FILL_CAVES) return false;
        const sk = skyByY.get(sy);
        // light-less sections below the lit ones are fully dark, above them fully sky-lit
        if (!sk) return hasLight && sy < minSkyY;
        const v = sk[i >> 1] & 255;
        return ((i & 1) ? (v >> 4) : (v & 15)) === 0;
    };

    for (let lz = 0; lz < 16; lz++) for (let lx = 0; lx < 16; lx++) {
        const wx = cx * 16 + lx, wz = cz * 16 + lz;
        if (bounds && (wx < bounds[0] || wz < bounds[1] || wx > bounds[2] || wz > bounds[3])) continue;
        // runs: flat [top, bottom, rgba, lightAbove, lightBelow, sideRgba] (RUN = 6; colors.json has no side colors, so side = top). A solid segment (between air gaps) may hold up to MAX_LAYERS color layers;
        // at most MAX_RUNS_L0 segments per column, after which everything below joins the last run.
        const runs = [];
        let cur = null, segs = 0, layers = 0;
        for (let sy = maxSecY; sy >= minSecY; sy--) {
            const d = byY.get(sy);
            for (let ly = 15; ly >= 0; ly--) {
                const y = sy * 16 + ly;
                const i = (ly << 8) | (lz << 4) | lx;
                const c = d ? d[i] : 0;
                if (c === 0) {
                    if (runs.length && sealed(sy, i)) { runs[runs.length - 5] = y; continue; }
                    cur = null; continue;
                }
                if (cur === null) {
                    if (segs >= MAX_RUNS_L0) { runs[runs.length - 5] = y; continue; }
                    runs.push(y, y, c, 0, 0, c); segs++; layers = 1; cur = c;
                } else if ((colorDist(cur, c) < COLOR_JOIN && (cur >>> 24) === (c >>> 24)) || layers >= MAX_LAYERS) {
                    runs[runs.length - 5] = y;
                } else {
                    runs.push(y, y, c, 0, 0, c); layers++; cur = c;
                }
            }
        }
        if (!runs.length) continue;
        for (let k = 0; k < runs.length; k += 6) {
            runs[k + 3] = lightAt(runs[k] + 1, lx, lz);
            runs[k + 4] = lightAt(runs[k + 1] - 1, lx, lz);
        }
        const sx = Math.floor(wx / SECTION), sz = Math.floor(wz / SECTION);
        const sec = getSection(level0, sx, sz);
        sec.cols[(wz - sz * SECTION) * SECTION + (wx - sx * SECTION)] = runs;
    }
    return 1;
}

function readRegion(file) {
    const m = /r\.(-?\d+)\.(-?\d+)\.mca$/.exec(file);
    if (!m) return 0;
    const rx = +m[1], rz = +m[2];
    if (bounds && (rx * 512 + 511 < bounds[0] || rz * 512 + 511 < bounds[1] || rx * 512 > bounds[2] || rz * 512 > bounds[3])) return 0;
    const buf = fs.readFileSync(file);
    if (buf.length < 8192) return 0;
    let n = 0;
    for (let i = 0; i < 1024; i++) {
        const loc = buf.readUInt32BE(i * 4);
        const off = (loc >>> 8) * 4096;
        if (!off) continue;
        const len = buf.readUInt32BE(off);
        const comp = buf[off + 4];
        const raw = buf.subarray(off + 5, off + 4 + len);
        let data;
        try {
            if (comp === 2) data = zlib.inflateSync(raw);
            else if (comp === 1) data = zlib.gunzipSync(raw);
            else if (comp === 3) data = raw;
            else continue; // external or lz4: skip in the spike
            n += processChunk(readNbt(data), rx * 32 + (i & 31), rz * 32 + (i >> 5));
        } catch (e) {
            console.warn("chunk", rx, rz, i, e.message);
        }
    }
    return n;
}

// ---------- 2x2 merge ----------
const RUN = 6;
function avgLight(list) {
    if (!list.length) return 0xF0;
    let sk = 0, bl = 0;
    for (const l of list) { sk += l >> 4; bl += l & 15; }
    return (Math.round(sk / list.length) << 4) | Math.round(bl / list.length);
}
function mergeColumns(children, step, maxRuns) {
    // children: up to 4 flat run arrays (RUN numbers per run), top-down. A run covers [bottom, top].
    const present = children.filter(Boolean);
    if (!present.length) return null;
    // Majority: a y level is solid in the parent if at least half of the child columns that have data are solid there.
    const need = Math.max(1, Math.ceil(present.length / 2));
    const ev = [];
    for (const r of present) for (let i = 0; i < r.length; i += RUN) { ev.push([r[i] + 1, -1], [r[i + 1], 1]); }
    ev.sort((a, b) => b[0] - a[0] || a[1] - b[1]); // sweep top-down over block boundaries
    let cnt = 0, start = null;
    const iv = []; // [top, bottom] inclusive
    for (let k = 0; k < ev.length;) {
        const y = ev[k][0];
        while (k < ev.length && ev[k][0] === y) { cnt -= ev[k][1]; k++; }
        if (cnt >= need && start === null) start = y - 1;
        else if (cnt < need && start !== null) { iv.push([start, y]); start = null; }
    }
    // close gaps thinner than one parent column so coarse levels don't fill up with slivers
    const merged = [];
    for (const v of iv) {
        const m = merged[merged.length - 1];
        if (m && m[1] - v[0] - 1 < step) m[1] = v[1]; else merged.push([v[0], v[1]]);
    }
    // Translucent runs (alpha < 255: water, ice, glass) stay their own run on top of the floor below them, so the
    // viewer can draw them in a see-through pass at every level. Their color only averages translucent children.
    const out = [];
    const avgColor = list => {
        let r = 0, g = 0, b = 0, a = 0;
        for (const c of list) { r += c & 255; g += (c >>> 8) & 255; b += (c >>> 16) & 255; a += c >>> 24; }
        const n = list.length;
        return ((Math.round(a / n) << 24) | (Math.round(b / n) << 16) | (Math.round(g / n) << 8) | Math.round(r / n)) >>> 0;
    };
    const push = (top, bottom, rgba, la, lb, side) => {
        if (out.length / RUN >= maxRuns) { out[out.length - 5] = bottom; out[out.length - 2] = lb; return; }
        out.push(top, bottom, rgba, la, lb, side);
    };
    for (const [top, bottom] of merged) {
        // per child: its runs overlapping this one; translucent ones on top are the "water" part
        let n = 0;
        const lb = [];
        const wetColors = [], wetLa = [], wetLb = [], wetBottoms = [], floorColors = [], floorLa = [];
        const dryColors = [], dryLa = [], wetSides = [], floorSides = [], drySides = [];
        for (const col of present) {
            let first = -1, last = -1;
            for (let i = 0; i < col.length; i += RUN) {
                if (col[i + 1] <= top && col[i] >= bottom) { if (first < 0) first = i; last = i; }
            }
            if (first < 0) continue;
            n++;
            lb.push(col[last + 4]);
            let i = first;
            if (col[first + 2] >>> 24 < 255) {
                wetColors.push(col[first + 2]); wetLa.push(col[first + 3]); wetSides.push(col[first + 5]);
                while (i + RUN <= last && col[i + RUN + 2] >>> 24 < 255) i += RUN;
                wetBottoms.push(Math.max(col[i + 1], bottom)); wetLb.push(col[i + 4]);
                i += RUN;
                if (i <= last) { floorColors.push(col[i + 2]); floorLa.push(col[i + 3]); floorSides.push(col[i + 5]); }
            }
            // the topmost opaque run, else the top run
            let k = first;
            while (k < last && col[k + 2] >>> 24 < 255) k += RUN;
            dryColors.push(col[k + 2]); dryLa.push(col[k + 3]); drySides.push(col[k + 5]);
        }
        if (!n) continue;
        if (wetColors.length * 2 >= n) {
            const wb = Math.round(wetBottoms.reduce((x, y) => x + y, 0) / wetBottoms.length);
            if (floorColors.length && wb > bottom) {
                push(top, wb, avgColor(wetColors), avgLight(wetLa), avgLight(wetLb), avgColor(wetSides));
                push(wb - 1, bottom, avgColor(floorColors), avgLight(floorLa), avgLight(lb), avgColor(floorSides));
            } else {
                push(top, bottom, avgColor(wetColors), avgLight(wetLa), avgLight(lb), avgColor(wetSides));
            }
        } else {
            push(top, bottom, avgColor(dryColors), avgLight(dryLa), avgLight(lb), avgColor(drySides));
        }
    }
    return out.length ? out : null;
}

function buildLevel(prev, level) {
    const next = new Map();
    const step = 1 << level;
    const maxRuns = Math.max(3, MAX_RUNS_L0 - level);
    const parents = new Set();
    for (const s of prev.values()) parents.add(key(Math.floor(s.sx / 2), Math.floor(s.sz / 2)));
    for (const k of parents) {
        const [px, pz] = k.split(",").map(Number);
        const sec = { sx: px, sz: pz, cols: new Array(SECTION * SECTION).fill(null) };
        let any = false;
        for (let cz = 0; cz < SECTION; cz++) for (let cx = 0; cx < SECTION; cx++) {
            // parent column covers child columns (2cx, 2cz) .. +1 in a 128x128 child space
            const kids = [];
            for (let dz = 0; dz < 2; dz++) for (let dx = 0; dx < 2; dx++) {
                const gx = cx * 2 + dx, gz = cz * 2 + dz;
                const child = prev.get(key(px * 2 + (gx >> 6), pz * 2 + (gz >> 6)));
                kids.push(child ? child.cols[(gz & 63) * SECTION + (gx & 63)] : null);
            }
            const m = mergeColumns(kids, step, maxRuns);
            if (m) { sec.cols[cz * SECTION + cx] = m; any = true; }
        }
        if (any) next.set(k, sec);
    }
    return next;
}

// ---------- writing ----------
function encodeSection(map, sec, level) {
    const counts = new Uint8Array(BORDERED * BORDERED);
    const runs = [];
    for (let z = -1; z <= SECTION; z++) for (let x = -1; x <= SECTION; x++) {
        let col;
        if (x >= 0 && z >= 0 && x < SECTION && z < SECTION) col = sec.cols[z * SECTION + x];
        else {
            const nsx = sec.sx + Math.floor(x / SECTION), nsz = sec.sz + Math.floor(z / SECTION);
            const n = map.get(key(nsx, nsz));
            col = n ? n.cols[((z + SECTION) % SECTION) * SECTION + ((x + SECTION) % SECTION)] : null;
        }
        const cnt = col ? col.length / RUN : 0;
        counts[(z + 1) * BORDERED + (x + 1)] = cnt;
        if (col) runs.push(...col);
    }
    const n = runs.length / RUN;
    const buf = Buffer.alloc(16 + counts.length + n * 14);
    buf.write("LOD3", 0, "ascii");
    buf.writeUInt8(level, 4);
    buf.writeInt32LE(sec.sx, 8);
    buf.writeInt32LE(sec.sz, 12);
    buf.set(counts, 16);
    let p = 16 + counts.length;
    for (let i = 0; i < runs.length; i += RUN) {
        buf.writeInt16LE(runs[i], p); buf.writeInt16LE(runs[i + 1], p + 2); buf.writeUInt32LE(runs[i + 2], p + 4);
        buf.writeUInt8(runs[i + 3], p + 8); buf.writeUInt8(runs[i + 4], p + 9); buf.writeUInt32LE(runs[i + 5], p + 10); p += 14;
    }
    return { raw: buf.length, gz: zlib.gzipSync(buf, { level: 6 }), runs: n };
}

// ---------- main ----------
const t0 = Date.now();
let chunks = 0;
for (const f of fs.readdirSync(regionDir).sort()) chunks += readRegion(path.join(regionDir, f));
console.log(`level 0: ${chunks} chunks, ${level0.size} sections in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// Stress mode: repeat the level-0 sections in a TILE x TILE grid to fake a bigger world.
const TILE = +(process.env.TILE ?? 1);
if (TILE > 1) {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const s of level0.values()) { x0 = Math.min(x0, s.sx); z0 = Math.min(z0, s.sz); x1 = Math.max(x1, s.sx); z1 = Math.max(z1, s.sz); }
    const w = x1 - x0 + 1, h = z1 - z0 + 1;
    const orig = [...level0.values()];
    for (let tz = 0; tz < TILE; tz++) for (let tx = 0; tx < TILE; tx++) {
        if (!tx && !tz) continue;
        for (const s of orig) {
            const c = { sx: s.sx + tx * w, sz: s.sz + tz * h, cols: s.cols };
            level0.set(key(c.sx, c.sz), c);
        }
    }
    console.log(`stress: tiled ${TILE}x${TILE} -> ${level0.size} sections, ~${w * TILE * SECTION} x ${h * TILE * SECTION} blocks`);
}

const levels = [level0];
while (levels.length < 2 || levels[levels.length - 1].size < levels[levels.length - 2].size) {
    const t = Date.now();
    levels.push(buildLevel(levels[levels.length - 1], levels.length));
    console.log(`level ${levels.length - 1}: ${levels[levels.length - 1].size} sections in ${((Date.now() - t) / 1000).toFixed(1)}s`);
}

fs.mkdirSync(outDir, { recursive: true });
const index = { section: SECTION, levels: [] };
for (let L = 0; L < levels.length; L++) {
    const dir = path.join(outDir, String(L));
    fs.mkdirSync(dir, { recursive: true });
    let raw = 0, gz = 0, runs = 0, cols = 0;
    const list = [];
    for (const sec of levels[L].values()) {
        const e = encodeSection(levels[L], sec, L);
        fs.writeFileSync(path.join(dir, `${sec.sx}_${sec.sz}.bin.gz`), e.gz);
        raw += e.raw; gz += e.gz.length; runs += e.runs;
        cols += sec.cols.reduce((a, c) => a + (c ? 1 : 0), 0);
        list.push([sec.sx, sec.sz]);
    }
    index.levels.push({ level: L, sections: list, bytesGz: gz, bytesRaw: raw });
    console.log(`L${L}: ${list.length} sections, ${(gz / 1e6).toFixed(2)} MB gz (${(raw / 1e6).toFixed(1)} MB raw), ${(gz / list.length / 1024).toFixed(1)} KB/section, ${(runs / Math.max(1, cols)).toFixed(2)} runs/col (incl. borders)`);
}
fs.writeFileSync(path.join(outDir, "index.json"), JSON.stringify(index));
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
