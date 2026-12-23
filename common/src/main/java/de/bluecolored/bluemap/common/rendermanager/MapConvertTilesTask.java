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
package de.bluecolored.bluemap.common.rendermanager;

import de.bluecolored.bluemap.common.debug.DebugDump;
import de.bluecolored.bluemap.core.logger.Logger;
import de.bluecolored.bluemap.core.map.BmMap;
import de.bluecolored.bluemap.core.map.hires.PRBMConverter;
import de.bluecolored.bluemap.core.storage.GridStorage;
import de.bluecolored.bluemap.core.storage.compression.CompressedInputStream;
import lombok.Getter;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Stream;

/**
 * Rewrites the saved version 1 hires tiles of a map as version 2, in place.
 * Not serializable on purpose: a BlueMap without this task could not read the saved task-queue anymore.
 * Tiles that are already converted are skipped, so running it again continues an interrupted conversion.
 */
public final class MapConvertTilesTask implements MapRenderTask {

    private static final int BATCH_SIZE = 32;

    @Getter private final BmMap map;

    private List<GridStorage.Cell> tiles;
    private int nextTile;
    private volatile boolean hasMoreWork = true;
    private volatile boolean cancelled = false;
    private volatile double progress = 0;

    private final AtomicInteger done = new AtomicInteger(), converted = new AtomicInteger(), failed = new AtomicInteger();

    public MapConvertTilesTask(BmMap map) {
        this.map = Objects.requireNonNull(map);
    }

    @Override
    public void doWork() throws IOException {
        List<GridStorage.Cell> batch;
        synchronized (this) {
            if (!hasMoreWork()) return;
            if (tiles == null) {
                try (Stream<GridStorage.Cell> stream = map.getStorage().hiresTiles().stream()) {
                    tiles = stream.toList();
                }
            }
            int end = Math.min(nextTile + BATCH_SIZE, tiles.size());
            batch = tiles.subList(nextTile, end);
            nextTile = end;
            if (nextTile >= tiles.size()) hasMoreWork = false;
        }

        for (GridStorage.Cell tile : batch) {
            if (cancelled) return;
            try {
                if (convert(tile)) converted.incrementAndGet();
            } catch (IOException | RuntimeException ex) {
                failed.incrementAndGet();
                Logger.global.logError("Failed to convert hires tile (" + tile.getX() + ", " + tile.getZ() + ") of map '" + map.getId() + "', it is left as it was", ex);
            }
            int count = done.incrementAndGet();
            progress = (double) count / tiles.size();
            if (count == tiles.size()) logResult();
        }
    }

    private void logResult() {
        Logger.global.logInfo("Converted %d hires tiles of map '%s' (%d were already converted, %d failed)".formatted(
                converted.get(), map.getId(), tiles.size() - converted.get() - failed.get(), failed.get()));
    }

    private static boolean convert(GridStorage.Cell tile) throws IOException {
        byte[] version1;
        try (CompressedInputStream compressed = tile.read()) {
            if (compressed == null) return false;
            try (InputStream in = compressed.decompress()) {
                int version = in.read();
                if (version == 2) return false;
                byte[] rest = in.readAllBytes();
                version1 = new byte[rest.length + 1];
                version1[0] = (byte) version;
                System.arraycopy(rest, 0, version1, 1, rest.length);
            }
        }

        byte[] version2 = PRBMConverter.toVersion2(version1);
        tile.write((OutputStream out) -> out.write(version2));
        return true;
    }

    @Override
    public boolean hasMoreWork() {
        return hasMoreWork && !cancelled;
    }

    @Override
    @DebugDump
    public double estimateProgress() {
        return progress;
    }

    @Override
    public void cancel() {
        cancelled = true;
    }

    @Override
    public boolean contains(RenderTask task) {
        return task == this || task instanceof MapConvertTilesTask other && map.equals(other.map);
    }

    @Override
    public String getDescription() {
        return "converting the hires tiles of map '%s'".formatted(map.getId());
    }

}
