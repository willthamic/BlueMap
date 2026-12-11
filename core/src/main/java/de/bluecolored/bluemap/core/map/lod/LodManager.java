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

import de.bluecolored.bluemap.core.logger.Logger;
import de.bluecolored.bluemap.core.storage.MapStorage;
import org.jetbrains.annotations.Nullable;

import java.io.IOException;
import java.io.Writer;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Collects per-column run data from hires renders into LOD sections, level 0 (one column per block)
 * up to {@code maxLevel} (one column per 2^maxLevel blocks), and keeps an index of existing sections.
 */
public class LodManager {

    private final MapStorage storage;
    private final LodLayer[] layers;
    private final AtomicBoolean indexChanged = new AtomicBoolean(false);
    private final List<SectionUpdateListener> sectionUpdateListeners = new CopyOnWriteArrayList<>();

    public LodManager(MapStorage storage, int maxLevel) {
        this.storage = storage;
        this.layers = new LodLayer[maxLevel + 1];
        for (int level = maxLevel; level >= 0; level--) {
            this.layers[level] = new LodLayer(
                    storage.lodSections(level), level,
                    level == maxLevel ? null : layers[level + 1],
                    () -> indexChanged.set(true),
                    this::onSectionSaved
            );
        }
        for (LodLayer layer : layers) layer.loadIndex();
    }

    /**
     * Called after a section was written or deleted, from the thread that saved it.
     */
    public void addSectionUpdateListener(SectionUpdateListener listener) {
        sectionUpdateListeners.add(listener);
    }

    public void removeSectionUpdateListener(SectionUpdateListener listener) {
        sectionUpdateListeners.remove(listener);
    }

    private void onSectionSaved(int level, int x, int z) {
        for (SectionUpdateListener listener : sectionUpdateListeners) listener.onSectionUpdate(level, x, z);
    }

    @FunctionalInterface
    public interface SectionUpdateListener {
        void onSectionUpdate(int level, int x, int z);
    }

    public int getMaxLevel() {
        return layers.length - 1;
    }

    public void setColumn(int x, int z, int @Nullable [] runs) {
        int sectionX = Math.floorDiv(x, LodSection.SIZE), sectionZ = Math.floorDiv(z, LodSection.SIZE);
        layers[0].set(sectionX, sectionZ, x - sectionX * LodSection.SIZE, z - sectionZ * LodSection.SIZE, runs);
    }

    public synchronized void save() {
        for (LodLayer layer : layers) layer.save();
        if (indexChanged.getAndSet(false) || !indexExists()) saveIndex();
    }

    public synchronized void discard() {
        for (LodLayer layer : layers) layer.discard();
    }

    private boolean indexExists() {
        try {
            return storage.lodIndex().exists();
        } catch (IOException ex) {
            return false;
        }
    }

    /**
     * Writes {@code {"section":64,"levels":[{"level":0,"sections":[[x,z],...]},...]}}.
     */
    private void saveIndex() {
        try {
            storage.lodIndex().write((Writer writer) -> {
                writer.write("{\"section\":" + LodSection.SIZE + ",\"levels\":[");
                for (int level = 0; level < layers.length; level++) {
                    if (level > 0) writer.write(',');
                    writer.write("{\"level\":" + level + ",\"sections\":[");
                    boolean first = true;
                    for (long key : layers[level].getIndex()) {
                        if (!first) writer.write(',');
                        first = false;
                        writer.write("[" + LodLayer.keyX(key) + "," + LodLayer.keyZ(key) + "]");
                    }
                    writer.write("]}");
                }
                writer.write("]}");
            });
        } catch (IOException ex) {
            indexChanged.set(true);
            Logger.global.logError("Failed to save the LOD index", ex);
        }
    }

}
