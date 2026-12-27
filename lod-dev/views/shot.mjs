// node shot.mjs <port> <output folder> [view ...] : renders the views of views.json (all by default) to <view>.png
// Add "hd" or "lod" to a view ("coast:lod") to draw only that kind of terrain close by.
// Uses software rendering, so it shows looks, not speed. Set PLAYWRIGHT and CHROMIUM if they are elsewhere.
import fs from "fs";
import path from "path";

const {chromium} = await import(process.env.PLAYWRIGHT ?? "/opt/node22/lib/node_modules/playwright/index.mjs");
const [port, out, ...names] = process.argv.slice(2);
const views = JSON.parse(fs.readFileSync(new URL("./views.json", import.meta.url)));
fs.mkdirSync(out, {recursive: true});

const browser = await chromium.launch({
	executablePath: process.env.CHROMIUM ?? "/opt/pw-browsers/chromium",
	args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
});
for (const name of names.length ? names : Object.keys(views)) {
	const [view, only] = name.split(":");
	const page = await browser.newPage({viewport: {width: 900, height: 600}});
	page.on("pageerror", e => console.log(name, "page error:", e.message.slice(0, 300)));
	page.on("console", m => { if (m.type() === "error" && !m.text().includes("Failed to load resource")) console.log(name, m.text().slice(0, 600)); });
	await page.addInitScript(() => localStorage.setItem("bluemap-lod", "true"));
	await page.goto(`http://localhost:${port}/#${views[view]}`);
	await page.waitForFunction(() => window.bluemap?.mapViewer?.map?.isLoaded, null, {timeout: 60000});

	const start = Date.now();
	let settled = 0;
	while (settled < 4 && Date.now() - start < 90000) {
		await page.waitForTimeout(400);
		settled = await page.evaluate(async only => {
			// with software rendering, several checks can fall into one frame
			await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			const viewer = bluemap.mapViewer, map = viewer.map, lod = map.lodManager;
			if (!lod?.loaded) return false;
			lod.adaptToFrameTime = lod.recoverAtRest = () => {};
			lod.errorThreshold = 3;
			if (only === "lod") map.hiresTileManager.removeAllTiles();
			viewer.redraw();
			const hiresDone = only === "lod" || !map.hiresTileManager.currentlyLoading && !map.hiresTileManager.arrivedTiles.size;
			return !lod.busy && hiresDone &&
				map.lowresTileManager.every(m => !m.currentlyLoading);
		}, only) ? settled + 1 : 0;
	}
	await page.waitForTimeout(600);
	const png = await page.evaluate(only => {
		const viewer = bluemap.mapViewer;
		viewer.markers.visible = false;
		if (only === "lod") viewer.map.hiresTileManager.removeAllTiles();
		if (only === "hd") viewer.map.lodManager.scene.visible = viewer.map.lodManager.waterScene.visible = false;
		viewer.render(0);
		return viewer.renderer.domElement.toDataURL("image/png").split(",")[1];
	}, only);
	fs.writeFileSync(path.join(out, name.replace(":", "-") + ".png"), Buffer.from(png, "base64"));
	console.log(name, settled ? "" : "NOT SETTLED", Math.round((Date.now() - start) / 1000) + " s");
	await page.close();
}
await browser.close();
