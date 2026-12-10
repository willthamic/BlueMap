# 3D LOD for BlueMap: work in progress

Distant Horizons style far terrain for the web map: per-column stacks of solid segments, 64x64 column sections,
2x2 merged coarser levels, meshed in Web Workers in the browser. Plan: `notes/lod-integration.md`. Design and spike
results: `notes/lod-engine.md`. This folder is dev scaffolding for the `lod` branch, not part of BlueMap itself.

- `spike/`: the standalone prototype (snapshot of 2026-12-10). `tools/extract.mjs` reads `.mca` region files
  directly and writes sections; `viewer/` is a three.js viewer with worker meshing and quadtree selection.
  Run: `npm install` in `spike/`, `node tools/extract.mjs <world>/region <colors.json> out`,
  `python3 tools/serve.py`, open `viewer/index.html`. `colors.json` comes from `tools/colors.py <client.jar>`.

## Status

**M1 server side: written, never compiled.** The machine it was written on had no JDK 25.

- `core/.../map/lod/`
  - `LodColumnBuilder`: column runs, ported from `extract.mjs`.
  - `LodBlockColors`: unlit up-face texture colors, with biome tint.
  - `LodMerge`: majority 2x2 merge, ported from `mergeColumns`.
  - `LodSection`: LOD2 encode and decode.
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

**M2 viewer: not started.**

## Next steps

1. Build with JDK 25 (`./gradlew :cli:shadowJar` or the build task the CI uses) and fix compile errors.
2. Unit-test `LodMerge` and `LodColumnBuilder` against the JS on the same input. Port small cases from
   `extract.mjs` by hand, or dump JSON from it.
3. Render a test world with the CLI and `lod-enabled: true` in the map config. The output goes to
   `<webroot>/maps/<id>/lod/<L>/x../z...lod.gz` plus `lod/index.json`.
4. Point a copy of `spike/viewer` at that output. Its fetch URL is `${DATA}/${L}/${sx}_${sz}.bin.gz` and needs to
   become BlueMap's split-digit path (see `pathFromCoords` in `common/webapp/src/js/util/Utils.js`). Compare it
   against `extract.mjs` output for the same world: look, KB per section, and render time with LOD on and off.
5. Check whether the integrated webserver serves file storage maps through `MapStorageRequestHandler` or
   straight from disk. If straight from disk, `.lod` requests need the same `.gz` handling as `.prbm`.
6. M2: port the spike viewer into `common/webapp/src/js/map/lod/` and draw it in `MapViewer.render()` where the
   lowres loop is. See `notes/lod-integration.md` section 5.

## Things to double-check

- `LodBlockColors` takes each model's largest unrotated UP face. Sideways logs show their end texture, and fences
  or thin blocks below 25% coverage are dropped.
- Enclosed air with sky light 0 is filled in dimensions with skylight, the same as the spike's sealed-cave rule.
- On `render-top-only` maps the LOD column stops at the first opaque block, along with the hires loop.
- Every block now also does a color cache lookup and a light read. Measure the render time cost.
