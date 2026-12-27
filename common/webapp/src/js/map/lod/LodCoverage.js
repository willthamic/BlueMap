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
import {ClampToEdgeWrapping, DataTexture, NearestFilter, RedFormat, UnsignedByteType, Vector2} from "three";

// tiles per side of the texture, with 32-block tiles that reaches 16384 blocks in every direction
const SIZE = 1024;
// the texture moves along once the camera is this many tiles away from its center
const MOVE_DISTANCE = 256;

const COVERED = 255;

/**
 * Knows which hires-sized tiles of the map have LOD data, and holds that in a texture around the camera for the shaders.
 * Each area has one owner: LOD where it has data, lowres everywhere else. There, lowres is terrain like any other, so
 * what LOD shows below the ground at the edge of its data can't cover it.
 */
export class LodCoverage {

	constructor() {
		/** false if the server didn't say (yet) which tiles have data, then LOD counts as covering everything */
		this.known = false;
		// counts up with each change
		this.version = 0;
		// z -> [x0, x1, x2, x3, ...], tiles x0 to x1, x2 to x3, ... (inclusive) have data
		this.rows = new Map();
		this.tileSize = new Vector2(32, 32);
		this.offset = new Vector2();
		this.center = new Vector2();

		this.texture = new DataTexture(new Uint8Array(SIZE * SIZE).fill(COVERED), SIZE, SIZE, RedFormat, UnsignedByteType);
		this.texture.minFilter = this.texture.magFilter = NearestFilter;
		this.texture.wrapS = this.texture.wrapT = ClampToEdgeWrapping;
		this.texture.unpackAlignment = 1;
		this.texture.needsUpdate = true;
	}

	/**
	 * @param tiles {{size: number[], offset: number[], rows: number[][]} | undefined} from the LOD index
	 */
	read(tiles) {
		this.known = !!tiles;
		this.version++;
		this.rows.clear();
		if (tiles) {
			this.tileSize.fromArray(tiles.size);
			this.offset.fromArray(tiles.offset);
			for (const [z, ...ranges] of tiles.rows) this.rows.set(z, ranges);
		}
		this.draw();
	}

	draw() {
		const data = this.texture.image.data;
		data.fill(this.known ? 0 : COVERED);
		const minX = this.center.x - SIZE / 2, minZ = this.center.y - SIZE / 2;
		for (let row = 0; row < SIZE; row++) {
			const ranges = this.rows.get(minZ + row) ?? [];
			for (let i = 0; i < ranges.length; i += 2) {
				const from = Math.max(0, ranges[i] - minX), to = Math.min(SIZE - 1, ranges[i + 1] - minX);
				if (from <= to) data.fill(COVERED, row * SIZE + from, row * SIZE + to + 1);
			}
		}
		this.texture.needsUpdate = true;
	}

	/**
	 * Keeps the texture around the camera and points the shaders to it.
	 * @param uniform {object} value of the lodTileMap uniform
	 * @param x {number} camera position
	 * @param z {number}
	 * @param shiftX {number} how far the scene is shifted, see MapViewer.render
	 * @param shiftZ {number}
	 */
	update(uniform, x, z, shiftX, shiftZ) {
		const tileX = Math.floor((x - this.offset.x) / this.tileSize.x), tileZ = Math.floor((z - this.offset.y) / this.tileSize.y);
		if (this.known && Math.max(Math.abs(tileX - this.center.x), Math.abs(tileZ - this.center.y)) > MOVE_DISTANCE) {
			this.center.set(tileX, tileZ);
			this.draw();
		}
		uniform.map = this.texture;
		uniform.size = SIZE;
		uniform.scale.copy(this.tileSize);
		uniform.translate.set(this.offset.x - shiftX, this.offset.y - shiftZ);
		uniform.pos.copy(this.center);
	}

	/**
	 * @returns {boolean} whether all of this area (max exclusive) has LOD data
	 */
	covers(minX, minZ, maxX, maxZ) {
		if (!this.known) return true;
		const x0 = Math.floor((minX - this.offset.x) / this.tileSize.x), x1 = Math.ceil((maxX - this.offset.x) / this.tileSize.x) - 1;
		const z0 = Math.floor((minZ - this.offset.y) / this.tileSize.y), z1 = Math.ceil((maxZ - this.offset.y) / this.tileSize.y) - 1;
		for (let z = z0; z <= z1; z++) {
			const ranges = this.rows.get(z);
			if (!ranges) return false;
			let covered = false;
			for (let i = 0; i < ranges.length && !covered; i += 2) covered = ranges[i] <= x0 && ranges[i + 1] >= x1;
			if (!covered) return false;
		}
		return true;
	}

	dispose() {
		this.texture.dispose();
	}

}
