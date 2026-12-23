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
import {decodePrwm} from "./PRBMLoader";

// Decodes hires tiles off the main thread. The arrays are transferred back, not copied:
// a version 1 tile's arrays are views of the file itself, so then the file goes back.
self.onmessage = event => {
    let {id, buffer} = event.data;
    try {
        let data = decodePrwm(buffer),
            transfer = new Set(Object.values(data.attributes).map(attribute => attribute.values.buffer));
        if (data.indices !== null) transfer.add(data.indices.buffer);
        self.postMessage({id, data}, [...transfer]);
    } catch (error) {
        self.postMessage({id, error: String(error?.message ?? error)});
    }
};

// tells TileLoader that this script loaded, before it transfers any tile here
self.postMessage("ready");
