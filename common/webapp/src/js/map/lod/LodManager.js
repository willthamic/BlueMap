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
import {
	AlwaysStencilFunc,
	Box3,
	BufferAttribute,
	BufferGeometry,
	FrontSide,
	Frustum,
	MathUtils,
	Matrix4,
	Mesh,
	ReplaceStencilOp,
	Scene,
	ShaderMaterial,
	Sphere,
	Vector3,
	Vector4
} from "three";
import {pathFromCoords} from "../../util/Utils";
import {LOD_FRAGMENT_SHADER, LOD_VERTEX_SHADER, LOD_WATER_FRAGMENT_SHADER} from "./LodShader";

const WORKER_COUNT = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 2));
const MAX_INFLIGHT = WORKER_COUNT * 3;
const UPLOAD_BUDGET_MS = 4;
// the time budget only sees the CPU side: many sections in one frame still stall the GPU
const UPLOAD_BUDGET_BYTES = 3e6;
const CACHE_LIMIT = 2500;
const GPU_BUDGET = 300e6;
const FADE_MS = 200;
// Automatic detail (see adaptToFrameTime): below 25 fps is slow, above 45 fps is fast
const SLOW_FRAME_MS = 40;
const FAST_FRAME_MS = 22;
const SLOW_FOR_MS = 2000;
const RECOVER_MS = 1000;
// wait before trying more detail without knowing if it will be fast enough, longer each time it wasn't
const RETRY_MS = 2000;
const MAX_RETRY_MS = 120000;
// An area is refined when its error gets this much above the threshold and coarsened when it gets this much below, so
// small zooms back and forth don't switch levels each time. Evenly spread, to draw about as much as without it.
const REFINE_FACTOR = 1.15;
const COARSEN_FACTOR = 0.87;
// wider while the view moves fast, so a level that would only be right for a moment is skipped
const MOVING_REFINE_FACTOR = 1.6;
const MOVING_COARSEN_FACTOR = 0.7;
// sections this far (relative to their distance) outside of the view are already loaded and picked like visible ones
const VIEW_MARGIN = 0.2;
// Seen from far above, the terrain's height barely shows and a LOD cell (one color for 2^L blocks) is coarser than a
// lowres pixel, so lowres looks better there. LOD hides when a block below the camera is smaller than this in pixels
// and the camera looks down at least this steeply. The two limits give some hysteresis, so it doesn't flip back and
// forth. The whole view switches at once, since a border between the two is visible.
const LOWRES_BLOCK_PX = 0.45;
const LOD_BLOCK_PX = 0.55;
const LOWRES_STEEPNESS = 0.8;
// down to this size, sections are still loaded while hidden, so they are there after zooming in
const PRELOAD_BLOCK_PX = 0.25;

// All sections share their index (quads as the triangles 0,1,2 and 0,2,3), so only vertices go to the GPU for each.
const quadIndices = {short: null, long: null};

function quadIndex(quads) {
	// WebGL2 reserves the Uint16 index 65535
	const key = quads * 4 < 65536 ? "short" : "long";
	if (!quadIndices[key] || quadIndices[key].count < quads * 6) {
		const size = key === "short" ? 16383 : MathUtils.ceilPowerOfTwo(quads);
		const index = key === "short" ? new Uint16Array(size * 6) : new Uint32Array(size * 6);
		for (let i = 0, v = 0; i < index.length; i += 6, v += 4) {
			index[i] = v; index[i + 1] = v + 1; index[i + 2] = v + 2;
			index[i + 3] = v; index[i + 4] = v + 2; index[i + 5] = v + 3;
		}
		// sections already using a smaller one keep it
		quadIndices[key] = new BufferAttribute(index, 1);
	}
	return quadIndices[key];
}

function disposeGeometry(geometry) {
	// three.js would delete the shared index on the GPU too
	geometry.setIndex(null);
	geometry.dispose();
}

/**
 * Distant Horizons style terrain: 64x64 column sections in a quadtree of levels (level L has one column per 2^L
 * blocks), fetched and meshed in workers, picked per frame by projected size on screen.
 */
export class LodManager {

	/**
	 * @param dataUrl {string} the map's lod folder
	 * @param uniforms {object} the map viewer's shared uniforms
	 * @param clientDecompression {boolean}
	 * @param waterMaterial {ShaderMaterial | null} the hires material of the water texture, for its texture and animation
	 * @param waterAverage {number[] | null} that texture's average color
	 * @param onChange {function} called when new geometry is ready to be drawn
	 */
	constructor(dataUrl, uniforms, clientDecompression, waterMaterial = null, waterAverage = null, onChange = () => {}) {
		this.dataUrl = dataUrl;
		/** urls already checked with the server this session, shared with the tile loaders; see MapViewer.clearTileCache
		 * @type {Set<string> | undefined} */
		this.revalidatedUrls = undefined;
		this.clientDecompression = clientDecompression;
		this.onChange = onChange;

		// screen points (CSS pixels) per column before a finer level is used. Measured on an M1 at retina
		// resolution, 1.5 drew about 12M triangles in a mid-distance view (16 fps), 3 about half that.
		this.errorThreshold = 3;
		this.minErrorThreshold = 3;
		this.maxErrorThreshold = 12;
		this.frameTimes = [];
		this.slowMs = 0;
		this.lastDetailChange = 0;
		// more detail than what last ran well is being tried, starting from trialFrom, where frames took trialMs
		this.onTrial = false;
		this.trialFrom = 0;
		this.trialMs = 0;
		this.retryMs = RETRY_MS;

		this.scene = new Scene();
		this.scene.matrixWorldAutoUpdate = false;
		this.material = new ShaderMaterial({
			uniforms: uniforms,
			vertexShader: LOD_VERTEX_SHADER,
			fragmentShader: LOD_FRAGMENT_SHADER,
			side: FrontSide,
			depthWrite: true,
			depthTest: true,
			// marks drawn pixels, so lowres only fills in where there is no LOD (see MapViewer.render)
			stencilWrite: true,
			stencilRef: 1,
			stencilFunc: AlwaysStencilFunc,
			stencilZPass: ReplaceStencilOp,
		});
		this.fadeMaterial = this.createFadeMaterial(this.material);
		// walls mark the stencil with 2 instead: where LOD has no data, the walls around the hole reach deep down, and
		// lowres in front of them is still drawn (see MapViewer.renderLowresOverLod)
		this.wallMaterial = this.material.clone();
		this.wallMaterial.uniforms = this.material.uniforms;
		this.wallMaterial.stencilRef = 2;
		this.wallFadeMaterial = this.createFadeMaterial(this.wallMaterial);
		this.opaqueMaterials = [this.material, this.wallMaterial];
		this.opaqueFadeMaterials = [this.fadeMaterial, this.wallFadeMaterial];

		// translucent runs, drawn after hires
		this.waterScene = new Scene();
		this.waterScene.matrixWorldAutoUpdate = false;
		this.waterMaterial = new ShaderMaterial({
			uniforms: waterMaterial ? {
				...uniforms,
				textureImage: waterMaterial.uniforms.textureImage,
				animationFrameHeight: waterMaterial.uniforms.animationFrameHeight,
				animationFrameIndex: waterMaterial.uniforms.animationFrameIndex,
				textureAverage: {value: new Vector3(...(waterAverage ?? [1, 1, 1]).slice(0, 3))},
			} : uniforms,
			vertexShader: LOD_VERTEX_SHADER,
			fragmentShader: waterMaterial ? LOD_WATER_FRAGMENT_SHADER : LOD_FRAGMENT_SHADER,
			defines: {LIQUID_SURFACE: 1},
			side: FrontSide,
			transparent: true,
			depthWrite: false,
			depthTest: true,
		});
		this.waterFadeMaterial = this.createFadeMaterial(this.waterMaterial);

		this.sectionSize = 64;
		this.roots = [];
		this.exists = new Set();
		// key -> node of the quadtree, created as they are visited
		this.nodes = new Map();
		this.loaded = false;

		// key -> { state: "queued"|"loading"|"ready"|"empty", node, mesh, waterMesh, lastUsed, gpuBytes,
		//          quads: the quadrants picked for drawing (bit x + 2z), fade: how far each quadrant is faded in }
		this.sections = new Map();
		// sections with a visible or fading quadrant
		this.shown = new Set();
		this.lastUpdate = 0;
		// zoomed out so far that lowres looks better
		this.leftToLowres = false;
		this.queue = new Map();
		this.ready = [];
		this.inflight = 0;
		this.gpuBytes = 0;
		this.frame = 0;

		this.pending = new Map();
		this.nextId = 1;
		this.workers = [];
		for (let i = 0; i < WORKER_COUNT; i++) {
			const worker = new Worker(new URL("./lod.worker.js", import.meta.url));
			worker.onmessage = this.onWorkerMessage;
			this.workers.push(worker);
		}

		this.frustum = new Frustum();
		this.projScreen = new Matrix4();
		this.box = new Box3();
		this.tmp = new Vector3();
		this.cameraPos = new Vector3();
	}

	/**
	 * The same material, but drawing each quadrant of a section only as far as section.fade says.
	 */
	createFadeMaterial(material) {
		const fadeMaterial = material.clone();
		// clone() copies the uniforms, but they have to stay shared
		fadeMaterial.uniforms = {...material.uniforms, quadFade: {value: new Vector4()}};
		fadeMaterial.defines = {...material.defines, QUAD_FADE: 1};
		return fadeMaterial;
	}

	/**
	 * Trades detail for speed on slow devices: coarser when frames stay slow while the view moves, back towards
	 * full detail once they don't.
	 * @param ms {number} time since the previous frame, only for frames drawn back to back
	 * @param now {number} current time in milliseconds
	 */
	adaptToFrameTime(ms, now = performance.now()) {
		// a tab switch isn't lag
		this.frameTimes.push(Math.min(ms, 100));
		if (this.frameTimes.length < 30) return;
		const duration = this.frameTimes.reduce((sum, t) => sum + t, 0);
		// the median, so a few long frames in between don't count
		const median = this.frameTimes.sort((a, b) => a - b)[15];
		this.frameTimes = [];

		if (median > SLOW_FRAME_MS) {
			// short stalls pass on their own
			this.slowMs += duration;
			if (this.onTrial) this.endFailedTrial(now);
			else if (this.slowMs >= SLOW_FOR_MS) this.setErrorThreshold(this.errorThreshold * 1.25, now);
			return;
		}
		this.slowMs = 0;

		if (median < FAST_FRAME_MS) {
			this.onTrial = false;
			if (this.errorThreshold <= this.minErrorThreshold) this.retryMs = RETRY_MS;
			else if (now - this.lastDetailChange >= RECOVER_MS) this.setErrorThreshold(this.errorThreshold / 1.1, now);
			return;
		}

		// In between, the device may be busy, or held to 30 fps whatever is drawn. Only trying more detail can tell.
		if (this.onTrial && median > this.trialMs * 1.1) {
			this.endFailedTrial(now);
		} else if (now - this.lastDetailChange >= this.retryMs) {
			this.tryMoreDetail(1.1, median, now);
		}
	}

	/**
	 * Called instead of adaptToFrameTime while the view rests. Speed can't be measured then, but it also matters less,
	 * so detail lost to a stall comes back. If that turns out too slow in the next movement, it takes longer each time.
	 * @param now {number} current time in milliseconds
	 */
	recoverAtRest(now = performance.now()) {
		this.frameTimes = [];
		this.slowMs = 0;
		if (now - this.lastDetailChange < this.retryMs || this.busy) return;
		this.tryMoreDetail(1.25, Infinity, now);
	}

	tryMoreDetail(factor, frameMs, now) {
		if (this.errorThreshold <= this.minErrorThreshold) return;
		if (!this.onTrial) {
			this.trialMs = frameMs;
			this.trialFrom = this.errorThreshold;
		}
		this.onTrial = true;
		this.setErrorThreshold(this.errorThreshold / factor, now);
	}

	endFailedTrial(now) {
		this.retryMs = Math.min(this.retryMs * 3, MAX_RETRY_MS);
		this.onTrial = false;
		this.setErrorThreshold(this.trialFrom, now);
	}

	setErrorThreshold(value, now) {
		this.errorThreshold = MathUtils.clamp(value, this.minErrorThreshold, this.maxErrorThreshold);
		this.lastDetailChange = now;
	}

	/**
	 * @returns {Promise<void>}
	 */
	async load() {
		const res = await fetch(this.dataUrl + "/index.json", {cache: "no-cache"});
		if (!res.ok) throw new Error(`Failed to load the LOD index (${res.status})`);
		const index = await res.json();

		this.sectionSize = index.section;
		let maxLevel = -1;
		for (const level of index.levels) {
			if (level.sections.length) maxLevel = Math.max(maxLevel, level.level);
			for (const [x, z] of level.sections) this.exists.add(`${level.level}/${x}/${z}`);
		}
		if (maxLevel >= 0) {
			this.roots = index.levels.find(l => l.level === maxLevel).sections.map(([x, z]) => this.node(maxLevel, x, z));
		}
		this.loaded = true;
	}

	onWorkerMessage = event => {
		const job = this.pending.get(event.data.id);
		this.pending.delete(event.data.id);
		this.inflight--;

		const section = this.sections.get(job.key);
		if (!section) return;
		if (!event.data.ok) {
			// a failed fetch would otherwise leave a permanent hole
			section.failures = (section.failures ?? 0) + 1;
			console.warn(`LOD section ${job.key} failed (${section.failures}x):`, event.data.error);
			setTimeout(() => {
				if (section.state === "loading") section.state = "queued";
				this.onChange();
			}, Math.min(1000 * 2 ** (section.failures - 1), 30000));
			return;
		}
		section.failures = 0;
		this.revalidatedUrls?.add(job.href);
		this.ready.push({section, result: event.data});
		this.onChange();
	}

	/**
	 * Picks the sections to draw for this camera, loads missing ones and uploads finished ones.
	 * @param camera {PerspectiveCamera} already shifted by (-shiftX, -shiftZ), like the scene will be
	 * @param shiftX {number}
	 * @param shiftZ {number}
	 * @param screenHeight {number} canvas height in CSS pixels, so detail doesn't scale with the pixel ratio
	 * @param isCovered {function(number, number, number, number): boolean} whether hires hides this area (minX, minZ,
	 * maxX, maxZ) completely
	 * @param movingFast {boolean} see ControlsManager.isMovingFast()
	 */
	update(camera, shiftX, shiftZ, screenHeight, isCovered = () => false, movingFast = false) {
		if (!this.loaded) return;
		this.frame++;
		this.refineError = this.errorThreshold * (movingFast ? MOVING_REFINE_FACTOR : REFINE_FACTOR);
		this.coarsenError = this.errorThreshold * (movingFast ? MOVING_COARSEN_FACTOR : COARSEN_FACTOR);

		this.cameraPos.set(camera.position.x + shiftX, camera.position.y, camera.position.z + shiftZ);
		this.pxPerUnit = screenHeight / (2 * Math.tan(MathUtils.DEG2RAD * camera.fov / 2));
		this.shiftX = shiftX;
		this.shiftZ = shiftZ;
		camera.updateMatrixWorld();
		this.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
		this.frustum.setFromProjectionMatrix(this.projScreen);

		const blockPx = this.pxPerUnit / Math.max(1, this.cameraPos.y - 128);
		this.leftToLowres = camera.matrixWorld.elements[9] > LOWRES_STEEPNESS &&
			blockPx < (this.leftToLowres ? LOD_BLOCK_PX : LOWRES_BLOCK_PX);

		const picked = [];
		if (!this.leftToLowres || blockPx > PRELOAD_BLOCK_PX) {
			for (const root of this.roots) this.visit(root, picked);
		}
		if (this.leftToLowres) picked.length = 0;
		const drawn = this.showPicked(picked, isCovered);

		const t0 = performance.now();
		this.pump();
		const t1 = performance.now();
		this.upload();
		const t2 = performance.now();
		this.evict();
		// read by the benchmark (util/LodBench.js)
		this.timings = {pump: t1 - t0, upload: t2 - t1, evict: performance.now() - t2, drawn};

		for (const scene of [this.scene, this.waterScene]) {
			if (scene.position.x === -shiftX && scene.position.z === -shiftZ) continue;
			scene.position.set(-shiftX, 0, -shiftZ);
			scene.updateMatrixWorld(true);
		}
	}

	key(node) {
		return `${node.L}/${node.x}/${node.z}`;
	}

	/**
	 * @returns the quadtree node of this section
	 */
	node(L, x, z) {
		const key = this.key({L, x, z});
		let node = this.nodes.get(key);
		if (!node) {
			node = {L, x, z, key, children: null, refined: false};
			this.nodes.set(key, node);
		}
		return node;
	}

	/**
	 * @returns {(object | null)[]} the nodes of the four quadrants, null where the map has no data
	 */
	children(node) {
		if (!node.children) {
			node.children = [];
			for (let dz = 0; dz < 2; dz++) for (let dx = 0; dx < 2; dx++) {
				const L = node.L - 1, x = node.x * 2 + dx, z = node.z * 2 + dz;
				node.children.push(this.exists.has(this.key({L, x, z})) ? this.node(L, x, z) : null);
			}
		}
		return node.children;
	}

	/**
	 * Collects what to draw for this node into out, as {section, quads} with the quadrants of the section to draw.
	 * @returns {number} how much of the node that covers: 0 = nothing, 1 = a part, 2 = everything
	 */
	visit(node, out) {
		const size = this.sectionSize << node.L;
		const x0 = node.x * size, z0 = node.z * size;
		const c = this.cameraPos;
		const px = Math.max(x0, Math.min(c.x, x0 + size));
		const pz = Math.max(z0, Math.min(c.z, z0 + size));
		const py = Math.max(0, Math.min(c.y, 128));
		const dist = Math.max(1, this.tmp.set(px - c.x, py - c.y, pz - c.z).length());

		const margin = dist * VIEW_MARGIN;
		this.box.min.set(x0 - this.shiftX - margin, -64, z0 - this.shiftZ - margin);
		this.box.max.set(x0 + size - this.shiftX + margin, 320, z0 + size - this.shiftZ + margin);
		if (!this.frustum.intersectsBox(this.box)) {
			// off-screen: keep the coarse node around for when the camera turns, but don't refine
			this.request(node, node.L * 1e4 - dist).lastUsed = this.frame;
			return 2;
		}

		const error = (1 << node.L) * this.pxPerUnit / dist;
		node.refined = node.L > 0 && error > (node.refined ? this.coarsenError : this.refineError);

		// also requested and kept while finer sections are drawn, to stand in for the ones that aren't loaded yet
		const section = this.request(node, 1e6 + node.L * 1e4 - dist);
		section.lastUsed = this.frame;
		const drawable = section.state === "ready" || section.stale;

		if (!node.refined) {
			if (drawable) {
				out.push({section, quads: 15});
				return 2;
			}
			if (section.state === "empty") return 2;
		}

		// finer sections, also while this one is loading: after zooming out the ones from before still cover it
		if (node.L === 0) return 0;
		const children = this.children(node);
		if (!node.refined || children.some(child => child)) {
			let missing = 0, any = false;
			for (let q = 0; q < 4; q++) {
				if (!children[q]) continue;
				const mark = out.length;
				const covered = node.refined ? this.visit(children[q], out) : this.fallback(children[q], out);
				if (covered > 0) any = true;
				if (covered === 2) continue;
				missing |= 1 << q;
				if (drawable) out.length = mark;
			}
			if (!missing) return 2;
			if (!drawable) return section.state === "empty" ? 2 : any ? 1 : 0;
			out.push({section, quads: missing});
			return 2;
		}

		if (drawable) out.push({section, quads: 15});
		return drawable || section.state === "empty" ? 2 : 0;
	}

	/**
	 * Collects already loaded sections of node and its descendants, returns the same as visit().
	 */
	fallback(node, out) {
		const section = this.sections.get(node.key);
		if (section?.state === "ready" || section?.stale) {
			section.lastUsed = this.frame;
			out.push({section, quads: 15});
			return 2;
		}
		if (section?.state === "empty") return 2;
		if (node.L === 0) return 0;
		let all = true, any = false;
		for (const child of this.children(node)) {
			if (!child) continue;
			const covered = this.fallback(child, out);
			if (covered > 0) any = true;
			if (covered < 2) all = false;
		}
		return all ? 2 : any ? 1 : 0;
	}

	/**
	 * Shows the picked sections and hides the others, fading each quadrant that changes. The section fading out and
	 * the one fading in at the same place share out the pixels between them (see LodShader), so there are no gaps.
	 * @returns {number} the number of sections to draw
	 */
	showPicked(picked, isCovered) {
		const now = performance.now();
		// after a hang or a pause, still show the fade instead of jumping to its end
		const step = Math.min(now - this.lastUpdate, 50) / FADE_MS;
		this.lastUpdate = now;

		for (const section of this.shown) section.quads = 0;
		for (const {section, quads} of picked) {
			section.quads = quads;
			this.shown.add(section);
		}

		let drawn = 0, fading = false;
		for (const section of this.shown) {
			const fade = section.fade ??= new Vector4();
			let full = true, visible = false;
			for (let q = 0; q < 4; q++) {
				const wanted = section.quads >> q & 1;
				const value = fade.getComponent(q);
				let amount = Math.abs(value);
				// the sign says which half of the pixels goes first, it may only change at the ends of a fade
				let sign = value < 0 ? -1 : 1;
				if (amount === 0) sign = 1;
				if (amount === 1) sign = -1;
				if (amount !== wanted) {
					amount = wanted ? Math.min(1, amount + step) : Math.max(0, amount - step);
					if (amount !== wanted) fading = true;
				}
				if (amount > 0) visible = true;
				if (amount < 1) full = false;
				fade.setComponent(q, sign * amount);
			}
			if (visible) {
				section.lastUsed = this.frame;
				const {L, x, z} = section.node, size = this.sectionSize << L;
				const x0 = x * size, z0 = z * size;
				this.box.min.set(x0 - this.shiftX, -64, z0 - this.shiftZ);
				this.box.max.set(x0 + size - this.shiftX, 320, z0 + size - this.shiftZ);
				// don't process its triangles if it was only picked for the margin around the view, or if hires hides it
				if (!this.frustum.intersectsBox(this.box) || isCovered(x0, z0, x0 + size, z0 + size)) visible = false;
				else drawn++;
			} else {
				this.shown.delete(section);
			}
			if (section.mesh) {
				section.mesh.visible = visible;
				section.mesh.material = full ? this.opaqueMaterials : this.opaqueFadeMaterials;
			}
			if (section.waterMesh) {
				section.waterMesh.visible = visible;
				section.waterMesh.material = full ? this.waterMaterial : this.waterFadeMaterial;
			}
		}
		if (fading) this.onChange();
		return drawn;
	}

	request(node, priority) {
		const key = node.key;
		let section = this.sections.get(key);
		if (!section) {
			section = {state: "queued", node, lastUsed: 0};
			this.sections.set(key, section);
		}
		if (section.state === "queued") this.queue.set(key, Math.max(this.queue.get(key) ?? -Infinity, priority));
		return section;
	}

	pump() {
		if (this.inflight >= MAX_INFLIGHT || !this.queue.size) return;
		const order = [...this.queue.entries()].sort((a, b) => b[1] - a[1]);
		for (const [key] of order) {
			if (this.inflight >= MAX_INFLIGHT) break;
			this.queue.delete(key);
			const section = this.sections.get(key);
			if (!section || section.state !== "queued") continue;
			section.state = "loading";
			const id = this.nextId++;
			const href = this.sectionUrl(section.node);
			this.pending.set(id, {key, href});
			this.inflight++;
			const revalidate = this.revalidatedUrls ? !this.revalidatedUrls.has(href) : false;
			this.workers[id % this.workers.length].postMessage({id, url: href, revalidate});
		}
	}

	upload() {
		const t0 = performance.now();
		let bytes = 0;
		while (this.ready.length && bytes < UPLOAD_BUDGET_BYTES && performance.now() - t0 < UPLOAD_BUDGET_MS) {
			const {section, result} = this.ready.shift();
			if (this.sections.get(section.node.key) !== section) continue;
			if (!result.opaque && !result.water) {
				this.dropMeshes(section);
				section.state = "empty";
				this.requeueIfDirty(section);
				continue;
			}
			// a reloaded section takes over its old meshes' visibility, so it doesn't blink for a frame
			const wasVisible = !!(section.mesh?.visible || section.waterMesh?.visible);
			this.dropMeshes(section);
			if (result.opaque) section.mesh = this.createMesh(section, result.opaque, this.opaqueMaterials, this.scene);
			if (result.water) section.waterMesh = this.createMesh(section, result.water, this.waterMaterial, this.waterScene);
			if (section.mesh) section.mesh.visible = wasVisible;
			if (section.waterMesh) section.waterMesh.visible = wasVisible;
			section.state = "ready";
			this.gpuBytes += section.gpuBytes;
			bytes += section.gpuBytes;
			this.requeueIfDirty(section);
		}
	}

	createMesh(section, data, material, scene) {
		const geometry = new BufferGeometry();
		geometry.setAttribute("lodPosition", new BufferAttribute(data.pos, 4));
		geometry.setAttribute("lodColor", new BufferAttribute(data.col, 4, true));
		geometry.setIndex(quadIndex(data.quads));
		geometry.setDrawRange(0, data.quads * 6);
		if (data.sideStart !== undefined) {
			geometry.addGroup(0, data.sideStart * 6, 0);
			geometry.addGroup(data.sideStart * 6, (data.quads - data.sideStart) * 6, 1);
		} else {
			geometry.addGroup(0, data.quads * 6, 0);
		}
		const S = this.sectionSize;
		geometry.boundingBox = new Box3(new Vector3(0, data.minY, 0), new Vector3(S, data.maxY, S));
		geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new Sphere());

		const {L, x, z} = section.node;
		const scale = 1 << L;
		const mesh = new Mesh(geometry, material);
		mesh.position.set(x * S * scale, 0, z * S * scale);
		mesh.scale.set(scale, 1, scale);
		mesh.matrixAutoUpdate = false;
		mesh.updateMatrix();
		mesh.visible = false;
		mesh.onBeforeRender = (renderer, scene, camera, geometry, material) => {
			if (!material.uniforms.quadFade) return;
			material.uniforms.quadFade.value.copy(section.fade);
			material.uniformsNeedUpdate = true;
		};
		scene.add(mesh);
		mesh.updateMatrixWorld(true);

		section.gpuBytes += data.pos.byteLength + data.col.byteLength;
		return mesh;
	}

	evict() {
		if (this.sections.size <= CACHE_LIMIT && this.gpuBytes <= GPU_BUDGET) return;
		const old = [...this.sections.entries()]
			.filter(([, s]) => s.state === "ready" || s.state === "empty")
			.sort((a, b) => a[1].lastUsed - b[1].lastUsed);
		for (const [key, section] of old) {
			if (this.sections.size <= CACHE_LIMIT * 0.9 && this.gpuBytes <= GPU_BUDGET * 0.9) break;
			if (section.lastUsed >= this.frame - 2) break;
			this.removeSection(key, section);
		}
	}

	/**
	 * The server saved a new version of this section: fetch it again, past the browser cache. The old meshes stay
	 * drawn until the new ones are uploaded.
	 */
	reloadSection(L, x, z) {
		const key = this.key({L, x, z});
		if (!this.exists.has(key)) {
			this.exists.add(key);
			for (const node of this.nodes.values()) node.children = null;
		}
		this.revalidatedUrls?.delete(this.sectionUrl({L, x, z}));
		const section = this.sections.get(key);
		if (!section) return;
		if (section.state === "loading") {
			section.dirty = true;
		} else if (section.state !== "queued") {
			section.stale = !!(section.mesh || section.waterMesh);
			section.state = "queued";
			section.failures = 0;
		}
		this.onChange();
	}

	requeueIfDirty(section) {
		if (!section.dirty) return;
		section.dirty = false;
		section.stale = !!(section.mesh || section.waterMesh);
		section.state = "queued";
	}

	dropMeshes(section) {
		if (section.mesh) {
			this.scene.remove(section.mesh);
			disposeGeometry(section.mesh.geometry);
			section.mesh = null;
		}
		if (section.waterMesh) {
			this.waterScene.remove(section.waterMesh);
			disposeGeometry(section.waterMesh.geometry);
			section.waterMesh = null;
		}
		if (section.gpuBytes) this.gpuBytes -= section.gpuBytes;
		section.gpuBytes = 0;
		section.stale = false;
	}

	sectionUrl({L, x, z}) {
		return new URL(`${this.dataUrl}/${L}/${pathFromCoords(x, z)}.lod` + (this.clientDecompression ? ".gz" : ""),
			location.href).href;
	}

	removeSection(key, section) {
		if (section.mesh) {
			this.scene.remove(section.mesh);
			disposeGeometry(section.mesh.geometry);
		}
		if (section.waterMesh) {
			this.waterScene.remove(section.waterMesh);
			disposeGeometry(section.waterMesh.geometry);
		}
		if (section.gpuBytes) this.gpuBytes -= section.gpuBytes;
		this.shown.delete(section);
		this.sections.delete(key);
		this.queue.delete(key);
	}

	/**
	 * @returns {boolean} true while sections are still loading
	 */
	get busy() {
		return this.queue.size > 0 || this.inflight > 0 || this.ready.length > 0;
	}

	dispose() {
		for (const [key, section] of [...this.sections.entries()]) this.removeSection(key, section);
		for (const worker of this.workers) worker.terminate();
		this.workers = [];
		this.material.dispose();
		this.fadeMaterial.dispose();
		this.wallMaterial.dispose();
		this.wallFadeMaterial.dispose();
		this.waterMaterial.dispose();
		this.waterFadeMaterial.dispose();
	}

}
