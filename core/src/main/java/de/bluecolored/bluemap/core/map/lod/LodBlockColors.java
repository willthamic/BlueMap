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
import com.flowpowered.math.vector.Vector3i;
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
import de.bluecolored.bluemap.core.util.math.VectorM3f;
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
 * up face are transparent. Each block also gets a side color from the same element's side faces (dirt for grass
 * blocks), read with {@link #sideColor()} after {@link #color}. Plants (cross models: grass, flowers) have no run of
 * their own; {@link #plantColor()} gives their color to blend into the top of the block they stand on.
 * Colors are tuned to how hires looks from a distance, not only the texture average: see {@link #INSET_TOP} and
 * {@link #CUTOUT_HOLES}.
 * Not thread safe: one instance per render pass (render passes are per thread).
 */
public class LodBlockColors {

    private static final float MIN_ALPHA = 64f / 255f;

    /**
     * Brightness of a top face sunk 1/16 into its block (dirt path, farmland). Hires shades only its edges, from the
     * full blocks around it. On average that is about 20% darker, but a flat color that dark turns a tan path brown,
     * so this only hints at it.
     */
    static final float INSET_TOP = 0.92f;

    /**
     * Brightness of what shows through the holes of a cutout texture (leaves): faces further in, which hires draws
     * shaded and occluded. Mixed in by the share of transparent pixels; leaves were 10-15% darker in hires.
     */
    static final float CUTOUT_HOLES = 0.5f;

    /**
     * How much of the block below a plant covers, seen from above
     */
    static final float PLANT_COVER = 0.3f;

    private record Base(float r, float g, float b, float a, boolean tinted, float sr, float sg, float sb, boolean sideTinted, boolean plant) {}
    private static final Base NONE = new Base(0, 0, 0, 0, false, 0, 0, 0, false, false);

    private final ResourcePack resourcePack;
    private final BlockColorCalculator colorCalculator;
    private final Map<BlockState, Base> cache = new HashMap<>();
    private final List<Variant> variants = new ArrayList<>();
    private final Color tint = new Color();
    private BlockState tintState;
    private int sideColor, plantColor;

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
     * @return the side color of the block last passed to {@link #color}, packed like it, with the same alpha
     */
    public int sideColor() {
        return sideColor;
    }

    /**
     * @return the color of the plant last passed to {@link #color} (which returned 0 for it), with its alpha as the
     * share of the block below it covers, or 0 if it wasn't a plant
     */
    public int plantColor() {
        return plantColor;
    }

    /**
     * Mixes a plant's color from {@link #plantColor()} into a block's color
     */
    public static int blendPlant(int color, int plant) {
        float w = ((plant >>> 24) & 255) / 255f;
        int out = color & 0xFF000000;
        for (int shift = 0; shift < 24; shift += 8) {
            float c = (color >>> shift) & 255, p = (plant >>> shift) & 255;
            out |= Math.round(c + (p - c) * w) << shift;
        }
        return out;
    }

    /**
     * @return packed RGBA (r in the low byte), 0 if the block is not part of an LOD run
     */
    public int color(BlockNeighborhood block) {
        sideColor = 0;
        plantColor = 0;
        BlockState state = block.getBlockState();
        if (state.isAir()) return 0;

        Base base = cache.computeIfAbsent(state, this::compute);
        if ((base.a <= 0 || base.plant) && (state.isWaterlogged() || block.getProperties().isAlwaysWaterlogged())) {
            state = BlockState.WATER;
            base = cache.computeIfAbsent(state, this::compute);
        }
        if (base.plant) {
            float r = base.r, g = base.g, b = base.b;
            if (base.tinted) {
                colorCalculator.getBlockColor(block, state, tint);
                tintState = state;
                r *= tint.r;
                g *= tint.g;
                b *= tint.b;
            }
            plantColor = pack(r, g, b, base.a);
            return 0;
        }
        if (base.a <= 0) return 0;

        float r = base.r, g = base.g, b = base.b;
        float sr = base.sr, sg = base.sg, sb = base.sb;
        if (base.tinted || base.sideTinted) {
            if (!state.equals(tintState)) {
                colorCalculator.getBlockColor(block, state, tint);
                tintState = state;
            }
            if (base.tinted) {
                r *= tint.r;
                g *= tint.g;
                b *= tint.b;
            }
            if (base.sideTinted) {
                sr *= tint.r;
                sg *= tint.g;
                sb *= tint.b;
            }
        }
        sideColor = pack(sr, sg, sb, base.a);
        return pack(r, g, b, base.a);
    }

    private Base compute(BlockState state) {
        var stateResource = resourcePack.getBlockState(state);
        if (stateResource == null) return NONE;

        variants.clear();
        stateResource.forEach(state, 0, 0, 0, variants::add);

        float r = 0, g = 0, b = 0, a = 0;
        float sr = 0, sg = 0, sb = 0, sa = 0;
        boolean tinted = false, sideTinted = false, liquid = false;
        // cross plants: average of their faces' textures, used only if no variant has an up face
        float pr = 0, pg = 0, pb = 0, pa = 0;
        // sides from parts of a multipart block that have no top (the cap faces of a huge mushroom block below the
        // top layer, whose own top is the pore texture); they give the sides when the part with the top has none.
        // Faces with an "inside" texture are left out: on a mushroom cap those face the next cap block and can't be
        // seen.
        float xr = 0, xg = 0, xb = 0, xa = 0;
        boolean xTinted = false, ownSides = false;
        boolean plantTinted = false;
        for (Variant variant : variants) {
            Model model = variant.getModel().getResource(resourcePack.getModels()::get);
            if (model == null) continue;

            Texture texture, sideTexture = null;
            float coverage, topShade = 1;
            boolean faceSideTinted = false;
            TextureVariable still = model.getTextures().get("still");
            if (still != null) {
                texture = texture(model, still);
                coverage = 1;
                tinted = true;
                liquid = true;
                sideTexture = texture;
                faceSideTinted = true;
            } else {
                Element[] elements = model.getElements();
                if (elements == null) continue;
                Face best = null, bestSide = null;
                float bestArea = 0, bestTop = 16;
                for (Element element : elements) {
                    if (element.getRotation().getAngle() != 0) continue;
                    // the face that ends up on top once the variant's rotation is applied: huge mushroom blocks and
                    // other multipart blocks have single-face models that the blockstate turns to face up
                    Face up = null;
                    for (var entry : element.getFaces().entrySet()) {
                        if (rotated(variant, entry.getKey().toVector()).y > 0.5f) up = entry.getValue();
                    }
                    if (up == null) continue;
                    VectorM3f from = rotated(variant, element.getFrom()), to = rotated(variant, element.getTo());
                    float area = Math.abs((to.x - from.x) * (to.z - from.z)) / 256f;
                    if (area > bestArea) {
                        bestArea = area;
                        best = up;
                        bestTop = Math.max(from.y, to.y);
                        // first untinted side face of that element; tinted ones are overlays (grass side fringe)
                        bestSide = null;
                        for (var entry : element.getFaces().entrySet()) {
                            if (Math.abs(rotated(variant, entry.getKey().toVector()).y) > 0.5f) continue;
                            Face side = entry.getValue();
                            if (bestSide == null || (bestSide.getTintindex() >= 0 && side.getTintindex() < 0)) bestSide = side;
                        }
                    }
                }
                if (best == null) {
                    for (Element element : elements) {
                        if (element.getRotation().getAngle() != 0) continue;
                        for (var entry : element.getFaces().entrySet()) {
                            if (Math.abs(rotated(variant, entry.getKey().toVector()).y) > 0.5f) continue;
                            ResourcePath<Texture> path = entry.getValue().getTexture()
                                    .getTexturePath(key -> model.getTextures().get(key));
                            if (path == null || path.getValue().contains("inside")) continue;
                            Texture faceTexture = path.getResource(resourcePack.getTextures()::get);
                            Color fc = faceTexture == null ? null : faceTexture.getColorStraight();
                            if (fc == null || fc.a <= 0) continue;
                            xr += fc.r * fc.a;
                            xg += fc.g * fc.a;
                            xb += fc.b * fc.a;
                            xa += fc.a;
                            if (entry.getValue().getTintindex() >= 0) xTinted = true;
                        }
                    }
                    for (Element element : elements) {
                        if (element.getRotation().getAngle() == 0) continue;
                        for (Face face : element.getFaces().values()) {
                            Texture faceTexture = texture(model, face.getTexture());
                            Color fc = faceTexture == null ? null : faceTexture.getColorStraight();
                            if (fc == null || fc.a <= 0) continue;
                            pr += fc.r * fc.a;
                            pg += fc.g * fc.a;
                            pb += fc.b * fc.a;
                            pa += fc.a;
                            if (face.getTintindex() >= 0) plantTinted = true;
                        }
                    }
                    continue;
                }
                texture = texture(model, best.getTexture());
                coverage = Math.min(1, bestArea);
                // a full block's top can come out of the rotation a hair below 16
                if (bestTop >= 13.99f && bestTop < 15.99f) topShade = INSET_TOP;
                if (best.getTintindex() >= 0) tinted = true;
                if (bestSide != null) {
                    ownSides = true;
                    sideTexture = texture(model, bestSide.getTexture());
                    faceSideTinted = bestSide.getTintindex() >= 0;
                }
            }
            if (texture == null) continue;
            if (sideTexture == null) {
                sideTexture = texture;
                faceSideTinted = tinted;
            }
            if (faceSideTinted) sideTinted = true;

            Color c = texture.getColorStraight();
            if (c == null) continue;
            if (!liquid && c.a > 0.5f && c.a < 1) topShade *= c.a + (1 - c.a) * CUTOUT_HOLES;
            float weight = c.a * coverage;
            r += c.r * topShade * weight;
            g += c.g * topShade * weight;
            b += c.b * topShade * weight;
            a += weight;

            Color sc = sideTexture.getColorStraight();
            if (sc == null) sc = c;
            float sideWeight = Math.max(sc.a, 0.001f) * coverage;
            sr += sc.r * sideWeight;
            sg += sc.g * sideWeight;
            sb += sc.b * sideWeight;
            sa += sideWeight;
        }

        if (a < MIN_ALPHA) {
            if (pa <= 0) return NONE;
            return new Base(pr / pa, pg / pa, pb / pa, PLANT_COVER, plantTinted, 0, 0, 0, false, true);
        }
        r /= a;
        g /= a;
        b /= a;
        sr /= sa;
        sg /= sa;
        sb /= sa;
        // only when the part with the top has no sides itself: a chiseled bookshelf's sides are planks, the books are
        // a separate part on its front
        if (xa > 0 && !ownSides) {
            sr = xr / xa;
            sg = xg / xa;
            sb = xb / xa;
            sideTinted = xTinted;
        }
        // leaves and other cutout textures with mostly opaque pixels count as solid, like the spike's colors.py
        float alpha = liquid ? Math.min(a, 1) : (a > 0.5f ? 1 : a);
        return new Base(r, g, b, alpha, tinted, sr, sg, sb, sideTinted, false);
    }

    /** A face direction as a vector, turned by the variant's rotation */
    private static VectorM3f rotated(Variant variant, Vector3i direction) {
        VectorM3f v = new VectorM3f(direction.getX(), direction.getY(), direction.getZ());
        return variant.isTransformed() ? v.rotateAndScale(variant.getTransformMatrix()) : v;
    }

    /** A model position (0..16), turned by the variant's rotation around the block's center */
    private static VectorM3f rotated(Variant variant, Vector3f position) {
        VectorM3f v = new VectorM3f(position.getX() / 16, position.getY() / 16, position.getZ() / 16);
        if (variant.isTransformed()) v.transform(variant.getTransformMatrix());
        return v.mul(16);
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
