// Random test cases for the Java LOD port, with expected results from the spike's own code.
// mergeColumns is lifted from extract.mjs as-is; the column loop is copied from processChunk with the chunk
// lookups replaced by a plain block list.
//
// Usage: node tools/fixtures.mjs <out.json>

import fs from "node:fs";

const src = fs.readFileSync(new URL("./extract.mjs", import.meta.url), "utf8");
const grab = name => {
    const start = src.indexOf(`function ${name}(`);
    let depth = 0, i = src.indexOf("{", start);
    for (; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}" && --depth === 0) break;
    }
    return src.slice(start, i + 1);
};
const { mergeColumns, colorDist } = new Function(
    "const RUN = 6;\n" + grab("avgLight") + grab("mergeColumns") + grab("colorDist") +
    "\nreturn { mergeColumns, colorDist };")();

const MAX_RUNS_L0 = 8, MAX_LAYERS = 3, COLOR_JOIN = 40;

// blocks: top-down [y, rgba, light, sealed, side rgba]; outside the list light is 0xF0 above and 0 below
function buildColumn(blocks) {
    const lightAt = y => {
        const b = blocks.find(b => b[0] === y);
        return b ? b[2] : y > blocks[0][0] ? 0xF0 : 0;
    };
    const runs = [];
    let cur = null, segs = 0, layers = 0;
    for (const [y, c, , isSealed, side] of blocks) {
        if (c === 0) {
            if (runs.length && isSealed) { runs[runs.length - 5] = y; continue; }
            cur = null; continue;
        }
        if (cur === null) {
            if (segs >= MAX_RUNS_L0) { runs[runs.length - 5] = y; continue; }
            runs.push(y, y, c, 0, 0, side); segs++; layers = 1; cur = c;
        } else if ((colorDist(cur, c) < COLOR_JOIN && (cur >>> 24) === (c >>> 24)) || layers >= MAX_LAYERS) {
            runs[runs.length - 5] = y;
        } else {
            runs.push(y, y, c, 0, 0, side); layers++; cur = c;
        }
    }
    if (!runs.length) return null;
    for (let k = 0; k < runs.length; k += 6) {
        runs[k + 3] = lightAt(runs[k] + 1);
        runs[k + 4] = lightAt(runs[k + 1] - 1);
    }
    return runs;
}

let seed = 12345;
const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000;
const ri = n => Math.floor(rand() * n);

const palette = [
    0xFF3C8C3C, 0xFF408F40, 0xFF808080, 0xFF8A8A8A, 0xFF2050C0, 0xB02050C0, 0xFF20A0E0, 0xFFE0E0E0, 0x80FFFFFF,
].map(c => c >>> 0);
const randomLight = () => (ri(16) << 4) | ri(16);

const columns = [];
for (let n = 0; n < 600; n++) {
    const top = 40 + ri(60), bottom = top - 10 - ri(80);
    const blocks = [];
    let c = 0, sealed = false;
    for (let y = top; y >= bottom; y--) {
        if (rand() < 0.2) { c = rand() < 0.35 ? 0 : palette[ri(palette.length)]; sealed = rand() < 0.4; }
        blocks.push([y, c, randomLight(), c === 0 && sealed, c === 0 ? 0 : (c & 0xFF000000 | ri(0x1000000)) >>> 0]);
    }
    columns.push({ blocks, runs: buildColumn(blocks) });
}

const merges = [];
const builtRuns = columns.map(c => c.runs);
for (let n = 0; n < 600; n++) {
    const children = [0, 1, 2, 3].map(() => rand() < 0.15 ? null : builtRuns[ri(builtRuns.length)]);
    const level = 1 + ri(7);
    const step = 1 << level, maxRuns = Math.max(3, MAX_RUNS_L0 - level);
    merges.push({ children, step, maxRuns, result: mergeColumns(children, step, maxRuns) });
}

fs.writeFileSync(process.argv[2], JSON.stringify({ columns, merges }));
console.log(`${columns.length} columns, ${merges.length} merges`);
