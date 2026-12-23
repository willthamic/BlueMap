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
	Box3,
	BufferAttribute,
	BufferGeometry,
	DataTexture,
	FrontSide,
	Frustum,
	MathUtils,
	Matrix4,
	Mesh,
	NearestFilter,
	Scene,
	ShaderMaterial,
	Sphere,
	Vector2,
	Vector3
} from "three";
import {pathFromCoords} from "../../util/Utils";
import {LOD_FRAGMENT_SHADER, LOD_VERTEX_SHADER, LOD_WATER_FRAGMENT_SHADER} from "./LodShader";

const WORKER_COUNT = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 2));
const MAX_INFLIGHT = WORKER_COUNT * 3;
const UPLOAD_BUDGET_MS = 4;
const CACHE_LIMIT = 2500;
const GPU_BUDGET = 300e6;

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
		this.frameTimeAvg = 0;
		this.frameSamples = 0;

		this.scene = new Scene();
		this.scene.autoUpdate = false;
		this.material = new ShaderMaterial({
			uniforms: uniforms,
			vertexShader: LOD_VERTEX_SHADER,
			fragmentShader: LOD_FRAGMENT_SHADER,
			side: FrontSide,
			depthWrite: true,
			depthTest: true,
		});

		// translucent runs, drawn after hires
		this.waterScene = new Scene();
		this.waterScene.autoUpdate = false;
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

		this.sectionSize = 64;
		this.roots = [];
		this.exists = new Set();
		this.loaded = false;

		// key -> { state: "queued"|"loading"|"ready"|"empty", node, mesh, waterMesh, lastUsed, gpuBytes }
		this.sections = new Map();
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
	 * @returns {Promise<void>}
	 */
	/**
	 * Trades detail for speed on slow devices: coarser when frames stay slow while the view moves, back towards
	 * full detail once there is clear headroom. The gap between the two limits keeps detail from flipping back
	 * and forth, and decisions are made only every 30 frames so newly loaded sections can settle in first.
	 * @param ms {number} time since the previous frame, only for frames drawn back to back
	 */
	adaptToFrameTime(ms) {
		// a single long hitch (tab switch, GC) shouldn't count as much as steady lag
		ms = Math.min(ms, 100);
		this.frameTimeAvg = this.frameSamples === 0 ? ms : this.frameTimeAvg * 0.9 + ms * 0.1;
		if (++this.frameSamples < 30) return;
		this.frameSamples = 0;

		// below 25 fps
		if (this.frameTimeAvg > 40 && this.errorThreshold < this.maxErrorThreshold) {
			this.errorThreshold = Math.min(this.maxErrorThreshold, this.errorThreshold * 1.25);
		// above 45 fps
		} else if (this.frameTimeAvg < 22 && this.errorThreshold > this.minErrorThreshold) {
			this.errorThreshold = Math.max(this.minErrorThreshold, this.errorThreshold / 1.1);
		}
	}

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
			this.roots = index.levels.find(l => l.level === maxLevel).sections.map(([x, z]) => ({L: maxLevel, x, z}));
		}
		this.coverage = this.createCoverage(index.levels.find(l => l.level === 0)?.sections ?? []);
		this.loaded = true;
	}

	/**
	 * One texel per level 0 section, set where LOD data exists, so lowres can fill in only the rest
	 * @param sections {number[][]}
	 */
	createCoverage(sections) {
		if (!sections.length) return null;
		let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
		for (const [x, z] of sections) {
			minX = Math.min(minX, x); maxX = Math.max(maxX, x);
			minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
		}
		const width = maxX - minX + 1, height = maxZ - minZ + 1;
		const data = new Uint8Array(width * height * 4);
		for (const [x, z] of sections) data[((z - minZ) * width + (x - minX)) * 4] = 255;
		const map = new DataTexture(data, width, height);
		map.magFilter = NearestFilter;
		map.minFilter = NearestFilter;
		map.flipY = false;
		map.needsUpdate = true;
		return {
			map,
			origin: new Vector2(minX * this.sectionSize, minZ * this.sectionSize),
			size: new Vector2(width * this.sectionSize, height * this.sectionSize),
		};
	}

	onWorkerMessage = event => {
		const job = this.pending.get(event.data.id);
		this.pending.delete(event.data.id);
		this.inflight--;

		const section = this.sections.get(job.key);
		if (!section) return;
		if (!event.data.ok) {
			// a failed fetch would otherwise leave a permanent hole, so try a few more times
			section.failures = (section.failures ?? 0) + 1;
			console.warn(`LOD section ${job.key} failed (${section.failures}x):`, event.data.error);
			if (section.failures >= 3) {
				section.state = "empty";
			} else {
				setTimeout(() => {
					if (section.state === "loading") section.state = "queued";
					this.onChange();
				}, 1000 * section.failures);
			}
			return;
		}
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
	 */
	update(camera, shiftX, shiftZ, screenHeight) {
		if (!this.loaded) return;
		this.frame++;

		this.cameraPos.set(camera.position.x + shiftX, camera.position.y, camera.position.z + shiftZ);
		this.pxPerUnit = screenHeight / (2 * Math.tan(MathUtils.DEG2RAD * camera.fov / 2));
		this.shiftX = shiftX;
		this.shiftZ = shiftZ;
		camera.updateMatrixWorld();
		this.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
		this.frustum.setFromProjectionMatrix(this.projScreen);

		const drawn = [];
		for (const root of this.roots) this.visit(root, drawn);
		for (const section of this.sections.values()) {
			if (section.mesh) section.mesh.visible = false;
			if (section.waterMesh) section.waterMesh.visible = false;
		}
		for (const section of drawn) {
			if (section.mesh) section.mesh.visible = true;
			if (section.waterMesh) section.waterMesh.visible = true;
		}

		const t0 = performance.now();
		this.pump();
		const t1 = performance.now();
		this.upload();
		const t2 = performance.now();
		this.evict();
		// read by the benchmark (util/LodBench.js)
		this.timings = {pump: t1 - t0, upload: t2 - t1, evict: performance.now() - t2, drawn: drawn.length};

		for (const scene of [this.scene, this.waterScene]) {
			scene.position.set(-shiftX, 0, -shiftZ);
			scene.updateMatrixWorld(true);
		}
	}

	key(node) {
		return `${node.L}/${node.x}/${node.z}`;
	}

	/**
	 * Collects what to draw for this node into out. Returns false if the node has nothing to show yet,
	 * so the parent draws itself instead of leaving a hole.
	 */
	visit(node, out) {
		const size = this.sectionSize << node.L;
		const x0 = node.x * size, z0 = node.z * size;

		this.box.min.set(x0 - this.shiftX, -64, z0 - this.shiftZ);
		this.box.max.set(x0 + size - this.shiftX, 320, z0 + size - this.shiftZ);
		const c = this.cameraPos;
		const px = Math.max(x0, Math.min(c.x, x0 + size));
		const pz = Math.max(z0, Math.min(c.z, z0 + size));
		const py = Math.max(0, Math.min(c.y, 128));
		const dist = Math.max(1, this.tmp.set(px - c.x, py - c.y, pz - c.z).length());

		if (!this.frustum.intersectsBox(this.box)) {
			// off-screen: keep the coarse node around for when the camera turns, but don't refine
			this.request(node, node.L * 1e4 - dist).lastUsed = this.frame;
			return true;
		}

		const error = (1 << node.L) * this.pxPerUnit / dist;
		if (node.L > 0 && error > this.errorThreshold) {
			const sub = [];
			let all = true, any = false;
			for (let dz = 0; dz < 2; dz++) for (let dx = 0; dx < 2; dx++) {
				const child = {L: node.L - 1, x: node.x * 2 + dx, z: node.z * 2 + dz};
				if (!this.exists.has(this.key(child))) continue;
				any = true;
				all = this.visit(child, sub) && all;
			}
			if (any && all) {
				out.push(...sub);
				return true;
			}
		}

		const section = this.request(node, 1e6 + node.L * 1e4 - dist);
		section.lastUsed = this.frame;
		if (section.state === "ready" || section.stale) {
			out.push(section);
			return true;
		}
		if (section.state === "empty") return true;
		// still loading: after zooming out, finer sections from before usually still cover this node
		return this.fallback(node, out);
	}

	/**
	 * Collects already loaded descendants of node. Returns true if they cover it completely.
	 */
	fallback(node, out) {
		if (node.L === 0) return false;
		let all = true;
		for (let dz = 0; dz < 2; dz++) for (let dx = 0; dx < 2; dx++) {
			const child = {L: node.L - 1, x: node.x * 2 + dx, z: node.z * 2 + dz};
			const key = this.key(child);
			if (!this.exists.has(key)) continue;
			const section = this.sections.get(key);
			if (section?.state === "ready") {
				section.lastUsed = this.frame;
				out.push(section);
			} else if (section?.stale) {
				section.lastUsed = this.frame;
				out.push(section);
			} else if (section?.state !== "empty") {
				all = this.fallback(child, out) && all;
			}
		}
		return all;
	}

	request(node, priority) {
		const key = this.key(node);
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
		while (this.ready.length && performance.now() - t0 < UPLOAD_BUDGET_MS) {
			const {section, result} = this.ready.shift();
			if (this.sections.get(this.key(section.node)) !== section) continue;
			if (!result.opaque && !result.water) {
				this.dropMeshes(section);
				section.state = "empty";
				this.requeueIfDirty(section);
				continue;
			}
			// a reloaded section takes over its old meshes' visibility, so it doesn't blink for a frame
			const wasVisible = !!(section.mesh?.visible || section.waterMesh?.visible);
			this.dropMeshes(section);
			if (result.opaque) section.mesh = this.createMesh(section, result.opaque, this.material, this.scene);
			if (result.water) section.waterMesh = this.createMesh(section, result.water, this.waterMaterial, this.waterScene);
			if (section.mesh) section.mesh.visible = wasVisible;
			if (section.waterMesh) section.waterMesh.visible = wasVisible;
			section.state = "ready";
			this.gpuBytes += section.gpuBytes;
			this.requeueIfDirty(section);
		}
	}

	createMesh(section, data, material, scene) {
		const geometry = new BufferGeometry();
		geometry.setAttribute("position", new BufferAttribute(data.pos, 3));
		geometry.setAttribute("lodColor", new BufferAttribute(data.col, 4, true));
		geometry.setAttribute("lodLight", new BufferAttribute(data.light, 2));
		geometry.setIndex(new BufferAttribute(data.idx, 1));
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
		scene.add(mesh);

		section.gpuBytes += data.pos.byteLength + data.col.byteLength + data.light.byteLength + data.idx.byteLength;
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
		this.exists.add(key);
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
			section.mesh.geometry.dispose();
			section.mesh = null;
		}
		if (section.waterMesh) {
			this.waterScene.remove(section.waterMesh);
			section.waterMesh.geometry.dispose();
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
			section.mesh.geometry.dispose();
		}
		if (section.waterMesh) {
			this.waterScene.remove(section.waterMesh);
			section.waterMesh.geometry.dispose();
		}
		if (section.gpuBytes) this.gpuBytes -= section.gpuBytes;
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
		this.waterMaterial.dispose();
		this.coverage?.map.dispose();
	}

}
