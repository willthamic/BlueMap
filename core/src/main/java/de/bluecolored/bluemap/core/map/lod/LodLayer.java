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
package de.bluecolored.bluemap.core.map.lod;

import com.github.benmanes.caffeine.cache.LoadingCache;
import de.bluecolored.bluemap.core.logger.Logger;
import de.bluecolored.bluemap.core.storage.GridStorage;
import de.bluecolored.bluemap.core.storage.compression.CompressedInputStream;
import de.bluecolored.bluemap.core.util.Caches;
import org.jetbrains.annotations.Nullable;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

/**
 * All sections of one LOD level. Changes are collected and written on {@link #save()},
 * which also merges each saved section into its quarter of the parent section on the next level.
 */
public class LodLayer {

    private static final int MAX_PENDING = 200;
    private static final int SIZE = LodSection.SIZE;
    private static final int HALF = SIZE / 2;

    private final GridStorage storage;
    private final int level;
    @Nullable private final LodLayer nextLayer;
    private final Runnable onIndexChange;
    private final LodManager.SectionUpdateListener onSaved;

    private final LoadingCache<Long, LodSection> weakInstanceCache;
    private final LoadingCache<Long, LodSection> cache;
    private final Map<Long, LodSection> pending = new ConcurrentHashMap<>();
    private final Set<Long> index = ConcurrentHashMap.newKeySet();

    public LodLayer(
            GridStorage storage, int level, @Nullable LodLayer nextLayer,
            Runnable onIndexChange, LodManager.SectionUpdateListener onSaved
    ) {
        this.storage = storage;
        this.level = level;
        this.nextLayer = nextLayer;
        this.onIndexChange = onIndexChange;
        this.onSaved = onSaved;

        // one instance per section while it is referenced anywhere
        this.weakInstanceCache = Caches.with()
                .weakValues()
                .build(this::load);
        this.cache = Caches.with()
                .softValues()
                .maximumSize(500)
                .expireAfterAccess(1, TimeUnit.MINUTES)
                .build(weakInstanceCache::get);
    }

    public int getLevel() {
        return level;
    }

    public Set<Long> getIndex() {
        return index;
    }

    /**
     * Fills the index of existing sections from storage.
     */
    public void loadIndex() {
        index.clear();
        try (var cells = storage.stream()) {
            cells.forEach(cell -> index.add(key(cell.getX(), cell.getZ())));
        } catch (IOException ex) {
            Logger.global.logError("Failed to list LOD sections (level " + level + ")", ex);
        }
    }

    public void set(int sectionX, int sectionZ, int cx, int cz, int @Nullable [] runs) {
        long key = key(sectionX, sectionZ);
        LodSection section = cache.get(key);
        section.set(cx, cz, runs);
        if (section.isModified()) {
            pending.put(key, section);
            if (pending.size() >= MAX_PENDING) save();
        }
    }

    public synchronized void save() {
        if (storage.isClosed()) return;

        // neighbours of sections whose edge changed get rewritten too, to refresh their border copy
        while (!pending.isEmpty()) {
            List<Long> keys = new ArrayList<>(pending.keySet());
            for (long key : keys) {
                LodSection section = pending.remove(key);
                if (section == null) continue;
                boolean edge = section.isEdgeModified();
                if (!saveSection(key, section)) continue;
                if (edge) {
                    for (int dz = -1; dz <= 1; dz++) {
                        for (int dx = -1; dx <= 1; dx++) {
                            if (dx == 0 && dz == 0) continue;
                            long n = key(section.getX() + dx, section.getZ() + dz);
                            if (!index.contains(n) || pending.containsKey(n)) continue;
                            LodSection ns = cache.get(n);
                            ns.markModified();
                            pending.put(n, ns);
                        }
                    }
                }
            }
        }
    }

    public synchronized void discard() {
        pending.clear();
        cache.invalidateAll();
        weakInstanceCache.invalidateAll();
    }

    private boolean saveSection(long key, LodSection section) {
        boolean empty;
        try {
            synchronized (section) {
                if (!section.isModified()) return true;
                section.clearModified();
                empty = section.isEmpty();
                if (empty) {
                    storage.delete(section.getX(), section.getZ());
                } else {
                    storage.write(section.getX(), section.getZ(), (OutputStream out) -> section.write(out, level, this::existing));
                }
            }
        } catch (IOException ex) {
            section.markModified();
            Logger.global.logError("Failed to save LOD section " + section.getX() + "," + section.getZ() + " (level " + level + ")", ex);
            return false;
        }

        boolean indexChanged = empty ? index.remove(key) : index.add(key);
        if (indexChanged) onIndexChange.run();
        onSaved.onSectionUpdate(level, section.getX(), section.getZ());

        if (nextLayer != null) mergeIntoNext(section);
        return true;
    }

    private void mergeIntoNext(LodSection section) {
        int parentX = Math.floorDiv(section.getX(), 2), parentZ = Math.floorDiv(section.getZ(), 2);
        int offsetX = Math.floorMod(section.getX(), 2) * HALF, offsetZ = Math.floorMod(section.getZ(), 2) * HALF;
        int parentLevel = level + 1;
        int step = 1 << parentLevel;
        int maxRuns = LodMerge.maxRuns(parentLevel);
        int[][] kids = new int[4][];
        for (int pz = 0; pz < HALF; pz++) {
            for (int px = 0; px < HALF; px++) {
                kids[0] = section.get(px * 2, pz * 2);
                kids[1] = section.get(px * 2 + 1, pz * 2);
                kids[2] = section.get(px * 2, pz * 2 + 1);
                kids[3] = section.get(px * 2 + 1, pz * 2 + 1);
                int[] merged = LodMerge.mergeColumns(kids, step, maxRuns);
                nextLayer.set(parentX, parentZ, offsetX + px, offsetZ + pz, merged);
            }
        }
    }

    private @Nullable LodSection existing(int x, int z) {
        long key = key(x, z);
        LodSection loaded = weakInstanceCache.getIfPresent(key);
        if (loaded != null) return loaded;
        return index.contains(key) ? cache.get(key) : null;
    }

    private LodSection load(long key) {
        int x = keyX(key), z = keyZ(key);
        try (CompressedInputStream in = storage.read(x, z)) {
            if (in != null) {
                try (InputStream data = in.decompress()) {
                    return LodSection.read(data, x, z);
                }
            }
        } catch (IOException ex) {
            Logger.global.logError("Failed to load LOD section " + x + "," + z + " (level " + level + ")", ex);
        }
        return new LodSection(x, z);
    }

    static long key(int x, int z) {
        return ((long) x << 32) | (z & 0xFFFFFFFFL);
    }

    static int keyX(long key) {
        return (int) (key >> 32);
    }

    static int keyZ(long key) {
        return (int) key;
    }

}
