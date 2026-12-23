/*
 * This file is part of BlueMap, licensed under the MIT License (MIT).
 *
 * Copyright (c) Blue (Lukas Rieger) <https://bluecolored.de>
 * Copyright (c) Kevin Chapelier <https://github.com/kchapelier>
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
 *
 * Adapted version of PRWM by Kevin Chapelier
 * See https://github.com/kchapelier/PRWM for more informations about this file format
 */

import {
    DefaultLoadingManager,
    BufferGeometry,
    BufferAttribute,
    FloatType
} from "three"

"use strict";

let bigEndianPlatform = null;

/**
 * Check if the endianness of the platform is big-endian (most significant bit first)
 * @returns {boolean} True if big-endian, false if little-endian
 */
function isBigEndianPlatform() {
    if ( bigEndianPlatform === null ) {
        let buffer = new ArrayBuffer( 2 ),
            uint8Array = new Uint8Array( buffer ),
            uint16Array = new Uint16Array( buffer );

        uint8Array[ 0 ] = 0xAA; // set first byte
        uint8Array[ 1 ] = 0xBB; // set second byte
        bigEndianPlatform = ( uint16Array[ 0 ] === 0xAABB );
    }

    return bigEndianPlatform;
}

// match the values defined in the spec to the TypedArray types
let InvertedEncodingTypes = [
    null,
    Float32Array,
    null,
    Int8Array,
    Int16Array,
    null,
    Int32Array,
    Uint8Array,
    Uint16Array,
    null,
    Uint32Array
];

// define the method to use on a DataView, corresponding the TypedArray type
let getMethods = {
    Uint16Array: 'getUint16',
    Uint32Array: 'getUint32',
    Int16Array: 'getInt16',
    Int32Array: 'getInt32',
    Float32Array: 'getFloat32',
    Float64Array: 'getFloat64'
};

function copyFromBuffer( sourceArrayBuffer, viewType, position, length, fromBigEndian ) {
    let bytesPerElement = viewType.BYTES_PER_ELEMENT,
        result;

    if ( fromBigEndian === isBigEndianPlatform() || bytesPerElement === 1 ) {
        result = new viewType( sourceArrayBuffer, position, length );
    } else {
        console.debug("PRWM file has opposite encoding, loading will be slow...");

        let readView = new DataView( sourceArrayBuffer, position, length * bytesPerElement ),
            getMethod = getMethods[ viewType.name ],
            littleEndian = ! fromBigEndian,
            i = 0;

        result = new viewType( length );

        for ( ; i < length; i ++ ) {
            result[ i ] = readView[ getMethod ]( i * bytesPerElement, littleEndian );
        }
    }

    return result;
}

// version 2 stores each attribute byte lane by byte lane, each byte as the difference to the same byte of the previous vertex
function copyFromLanes( array, pos, viewType, cardinality, valuesNumber, fromBigEndian ) {
    let width = viewType.BYTES_PER_ELEMENT * cardinality,
        length = width * valuesNumber;

    if ( pos + length > array.length ) {
        throw new Error( 'PRWM decoder: Attribute data exceeds the file' );
    }

    let words = new Uint32Array( length / 4 ); // valuesNumber is a multiple of 4

    if ( isBigEndianPlatform() || ( width % 4 !== 0 && width !== 3 && width !== 1 ) ) {
        let bytes = new Uint8Array( words.buffer );
        for ( let lane = 0; lane < width; lane ++ ) {
            let value = 0;
            for ( let i = lane; i < length; i += width ) {
                value = bytes[ i ] = ( value + array[ pos ++ ] ) & 0xFF;
            }
        }
    } else {
        decodeLanes( new Uint32Array( array.buffer, array.byteOffset + pos, length / 4 ), width, valuesNumber / 4, words );
    }

    return copyFromBuffer( words.buffer, viewType, 0, cardinality * valuesNumber, fromBigEndian );
}

// adds each byte of b to the same byte of a, without carry into the next byte
function addBytes( a, b ) {
    return ( ( a & 0x7F7F7F7F ) + ( b & 0x7F7F7F7F ) ) ^ ( ( a ^ b ) & 0x80808080 );
}

/**
 * Undoes the byte lanes and differences 4 bytes at a time, on little-endian platforms.
 * A word of lane l holds byte l of 4 vertices, a word of the result holds 4 bytes of one vertex.
 * @param lanes {Uint32Array} the attribute data, lane after lane
 * @param width {number} bytes per vertex: a multiple of 4, 3 or 1
 * @param quads {number} vertices / 4, the words per lane
 * @param out {Uint32Array}
 */
function decodeLanes( lanes, width, quads, out ) {
    if ( width === 1 ) {
        // even and odd bytes in 16-bit halves, so the running sums up to byte 1 and byte 3 are one multiplication
        for ( let i = 0, carry = 0; i < quads; i ++ ) {
            let word = lanes[ i ],
                odd = ( word >>> 8 ) & 0x00FF00FF,
                sums13 = Math.imul( ( word & 0x00FF00FF ) + odd, 0x10001 ) + carry,
                sums02 = sums13 - odd;
            out[ i ] = ( sums02 & 0x00FF00FF ) | ( ( sums13 & 0x00FF00FF ) << 8 );
            carry = Math.imul( ( sums13 >>> 16 ) & 0xFF, 0x10001 );
        }
        return;
    }

    if ( width === 3 ) {
        // as below with a zero 4th lane, then 4 vertices of 3 bytes go into 3 words
        let l1 = lanes.subarray( quads ), l2 = lanes.subarray( 2 * quads );
        for ( let i = 0, o = 0, sum = 0; i < quads; i ++ ) {
            let w0 = lanes[ i ], w1 = l1[ i ], w2 = l2[ i ],
                t0 = ( w0 & 0x00FF00FF ) | ( ( w1 & 0x00FF00FF ) << 8 ),
                t1 = ( ( w0 >>> 8 ) & 0x00FF00FF ) | ( w1 & 0xFF00FF00 ),
                t2 = w2 & 0x00FF00FF,
                t3 = ( w2 >>> 8 ) & 0x00FF00FF,
                v0 = sum = addBytes( sum, ( t0 & 0xFFFF ) | ( t2 << 16 ) ),
                v1 = sum = addBytes( sum, ( t1 & 0xFFFF ) | ( t3 << 16 ) ),
                v2 = sum = addBytes( sum, ( t0 >>> 16 ) | ( t2 & 0xFFFF0000 ) );
            sum = addBytes( sum, ( t1 >>> 16 ) | ( t3 & 0xFFFF0000 ) );
            out[ o ++ ] = v0 | ( v1 << 24 );
            out[ o ++ ] = ( v1 >>> 8 ) | ( v2 << 16 );
            out[ o ++ ] = ( v2 >>> 16 ) | ( sum << 8 );
        }
        return;
    }

    // 4 lanes at a time: transpose 4 vertices x 4 lanes, then add each vertex to the running sum
    let groups = width / 4;
    for ( let g = 0; g < groups; g ++ ) {
        let l0 = lanes.subarray( 4 * g * quads ),
            l1 = lanes.subarray( ( 4 * g + 1 ) * quads ),
            l2 = lanes.subarray( ( 4 * g + 2 ) * quads ),
            l3 = lanes.subarray( ( 4 * g + 3 ) * quads );

        for ( let i = 0, o = g, sum = 0; i < quads; i ++ ) {
            let w0 = l0[ i ], w1 = l1[ i ], w2 = l2[ i ], w3 = l3[ i ],
                t0 = ( w0 & 0x00FF00FF ) | ( ( w1 & 0x00FF00FF ) << 8 ),
                t1 = ( ( w0 >>> 8 ) & 0x00FF00FF ) | ( w1 & 0xFF00FF00 ),
                t2 = ( w2 & 0x00FF00FF ) | ( ( w3 & 0x00FF00FF ) << 8 ),
                t3 = ( ( w2 >>> 8 ) & 0x00FF00FF ) | ( w3 & 0xFF00FF00 );
            out[ o ] = sum = addBytes( sum, ( t0 & 0xFFFF ) | ( t2 << 16 ) ); o += groups;
            out[ o ] = sum = addBytes( sum, ( t1 & 0xFFFF ) | ( t3 << 16 ) ); o += groups;
            out[ o ] = sum = addBytes( sum, ( t0 >>> 16 ) | ( t2 & 0xFFFF0000 ) ); o += groups;
            out[ o ] = sum = addBytes( sum, ( t1 >>> 16 ) | ( t3 & 0xFFFF0000 ) ); o += groups;
        }
    }
}

// version 2 has 4 vertices per quad, drawn as the triangles 0,1,2 and 0,2,3.
// That index is the same for every tile, so all tiles share the start of one array (nothing may change it).
let quadIndices16 = null,
    quadIndices32 = new Uint32Array( 0 );

function quadIndices( valuesNumber ) {
    let length = valuesNumber * 1.5;

    // below 65536: WebGL2 always treats the Uint16 index 65535 as a primitive restart
    if ( valuesNumber < 65536 ) {
        quadIndices16 ??= fillQuadIndices( new Uint16Array( 65536 * 1.5 ) );
        return quadIndices16.subarray( 0, length );
    }

    if ( quadIndices32.length < length ) quadIndices32 = fillQuadIndices( new Uint32Array( length ) );
    return quadIndices32.subarray( 0, length );
}

function fillQuadIndices( indices ) {
    for ( let v = 0, i = 0; i < indices.length; v += 4 ) {
        indices[ i ++ ] = v;
        indices[ i ++ ] = v + 1;
        indices[ i ++ ] = v + 2;
        indices[ i ++ ] = v;
        indices[ i ++ ] = v + 2;
        indices[ i ++ ] = v + 3;
    }

    return indices;
}

/**
 * Decodes a tile without three.js, so it also runs in a worker. A version 2 tile's index is left to createGeometry.
 * @param buffer {ArrayBuffer}
 * @param offset {number}
 */
export function decodePrwm( buffer, offset ) {
    offset = offset || 0;

    let array = new Uint8Array( buffer, offset ),
        version = array[ 0 ],
        flags = array[ 1 ],
        indexedGeometry = !! ( flags >> 7 & 0x01 ),
        indicesType = flags >> 6 & 0x01,
        bigEndian = ( flags >> 5 & 0x01 ) === 1,
        attributesNumber = flags & 0x1F,
        valuesNumber = 0,
        indicesNumber = 0;

    if ( bigEndian ) {
        valuesNumber = ( array[ 2 ] << 16 ) + ( array[ 3 ] << 8 ) + array[ 4 ];
        indicesNumber = ( array[ 5 ] << 16 ) + ( array[ 6 ] << 8 ) + array[ 7 ];
    } else {
        valuesNumber = array[ 2 ] + ( array[ 3 ] << 8 ) + ( array[ 4 ] << 16 );
        indicesNumber = array[ 5 ] + ( array[ 6 ] << 8 ) + ( array[ 7 ] << 16 );
    }

    /** PRELIMINARY CHECKS **/

    if ( offset / 4 % 1 !== 0 ) {
        throw new Error( 'PRWM decoder: Offset should be a multiple of 4, received ' + offset );
    }

    if ( version === 0 ) {
        throw new Error( 'PRWM decoder: Invalid format version: 0' );
    } else if ( version !== 1 && version !== 2 ) {
        throw new Error( 'PRWM decoder: Unsupported format version: ' + version );
    }

    if ( version === 2 && ( indexedGeometry || valuesNumber % 4 !== 0 ) ) {
        throw new Error( 'PRWM decoder: Version 2 needs a non-indexed geometry with 4 vertices per quad' );
    }

    if ( ! indexedGeometry ) {
        if ( indicesType !== 0 ) {
            throw new Error( 'PRWM decoder: Indices type must be set to 0 for non-indexed geometries' );
        } else if ( indicesNumber !== 0 ) {
            throw new Error( 'PRWM decoder: Number of indices must be set to 0 for non-indexed geometries' );
        }
    }

    /** PARSING **/

    let pos = 8;

    let attributes = {},
        attributeName,
        char,
        attributeType,
        cardinality,
        encodingType,
        normalized,
        arrayType,
        values,
        indices,
        groups,
        grid = null,
        next,
        i;

    for ( i = 0; i < attributesNumber; i ++ ) {
        attributeName = '';

        while ( pos < array.length ) {
            char = array[ pos ];
            pos ++;

            if ( char === 0 ) {
                break;
            } else {
                attributeName += String.fromCharCode( char );
            }
        }

        flags = array[ pos ];

        attributeType = flags >> 7 & 0x01;
        normalized = flags >> 6 & 0x01;
        cardinality = ( flags >> 4 & 0x03 ) + 1;
        encodingType = flags & 0x0F;
        arrayType = InvertedEncodingTypes[ encodingType ];

        pos ++;

        // padding to next multiple of 4
        pos = Math.ceil( pos / 4 ) * 4;

        if ( version === 2 && attributeName === 'position' && arrayType !== Float32Array ) {
            // integer positions are steps of a grid: its origin (3 int32) and step (3 float32) come first
            let view = new DataView( buffer, offset + pos, 24 );
            grid = {
                origin: [ 0, 4, 8 ].map( at => view.getInt32( at, ! bigEndian ) ),
                step: [ 12, 16, 20 ].map( at => view.getFloat32( at, ! bigEndian ) )
            };
            pos += 24;
        }

        values = version === 2 ?
            copyFromLanes( array, pos, arrayType, cardinality, valuesNumber, bigEndian ) :
            copyFromBuffer( buffer, arrayType, pos + offset, cardinality * valuesNumber, bigEndian );

        pos += arrayType.BYTES_PER_ELEMENT * cardinality * valuesNumber;

        attributes[ attributeName ] = {
            type: attributeType,
            cardinality: cardinality,
            values: values,
            normalized: normalized === 1
        };
    }

    indices = null;
    if ( indexedGeometry ) {
        pos = Math.ceil( pos / 4 ) * 4;
        indices = copyFromBuffer(
            buffer,
            indicesType === 1 ? Uint32Array : Uint16Array,
            pos + offset,
            indicesNumber,
            bigEndian
        );
    }

    // read groups
    groups = [];
    pos = Math.ceil( pos / 4 ) * 4;
    while ( pos < array.length ) {
        next = read4ByteInt(array, pos);
        if (next === -1) {
            pos += 4;
            break;
        }
        groups.push({
            materialIndex:  next,
            start:          read4ByteInt(array, pos + 4),
            count:          read4ByteInt(array, pos + 8)
        });
        pos += 12;
    }

    return {
        version: version,
        valuesNumber: valuesNumber,
        attributes: attributes,
        indices: indices,
        groups: groups,
        grid: grid
    };
}

function read4ByteInt(array, pos) {
    return array[pos] |
        array[pos + 1] << 8 |
        array[pos + 2] << 16 |
        array[pos + 3] << 24;
}

export class PRBMLoader {

    constructor ( manager ) {
        this.manager = ( manager !== undefined ) ? manager : DefaultLoadingManager;
    }

    load ( url, onLoad, onProgress, onError ) {
        let scope = this;

        url = url.replace( /\*/g, isBigEndianPlatform() ? 'be' : 'le' );

        let loader = new FileLoader( scope.manager );
        loader.setPath( scope.path );
        loader.setResponseType( 'arraybuffer' );

        loader.load( url, function ( arrayBuffer ) {
            onLoad( scope.parse( arrayBuffer ) );
        }, onProgress, onError );
    }

    setPath ( value ) {
        this.path = value;
        return this;
    }

    parse ( arrayBuffer, offset ) {
        return this.createGeometry( decodePrwm( arrayBuffer, offset ) );
    }

    /**
     * @param data the result of decodePrwm, also as a worker sends it back
     */
    createGeometry ( data ) {
        let attributesKey = Object.keys( data.attributes ),
            indices = data.version === 2 ? quadIndices( data.valuesNumber ) : data.indices,
            bufferGeometry = new BufferGeometry(),
            attribute,
            bufferAttribute,
            i;

        for ( i = 0; i < attributesKey.length; i ++ ) {
            attribute = data.attributes[ attributesKey[ i ] ];
            bufferAttribute = new BufferAttribute( attribute.values, attribute.cardinality, attribute.normalized );
            bufferAttribute.gpuType = FloatType;
            bufferGeometry.setAttribute( attributesKey[ i ], bufferAttribute );
        }

        if ( indices !== null ) {
            bufferGeometry.setIndex( new BufferAttribute( indices, 1 ) );
        }

        // a copy: meshes of one tile url share data, and TileLoader changes the material index of version 2 groups per mesh
        bufferGeometry.groups = data.groups.map( group => ( { ...group } ) );
        bufferGeometry.userData.prbmVersion = data.version;

        // integer positions: the mesh has to place them at origin + position * step
        if ( data.grid !== null ) {
            bufferGeometry.userData.positionGrid = data.grid;
        }

        return bufferGeometry;
    }

    isBigEndianPlatform () {
        return isBigEndianPlatform();
    }

}