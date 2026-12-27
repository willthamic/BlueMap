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

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import de.bluecolored.bluemap.core.storage.compression.Compression;
import de.bluecolored.bluemap.core.storage.file.FileMapStorage;
import de.bluecolored.bluemap.core.util.Grid;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.StringWriter;
import java.io.Writer;
import java.nio.file.Path;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

public class LodCoverageTest {

    private static final Grid TILES = new Grid(32, 2);
    private static final int[] RUNS = {70, -64, 0xFF102030, 240, 0, 0xFF102030};

    private static void renderTile(LodManager lod, int tileX, int tileZ) {
        for (int x = TILES.getCellMinX(tileX); x <= TILES.getCellMaxX(tileX); x++)
            for (int z = TILES.getCellMinY(tileZ); z <= TILES.getCellMaxY(tileZ); z++)
                lod.setColumn(x, z, RUNS);
        lod.setTileCovered(tileX, tileZ, true);
    }

    private static String json(LodCoverage coverage) throws Exception {
        StringWriter writer = new StringWriter();
        coverage.write(writer);
        return writer.toString();
    }

    private static void waitForScan(LodManager lod) throws Exception {
        for (int i = 0; i < 500 && !lod.getCoverage().isComplete(); i++) Thread.sleep(10);
        assertTrue(lod.getCoverage().isComplete());
    }

    @Test
    public void writesRangesAndReadsThemBack() throws Exception {
        LodCoverage coverage = new LodCoverage(TILES);
        for (int x : new int[]{-3, -2, 0, 5, 6, 7}) coverage.set(x, -1, true);
        coverage.set(4, 2, true);
        String json = json(coverage);
        assertEquals("{\"size\":[32,32],\"offset\":[2,2],\"rows\":[[-1,-3,-2,0,0,5,7],[2,4,4]]}", json);

        LodCoverage read = new LodCoverage(TILES);
        assertTrue(read.read(JsonParser.parseString(json)));
        assertEquals(json, json(read));
        assertFalse(new LodCoverage(new Grid(16, 2)).read(JsonParser.parseString(json)));
        assertFalse(new LodCoverage(TILES).read(null));
    }

    @Test
    public void survivesRestartsAndUpgrades(@TempDir Path folder) throws Exception {
        FileMapStorage storage = new FileMapStorage(folder, Compression.GZIP, false);
        LodManager lod = new LodManager(storage, 2, TILES);
        waitForScan(lod);
        AtomicInteger updates = new AtomicInteger();
        lod.addCoverageUpdateListener(updates::incrementAndGet);

        renderTile(lod, 0, 0);
        renderTile(lod, 1, 0);
        renderTile(lod, -2, -1);
        lod.save();
        lod.save();
        assertEquals(1, updates.get());

        String expected = "{\"size\":[32,32],\"offset\":[2,2],\"rows\":[[-1,-2,-2],[0,0,1]]}";
        assertEquals(expected, json(new LodManager(storage, 2, TILES).getCoverage()));

        // an index saved by a version that didn't write the tiles yet
        JsonObject index;
        try (var in = storage.lodIndex().read()) {
            index = JsonParser.parseString(new String(in.decompress().readAllBytes())).getAsJsonObject();
        }
        index.remove("tiles");
        storage.lodIndex().write((Writer writer) -> writer.write(index.toString()));
        LodManager upgraded = new LodManager(storage, 2, TILES);
        waitForScan(upgraded);
        assertEquals(expected, json(upgraded.getCoverage()));
    }

    @Test
    public void scanDoesNotOverrideNewerChanges() {
        LodSection section = new LodSection(0, 0);
        section.set(10, 10, RUNS);
        section.set(40, 10, RUNS);
        LodCoverage coverage = new LodCoverage(TILES);
        coverage.set(0, 0, false);
        coverage.addScanned(section);
        coverage.finishScan();
        assertFalse(coverage.isCovered(0, 0));
        assertTrue(coverage.isCovered(1, 0));
    }

}
