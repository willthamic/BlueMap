import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {Worker as NodeWorker} from 'node:worker_threads';
import {BufferAttribute, BufferGeometry, Mesh, Vector3} from 'three';

// Vite accepts extensionless relative imports; apply the same resolution in Node.
registerHooks({resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) { if (specifier.startsWith('.')) return next(specifier + '.js', context); throw error; }
}});
globalThis.document = {createElement: () => ({getContext: () => ({})})};
globalThis.ProgressEvent = class {constructor(type, options) {Object.assign(this, options);}};
const source = new URL(process.env.PRBM_TEST_SOURCE || '../src/js/', import.meta.url);
const {PRBMLoader, decodePrwm} = await import(new URL('map/hires/PRBMLoader.js', source));
const {TileLoader} = await import(new URL('map/TileLoader.js', source));

// A small synthetic v2 quad; no world, server, or saved map is needed.
function fixture() {
    const bytes = [2, 4, 4, 0, 0, 0, 0, 0];
    const append = values => bytes.push(...values);
    const align = () => {while (bytes.length % 4) bytes.push(0);};
    const int = value => {const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, value, true); append(b);};
    const float = value => {const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, value, true); append(b);};
    function attribute(name, flags, array, width, grid = false) {
        append(new TextEncoder().encode(name)); bytes.push(0, flags); align();
        if (grid) {[-2, -64, 3].forEach(int); [1 / 1024, 1 / 512, 1 / 1024].forEach(float);}
        const data = new Uint8Array(array.buffer);
        for (let lane = 0; lane < width; lane++) {
            let previous = 0;
            for (let vertex = 0; vertex < 4; vertex++) {
                const value = data[vertex * width + lane];
                bytes.push((value - previous) & 255); previous = value;
            }
        }
    }
    attribute('position', 0x38, new Uint16Array([0,0,0,0, 1024,0,0,0, 1024,512,1024,0, 0,512,1024,0]), 8, true);
    attribute('normal', 0x23, new Int8Array([0,127,0, 0,127,0, 0,127,0, 0,127,0]), 3);
    attribute('uv', 0x18, new Uint16Array([0,0, 32768,0, 32768,32768, 0,32768]), 4);
    attribute('light', 0x07, new Uint8Array([0,255,128,1]), 1);
    align(); [1, 0, 6, -1].forEach(int);
    return new Uint8Array(bytes).buffer;
}
const tile = fixture();
const decoded = decodePrwm(tile);
assert.deepEqual([...decoded.attributes.light.values], [0,255,128,1]);
assert.deepEqual([...decoded.attributes.uv.values], [0,0,32768,0,32768,32768,0,32768]);
assert.deepEqual([...decoded.attributes.normal.values], [0,127,0,0,127,0,0,127,0,0,127,0]);
assert.deepEqual([...new PRBMLoader().parse(tile).index.array], [0,1,2,0,2,3]);
for (const count of [65532, 65536]) {
    const geometry = new PRBMLoader().createGeometry({...decoded, valuesNumber: count});
    assert.equal(geometry.index.array.constructor, count < 65536 ? Uint16Array : Uint32Array);
    assert.equal(geometry.index.array.at(-1), count - 1);
}
console.log('PASS byte lanes, packed values, quad indices and primitive-restart boundary');

const workers = [], transferred = [];
const fallback = process.argv.includes('--fallback');
globalThis.Worker = class {
    constructor(url) {
        if (fallback) throw new Error('intentional worker-start failure');
        this.worker = new NodeWorker(new URL('./prbm-worker.mjs', import.meta.url), {workerData: url.href});
        workers.push(this.worker);
        this.worker.on('message', data => this.onmessage?.({data}));
        this.worker.on('error', error => this.onerror?.(error));
    }
    postMessage(message, transfer) {transferred.push(message.buffer); this.worker.postMessage(message, transfer);}
    terminate() {return this.worker.terminate();}
};
globalThis.fetch = async () => new Response(tile.slice(0));
const materials = new Array(8).fill(null);
const settings = {tileSize: {x:32,z:32}, scale: {x:1,z:1}, translate: {x:2,z:2}};
try {
    let release;
    const gate = new Promise(resolve => release = resolve);
    const a = new TileLoader('http://fixture/', materials, settings).load(0, 0);
    const b = new TileLoader('http://fixture/', materials, settings, () => gate).load(0, 0);
    const first = await a;
    release();
    const second = await b;
    assert(first instanceof Mesh && second instanceof Mesh);
    assert.equal(first.geometry.attributes.position.array, second.geometry.attributes.position.array);
    assert.equal(transferred.length, fallback ? 0 : 1);
    if (!fallback) assert.equal(transferred[0].byteLength, 0);
    for (const mesh of [first, second]) {
        assert.deepEqual(mesh.geometry.groups, [{materialIndex:5, start:0, count:6}]);
        const p = mesh.geometry.attributes.position, world = new Float32Array(p.count * 3);
        const point = new Vector3(), sphere = mesh.geometry.boundingSphere.clone().applyMatrix4(mesh.matrixWorld);
        for (let i = 0; i < p.count; i++) {
            point.fromBufferAttribute(p, i).applyMatrix4(mesh.matrixWorld).toArray(world, i * 3);
            assert(point.distanceTo(sphere.center) <= sphere.radius * (1 + 1e-6));
        }
        const reference = new BufferGeometry().setAttribute('position', new BufferAttribute(world, 3));
        reference.computeBoundingSphere();
        assert(Math.abs(sphere.radius / reference.boundingSphere.radius - 1) < 1e-6);
    }
    console.log(`PASS shared decode, isolated material groups, tight bounding sphere (${fallback ? 'fallback' : 'worker transfer'})`);
} finally {
    await Promise.all(workers.map(worker => worker.terminate()));
}