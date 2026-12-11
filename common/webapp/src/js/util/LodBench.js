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

// Frame-time benchmark for the 3D LOD view. Open the map with ?bench in the URL (before the #). It holds a few
// fixed camera poses with LOD on, LOD off and LOD at 1x pixel ratio, then flies the camera across the map, and
// shows frame times split by render pass. GPU times need EXT_disjoint_timer_query_webgl2. Without it, ?bench=finish
// ends each pass with gl.finish(), so its CPU time includes the GPU work; that also stalls the pipeline, so the
// frame rates of such a run are lower than normal.

export class FramePerf {

	constructor(gl) {
		this.gl = gl;
		this.ext = gl.getExtension("EXT_disjoint_timer_query_webgl2");
		this.frames = [];
		this.pending = [];
		this.current = null;
		this.pass = null;
		this.finish = !this.ext && new URLSearchParams(location.search).get("bench") === "finish";
	}

	frameStart(renderer) {
		renderer.info.autoReset = false;
		renderer.info.reset();
		this.current = {t: performance.now(), cpu: {}, gpu: {}, gpuWaiting: 0};
	}

	begin(name) {
		this.end();
		this.pass = {name, t: performance.now(), query: null};
		if (this.ext) {
			this.pass.query = this.gl.createQuery();
			this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, this.pass.query);
		}
	}

	end() {
		const pass = this.pass;
		if (!pass) return;
		this.pass = null;
		if (pass.query) {
			this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
			this.current.gpuWaiting++;
			this.pending.push({frame: this.current, name: pass.name, query: pass.query});
		} else if (this.finish) {
			this.gl.finish();
		}
		this.current.cpu[pass.name] = performance.now() - pass.t;
	}

	frameEnd(renderer) {
		this.end();
		const f = this.current;
		f.cpuTotal = performance.now() - f.t;
		f.calls = renderer.info.render.calls;
		f.triangles = renderer.info.render.triangles;
		renderer.info.autoReset = true;
		this.frames.push(f);
		this.poll();
	}

	poll() {
		const gl = this.gl;
		const disjoint = this.ext && gl.getParameter(this.ext.GPU_DISJOINT_EXT);
		this.pending = this.pending.filter(p => {
			if (!gl.getQueryParameter(p.query, gl.QUERY_RESULT_AVAILABLE)) return true;
			if (!disjoint) p.frame.gpu[p.name] = gl.getQueryParameter(p.query, gl.QUERY_RESULT) / 1e6;
			else p.frame.gpuDisjoint = true;
			p.frame.gpuWaiting--;
			gl.deleteQuery(p.query);
			return false;
		});
	}

	take() {
		const frames = this.frames;
		this.frames = [];
		return frames;
	}
}

const POSES = {
	far: "overworld:300:64:300:2600:0.4:1.05:0:0:perspective",
	mid: "overworld:420:70:330:700:0.6:1.2:0:0:perspective",
	close: "overworld:430:70:310:220:0.6:1.25:0:0:perspective",
	horizon: "overworld:430:70:310:60:0.6:1.5:0:0:perspective",
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const nextFrame = () => new Promise(r => requestAnimationFrame(r));

function pct(sorted, p) {
	if (!sorted.length) return NaN;
	return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function mean(values) {
	return values.length ? values.reduce((a, b) => a + b, 0) / values.length : NaN;
}

function summarize(name, intervals, frames, lod) {
	const sorted = [...intervals].sort((a, b) => a - b);
	const passes = new Set();
	for (const f of frames) for (const k of Object.keys(f.cpu)) passes.add(k);
	const cpu = {}, gpu = {};
	for (const k of passes) {
		cpu[k] = mean(frames.map(f => f.cpu[k] ?? 0));
		const g = frames.filter(f => f.gpu[k] !== undefined).map(f => f.gpu[k]);
		if (g.length) gpu[k] = mean(g);
	}
	return {
		name,
		frames: intervals.length,
		fps: 1000 / mean(intervals),
		p50: pct(sorted, 0.5),
		p95: pct(sorted, 0.95),
		p99: pct(sorted, 0.99),
		max: sorted[sorted.length - 1],
		over33: intervals.filter(i => i > 33.4).length,
		over100: intervals.filter(i => i > 100).length,
		cpuTotal: mean(frames.map(f => f.cpuTotal)),
		cpu, gpu,
		gpuTotal: Object.keys(gpu).length ? Object.values(gpu).reduce((a, b) => a + b, 0) : undefined,
		calls: mean(frames.map(f => f.calls)),
		ktris: mean(frames.map(f => f.triangles)) / 1000,
		lodUpload: lod ? mean(frames.map(f => f.lod?.upload ?? 0)) : undefined,
		lodPump: lod ? mean(frames.map(f => f.lod?.pump ?? 0)) : undefined,
		lodDrawn: lod ? mean(frames.map(f => f.lod?.drawn ?? 0)) : undefined,
		lodGpuMb: lod ? lod.gpuBytes / 1e6 : undefined,
	};
}

async function measure(app, perf, name, ms, step) {
	const viewer = app.mapViewer;
	const lod = viewer.map.lodManager;
	const intervals = [];
	const longTasks = [];
	let observer = null;
	if (PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
		observer = new PerformanceObserver(list => list.getEntries().forEach(e => longTasks.push(e.duration)));
		observer.observe({entryTypes: ["longtask"]});
	}
	perf.take();
	let last = await nextFrame();
	const start = last;
	while (last - start < ms) {
		if (step) step((last - start) / ms);
		viewer.redraw();
		const now = await nextFrame();
		intervals.push(now - last);
		last = now;
		const f = perf.frames[perf.frames.length - 1];
		if (f && lod && !viewer.lodDisabled) f.lod = lod.timings;
	}
	// let the last GPU queries come back
	for (let i = 0; i < 10 && perf.pending.length; i++) {
		await nextFrame();
		perf.poll();
	}
	observer?.disconnect();
	const result = summarize(name, intervals, perf.take(), viewer.lodDisabled ? null : lod);
	result.longTasks = longTasks.length;
	result.longTaskMs = longTasks.reduce((a, b) => a + b, 0);
	return result;
}

async function settle(app, maxMs) {
	const lod = app.mapViewer.map.lodManager;
	const t0 = performance.now();
	while (performance.now() - t0 < maxMs) {
		app.mapViewer.redraw();
		await sleep(250);
		if (performance.now() - t0 > 2000 && !(lod?.busy)) break;
	}
	await sleep(1000);
}

async function setPose(app, hash) {
	history.replaceState(undefined, undefined, "#" + hash);
	await app.loadPageAddress();
}

function show(results, meta) {
	const f = (v, d = 1) => v === undefined || Number.isNaN(v) ? "-" : v.toFixed(d);
	const passes = ["lodUpdate", "lodDraw", "lowres", "hires", "lodWater", "markers"];
	const head = ["run", "fps", "p50", "p95", "p99", "max", ">33ms", "cpu", "gpu", ...passes.map(p => p + " c/g"),
		"upload", "calls", "ktris", "drawn", "longtasks"];
	const rows = results.map(r => [r.name, f(r.fps), f(r.p50), f(r.p95), f(r.p99), f(r.max, 0), r.over33,
		f(r.cpuTotal), f(r.gpuTotal), ...passes.map(p => `${f(r.cpu[p])}/${f(r.gpu[p])}`),
		f(r.lodUpload), f(r.calls, 0), f(r.ktris, 0), f(r.lodDrawn, 0), `${r.longTasks} (${f(r.longTaskMs, 0)}ms)`]);
	const table = [head, ...rows].map(r => r.map(c => String(c).padEnd(11)).join("")).join("\n");

	const div = document.createElement("div");
	div.style.cssText = "position:fixed;left:8px;right:8px;bottom:8px;max-height:60%;overflow:auto;z-index:10000;" +
		"background:rgba(0,0,0,0.85);color:#fff;font:11px monospace;padding:8px;white-space:pre";
	div.textContent = `LOD benchmark  ${meta.gpu}  buffer ${meta.width}x${meta.height}  dpr ${meta.dpr}  ` +
		`gpu timers: ${meta.gpuTimers ? "yes" : meta.finish ? "no (gl.finish per pass)" : "no (cpu times only)"}\nAll times in ms per frame.\n\n${table}\n\n`;
	const json = document.createElement("textarea");
	json.style.cssText = "width:100%;height:80px;font:10px monospace";
	json.value = JSON.stringify({meta, results});
	div.appendChild(json);
	document.body.appendChild(div);
}

export async function runLodBench(app) {
	const viewer = app.mapViewer;
	while (!viewer.map?.isLoaded) await sleep(200);
	const gl = viewer.renderer.getContext();
	const perf = new FramePerf(gl);
	const dbg = gl.getExtension("WEBGL_debug_renderer_info");
	const results = [];
	const superSampling = viewer.superSampling;

	viewer.perf = perf;
	try {
		for (const [pose, hash] of Object.entries(POSES)) {
			await setPose(app, hash);
			viewer.lodDisabled = false;
			await settle(app, 30000);
			results.push(await measure(app, perf, `${pose} lod`, 3000));

			// coarser LOD picks: how much of the cost is triangle count
			const lod = viewer.map.lodManager;
			const threshold = lod.errorThreshold;
			for (const t of [1.5, 6]) {
				lod.errorThreshold = t;
				await settle(app, 15000);
				results.push(await measure(app, perf, `${pose} lod err${t}`, 3000));
			}
			lod.errorThreshold = threshold;
			await settle(app, 15000);

			viewer.superSampling = superSampling / window.devicePixelRatio;
			await sleep(500);
			results.push(await measure(app, perf, `${pose} lod 1x`, 3000));
			viewer.superSampling = superSampling;

			viewer.lodDisabled = true;
			await settle(app, 5000);
			results.push(await measure(app, perf, `${pose} off`, 3000));
		}

		// fly over unloaded ground, so loading stalls show up
		for (const off of [false, true]) {
			viewer.lodDisabled = off;
			await setPose(app, "overworld:-600:70:-600:220:0.6:1.25:0:0:perspective");
			await settle(app, 30000);
			const controls = viewer.controlsManager;
			let lastArea = 0;
			results.push(await measure(app, perf, `fly ${off ? "off" : "lod"}`, 10000, t => {
				controls.position.x = -600 + 1200 * t;
				controls.position.z = -600 + 1200 * t;
				controls.rotation = 0.6 + t;
				if (performance.now() - lastArea > 500) {
					viewer.updateLoadedMapArea();
					lastArea = performance.now();
				}
			}));
		}
	} finally {
		viewer.perf = null;
		viewer.lodDisabled = false;
		viewer.superSampling = superSampling;
	}

	const meta = {
		gpu: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : "unknown",
		width: gl.drawingBufferWidth,
		height: gl.drawingBufferHeight,
		dpr: window.devicePixelRatio,
		gpuTimers: !!perf.ext,
		finish: perf.finish,
		errorThreshold: viewer.map.lodManager?.errorThreshold,
		userAgent: navigator.userAgent,
	};
	window.lodBenchResult = {meta, results};
	console.log("LOD benchmark", JSON.stringify(window.lodBenchResult));
	show(results, meta);
	return window.lodBenchResult;
}
