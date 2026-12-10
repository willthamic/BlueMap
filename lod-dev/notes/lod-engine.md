# LOD terrain engine for BlueMap (exploration, 2026-12-10)

Goal Will floated: a Distant Horizons style renderer for far terrain in BlueMap. Read-only exploration, no code yet.
Based on upstream `master` (5.30-era).

## How BlueMap renders today

Two layers, both produced by the same render job.

**Hires** (`core/.../map/hires/`)
- 32x32 block tiles (`MapConfig.hiresTileSize = 32`), full block meshes, written as PRBM (`PRBMWriter`), loaded by
  `webapp/.../hires/PRBMLoader.js`.
- Render passes come from `RenderPassType.REGISTRY` (blocks, entities). `HiresModelManager.render` runs each pass per tile.
- Viewer loads hires within a slider distance (`webapp.conf`: default 100, max 500 blocks).

**Lowres** (`core/.../map/lowres/`) is already an LOD system, but 2.5D.
- `BlockRenderPass` walks each column top-down and emits one `(color, topHeight, blockLight)` per x,z through
  `TileMetaConsumer` (`BlockRenderPass.java:101`). That is the only data lowres gets.
- `LowresTileManager` -> `LowresLayer[lodCount]`. Tiles are 500x500 (+1 seam px) PNGs: top half ARGB color, bottom half
  height (16 bit) + block light. Defaults `lodCount = 3`, `lodFactor = 5`, so 1, 5 and 25 blocks per pixel.
- Downsampling: `LowresLayer.saveTile` averages lodFactor x lodFactor groups into the next layer when a tile is saved.
- Viewer (`LowresTileLoader.js`): one `PlaneGeometry` per tile, displaced in the vertex shader from the height texture.
  Mesh segments are `ceil(100 / (lod*2))`, so an LOD1 tile is ~50x50 quads, about 10 blocks per vertex. Shading and
  fake AO are computed per pixel in the fragment shader. Lowres fragments are discarded where a hires tile is loaded
  (`hiresTileMap` texture lookup) and where a finer LOD should be showing.
- Rings: `Map.loadMapArea` loads every LOD level in a square around the camera (lowres slider default 2000, max 7000).

So what DH-like rendering lacks today: one height per column (no overhangs, cliffs read as smeared slopes, no caves,
trees are blobs), the geometry is coarser than the data, and level selection is fixed rings, not screen error.

## How Distant Horizons does it (from public descriptions and ports, not read from source)

- Data: per x,z column a list of vertical runs ("datapoints": block/biome id, bottom and top Y, block/sky light). So it
  keeps overhangs, floating islands, water depth.
- Layout: 64x64 column sections in a quadtree. Detail level 0 = 1 block per column; each level merges 2x2 into 1, up to
  16,384-block sections. Downsampling merges runs, not just averages heights.
- Storage: SQLite (compressed blobs, recently block compression and separate adjacency columns).
- Rendering: client meshes each section into boxes per run (column boxes) with hidden-face culling, color from averaged
  block textures, picks the level per section by distance, swaps sections in and out as you move.
- Server side, DH or a plugin can ship LOD data to clients.

## Where an LOD engine could plug in

1. **Producer.** `BlockRenderPass` already visits every block of every column. Extend `TileMetaConsumer` (or add a new
   `RenderPassType`) to emit column runs instead of one top sample. Near free since chunks are already loaded.
   Catch: only fires when hires tiles render, so it inherits BlueMap's update scheduling (good) and needs a full re-render
   to populate (bad).
2. **Storage.** New `GridStorage` per level next to `storage.lowresTiles(i)`, works with file and SQL backends.
   Binary blobs (run lists, varint + gzip), not PNG.
3. **Cascade.** Same pattern as `LowresLayer.saveTile` -> `nextLayer`, but merging runs 2x2. This is the hardest
   correctness piece (which runs survive, how to pick colors, keep thin features like walls from vanishing).
4. **Meshing.** Either
   - server-side: bake meshes per LOD tile like PRBM. Simple client, but bigger storage and fixed look; or
   - client-side in Web Workers from the compact column data. Smaller downloads, tunable, can do seams and morphing.
     Recommended.
5. **Viewer.** New tile manager with quadtree selection by screen-space error, skirts or stitching between levels, and the
   existing `hiresTileMap` discard trick to hand off to hires. Batch many sections per draw call (WebGL draw-call cost
   is the real limit in a browser, not triangles).

## Approaches, cheapest first

A. **Viewer-only "voxel lowres".** Keep the existing PNG data, but mesh each height pixel as a box top plus side walls
   (DH look for the surface), one vertex per pixel, and pick levels by screen error. No re-render, no server change,
   works on existing maps. Still 2.5D.
B. **Multi-layer columns.** Add a few runs per column (say top 2-4 surfaces) to a new lowres format. Gets overhangs,
   tree canopy vs ground, water depth. Needs re-render and new storage.
C. **Full DH-style engine.** Arbitrary runs, 2x quadtree levels, worker meshing, streaming. Biggest win, biggest job,
   and a long-lived divergence from upstream.

## Tradeoffs to keep in mind

- Storage and bandwidth grow with runs per column; worth measuring on Will's world before committing to B or C.
- Re-render time: piggybacking on hires is cheap per tile, but any new format means re-rendering the whole map.
- Fork maintenance: core render + storage + webapp changes are wide. Upstream forbids AI-made PRs, so this stays in
  the fork unless Will rewrites and proposes it himself.
- Modes: flat and free-flight views and markers all assume the current two layers.
- DH data import is unlikely to be worth it (different storage, version churn, needs DH on the server).

Sources: GitLab project https://gitlab.com/distant-horizons-team/distant-horizons ; Rust port describing the
quadtree and FullDataSourceV2 https://github.com/FreshImmuc/distant-horizons-for-horizon-client ; Modrinth 2.4.0
changelog https://modrinth.com/mod/distanthorizons/version/2.4.0-b-1.20.4

## Update: going for the full engine (option C)

Will tried a viewer-only prototype (option A) earlier. It was laggy in the browser and has since been deleted, so A is
out. He wants a true DH-style 3D voxel LOD. Guess at why A lagged, not verified: one box per heightmap pixel with no
merging, meshed on the main thread (the webapp has no Web Workers today, `grep Worker(` finds nothing; PRBM is
parsed on the main thread too), and the same mesh density at every distance.

### Data model

- **Column runs.** Per x,z, a short list of solid vertical runs from the top down: `topY`, `height`, `color` (palette
  index), `light`. A run is a contiguous stretch of blocks with alpha > 0, cut where the color changes a lot. Cap at
  ~8 runs at level 0 and fewer at coarser levels; the topmost runs win. Water is a run with alpha, drawn in a
  translucent pass.
- **Sections.** 64x64 columns, aligned to world coords (not the hires grid, which has offset 2). Level L covers
  64 * 2^L blocks. Levels 0..8 reach 16k-block sections.
- **File format.** Per section: palette, then per column a varint run count plus packed runs. Plus a 1-column border
  from neighbours (like lowres's +1 seam pixel), so the client can cull side faces without fetching neighbours.
  Gzip it. Rough guess: 2 runs/col avg, ~10 KB per section gzipped, ~250 MB of level 0 for a 10k x 10k world. Measure
  before trusting this.
- **Bundles.** Pack e.g. 4x4 sections per file per level, to keep HTTP request counts down.

### Server side

- **Producer.** In `BlockRenderPass`, the top-down column loop already has every block's color (`blockColor`). Add a
  run builder there and emit through an extended `TileMetaConsumer` (or a new `RenderPassType`). Hires tiles are
  32x32 with offset 2, so a section accumulates from several tiles. Use the same pending/cache pattern as `LowresLayer`.
- **Cascade 2x2.** Merge 4 columns into 1: majority-solid per Y slice (or a union for thin features), drop gaps and runs
  thinner than ~2^L blocks, and set color to the area-weighted average of exposed tops. Triggered on save, like
  `LowresLayer.saveTile -> nextLayer`. This is the main correctness risk: thin walls vanishing, trees going lumpy.
- **Storage.** A new `GridStorage` per level next to `lowresTiles(i)`, so the file and SQL backends both work.

### Client side

- **Selection.** Quadtree traversal each time the camera moves. Refine a node while its projected error (block size
  / distance * screen scale) is over ~1-2 px. This keeps the triangle count roughly constant regardless of view distance.
- **Workers.** A pool of 2-4 workers fetches, decodes and meshes, and transfers typed arrays back. Meshing: one top
  quad per run, greedy-merged across same-color same-height neighbours; side faces only where the neighbour run
  doesn't cover them; bottom faces only for overhangs.
- **Vertex format.** About 8-12 bytes: int16 local xyz, a normal index, palette RGB and light. No textures; flat color plus
  a per-face shade, so the fragment shader is trivial.
- **Upload budget.** Create at most N geometries per frame (time-sliced), and keep the parent level visible until all 4
  children are ready, then swap. Skirts or tiny overlaps hide cracks between levels.
- **Hires handoff.** Reuse the `hiresTileMap` discard from the lowres fragment shader so LOD hides under loaded hires
  tiles. Lowres can stay for flat view or be retired later.

### Browser perf risks, ranked

1. Main-thread meshing or parsing: frame hitches. Fix: workers and transferables.
2. Too many vertices from per-block faces: GPU and memory. Fix: greedy merge, screen-error selection, a hard
   triangle budget.
3. Upload spikes (`bufferData` of many new sections in one frame). Fix: per-frame upload budget and buffer pooling.
4. Draw calls: hundreds of sections is fine; thousands is not. Fix: bigger sections at distance (built into the quadtree);
   later, `WEBGL_multi_draw` or buffer arenas.
5. GC churn from typed-array allocation. Fix: reuse buffers.
6. Request count and latency. Fix: bundles and HTTP caching.
7. iGPUs and phones. Fix: a quality slider that scales the error threshold.

### Milestones

1. **Spike, outside the render pipeline (go/no-go).** A small Java CLI in the fork that uses BlueMap's own world reader
   (`core/.../world/mca`) and block color logic. It writes level 0..N sections for one area (say 4k x 4k around spawn
   on Will's world). Pair it with a standalone three.js test page with a worker mesher and quadtree selection.
   Measure fps, triangle count, MB on disk and mesh times on Will's laptop and a phone. Nothing touches the real
   webapp or render jobs.
2. Producer in `BlockRenderPass` + cascade + `GridStorage`, so it updates with normal renders.
3. Webapp integration: tile manager, hires handoff, settings slider, flat and free-flight modes.
4. Polish: water translucency, the cascade heuristics for thin features, and later beacon beams or other vertical
   features as optional extra geometry.

## Spike results (2026-12-10)

Code: `~/Documents/dev/bluemap/lod-spike` (local git, no commits, not pushed). Will's server world isn't on the Mac, so it
used his single-player save "New World (2)" (1.21.1, read in place). Pieces:
- `tools/colors.py`: block colors averaged from the 1.21.1 client jar textures, fixed biome tints, cross plants dropped.
- `tools/extract.mjs` (Node, no deps): reads .mca, builds column runs (split on color change, cap 8), fills sealed caves
  using sky light (dark sections omit `SkyLight`; treat as 0 below the lit ones), 2x2 cascade, writes 64x64(+border)
  gzipped sections. `TILE=3` repeats the world 3x3 for a stress test.
- `viewer/`: three.js 0.187, worker pool meshing (greedy tops and sides, skip hidden faces between stacked runs, no walls
  against missing data), quadtree selection by projected error, upload budget, LRU + GPU-memory eviction, HUD.
  `window.drive({seconds})` renders frames back to back with a GPU sync, so it measures in a hidden pane.
- `tools/serve.py`: no-cache static server. `tools/preview.py`: top-down PNG from level-0 data.

Numbers (Will's Mac via the app's browser pane, canvas 2880x1800, no vsync, orbit path, stress world ~10.5k x 10k
bbox, ~17M columns):

| err px | frame p50 / p95 / p99 | CPU p50 | peak tris | draw calls | GPU MB (capped 300) | MB downloaded |
| --- | --- | --- | --- | --- | --- | --- |
| 3   | 6.5 / 9.5 / 11.4 ms  | 0.7 ms | 4.3 M | 347 | 300 | 11 |
| 1.5 | 10.2 / 14.7 / 17.4 ms | 1.5 ms | 6.5 M | 607 | 300 | 28 |

One ~300 ms stall per run (first frames, shader compile). Worker mesh time ~3 ms/section. Storage: level 0 ~8 KB per
64x64 section gzipped (3.8 MB for the real save, 34 MB for the 3x3 stress copy); all coarser levels add ~20%.

Lessons:
- Hiding faces between stacked same-column runs halved quads (14.7k -> 7k per L0 section). Sides are now the bulk.
- Cave filling barely changed size: runs are mostly color layers (grass/dirt/stone), not caves.
- The error threshold must account for devicePixelRatio; 3 device px (1.5 CSS px) looks fine and is much cheaper.
- Loading lags a fast flight (about half of frames had pending loads): needs smarter prefetch and fewer, larger files.

Not yet measured: a phone or iGPU, real vsync'd fps, water translucency, LOD seams/popping quality.
Next ideas: per-section palette + delta encoding, 2D greedy tops, Uint16 indices by splitting meshes, bundle files,
morph or fade between levels, translucent water pass.

### Overhang fix (same day)

- Bug: the run cap compared the flat array length (3 numbers per run) to 8, so columns kept ~3 runs and color layers
  used them up; everything below was filled solid. Now: up to 8 solid segments per column, up to 3 color layers each.
- Coarse levels use a majority merge (solid where at least half the child columns with data are solid; gaps thinner
  than one parent column are closed). `MERGE=union` keeps the old behavior for comparison.
- Cost: L0 8.1 -> 10.3 KB/section; stress world at err 3: frame p50 6.5 -> 7.2 ms, p95 9.5 -> 11.7 ms, 5.3 M tris.
- Will ran the benchmark himself: performance fine, lighting/visual style is the main gap. Today: flat per-face shade
  only (top 1.0, x 0.82, z 0.68, bottom 0.5), no AO, no sky/block light, opaque water.

### Lighting and color (same day)

- Format LOD2: each run also stores packed light (sky << 4 | block) just above its top and just below its bottom,
  read from the chunk's SkyLight/BlockLight nibbles. Missing SkyLight sections: dark if below the lowest lit
  section, else 15. Coarse levels average them. Cost: L0 10.3 -> 14.6 KB/section (light varies a lot under trees).
- Mesher: BlueMap's hires shading (face shade from sun dir (1, 0.5) * 0.4, bottom 0.4, then mix(ambient, 1,
  max(sky, block)/15)); side faces take the brighter of the neighbour gap's floor/ceiling light; vanilla-style corner
  AO on tops (only AO-free tops are greedy-merged) and crease AO at the foot/top of side spans. ~30% more quads.
- Washed-out colors were `renderer.outputColorSpace` defaulting to sRGB: block colors are already sRGB bytes and
  BlueMap's ShaderMaterials output raw, so use `LinearSRGBColorSpace`. Will: "looks so much better".
- Remaining visual gaps: fixed grass/foliage tint instead of biome colormaps, flat per-block colors.

### Biome tints (same day)

- `tools/colors.py` now writes `{blocks, biomes}`: blocks are untinted texture averages plus a tint kind
  (1 grass, 2 foliage, 3 water); biomes come from the jar's `data/minecraft/worldgen/biome/*.json` with vanilla rules
  (colormap lookup by temperature/downfall, explicit grass/foliage/water colors, dark_forest modifier, swamp fixed
  0x6A7039). Birch/spruce leaves and lily pads keep fixed colors.
- `tools/extract.mjs` decodes each section's 4x4x4 biome palette and tints per block before building runs. No format
  change, no size change.

### Current state for the BlueMap integration (summary)

- Data model that works: per column up to 8 solid segments, each up to 3 color layers; run = top, bottom (i16),
  RGBA (u32), light above and below (u8 each, sky << 4 | block). 64x64 sections + 1-column border, gzipped. Levels by
  2x2 majority merge. In BlueMap all of these inputs (block colors with biome tint, light) already exist in
  `BlockRenderPass`/`BlockNeighborhood`, so a producer there would replace the spike's jar-texture averaging.
- Client that works: worker meshing, quadtree by projected error (~3 device px), upload budget, LRU + GPU-memory cap,
  BlueMap face shading + light + AO baked into vertex colors, `LinearSRGBColorSpace` output to match BlueMap shaders.
- Open: hand-off to hires tiles, flat view, water translucency, prefetch for fast flights, phones, file bundling.
