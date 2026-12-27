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
import { ShaderChunk } from 'three';

// language=GLSL
export const LOD_VERTEX_SHADER = `
#include <common>
${ShaderChunk.logdepthbuf_pars_vertex}

attribute vec4 lodPosition; // w = sky light * 16 + block light
attribute vec4 lodColor;

varying vec4 vColor;
varying vec2 vLight;
varying vec3 vWorldPosition;
#ifdef QUAD_FADE
varying vec2 vSectionPosition;
#endif

void main() {
#ifdef QUAD_FADE
	vSectionPosition = lodPosition.xz;
#endif
	vColor = lodColor;
	vLight.x = floor(lodPosition.w / 16.0);
	vLight.y = lodPosition.w - vLight.x * 16.0;

	vec4 worldPos = modelMatrix * vec4(lodPosition.xyz, 1.0);
	#ifdef LIQUID_SURFACE
	// hires draws a still water surface 2/16 below the block top. Sit just under it, so where both cover a pixel
	// at the edge of the hires area, hires wins the depth test instead of the two blending twice
	worldPos.y -= 0.14;
	#endif
	vWorldPosition = worldPos.xyz;
	gl_Position = projectionMatrix * viewMatrix * worldPos;

	${ShaderChunk.logdepthbuf_vertex}
}
`;

// Shows each quadrant of a section only on a part of its pixels while it fades (see LodManager.showPicked). Positive
// values fill the pattern from one end, negative ones from the other, so a section fading out with -(1 - f) draws
// exactly the pixels that the one fading in with f leaves out.
const QUAD_FADE = `
#ifdef QUAD_FADE
	vec2 quad = step(32.0, vSectionPosition);
	float fade = mix(mix(quadFade.x, quadFade.y, quad.x), mix(quadFade.z, quadFade.w, quad.x), quad.y);
	float noise = fract(52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715))));
	if (fade >= 0.0 ? noise >= fade : noise < 1.0 + fade) discard;
#endif
`;

// Whether a loaded hires tile covers this point. Sampled at the tile's texel center: between texels the filtered
// value lets LOD water through along the edge of the hires area, drawn over hires water as lighter dashes.
// Sides right on the edge of a tile go with the block they belong to, a bit behind them. On the edge itself, rounding
// would decide per pixel. The derivatives need to be taken before any discard.
const HIRES_COVERS = `
bool hiresCovers(vec3 position, vec3 dx, vec3 dy) {
	vec3 normal = normalize(cross(dx, dy)) * (gl_FrontFacing ? 1.0 : -1.0);
	vec2 tile = floor((position.xz - normal.xz * 0.05 - hiresTileMap.translate) / hiresTileMap.scale - hiresTileMap.pos + hiresTileMap.size * 0.5);
	return texture(hiresTileMap.map, (tile + 0.5) / hiresTileMap.size).r > 0.75;
}
`;

const QUAD_FADE_PARS = `
#ifdef QUAD_FADE
uniform vec4 quadFade;
varying vec2 vSectionPosition;
#endif
`;

// language=GLSL
export const LOD_FRAGMENT_SHADER = `
${ShaderChunk.logdepthbuf_pars_fragment}

#define AO_FAR_STRENGTH 0.3
#define AO_SHARP_FROM_PX 3.0
#define AO_SHARP_PX 8.0

#ifndef texture
	#define texture texture2D
#endif

struct TileMap {
	sampler2D map;
	float size;
	vec2 scale;
	vec2 translate;
	vec2 pos;
};

uniform float distance;
uniform float sunlightStrength;
uniform float ambientLight;
uniform TileMap hiresTileMap;

varying vec4 vColor;
varying vec2 vLight;
varying vec3 vWorldPosition;
${QUAD_FADE_PARS}
${HIRES_COVERS}
void main() {
	// before any discard: derivatives are undefined on some GPUs once a neighboring pixel is discarded
#ifndef LIQUID_SURFACE
	vec3 worldPerPx = fwidth(vWorldPosition);
#endif
	vec3 dx = dFdx(vWorldPosition), dy = dFdy(vWorldPosition);
${QUAD_FADE}
	// hires tiles take over where they are loaded
	if (distance < 1000.0 && hiresCovers(vWorldPosition, dx, dy)) discard;

	// same light model as the hires shader
	float light = mix(vLight.y, max(vLight.x, vLight.y), sunlightStrength);

	// AO comes in alpha. Once a block is only a few pixels on screen, the dark step edges become thin lines that
	// alias into moving patterns, so they fade to a weaker darkening that keeps about the same average brightness.
	// Translucent runs (the fallback water material) have their real alpha there instead.
#ifdef LIQUID_SURFACE
	vec3 color = vColor.rgb * mix(ambientLight, 1.0, light / 15.0);
	gl_FragColor = vec4(color, vColor.a);
#else
	float blockPx = 1.0 / max(max(worldPerPx.x, worldPerPx.y), max(worldPerPx.z, 1e-4));
	float ao = mix(mix(1.0, vColor.a, AO_FAR_STRENGTH), vColor.a, smoothstep(AO_SHARP_FROM_PX, AO_SHARP_PX, blockPx));
	vec3 color = vColor.rgb * ao * mix(ambientLight, 1.0, light / 15.0);
	gl_FragColor = vec4(color, 1.0);
#endif

	${ShaderChunk.logdepthbuf_fragment}
}
`;

// Translucent runs (water, ice, glass). The run color already holds the biome tint; the hires water texture,
// divided by its average color, adds the surface pattern and animation so it matches hires water up close.
// language=GLSL
export const LOD_WATER_FRAGMENT_SHADER = `
${ShaderChunk.logdepthbuf_pars_fragment}

struct TileMap {
	sampler2D map;
	float size;
	vec2 scale;
	vec2 translate;
	vec2 pos;
};

uniform float distance;
uniform float sunlightStrength;
uniform float ambientLight;
uniform TileMap hiresTileMap;
uniform sampler2D textureImage;
uniform float animationFrameHeight;
uniform float animationFrameIndex;
uniform vec3 textureAverage;

varying vec4 vColor;
varying vec2 vLight;
varying vec3 vWorldPosition;
${QUAD_FADE_PARS}
${HIRES_COVERS}
void main() {
	vec3 dx = dFdx(vWorldPosition), dy = dFdy(vWorldPosition);
${QUAD_FADE}
	if (distance < 1000.0 && hiresCovers(vWorldPosition, dx, dy)) discard;

	// tops get x/z, sides (one of x or z is constant there) get a mix with y
	vec2 uv = vWorldPosition.xz + vWorldPosition.y;
	vec2 cell = fract(uv);
	vec2 frameUv = vec2(cell.x, animationFrameHeight * (cell.y + animationFrameIndex));
	// gradients of the unwrapped coordinates, so mipmapping doesn't draw lines at block edges
	vec2 gradScale = vec2(1.0, animationFrameHeight);
	vec4 texel = textureGrad(textureImage, frameUv, dFdx(uv) * gradScale, dFdy(uv) * gradScale);

	vec3 color = vColor.rgb * texel.rgb / max(textureAverage, vec3(0.01));
	float light = mix(vLight.y, max(vLight.x, vLight.y), sunlightStrength);
	color *= mix(ambientLight, 1.0, light / 15.0);

	gl_FragColor = vec4(color, vColor.a);

	${ShaderChunk.logdepthbuf_fragment}
}
`;
