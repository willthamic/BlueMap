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

import com.flowpowered.math.vector.Vector2i;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import de.bluecolored.bluemap.core.util.Grid;

import java.io.IOException;
import java.io.Writer;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.concurrent.ConcurrentHashMap;

/**
 * The hires tiles that have been rendered into the LOD data. A map can have tiles without LOD data: rendered before LOD
 * was turned on, or kept because their chunks couldn't be rendered again. The web map draws lowres there, and needs to
 * know where that is instead of guessing it from the terrain.
 */
public class LodCoverage {

    private final Grid tileGrid;
    private final Set<Long> tiles = ConcurrentHashMap.newKeySet();
    // tiles set while the saved sections are still being scanned, which know better than the scan
    private final Set<Long> changedDuringScan = ConcurrentHashMap.newKeySet();
    private volatile boolean complete = false;

    public LodCoverage(Grid tileGrid) {
        this.tileGrid = tileGrid;
    }

    /**
     * @return false while it isn't known for all saved sections yet
     */
    public boolean isComplete() {
        return complete;
    }

    /**
     * @return true if this changed something
     */
    public synchronized boolean set(int tileX, int tileZ, boolean covered) {
        long key = LodLayer.key(tileX, tileZ);
        if (!complete) changedDuringScan.add(key);
        return covered ? tiles.add(key) : tiles.remove(key);
    }

    public boolean isCovered(int tileX, int tileZ) {
        return tiles.contains(LodLayer.key(tileX, tileZ));
    }

    /**
     * Adds the tiles that have columns in this saved level 0 section.
     */
    public synchronized void addScanned(LodSection section) {
        int minX = section.getX() * LodSection.SIZE, minZ = section.getZ() * LodSection.SIZE;
        for (int cz = 0; cz < LodSection.SIZE; cz++) {
            for (int cx = 0; cx < LodSection.SIZE; cx++) {
                if (section.get(cx, cz) == null) continue;
                long key = LodLayer.key(tileGrid.getCellX(minX + cx), tileGrid.getCellY(minZ + cz));
                if (!changedDuringScan.contains(key)) tiles.add(key);
            }
        }
    }

    public synchronized void finishScan() {
        complete = true;
        changedDuringScan.clear();
    }

    /**
     * Writes {@code {"size":[32,32],"offset":[2,2],"rows":[[z,x0,x1,x2,x3,...],...]}}, each row with the ranges
     * x0 to x1, x2 to x3, ... (inclusive) of covered tiles.
     */
    public void write(Writer writer) throws IOException {
        Vector2i size = tileGrid.getGridSize(), offset = tileGrid.getOffset();
        writer.write("{\"size\":[" + size.getX() + "," + size.getY() + "],\"offset\":[" + offset.getX() + "," + offset.getY() + "],\"rows\":[");

        TreeMap<Integer, TreeSet<Integer>> rows = new TreeMap<>();
        for (long key : tiles) rows.computeIfAbsent(LodLayer.keyZ(key), z -> new TreeSet<>()).add(LodLayer.keyX(key));

        boolean first = true;
        for (var row : rows.entrySet()) {
            if (!first) writer.write(',');
            first = false;
            writer.write("[" + row.getKey());
            Integer last = null;
            for (int x : row.getValue()) {
                if (last == null) {
                    writer.write("," + x);
                } else if (x != last + 1) {
                    writer.write("," + last + "," + x);
                }
                last = x;
            }
            writer.write("," + last + "]");
        }
        writer.write("]}");
    }

    /**
     * Reads what {@link #write(Writer)} wrote.
     * @return false if it is missing or for another tile size, then the saved sections have to be scanned
     */
    public synchronized boolean read(JsonElement json) {
        if (json == null || !json.isJsonObject()) return false;
        JsonObject object = json.getAsJsonObject();
        if (!readVector(object.getAsJsonArray("size")).equals(tileGrid.getGridSize())) return false;
        if (!readVector(object.getAsJsonArray("offset")).equals(tileGrid.getOffset())) return false;

        for (JsonElement element : object.getAsJsonArray("rows")) {
            JsonArray row = element.getAsJsonArray();
            int z = row.get(0).getAsInt();
            for (int i = 1; i + 1 < row.size(); i += 2) {
                for (int x = row.get(i).getAsInt(); x <= row.get(i + 1).getAsInt(); x++) tiles.add(LodLayer.key(x, z));
            }
        }
        complete = true;
        return true;
    }

    private static Vector2i readVector(JsonArray array) {
        return new Vector2i(array.get(0).getAsInt(), array.get(1).getAsInt());
    }

}
