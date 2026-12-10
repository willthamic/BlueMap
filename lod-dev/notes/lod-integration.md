# Integrating the LOD engine into BlueMap (plan, 2026-12-10)

Plan only, no code yet. Builds on `lod-engine.md` (design + spike results) and the spike in
`~/Documents/dev/bluemap/lod-spike`. File pointers are against `origin/local-fixes` (the local checkout is on
`master`; check out `local-fixes` before starting). `C` = `core/src/main/java/de/bluecolored/bluemap/core`,
`W` = `common/webapp/src/js`.

## Shape

Same two-part pattern as lowres, swapped data: the hires render pass emits per-column data, a layered manager
accumulates it into 64x64 sections, merges 2x2 into the next level on save, and the viewer streams sections.
Lowres stays as is (flat view, fallback, raycast) until LOD is proven; LOD is off by default per map.

Format contract: reuse the spike's LOD2 section format (`extract.mjs` `encodeSection`, line ~317) byte for byte,
so the spike viewer can read server output and the Java and JS sides can be built in parallel. Freeze it in a short
`lod-format.md` before either track starts.

## 1. Producer (during normal renders)

- `C/map/hires/block/BlockRenderPass.java` (the top-down `y` loop, ~line 70). Already visits every block with its
  rendered `blockColor` and light. Add a small `LodColumnBuilder` that is fed `(y, blockColor, solid, sky, block)`
  per block and closes runs exactly like the spike (split on color change, up to 8 solid segments x 3 color layers,
  light just above top and below bottom; the block above is the previous loop iteration).
- Gotcha: `blockColor` only comes from faces that were actually drawn (`ResourceModelRenderer`, ~line 122 and the
  cave filter ~line 200), so enclosed stone reads as alpha 0. Solidity must come from the block state
  (not air, or `getProperties().isCulling()`), not from `blockColor.a`. Hidden blocks' color doesn't matter; exposed
  faces are drawn, so tops and sides get real, biome-tinted colors (fixes the spike's fixed-tint gap for free).
- Caves: air that BlueMap treats as cave (`ExtendedBlock.java` ~line 161, `remove-caves-below-y`, sky light 0)
  counts as solid, which is the spike's sealed-cave fill using BlueMap's own rule.
- Hand-off: `TileMetaConsumer` (`C/map/TileMetaConsumer.java`) is a one-method functional interface. Add
  `default boolean wantsColumns()` returning false and `default void column(int x, int z, LodColumn col)`. Only build
  columns when asked, so maps without LOD pay nothing. `renderTopOnly` maps break early and get one segment; fine.
- `BmMap.renderTile` (`C/map/BmMap.java:142`) passes `lowresTileManager` today; pass a small composite consumer
  (lowres + lod). `unrenderTile` (`:156`, `HiresModelManager.unrender`) must clear columns the same way.
- Hires tiles are 32x32 with offset 2, sections are 64x64 world-aligned, so one section is fed by 3x3 tiles.
  Columns land in a cached section like `LowresLayer.setPixel`; render threads run in parallel, so mirror its
  `ConcurrentHashMap` + synchronized save.

## 2. Storage

- `C/storage/MapStorage.java`: add `GridStorage lodSections(int level)` and `ItemStorage lodIndex()`.
- `C/storage/KeyedMapStorage.java`: keys `bluemap:lod/<L>` (Compression.GZIP) and `bluemap:lod-index`. SQL storage
  inherits this.
- `C/storage/file/FileMapStorage.java` keeps explicit fields (see `lowresGridStorages`, ~line 72): add a matching
  `LoadingCache<Integer, GridStorage>` under `lod/<L>/`, `.bin` + gzip.
- Delete paths: `MapPurgeTask` and `StorageDeleteTask` (`common/.../rendermanager/`) must cover the new keys.
- Borders: the spike bakes a 1-column border from neighbours. Keep that, but on save read neighbour edges from the
  section cache/storage, and mark a neighbour dirty when this section's edge columns changed.
- Index: the spike's `index.json` lists every section. Server writes it on save for milestone 1; later replace with a
  4-bit child mask in each section header plus a short root list, so it scales.

## 3. Merge step (cascade)

- New `C/map/lod/` package: `LodColumn`, `LodSection` (encode/decode LOD2), `LodLayer` (cache, pending, save),
  `LodManager` (implements the column side of the consumer, owns layers 0..maxLevel).
- Copy the `LowresLayer` pattern (`C/map/lowres/LowresLayer.java`: `setPixel` ~228, `save` ~102, `saveTile` -> 
  `nextLayer.set` ~139-200): when a level-L section saves, recompute only its 32x32 quadrant of the parent with the
  spike's majority merge (`mergeColumns`, `extract.mjs` ~244), mark the parent pending. Saves ripple up level by level.
- Hook into `BmMap.save()` (`:171`) next to `lowresTileManager.save()`.
- Port `mergeColumns` straight, then unit-test Java vs JS on the same input columns (golden files from the spike).

## 4. Serving and settings

- `common/.../config/MapConfig.java` (next to `lodCount`/`lodFactor`, ~line 101): `lod-enabled` (false),
  `lod-max-level` (7, i.e. 8192-block sections). Through `MapSettings` into `MapSettingsSerializer.java:66` as a
  `"lod"` block in the map's `settings.json`.
- `common/.../web/MapStorageRequestHandler.java:49`: add a pattern for `lod/<L>/x..z..` and `lod/index.json`.
  External webservers reading file storage need nothing; `common/webapp/public/sql.php` needs the same route.

## 5. Viewer (where lowres sits today)

- New `W/map/lod/`: `LodManager.js` (quadtree selection, LRU/GPU eviction, upload budget), `lod.worker.js`
  (fetch + decode + mesh), `LodMaterial` (BlueMap's lighting uniforms + the `hiresTileMap` discard). Port from
  `lod-spike/viewer/main.js` and `mesher.worker.js`. Vite handles `new Worker(new URL(...), {type: "module"})`.
- `W/map/Map.js`: read `settings.lod` (~line 193), build the LOD manager in `load()` beside lowres (~142), drive it
  from `loadMapArea` (~239) with the camera instead of a ring size.
- `W/MapViewer.js` `render()` (~319): render the LOD scene in place of the lowres loop (keep the far-plane trick and
  the scene shift for precision), then hires on top. Lowres keeps rendering when LOD is off or in flat view.
- Raycast (`MapViewer.js` ~200-270) uses lowres scenes for clicks/popups; add the LOD scene (or keep lowres hidden
  but raycastable at first).
- Renderer color space: BlueMap's ShaderMaterials already output raw; keep it that way (the spike's washed-out fix).
- UI: reuse the lowres distance slider as a quality slider (error px) when LOD is on.

## Milestones

**M1 (first, go/no-go): server writes LOD data from real renders.** Steps 1-3 plus the file-storage part of 2.
Render Will's single-player save with the CLI (`implementations/cli`), copy the spike viewer to a scratch folder,
point its URL function and index at the map's `lod/` folder, and compare against `extract.mjs` output for the same
area: section count, KB per section, render time per tile vs LOD off, and a visual diff. No webapp changes.
Done when: same look as the spike, tile render time up by less than ~15%, storage within ~20% of the spike.

**M2: webapp integration.** Step 5 + the serving route. Can start in parallel with M1, developing against spike
data copied into BlueMap's folder layout, since the format is frozen.

**M3: complete the plumbing.** SQL storage + `sql.php`, purge/delete, config docs, child-mask index, neighbour
border updates under incremental renders (edit a chunk in-game, check the section and its parents update).

**M4: polish.** Water translucency pass, prefetch for fast flight, level fading, iGPU/phone check, then decide if
lowres can be retired.

## Parallel tracks ("orchestrate")

- Track A (Java, M1): producer, `C/map/lod/`, storage, cascade, CLI render on the single-player save.
- Track B (JS, M2): port viewer into `W/map/lod/` against spike data in BlueMap's layout.
- Shared first step: `lod-format.md` (LOD2 layout, file paths, index), owned by whichever starts first.
- Don't touch `lod-spike` while its thread is still polishing; port from a snapshot and note the commit-less state.
- Both tracks branch off `local-fixes` (e.g. `lod/server`, `lod/viewer`), merged into `lod` when M1 and M2 pass.

## Risks

- Full re-render needed to populate LOD on existing maps (12h-scale on the server, per the radius-update fix notes).
  Mitigation later: an "lod-only" pass that skips hires model building.
- Border/neighbour bookkeeping under parallel incremental renders is the easiest place for subtle bugs.
- Wide fork divergence (core render, storage, webapp); keep the hooks small so rebases onto new upstream tags stay easy.
- Thin-feature merge quality (walls, trees) still open; the spike's `MERGE=union` is there for comparison.
