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
import { Vector2, Scene, Group } from 'three';
import  { Tile } from './Tile.js';
import {alert, dispatchEvent, hashTile} from '../util/Utils.js';
import {TileMap} from "./TileMap";

export class TileManager {

    static tileMapSize = 100;
    static tileMapHalfSize = TileManager.tileMapSize / 2;

    // loaded tiles that start being drawn in the same frame, since their geometry is sent to the GPU then
    static maxNewTilesPerFrame = 2;

    static fadeMs = 200;

    static retryFailedMs = 10000;

    /**
     * @param tileLoader {TileLoader | LowresTileLoader}
     * @param onTileLoad {function(Tile)}
     * @param onTileUnload {function(Tile)}
     * @param events {EventTarget}
     * @param fadeUniform {{value: number} | null} uniform of the tiles' materials that fades them, null to not fade
     */
    constructor(tileLoader, onTileLoad = null, onTileUnload = null, events = null, fadeUniform = null) {
        Object.defineProperty( this, 'isTileManager', { value: true } );

        this.sceneParent = new Scene();
        this.scene = new Group();
        this.sceneParent.add(this.scene);

        this.events = events;
        this.tileLoader = tileLoader;

        this.onTileLoad = onTileLoad || function(){};
        this.onTileUnload = onTileUnload || function(){};

        this.viewDistanceX = 1;
        this.viewDistanceZ = 1;
        this.centerTile = new Vector2(0, 0);

        this.currentlyLoading = 0;
        this.loadTimeout = null;

        //map of loaded tiles
        this.tiles = new Map();

        // loaded tiles that aren't in the scene yet
        this.arrivedTiles = new Set();
        this.updateScheduled = false;

        this.fadeUniform = fadeUniform;
        // tile -> how far it is faded in
        this.fadingIn = new Map();
        // the same for tiles that already left this.tiles
        this.fadingOut = new Map();
        this.lastFadeUpdate = 0;

        // a canvas that keeps track of the loaded tiles, used for shaders
        this.tileMap = new TileMap(TileManager.tileMapSize, TileManager.tileMapSize);

        this.unloaded = true;
    }

    /**
     * @param x {number}
     * @param z {number}
     * @param viewDistanceX {number}
     * @param viewDistanceZ {number}
     */
    loadAroundTile(x, z, viewDistanceX, viewDistanceZ) {
        this.unloaded = false;

        let unloadTiles = false;
        if (this.viewDistanceX > viewDistanceX || this.viewDistanceZ > viewDistanceZ) {
            unloadTiles = true;
        }

        this.viewDistanceX = viewDistanceX;
        this.viewDistanceZ = viewDistanceZ;

        if (viewDistanceX <= 0 || viewDistanceZ <= 0) {
            this.removeAllTiles();
            return;
        }

        if (unloadTiles || this.centerTile.x !== x || this.centerTile.y !== z) {
            this.centerTile.set(x, z);
            this.removeFarTiles();

            this.tileMap.setAll(TileMap.EMPTY);
            this.tiles.forEach(tile => {
                if (this.isCovering(tile)) {
                    this.tileMap.setTile(tile.x - this.centerTile.x + TileManager.tileMapHalfSize, tile.z - this.centerTile.y + TileManager.tileMapHalfSize, TileMap.LOADED);
                }
            });
        }

        this.loadCloseTiles();
    }

    unload() {
        this.unloaded = true;
        this.removeAllTiles();
    }

    removeFarTiles() {
        this.tiles.forEach((tile, hash, map) => {
            if (
                tile.x + this.viewDistanceX < this.centerTile.x ||
                tile.x - this.viewDistanceX > this.centerTile.x ||
                tile.z + this.viewDistanceZ < this.centerTile.y ||
                tile.z - this.viewDistanceZ > this.centerTile.y
            ) {
                map.delete(hash);
                if (this.fadeUniform && tile.model && !this.arrivedTiles.has(tile)) this.fadeOut(tile);
                else tile.unload();
            }
        });
    }

    removeAllTiles() {
        this.tileMap.setAll(TileMap.EMPTY);

        this.tiles.forEach(tile => {
            tile.unload();
        });
        this.tiles.clear();
        this.fadingOut.forEach((amount, tile) => tile.unload());
    }

    loadCloseTiles = () => {
        if (this.unloaded) return;

        if (this.loadTimeout) clearTimeout(this.loadTimeout);
        this.loadTimeout = null;

        while (this.currentlyLoading < 8 && this.loadNextTile());

        if (this.currentlyLoading >= 8) {
            this.loadTimeout = setTimeout(this.loadCloseTiles, 1000);
        }
    }

    /**
     * @returns {boolean}
     */
    loadNextTile() {
        if (this.unloaded) return false;

        let x = 0;
        let z = 0;
        let d = 1;
        let m = 1;

        while (m <= Math.max(this.viewDistanceX, this.viewDistanceZ) * 2 + 1) {
            while (2 * x * d < m) {
                if (this.tryLoadTile(this.centerTile.x + x, this.centerTile.y + z)) return true;
                x = x + d;
            }
            while (2 * z * d < m) {
                if (this.tryLoadTile(this.centerTile.x + x, this.centerTile.y + z)) return true;
                z = z + d;
            }
            d = -1 * d;
            m = m + 1;
        }

        return false;
    }

    /**
     * @param x {number}
     * @param z {number}
     * @returns {boolean}
     */
    tryLoadTile(x, z) {
        if (this.unloaded) return false;

        if (Math.abs(x - this.centerTile.x) > this.viewDistanceX) return false;
        if (Math.abs(z - this.centerTile.y) > this.viewDistanceZ) return false;

        let tileHash = hashTile(x, z);

        let tile = this.tiles.get(tileHash);
        if (tile !== undefined) return false;

        this.currentlyLoading++;

        tile = new Tile(x, z, this.handleLoadedTile, this.handleUnloadedTile, this.handleFailedTile);
        this.tiles.set(tileHash, tile);
        tile.load(this.tileLoader)
            .then(() => {
                dispatchEvent(this.events, "bluemapTileLoaded", {
                    tileManager: this,
                    tile: tile
                });

                if (this.loadTimeout) clearTimeout(this.loadTimeout);
                this.loadTimeout = setTimeout(this.loadCloseTiles, 0);
            })
            .catch(error => {})
            .finally(() => {
                this.currentlyLoading--;
            });

        return true;
    }

    handleLoadedTile = tile => {
        // a reloaded tile has to replace its old version right away, or there would be a hole for some frames
        if (tile.wasShown) {
            this.showTile(tile);
            return;
        }

        this.arrivedTiles.add(tile);
        this.scheduleUpdate();
    }

    scheduleUpdate() {
        if (this.updateScheduled) return;
        this.updateScheduled = true;
        requestAnimationFrame(this.updateShownTiles);
    }

    updateShownTiles = () => {
        this.updateScheduled = false;

        let shown = 0;
        for (let tile of this.arrivedTiles) {
            if (shown++ >= TileManager.maxNewTilesPerFrame) break;
            this.arrivedTiles.delete(tile);
            this.showTile(tile);
        }

        let now = performance.now();
        // after a hang or a pause, still show the fade instead of jumping to its end
        let step = Math.min(now - this.lastFadeUpdate, 50) / TileManager.fadeMs;
        this.lastFadeUpdate = now;
        this.fadingIn.forEach((amount, tile) => {
            if (amount + step < 1) {
                this.fadingIn.set(tile, amount + step);
                return;
            }
            this.fadingIn.delete(tile);
            this.setFade(tile, null);
            this.markTile(tile, TileMap.LOADED);
        });
        this.fadingOut.forEach((amount, tile) => {
            if (amount > step) this.fadingOut.set(tile, amount - step);
            else tile.unload();
        });

        if (this.arrivedTiles.size || this.fadingIn.size || this.fadingOut.size) this.scheduleUpdate();
    }

    showTile(tile) {
        this.scene.add(tile.model);
        if (this.fadeUniform && !tile.wasShown) {
            // the terrain below stays until the tile is fully there
            this.fadingIn.set(tile, 0);
            this.setFade(tile, this.fadingIn);
        } else {
            this.markTile(tile, TileMap.LOADED);
        }
        tile.wasShown = true;
        this.onTileLoad(tile);
    }

    fadeOut(tile) {
        this.fadingOut.set(tile, this.fadingIn.get(tile) ?? 1);
        this.fadingIn.delete(tile);
        this.setFade(tile, this.fadingOut);
        this.markTile(tile, TileMap.EMPTY);
        this.scheduleUpdate();
    }

    /**
     * Makes the tile render with its amount from this map, or fully if that is null. All tiles share their materials,
     * so the uniform is changed just for this tile's draw calls.
     */
    setFade(tile, amounts) {
        if (!amounts) {
            delete tile.model.onBeforeRender;
            delete tile.model.onAfterRender;
            return;
        }
        tile.model.onBeforeRender = (renderer, scene, camera, geometry, material) => {
            this.fadeUniform.value = amounts.get(tile) ?? 1;
            material.uniformsNeedUpdate = true;
        };
        tile.model.onAfterRender = (renderer, scene, camera, geometry, material) => {
            this.fadeUniform.value = 1;
            material.uniformsNeedUpdate = true;
        };
    }

    markTile(tile, state) {
        this.tileMap.setTile(tile.x - this.centerTile.x + TileManager.tileMapHalfSize, tile.z - this.centerTile.y + TileManager.tileMapHalfSize, state);
    }

    /**
     * @returns {boolean} true if this tile is loaded, in the scene and not fading, so it hides what is below
     */
    isCovering(tile) {
        return !!tile?.model && !this.arrivedTiles.has(tile) && !this.fadingIn.has(tile);
    }

    handleFailedTile = tile => {
        setTimeout(() => {
            let tileHash = hashTile(tile.x, tile.z);
            if (this.tiles.get(tileHash) !== tile || tile.loading || tile.loaded) return;
            this.tiles.delete(tileHash);
            this.loadCloseTiles();
        }, TileManager.retryFailedMs);
    }

    handleUnloadedTile = tile => {
        // never shown, so there is nothing to take away
        if (this.arrivedTiles.delete(tile)) return;

        // the same place may have a new tile again after a fade
        if (!this.fadingOut.delete(tile)) this.markTile(tile, TileMap.EMPTY);
        this.fadingIn.delete(tile);

        this.scene.remove(tile.model);
        this.onTileUnload(tile);
    }
}
