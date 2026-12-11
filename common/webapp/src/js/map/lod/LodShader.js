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

attribute vec4 lodColor;
attribute vec2 lodLight;

varying vec4 vColor;
varying vec2 vLight;
varying vec3 vWorldPosition;

void main() {
	vColor = lodColor;
	vLight = lodLight;

	vec4 worldPos = modelMatrix * vec4(position, 1.0);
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

// language=GLSL
export const LOD_FRAGMENT_SHADER = `
${ShaderChunk.logdepthbuf_pars_fragment}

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

void main() {
	// hires tiles take over where they are loaded
	if (distance < 1000.0 && texture(hiresTileMap.map, ((vWorldPosition.xz - hiresTileMap.translate) / hiresTileMap.scale - hiresTileMap.pos) / hiresTileMap.size + 0.5).r > 0.75) discard;

	// same light model as the hires shader
	float light = mix(vLight.y, max(vLight.x, vLight.y), sunlightStrength);
	vec3 color = vColor.rgb * mix(ambientLight, 1.0, light / 15.0);

	gl_FragColor = vec4(color, vColor.a);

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

void main() {
	if (distance < 1000.0 && texture(hiresTileMap.map, ((vWorldPosition.xz - hiresTileMap.translate) / hiresTileMap.scale - hiresTileMap.pos) / hiresTileMap.size + 0.5).r > 0.75) discard;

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
