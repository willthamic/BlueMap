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
import {pathFromCoords} from "../util/Utils";
import {BufferAttribute, BufferGeometryLoader, Mesh, Material, Sphere, Vector3} from "three";
import {decodePrwm, PRBMLoader} from "./hires/PRBMLoader";
import {RevalidatingFileLoader} from "../util/RevalidatingFileLoader";

const decoderJobs = new Map();
let decoderWorker = null, nextDecoderJob = 0;

// RevalidatingFileLoader gives every caller waiting on a url the same buffer: decode (and transfer) it only once
const decodedTiles = new WeakMap();

function decodeTile(buffer) {
    // look this up first: once the worker has the buffer, it is detached here and its version can't be read
    let decoded = decodedTiles.get(buffer);
    if (decoded) return decoded;

    // version 1 decodes to views of the file (~0.02 ms), there is nothing to move off the main thread
    if (new Uint8Array(buffer)[0] === 1) return decodePrwm(buffer);

    decoded = getDecoderWorker().then(worker => {
        if (!worker) return decodePrwm(buffer);
        return new Promise((resolve, reject) => {
            let id = nextDecoderJob++;
            decoderJobs.set(id, {resolve, reject});
            worker.postMessage({id, buffer}, [buffer]);
        });
    });
    decodedTiles.set(buffer, decoded);
    return decoded;
}

/**
 * @returns {Promise<Worker | null>} the decoder worker once its script runs, or null to decode on the main thread
 */
function getDecoderWorker() {
    return decoderWorker ??= new Promise((resolve, reject) => {
        let worker = new Worker(new URL("./hires/PRBMWorker.js", import.meta.url), {type: "module"});
        worker.onerror = reject;
        // tiles are transferred only once the worker script runs, so if it can't start no tile is lost
        worker.onmessage = () => {
            worker.onmessage = onDecoded;
            worker.onerror = error => {
                console.warn("Hires tile decoder worker failed, decoding on the main thread:", error);
                decoderWorker = Promise.resolve(null);
                worker.terminate();
                decoderJobs.forEach(job => job.reject(error));
                decoderJobs.clear();
            };
            resolve(worker);
        };
    }).catch(error => {
        // e.g. no (module) Worker support, a file:// page, or a Content-Security-Policy without worker-src 'self'
        console.warn("Hires tile decoder worker unavailable, decoding on the main thread:", error);
        return null;
    });
}

function onDecoded(event) {
    let {id, data, error} = event.data,
        job = decoderJobs.get(id);
    decoderJobs.delete(id);
    if (error !== undefined) job?.reject(new Error(error));
    else job?.resolve(data);
}

/**
 * Reads the array directly, this runs on the main thread for every vertex of a loading tile.
 * @param position {BufferAttribute}
 * @param scale {Vector3} blocks per step of each axis
 * @returns {Sphere} in steps, with the radius divided by the largest scale
 */
function boundingSphere(position, scale) {
    let {array, itemSize} = position;
    let minX = Infinity, minY = Infinity, minZ = Infinity,
        maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < array.length; i += itemSize) {
        let x = array[i], y = array[i + 1], z = array[i + 2];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
    }
    // an empty tile
    if (array.length === 0) return new Sphere();

    let center = new Vector3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2), radius = 0;
    for (let i = 0; i < array.length; i += itemSize) {
        let x = (array[i] - center.x) * scale.x,
            y = (array[i + 1] - center.y) * scale.y,
            z = (array[i + 2] - center.z) * scale.z,
            distance = x * x + y * y + z * z;
        if (distance > radius) radius = distance;
    }

    return new Sphere(center, Math.sqrt(radius) / Math.max(scale.x, scale.y, scale.z));
}

export class TileLoader {

    /**
     * @param tilePath {string}
     * @param material {Material | Material[]}
     * @param tileSettings {{
     *      tileSize: {x: number, z: number},
     *	    scale: {x: number, z: number},
     *      translate: {x: number, z: number}
     * }}
     * @param loadBlocker {function: Promise}
     * @param revalidatedUrls {Set<string> | undefined}
     * @param clientDecompression {boolean}
     */
    constructor(tilePath, material, tileSettings, loadBlocker = () => Promise.resolve(), revalidatedUrls, clientDecompression) {
        Object.defineProperty( this, 'isTileLoader', { value: true } );

        this.tilePath = tilePath;
        this.material = material;
        this.tileSettings = tileSettings;

        this.revalidatedUrls = revalidatedUrls;

        this.loadBlocker = loadBlocker;

        this.fileLoader = new RevalidatingFileLoader();
        this.fileLoader.setResponseType('arraybuffer');
        this.fileLoader.setRevalidatedUrls(this.revalidatedUrls);
        this.fileLoader.setClientDecompression(clientDecompression);
        this.clientDecompression = clientDecompression;

        this.bufferGeometryLoader = new PRBMLoader();
    }

    load = (tileX, tileZ, cancelCheck = () => false, force = false) => {
        let tileUrl = this.tilePath + pathFromCoords(tileX, tileZ) + '.prbm';
        if (this.clientDecompression) {
            tileUrl += '.gz';
        }

        return new Promise((resolve, reject) => {
            let revalidatedUrls = this.revalidatedUrls;
            if (force) {
                // always revalidate forced loads, even if no revalidation is active (revalidatedUrls is undefined)
                revalidatedUrls ??= new Set();
                revalidatedUrls.delete(tileUrl);
            }
            this.fileLoader.setRevalidatedUrls(revalidatedUrls);
            this.fileLoader.load(tileUrl,
                async data => {
                    try {
                        await this.loadBlocker();
                        if (cancelCheck()){
                            reject({status: "cancelled"});
                            return;
                        }

                        let geometry = this.bufferGeometryLoader.createGeometry(await decodeTile(data));
                        if (geometry.userData.prbmVersion === 2) {
                            // version 2 tiles use the second half of the materials, see Map.createHiresMaterial
                            for (let group of geometry.groups) group.materialIndex += this.material.length / 2;
                        }

                        let object = new Mesh(geometry, this.material);

                        let tileSize = this.tileSettings.tileSize;
                        let translate = this.tileSettings.translate;
                        let scale = this.tileSettings.scale;
                        // version 2 tiles may store positions as integer steps of a grid: origin + position * step
                        let grid = geometry.userData.positionGrid ?? {origin: [0, 0, 0], step: [1, 1, 1]};
                        object.position.set(
                            tileX * tileSize.x + translate.x + grid.origin[0] * scale.x,
                            grid.origin[1],
                            tileZ * tileSize.z + translate.z + grid.origin[2] * scale.z
                        );
                        object.scale.set(scale.x * grid.step[0], grid.step[1], scale.z * grid.step[2]);
                        if (geometry.userData.positionGrid) {
                            // three.js scales the bounding sphere by the largest step (y's), up to 2x too big for culling: measure it in blocks
                            geometry.boundingSphere = boundingSphere(geometry.attributes.position, object.scale);
                        } else {
                            // three.js would measure the same on the first draw, only slower
                            geometry.boundingSphere = boundingSphere(geometry.attributes.position, new Vector3(1, 1, 1));
                        }

                        object.userData.tileUrl = tileUrl;
                        object.userData.tileType = "hires";

                        object.updateMatrixWorld(true);

                        resolve(object);
                    } catch (error) {
                        console.warn(`Failed to load hires tile '${tileUrl}':`, error);
                        reject(error);
                    }
                },
                () => {},
                reject
            );
        });
    }

}
