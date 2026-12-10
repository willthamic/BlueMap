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

import com.flowpowered.math.vector.Vector3f;
import de.bluecolored.bluemap.core.map.hires.block.color.BlockColorCalculator;
import de.bluecolored.bluemap.core.resources.ResourcePath;
import de.bluecolored.bluemap.core.resources.pack.resourcepack.ResourcePack;
import de.bluecolored.bluemap.core.resources.pack.resourcepack.blockstate.Variant;
import de.bluecolored.bluemap.core.resources.pack.resourcepack.model.Element;
import de.bluecolored.bluemap.core.resources.pack.resourcepack.model.Face;
import de.bluecolored.bluemap.core.resources.pack.resourcepack.model.Model;
import de.bluecolored.bluemap.core.resources.pack.resourcepack.model.TextureVariable;
import de.bluecolored.bluemap.core.resources.pack.resourcepack.texture.Texture;
import de.bluecolored.bluemap.core.util.Direction;
import de.bluecolored.bluemap.core.util.math.Color;
import de.bluecolored.bluemap.core.world.BlockState;
import de.bluecolored.bluemap.core.world.block.BlockNeighborhood;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Unlit LOD colors per block. The hires pass's block color can't be used: it only comes from visible top faces
 * and has the light baked in. Here: the up-face texture color of the block's model, weighted by how much of the
 * block the face covers, biome-tinted where the model is tinted. Cross plants, crops and other models without an
 * up face are transparent. Not thread safe: one instance per render pass (render passes are per thread).
 */
public class LodBlockColors {

    private static final float MIN_ALPHA = 64f / 255f;

    private record Base(float r, float g, float b, float a, boolean tinted) {}
    private static final Base NONE = new Base(0, 0, 0, 0, false);

    private final ResourcePack resourcePack;
    private final BlockColorCalculator colorCalculator;
    private final Map<BlockState, Base> cache = new HashMap<>();
    private final List<Variant> variants = new ArrayList<>();
    private final Color tint = new Color();
    private BlockState tintState;

    /**
     * Biome tints are looked up once per block state per column (deep water would otherwise blend biomes per block).
     */
    public void startColumn() {
        tintState = null;
    }

    public LodBlockColors(ResourcePack resourcePack) {
        this.resourcePack = resourcePack;
        this.colorCalculator = resourcePack.createBlockColorCalculator();
    }

    /**
     * @return packed RGBA (r in the low byte), 0 if the block is not part of an LOD run
     */
    public int color(BlockNeighborhood block) {
        BlockState state = block.getBlockState();
        if (state.isAir()) return 0;

        Base base = cache.computeIfAbsent(state, this::compute);
        if (base.a <= 0 && (state.isWaterlogged() || block.getProperties().isAlwaysWaterlogged())) {
            state = BlockState.WATER;
            base = cache.computeIfAbsent(state, this::compute);
        }
        if (base.a <= 0) return 0;

        float r = base.r, g = base.g, b = base.b;
        if (base.tinted) {
            if (!state.equals(tintState)) {
                colorCalculator.getBlockColor(block, state, tint);
                tintState = state;
            }
            r *= tint.r;
            g *= tint.g;
            b *= tint.b;
        }
        return pack(r, g, b, base.a);
    }

    private Base compute(BlockState state) {
        var stateResource = resourcePack.getBlockState(state);
        if (stateResource == null) return NONE;

        variants.clear();
        stateResource.forEach(state, 0, 0, 0, variants::add);

        float r = 0, g = 0, b = 0, a = 0;
        boolean tinted = false, liquid = false;
        for (Variant variant : variants) {
            Model model = variant.getModel().getResource(resourcePack.getModels()::get);
            if (model == null) continue;

            Texture texture;
            float coverage;
            TextureVariable still = model.getTextures().get("still");
            if (still != null) {
                texture = texture(model, still);
                coverage = 1;
                tinted = true;
                liquid = true;
            } else {
                Element[] elements = model.getElements();
                if (elements == null) continue;
                Face best = null;
                float bestArea = 0;
                for (Element element : elements) {
                    if (element.getRotation().getAngle() != 0) continue;
                    Face up = element.getFaces().get(Direction.UP);
                    if (up == null) continue;
                    Vector3f from = element.getFrom(), to = element.getTo();
                    float area = Math.abs((to.getX() - from.getX()) * (to.getZ() - from.getZ())) / 256f;
                    if (area > bestArea) {
                        bestArea = area;
                        best = up;
                    }
                }
                if (best == null) continue;
                texture = texture(model, best.getTexture());
                coverage = Math.min(1, bestArea);
                if (best.getTintindex() >= 0) tinted = true;
            }
            if (texture == null) continue;

            Color c = texture.getColorStraight();
            if (c == null) continue;
            float weight = c.a * coverage;
            r += c.r * weight;
            g += c.g * weight;
            b += c.b * weight;
            a += weight;
        }

        if (a < MIN_ALPHA) return NONE;
        r /= a;
        g /= a;
        b /= a;
        // leaves and other cutout textures with mostly opaque pixels count as solid, like the spike's colors.py
        float alpha = liquid ? Math.min(a, 1) : (a > 0.5f ? 1 : a);
        return new Base(r, g, b, alpha, tinted);
    }

    private Texture texture(Model model, TextureVariable variable) {
        ResourcePath<Texture> path = variable.getTexturePath(key -> model.getTextures().get(key));
        return path == null ? null : path.getResource(resourcePack.getTextures()::get);
    }

    private static int pack(float r, float g, float b, float a) {
        return (byte8(a) << 24) | (byte8(b) << 16) | (byte8(g) << 8) | byte8(r);
    }

    private static int byte8(float v) {
        return Math.max(0, Math.min(255, Math.round(v * 255)));
    }

}
