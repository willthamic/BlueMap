// node serve.mjs <port> <dist folder> <cache folder> [live map url]
// Serves a built webapp with the data of a real map. Map files come from the cache folder. Ones that aren't in it yet
// are fetched from the live map once and kept, or count as missing without a url, so every run sees the same data.
import http from "http";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import {execFile} from "child_process";

const [port, dist, cache, live] = process.argv.slice(2);
const types = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".conf": "text/plain"};
fs.mkdirSync(cache, {recursive: true});

http.createServer((req, res) => {
	const url = req.url.split("?")[0].replace(/\/$/, "/index.html");
	const type = types[path.extname(url)] ?? "application/octet-stream";
	if (url.includes("..")) return res.writeHead(400).end();

	if (!url.startsWith("/maps") && url !== "/settings.json") {
		try {
			const body = fs.readFileSync(path.join(dist, url));
			return res.writeHead(200, {"Content-Type": type}).end(body);
		} catch {
			return res.writeHead(404).end();
		}
	}
	if (url.includes("/live/")) return res.writeHead(204).end();

	const file = path.join(cache, crypto.createHash("sha1").update(url).digest("hex"));
	const send = () => {
		const code = +fs.readFileSync(file + ".c", "utf8");
		res.writeHead(code, {"Content-Type": type, "Cache-Control": "no-store"}).end(code === 200 ? fs.readFileSync(file) : undefined);
	};
	if (fs.existsSync(file + ".c")) return send();
	if (!live) {
		console.log("not in cache:", url);
		return res.writeHead(204).end();
	}
	const tmp = `${file}.${process.pid}.${Math.random()}`;
	execFile("curl", ["-sS", "--compressed", "-m", "40", "-o", tmp, "-w", "%{http_code}", live + url], (error, code) => {
		if (error) return res.writeHead(502).end();
		if (url === "/settings.json") {
			// addon scripts would draw players and beacons
			fs.writeFileSync(tmp, JSON.stringify({...JSON.parse(fs.readFileSync(tmp)), scripts: [], styles: []}));
		}
		if (fs.existsSync(tmp)) fs.renameSync(tmp, file);
		fs.writeFileSync(file + ".c", code.trim());
		send();
	});
}).listen(+port, "127.0.0.1");
