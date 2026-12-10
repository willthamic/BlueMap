import * as THREE from "three";
import { MapControls } from "three/addons/controls/MapControls.js";

const params = new URLSearchParams(location.search);
const DATA = params.get("data") ?? "../out/world";
// layout=bluemap reads a BlueMap map's lod folder (maps/<id>/lod), which uses BlueMap's split-digit tile paths
const BLUEMAP_LAYOUT = params.get("layout") === "bluemap";
const splitDigits = n => (n < 0 ? "-" : "") + [...String(Math.abs(n))].join("/");
const sectionUrl = (L, sx, sz) => BLUEMAP_LAYOUT ?
    `${DATA}/${L}/x${splitDigits(sx)}/z${splitDigits(sz)}.lod.gz` :
    `${DATA}/${L}/${sx}_${sz}.bin.gz`;
const WORKERS = +(params.get("workers") ?? Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 2)));
const MAX_INFLIGHT = WORKERS * 3;
const UPLOAD_BUDGET_MS = 4;
const CACHE_LIMIT = +(params.get("cache") ?? 2500);

// ---------- setup ----------
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance" });
renderer.setPixelRatio(Math.min(2, devicePixelRatio));
renderer.setSize(innerWidth, innerHeight);
renderer.info.autoReset = true;
// Colors are already sRGB bytes; BlueMap's shaders write them straight out too. Without this three.js
// treats them as linear and gamma-encodes them again, which washes everything out.
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9cc3f0);
scene.fog = new THREE.Fog(0x9cc3f0, 4000, 14000);
const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 2, 30000);
const controls = new MapControls(camera, renderer.domElement);
controls.screenSpacePanning = false;
controls.maxPolarAngle = Math.PI * 0.49;
addEventListener("resize", () => {
    camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
});

const material = new THREE.MeshBasicMaterial({ vertexColors: true, fog: true });

// ---------- index ----------
const index = await (await fetch(DATA + "/index.json")).json();
const S = index.section;
const exists = new Set();
let maxLevel = 0;
let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
for (const lv of index.levels) {
    maxLevel = Math.max(maxLevel, lv.level);
    for (const [sx, sz] of lv.sections) {
        exists.add(`${lv.level}/${sx}/${sz}`);
        if (lv.level === 0) {
            minX = Math.min(minX, sx * S); minZ = Math.min(minZ, sz * S);
            maxX = Math.max(maxX, (sx + 1) * S); maxZ = Math.max(maxZ, (sz + 1) * S);
        }
    }
}
const roots = index.levels[maxLevel].sections.map(([sx, sz]) => ({ L: maxLevel, sx, sz }));
const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
camera.position.set(cx, 900, cz + 900);
controls.target.set(cx, 64, cz);
controls.update();

// ---------- section cache ----------
// key -> { state: 'queued'|'loading'|'ready'|'empty', mesh, lastUsed, bytes }
const sections = new Map();
const queue = new Map(); // key -> priority
const ready = []; // worker results waiting for GPU upload
let inflight = 0;
const stats = { bytes: 0, meshMs: [], fetched: 0, uploaded: 0, gpuBytes: 0, quads: 0, evicted: 0, uploadMsMax: 0, errors: 0 };

const workers = [];
const pending = new Map();
let nextId = 1;
for (let i = 0; i < WORKERS; i++) {
    const w = new Worker(new URL("./mesher.worker.js", import.meta.url));
    w.onmessage = (e) => {
        const job = pending.get(e.data.id);
        pending.delete(e.data.id);
        inflight--;
        if (!e.data.ok) { stats.errors++; console.warn(e.data.error); sections.get(job.key).state = "empty"; return; }
        ready.push({ job, res: e.data });
    };
    workers.push(w);
}

function request(node, priority) {
    const key = `${node.L}/${node.sx}/${node.sz}`;
    let s = sections.get(key);
    if (!s) { s = { state: "queued", node, lastUsed: 0 }; sections.set(key, s); }
    if (s.state === "queued") queue.set(key, Math.max(queue.get(key) ?? -Infinity, priority));
    return s;
}

function pump() {
    if (inflight >= MAX_INFLIGHT || !queue.size) return;
    const order = [...queue.entries()].sort((a, b) => b[1] - a[1]);
    for (const [key] of order) {
        if (inflight >= MAX_INFLIGHT) break;
        queue.delete(key);
        const s = sections.get(key);
        if (!s || s.state !== "queued") continue;
        s.state = "loading";
        const id = nextId++;
        pending.set(id, { key });
        inflight++;
        const { L, sx, sz } = s.node;
        workers[id % WORKERS].postMessage({ id, url: new URL(sectionUrl(L, sx, sz), location.href).href });
    }
}

function upload() {
    const t0 = performance.now();
    while (ready.length && performance.now() - t0 < UPLOAD_BUDGET_MS) {
        const { job, res } = ready.shift();
        const s = sections.get(job.key);
        if (!s) continue;
        stats.bytes += res.stats.bytes; stats.fetched++;
        stats.meshMs.push(res.stats.meshMs);
        if (!res.quads) { s.state = "empty"; continue; }
        const g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(res.pos, 3));
        g.setAttribute("color", new THREE.BufferAttribute(res.col, 4, true));
        g.setIndex(new THREE.BufferAttribute(res.idx, 1));
        const { L, sx, sz } = s.node;
        const scale = 1 << L;
        g.boundingBox = new THREE.Box3(new THREE.Vector3(0, res.minY, 0), new THREE.Vector3(S, res.maxY, S));
        g.boundingSphere = g.boundingBox.getBoundingSphere(new THREE.Sphere());
        const m = new THREE.Mesh(g, material);
        m.position.set(sx * S * scale, 0, sz * S * scale);
        m.scale.set(scale, 1, scale);
        m.matrixAutoUpdate = false; m.updateMatrix();
        m.visible = false;
        scene.add(m);
        s.mesh = m; s.state = "ready"; s.minY = res.minY; s.maxY = res.maxY;
        s.gpuBytes = res.pos.byteLength + res.col.byteLength + res.idx.byteLength;
        stats.gpuBytes += s.gpuBytes; stats.quads += res.quads; stats.uploaded++;
    }
    const dt = performance.now() - t0;
    stats.uploadMsMax = Math.max(stats.uploadMsMax, dt);
}

const GPU_BUDGET = +(params.get("gpuMb") ?? 300) * 1e6;
function evict(frame) {
    if (sections.size <= CACHE_LIMIT && stats.gpuBytes <= GPU_BUDGET) return;
    const old = [...sections.entries()].filter(([, s]) => s.state === "ready" || s.state === "empty")
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [key, s] of old) {
        if ((sections.size <= CACHE_LIMIT * 0.9 && stats.gpuBytes <= GPU_BUDGET * 0.9) || s.lastUsed >= frame - 2) break;
        if (s.mesh) { scene.remove(s.mesh); s.mesh.geometry.dispose(); stats.gpuBytes -= s.gpuBytes; }
        sections.delete(key); stats.evicted++;
    }
}

// ---------- selection ----------
let threshold = +(params.get("err") ?? 1.5); // px per column
const tmp = new THREE.Vector3();
let pxPerUnit = 1;
function nodeError(n) {
    const size = S << n.L;
    const x0 = n.sx * size, z0 = n.sz * size;
    const px = Math.max(x0, Math.min(camera.position.x, x0 + size));
    const pz = Math.max(z0, Math.min(camera.position.z, z0 + size));
    const py = Math.max(0, Math.min(camera.position.y, 128));
    const d = Math.max(1, tmp.set(px - camera.position.x, py - camera.position.y, pz - camera.position.z).length());
    return { err: (1 << n.L) * pxPerUnit / d, dist: d };
}

const frustum = new THREE.Frustum();
const projScreen = new THREE.Matrix4();
const box = new THREE.Box3();
function inFrustum(n) {
    const size = S << n.L;
    box.min.set(n.sx * size, -64, n.sz * size);
    box.max.set(n.sx * size + size, 320, n.sz * size + size);
    return frustum.intersectsBox(box);
}

const drawn = [];
const levelCounts = new Array(maxLevel + 1).fill(0);
function visit(n, out, frame) {
    const { err, dist } = nodeError(n);
    const key = `${n.L}/${n.sx}/${n.sz}`;
    const visible = inFrustum(n);
    if (!visible) {
        // off-screen: only prefetch this coarse node, don't refine
        const s = request(n, n.L * 1e4 - dist);
        s.lastUsed = frame;
        return true;
    }
    const kids = [];
    if (n.L > 0 && err > threshold) {
        for (let dz = 0; dz < 2; dz++) for (let dx = 0; dx < 2; dx++) {
            const c = { L: n.L - 1, sx: n.sx * 2 + dx, sz: n.sz * 2 + dz };
            if (exists.has(`${c.L}/${c.sx}/${c.sz}`)) kids.push(c);
        }
    }
    if (kids.length) {
        const sub = [];
        let all = true;
        for (const c of kids) all = visit(c, sub, frame) && all;
        if (all) { out.push(...sub); return true; }
    }
    const s = request(n, 1e6 + n.L * 1e4 - dist);
    s.lastUsed = frame;
    if (s.state === "ready") { out.push(s); return true; }
    return s.state === "empty";
}

// ---------- HUD ----------
const hud = document.getElementById("hud");
const errInput = document.getElementById("err");
errInput.value = threshold;
errInput.oninput = () => { threshold = +errInput.value; document.getElementById("errv").textContent = threshold; };
document.getElementById("errv").textContent = threshold;

let frames = 0, lastHud = performance.now(), fps = 0, frameTimes = [], longFrames = 0, lastFrameT = performance.now();
let frame = 0;
function loop() {
    tick(performance.now());
    if (!driving) requestAnimationFrame(loop);
}

let driving = false;
function tick(now) {
    const ft = now - lastFrameT; lastFrameT = now;
    frameTimes.push(ft); if (ft > 50) longFrames++;
    frame++;
    if (bench) bench.step(now);
    controls.update();
    camera.updateMatrixWorld();
    pxPerUnit = renderer.domElement.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(projScreen);

    for (const s of drawn) s.mesh.visible = false;
    drawn.length = 0;
    for (const r of roots) visit(r, drawn, frame);
    levelCounts.fill(0);
    for (const s of drawn) { s.mesh.visible = true; levelCounts[s.node.L]++; }

    pump();
    upload();
    evict(frame);
    renderer.render(scene, camera);
    frames++;

    if (now - lastHud > 500) {
        fps = frames * 1000 / (now - lastHud); frames = 0; lastHud = now;
        const sorted = [...frameTimes].sort((a, b) => a - b);
        const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
        frameTimes = [];
        const mm = stats.meshMs, avgMesh = mm.length ? mm.reduce((a, b) => a + b, 0) / mm.length : 0;
        hud.textContent =
            `fps ${fps.toFixed(0)}  p95 frame ${p95.toFixed(1)} ms  long frames ${longFrames}\n` +
            `draw calls ${renderer.info.render.calls}  triangles ${(renderer.info.render.triangles / 1e6).toFixed(2)} M\n` +
            `drawn by level ${levelCounts.map((c, i) => `L${i}:${c}`).filter(s => !s.endsWith(":0")).join(" ")}\n` +
            `cached ${sections.size}  queue ${queue.size}  in flight ${inflight}  to upload ${ready.length}\n` +
            `downloaded ${(stats.bytes / 1e6).toFixed(1)} MB (${stats.fetched} sections)  GPU ~${(stats.gpuBytes / 1e6).toFixed(0)} MB\n` +
            `mesh avg ${avgMesh.toFixed(1)} ms (worker)  upload max ${stats.uploadMsMax.toFixed(1)} ms/frame  evicted ${stats.evicted}\n` +
            `camera ${camera.position.x.toFixed(0)} ${camera.position.y.toFixed(0)} ${camera.position.z.toFixed(0)}  workers ${WORKERS}` +
            (bench?.result ? `\n\nbench: ${JSON.stringify(bench.result)}` : "");
        window.lodStats = { fps, p95, longFrames, calls: renderer.info.render.calls, triangles: renderer.info.render.triangles, levelCounts: [...levelCounts], cached: sections.size, queue: queue.size, mb: stats.bytes / 1e6, gpuMb: stats.gpuBytes / 1e6, avgMesh, uploadMsMax: stats.uploadMsMax };
    }
}

// ---------- benchmark: fly a fixed path, record frame times ----------
let bench = null;
function startBench(seconds = 30) {
    const r = Math.max(maxX - minX, maxZ - minZ) * 0.35;
    const t0 = performance.now();
    const times = [];
    let last = t0, stalls = 0;
    longFrames = 0; stats.uploadMsMax = 0;
    controls.enabled = false;
    bench = {
        step(now) {
            const t = (now - t0) / 1000;
            if (t > seconds) {
                times.sort((a, b) => a - b);
                const avg = times.reduce((a, b) => a + b, 0) / times.length;
                bench.result = {
                    seconds, frames: times.length, avgFps: +(1000 / avg).toFixed(1),
                    p50ms: +times[Math.floor(times.length * 0.5)].toFixed(1),
                    p95ms: +times[Math.floor(times.length * 0.95)].toFixed(1),
                    p99ms: +times[Math.floor(times.length * 0.99)].toFixed(1),
                    maxMs: +times[times.length - 1].toFixed(1), stalls50ms: stalls,
                    peakTrianglesM: +(bench.peakTri / 1e6).toFixed(2), peakCalls: bench.peakCalls,
                    mbDownloaded: +(stats.bytes / 1e6).toFixed(1), gpuMb: +(stats.gpuBytes / 1e6).toFixed(0),
                    uploadMsMax: +stats.uploadMsMax.toFixed(1), errThreshold: threshold,
                };
                window.benchResult = bench.result;
                console.log("bench", bench.result);
                bench.step = () => {};
                controls.enabled = true;
                return;
            }
            const dt = now - last; last = now;
            if (t > 0.1) { times.push(dt); if (dt > 50) stalls++; }
            bench.peakTri = Math.max(bench.peakTri, renderer.info.render.triangles);
            bench.peakCalls = Math.max(bench.peakCalls, renderer.info.render.calls);
            // orbit the world center, dipping low then climbing high
            const a = t / seconds * Math.PI * 2;
            const h = 150 + 1200 * (0.5 - 0.5 * Math.cos(a * 2));
            camera.position.set(cx + Math.cos(a) * r, h, cz + Math.sin(a) * r);
            controls.target.set(cx + Math.cos(a + 0.6) * r * 0.5, 64, cz + Math.sin(a + 0.6) * r * 0.5);
        },
        peakTri: 0, peakCalls: 0, result: null,
    };
}
document.getElementById("bench").onclick = () => startBench(+(params.get("benchSeconds") ?? 30));
window.startBench = startBench;

// ---------- driven benchmark ----------
// Renders frames back to back without requestAnimationFrame (works in hidden tabs) and forces
// the GPU to finish each frame, so the per-frame time is real CPU + GPU cost without vsync.
const gl = renderer.getContext();
const px1 = new Uint8Array(4);
const yieldNow = () => new Promise(r => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });
window.lod = { camera, controls, tick: () => tick(performance.now()) };
window.drive = async function ({ seconds = 30, fpsSim = 60, settleMs = 15000, path = "orbit" } = {}) {
    driving = true;
    controls.enabled = false;
    const frames = seconds * fpsSim;
    const r = Math.max(maxX - minX, maxZ - minZ) * 0.35;
    const cam = (t) => {
        const a = t / seconds * Math.PI * 2;
        const h = 150 + 1200 * (0.5 - 0.5 * Math.cos(a * 2));
        camera.position.set(cx + Math.cos(a) * r, h, cz + Math.sin(a) * r);
        controls.target.set(cx + Math.cos(a + 0.6) * r * 0.5, 64, cz + Math.sin(a + 0.6) * r * 0.5);
    };
    // warm up at the start pose until loading settles
    cam(0);
    const w0 = performance.now();
    while (performance.now() - w0 < settleMs && (queue.size || inflight || ready.length)) { tick(performance.now()); await yieldNow(); }
    const times = [], cpu = [];
    let peakTri = 0, peakCalls = 0, peakGpu = 0, stalls = 0, missing = 0;
    stats.uploadMsMax = 0;
    const t0 = performance.now();
    for (let f = 0; f < frames; f++) {
        cam(f / fpsSim);
        const a = performance.now();
        tick(a);
        const b = performance.now();
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px1); // sync with GPU
        const c = performance.now();
        times.push(c - a); cpu.push(b - a);
        if (c - a > 50) stalls++;
        peakTri = Math.max(peakTri, renderer.info.render.triangles);
        peakCalls = Math.max(peakCalls, renderer.info.render.calls);
        peakGpu = Math.max(peakGpu, stats.gpuBytes);
        missing += queue.size + inflight > 0 ? 1 : 0;
        await yieldNow(); // let worker results arrive (camera moves at simulated 60 fps regardless)
    }
    const sorted = [...times].sort((x, y) => x - y), cs = [...cpu].sort((x, y) => x - y);
    const q = (arr, p) => +arr[Math.min(arr.length - 1, Math.floor(arr.length * p))].toFixed(1);
    driving = false; controls.enabled = true; requestAnimationFrame(loop);
    const res = {
        frames, wallSeconds: +((performance.now() - t0) / 1000).toFixed(1),
        frameMs: { p50: q(sorted, 0.5), p95: q(sorted, 0.95), p99: q(sorted, 0.99), max: q(sorted, 1) },
        cpuMs: { p50: q(cs, 0.5), p95: q(cs, 0.95), max: q(cs, 1) },
        stalls50ms: stalls, framesWithLoadsPending: missing,
        peakTrianglesM: +(peakTri / 1e6).toFixed(2), peakDrawCalls: peakCalls, peakGpuMb: +(peakGpu / 1e6).toFixed(0),
        mbDownloaded: +(stats.bytes / 1e6).toFixed(1), sectionsFetched: stats.fetched,
        meshMsAvg: +(stats.meshMs.reduce((x, y) => x + y, 0) / stats.meshMs.length).toFixed(1),
        uploadMsMax: +stats.uploadMsMax.toFixed(1), errThreshold: threshold, canvas: [renderer.domElement.width, renderer.domElement.height],
    };
    window.driveResult = res;
    return res;
};

loop();
