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
import {BufferGeometryLoader, Mesh, Material, Sphere, Vector3} from "three";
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
                            geometry.computeBoundingBox();
                            let center = geometry.boundingBox.getCenter(new Vector3()), position = geometry.attributes.position, radius = 0;
                            for (let i = 0; i < position.count; i++) {
                                let x = (position.getX(i) - center.x) * object.scale.x,
                                    y = (position.getY(i) - center.y) * object.scale.y,
                                    z = (position.getZ(i) - center.z) * object.scale.z;
                                radius = Math.max(radius, x * x + y * y + z * z);
                            }
                            geometry.boundingSphere = new Sphere(center, Math.sqrt(radius) / Math.max(object.scale.x, object.scale.y, object.scale.z));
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
