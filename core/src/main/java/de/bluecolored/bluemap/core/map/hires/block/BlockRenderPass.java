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
package de.bluecolored.bluemap.core.map.hires.block;

import com.flowpowered.math.vector.Vector3i;
import de.bluecolored.bluemap.core.map.TextureGallery;
import de.bluecolored.bluemap.core.map.TileMetaConsumer;
import de.bluecolored.bluemap.core.map.lod.LodBlockColors;
import de.bluecolored.bluemap.core.map.lod.LodColumnBuilder;
import de.bluecolored.bluemap.core.map.hires.RenderPass;
import de.bluecolored.bluemap.core.map.hires.RenderSettings;
import de.bluecolored.bluemap.core.map.hires.TileModelView;
import de.bluecolored.bluemap.core.resources.pack.resourcepack.ResourcePack;
import de.bluecolored.bluemap.core.util.math.Color;
import de.bluecolored.bluemap.core.world.Chunk;
import de.bluecolored.bluemap.core.world.World;
import de.bluecolored.bluemap.core.world.block.Block;
import de.bluecolored.bluemap.core.world.block.BlockNeighborhood;

public class BlockRenderPass implements RenderPass {

    private static final int FULL_LIGHT = 15 << 4;

    private final ResourcePack resourcePack;
    private final RenderSettings renderSettings;
    private final BlockStateModelRenderer blockRenderer;
    private final LodBlockColors lodColors;
    private final LodColumnBuilder lodColumn = new LodColumnBuilder();

    public BlockRenderPass(ResourcePack resourcePack, TextureGallery textureGallery, RenderSettings renderSettings) {
        this.resourcePack = resourcePack;
        this.renderSettings = renderSettings;
        this.blockRenderer = new BlockStateModelRenderer(resourcePack, textureGallery, renderSettings);
        this.lodColors = new LodBlockColors(resourcePack);
    }

    @Override
    public void render(World world, Vector3i modelMin, Vector3i modelMax, Vector3i modelAnchor, TileModelView model, TileMetaConsumer tileMetaConsumer) {
        int maxHeight, minY, maxY;
        double topBlockLight;
        Color columnColor = new Color(), blockColor = new Color();
        BlockNeighborhood block = new BlockNeighborhood(new Block(world, 0, 0, 0), resourcePack, renderSettings, world.getDimensionType());
        boolean lod = tileMetaConsumer.wantsColumns();
        boolean fillCaves = world.getDimensionType().hasSkylight();
        int plant = 0, plantY = 0;

        int x, y, z;
        for (x = modelMin.getX(); x <= modelMax.getX(); x++) {
            for (z = modelMin.getZ(); z <= modelMax.getZ(); z++) {

                maxHeight = Integer.MIN_VALUE;
                topBlockLight = 0;

                columnColor.set(0, 0, 0, 0, true);
                lodColumn.reset();
                lodColors.startColumn();
                plant = 0;

                if (renderSettings.isInsideRenderBoundaries(x, z)) {
                    Chunk chunk = world.getChunkAtBlock(x, z);
                    minY = Math.max(modelMin.getY(), chunk.getMinY(x, z));
                    maxY = Math.min(modelMax.getY(), chunk.getMaxY(x, z));

                    for (y = maxY; y >= minY; y--) {
                        block.set(x, y, z);

                        // LOD column: every block, independent of render bounds and top-only culling below
                        if (lod) {
                            if (block.isInsideRenderBounds()) {
                                var light = block.getLightData();
                                int packedLight = (light.getSkyLight() << 4) | light.getBlockLight();
                                int color = lodColors.color(block);
                                // a plant has no run, it tints the top of the block it stands on
                                if (color != 0 && plant != 0 && plantY == y + 1) color = LodBlockColors.blendPlant(color, plant);
                                plant = lodColors.plantColor();
                                plantY = y;
                                boolean sealed = color == 0 && fillCaves && light.getSkyLight() == 0;
                                lodColumn.add(y, color, lodColors.sideColor(), packedLight, sealed);
                            } else {
                                lodColumn.add(y, 0, 0, FULL_LIGHT, false);
                            }
                        }

                        if (!block.isInsideRenderBounds()) continue;

                        model.initialize();

                        blockRenderer.render(block, model, blockColor);

                        //update topBlockLight
                        topBlockLight = Math.max(topBlockLight, block.getBlockLightLevel() * (1 - columnColor.a));

                        // move block-model to correct position
                        model.translate(x - modelAnchor.getX(), y - modelAnchor.getY(), z - modelAnchor.getZ());

                        //update color and height (only if not 100% translucent)
                        if (blockColor.a > 0) {
                            if (maxHeight < y) maxHeight = y;
                            columnColor.underlay(blockColor.premultiplied());
                        }

                        // top-only maps stop here, so their LOD columns end at the first opaque block
                        if (renderSettings.isRenderTopOnly() && blockColor.a > 0.999 && block.getProperties().isCulling())
                            break;
                    }
                }

                if (maxHeight == Integer.MIN_VALUE)
                    maxHeight = 0;

                tileMetaConsumer.set(x, z, columnColor, maxHeight, (int) topBlockLight);
                if (lod) tileMetaConsumer.setColumn(x, z, lodColumn.build());
            }
        }
    }
}
