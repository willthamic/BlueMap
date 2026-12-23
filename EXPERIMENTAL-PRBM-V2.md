# Experimental quad and packed hires tiles

This branch preserves the BlueMap 5.31 prototype ending at `1f4f2cad2ae70b9a81a64cf7d07fa004993a7276`, based on upstream `c648a8c2de4ba865c7338121946f66f22489d51c`. It is a reference implementation of quad storage, byte-lane delta encoding, quantized positions/UVs, packed light and worker decoding. It is not a port to the new webapp or an upstream-ready PR.

Start with `PRBMWriter.writeVersion2`, `PRBMLoader.decodePrwm`, `TileLoader.decodeTile` and `HiresVertexShader`. The fourteen implementation commits preserve the individual changes and their reasons. `hires-format-v2` is opt-in and defaults to false. Version 1 remains readable.

## Limits

- Use a separate copied map and webroot. Back up customized web files first: the update guard checks only a recorded `index.html` checksum; missing/legacy checksums do not protect edits, and an update can replace other customized files.
- Every served webapp must match this writer; custom hires shaders need the `PRBM_V2` path. Re-render tiles from earlier experimental v2 layouts, which used the same version byte with different representations. Do not mix those layouts.
- Positions round to 1/1024 block in X/Z and 1/512 in Y. Packed UVs can also lose precision. This is not bit-exact geometry or universal resource-pack equivalence.
- The worker can fall back to the main thread. Its compatibility checks do not establish support in the new webapp, every browser, or every third-party addon.

## Reproduce the checks

Use JDK 25 and Node 26.13.1 on a little-endian machine; initialize submodules first. From the repository root:

```sh
git submodule update --init
./gradlew --configure-on-demand --no-daemon --max-workers=2 '-Dorg.gradle.jvmargs=-Xmx1024m -XX:ActiveProcessorCount=2' :core:test :common:test :core:spotlessJavaCheck :common:spotlessJavaCheck :paper:build
cd common/webapp
node test/prbm-v2.mjs
node test/prbm-v2.mjs --fallback
```

The existing Java checks cover writer pairing, reused buffers, position/UV fallback, empty tiles and webapp checksums, including retry after failed extraction. The Node check feeds synthetic tiles through the real decoder, TileLoader and PRBMWorker (via worker_threads), covering byte lanes, the 65,536-vertex index boundary, transferred-buffer reuse, independent material groups and bounding spheres. It also forces worker-start failure to exercise the main-thread fallback. This is a source-level regression check, not a browser or GPU benchmark. Node's module-type warning and the intentional worker-start warning are expected.

## Historical measurement

On one retained 1,560-tile map, compressed hires storage fell from 175,769,293 to 44,327,780 bytes (74.8%). The measured maximum position displacement was 0.00048828125 block in X/Z and 0.0009536743 in Y; 7,262 of 198,406,764 measured UV components differed. None of 1,865,036 checked border pairs disagreed. These are December 10 prototype measurements, not a fresh performance run or a guarantee for arbitrary resource packs. No current-webapp compatibility is claimed.