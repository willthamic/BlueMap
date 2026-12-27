# 3D LOD for BlueMap: work in progress

Distant Horizons style far terrain for the web map: per-column stacks of solid segments, 64x64 column sections,
2x2 merged coarser levels, meshed in Web Workers in the browser. Plan: `notes/lod-integration.md`. Design and spike
results: `notes/lod-engine.md`. This folder is dev scaffolding for the `lod` branch, not part of BlueMap itself.

- `spike/`: the standalone prototype (snapshot of 2026-12-10). `tools/extract.mjs` reads `.mca` region files
  directly and writes sections; `viewer/` is a three.js viewer with worker meshing and quadtree selection.
  Run: `npm install` in `spike/`, `node tools/extract.mjs <world>/region <colors.json> out`,
  `python3 tools/serve.py`, open `viewer/index.html`. `colors.json` comes from `tools/colors.py <client.jar>`.

## Status

**M1 server side: builds, tested, renders.** See "Test render" below.

- `core/.../map/lod/`
  - `LodColumnBuilder`: column runs, ported from `extract.mjs`.
  - `LodBlockColors`: unlit up-face texture colors, with biome tint.
  - `LodMerge`: majority 2x2 merge, ported from `mergeColumns`.
  - `LodSection`: LOD3 encode and decode (still reads LOD2).
  - `LodLayer` and `LodManager`: caching, save, the cascade, neighbour border refresh, and `index.json`.
- Hooks:
  - `BlockRenderPass` feeds the column builder while it walks each column.
  - `TileMetaConsumer` gains `wantsColumns` and `setColumn`.
  - `BmMap` uses a combined lowres + LOD consumer and saves LOD.
  - `HiresModelManager.unrender` clears the LOD columns.
- Storage: `MapStorage.lodSections(level)` and `lodIndex()`, in both the file and keyed (SQL) storage.
- Settings:
  - Hidden map config keys `lod-enabled` (default false) and `lod-max-level` (default 7).
  - A `"lod"` block in the map's `settings.json` when LOD is enabled.
- Web: `MapStorageRequestHandler` serves `lod/<L>/x..z..` and `lod/index.json`.

**M2 viewer: working in the perspective and free-flight views.**

- `common/webapp/src/js/map/lod/`: `LodManager` (index, quadtree selection by projected size, worker pool, upload
  budget, LRU and GPU-memory eviction), `lod.worker.js` (fetch, gunzip if needed, mesh), `LodShader` (BlueMap's
  sun/ambient light model, hires discard).
- `Map.js` reads the `lod` block from `settings.json` and loads `lod/index.json`. If that fails it falls back to lowres.
- `MapViewer.render()` draws the LOD scene instead of lowres when the camera is fully perspective. Flat view and the
  transition into it still use lowres, which keeps loading as before (clicks and `terrainHeightAt` use it too).
- LOD, hires and markers share a far plane of 1e6 while LOD is drawn, so their depths compare; the log depth buffer
  covers it.
- Water: translucent runs (alpha < 255: water, ice, glass) are kept as their own run above the floor at every
  level (`LodMerge`, and `mergeColumns` in the spike). The worker builds a second mesh for them, drawn after hires
  with the hires water texture and animation for the surface pattern. Opaque faces under water are kept, so lake
  beds and shore walls show through; deep floors come out darker because their stored light is low.
- Side color (LOD3): each run also stores a color for its vertical faces, so grass blocks show dirt on their
  sides and logs show bark. It comes from the block's untinted side face (`LodBlockColors`), averaged like the
  top color when merging. A run is now 14 bytes: top, bottom, rgba, light above, light below, side rgba.
  The spike tools write side = top, since its colors.json has no side colors.
- The integrated webserver already serves `lod/<L>/x../z...lod` through `MapStorageRequestHandler`, gzip encoded.
  With client decompression on (static hosting) the viewer requests `.lod.gz` and inflates it in the worker.

## Test render (2026-12-10)

19 region files from Will's Paper 26.3 server (19,399 full chunks), CLI on 4 cores, 26.4 client jar.

|  | BlueMap CLI, LOD on | BlueMap CLI, LOD off | JS spike |
| --- | --- | --- | --- |
| time | 580 s | 544 s | 45 s |
| L0 sections | 1216, 14.2 MB |  | 1216, 15.4 MB |
| L1 / L2 / L3 | 2.4 / 0.8 / 0.25 MB |  | 2.4 / 0.85 / 0.27 MB |

LOD adds about 6% to render time (one run each). The spike viewer shows both outputs almost identically. Visible
differences: the Java side drops glass panes and other thin blocks (the spike keeps them as stripes), and its leaf
colors are a little more even.

- Unit tests: `core/src/test/.../lod/LodSpikeParityTest` checks `LodColumnBuilder` and `LodMerge` against cases made
  by the spike's own code (`spike/tools/fixtures.mjs` writes `core/src/test/resources/lod/spike-fixtures.json`).
  Rerun the script after changing either side.
- Viewer: `viewer/index.html?data=<map>/lod&layout=bluemap` reads BlueMap's output directly.
- The build needs the `api` submodule (`git submodule update --init`). Gradle configures every platform, and forge
  needs launchermeta.mojang.com; where that is blocked, comment out the other `implementation(...)` lines in
  `settings.gradle.kts` locally and build `:cli:shadowJar`.

Spike fixes for 26.x worlds, found on this test:
- Block palettes are a plain name or `{id, properties}` since 1.21.5, not `{Name, Properties}`. The spike skipped
  92% of chunks because of it.
- Paper (Moonrise/Starlight) writes `isLightOn: 0` but still saves SkyLight. The spike now trusts the arrays, so caves
  get filled; that cut L0 from 56 MB to 15 MB.
- Biome colors in the jar are `"#rrggbb"` strings now (water rendered black).

## Who draws what

Every area of the map has one owner: hires where its tiles are loaded, else LOD where the map has LOD data, else lowres.
The server keeps the areas with LOD data as hires tiles in `lod/index.json` (`tiles`, see `LodCoverage.java`). A map from
before that gets it from one scan of its sections in the background, without a render. The viewer reads it into a texture
(`LodCoverage.js`), and `MapViewer.renderLodGaps` draws lowres in the other areas as normal, depth-tested terrain. Until the
index has `tiles`, lowres only fills pixels that LOD leaves empty.

A render skips tiles with missing light data and leaves their old hires tile in place, so they have no LOD either. Each
update ends with a warning in the log that says how many tiles it kept that way and where.

`views/` renders fixed views of a real map before and after a change: `run.sh` for the pictures, `compare.py` for the
differences. Both runs need the same cache folder contents. Map data and pictures stay out of this repository.

## Next steps

1. Try it on a real GPU and a phone (screenshots so far are from software rendering).
2. M2 leftovers: a quality setting (reuse the lowres distance slider for `errorThreshold`), clicks and popups on LOD
   terrain, revalidating LOD sections in `clearTileCache`, and water side faces (their texture coordinates are a rough guess).
3. M3: SQL storage and `sql.php`, purge and delete, config docs, neighbour border updates under incremental renders.

## Things to double-check

- A force render doesn't rebuild coarse levels when level 0 comes out the same: unchanged sections aren't saved,
  so nothing cascades. After changing `LodMerge`, delete the map's `lod` folder before re-rendering.
- `LodBlockColors` takes each model's largest unrotated UP face. Sideways logs show their end texture, and fences
  or thin blocks below 25% coverage are dropped.
- Enclosed air with sky light 0 is filled in dimensions with skylight, the same as the spike's sealed-cave rule.
- On `render-top-only` maps the LOD column stops at the first opaque block, along with the hires loop.
- Every block now also does a color cache lookup and a light read: about 6% on the test world.
- Sealed air that comes after an open gap still extends the run above it, across the gap (same as the spike).
  Rare, but it can bridge a ravine over a cave.
