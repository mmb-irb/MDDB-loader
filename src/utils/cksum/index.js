// Cksum of the loaded files, the same as in the MDDB workflow: File.get_cksum(unsafe=True)
// It is used to know if a file is already loaded before loading it again
//
// The cksum is '<size>-<quickhash>', or '<size>-(UNSAFE)<quickhash>' for files of 3 samples or more (96 MiB)
// The quickhash is the sampled xxHash quick-check of the biobb provenance RO-Crates (xxh64-sample, version 1):
// the XXH64 (seed 0) of the file size (uint64 big-endian) followed by three samples of 32 MiB
// at 0, floor((size - n) / 2) and size - n. Files smaller than 3 samples are hashed whole, as they are
// It is an identity check, not an integrity check: in large files the changes outside the samples go undetected
//
// WARNING: This is the same scheme as mddb_workflow/utils/quickhash.py and biobb_common.provenance.quickhash
// WARNING: All of them are tested against the same golden vectors (quickhash_golden.json here): keep them in sync
const fs = require('fs');
const xxhash = require('xxhash-wasm');

const QUICKHASH_SAMPLE_SIZE = 1 << 25; // 32 MiB
// Read size of the samples and of the files hashed whole
const HASH_CHUNK_SIZE = 1 << 20;

// The hasher is compiled from WebAssembly only once
let hasherPromise;
const getHasher = () => {
    if (!hasherPromise) hasherPromise = xxhash();
    return hasherPromise;
};

// Hash exactly size bytes of the open file from the given position, read in chunks
// A file truncated during the read raises instead of hashing short data
const update = async (hasher, handle, filepath, position, size, buffer) => {
    let remaining = size;
    while (remaining) {
        const length = Math.min(HASH_CHUNK_SIZE, remaining);
        const { bytesRead } = await handle.read(buffer, 0, length, position);
        if (bytesRead === 0)
            throw new Error(`Unexpected end of file ${filepath}: wanted ${size} bytes, got ${size - remaining}`);
        hasher.update(buffer.subarray(0, bytesRead));
        position += bytesRead;
        remaining -= bytesRead;
    }
};

// Get the quickhash of a file: the lowercase hex XXH64 (seed 0) of its size as uint64 big-endian,
// followed by its samples of sampleSize bytes at 0, floor((size - n) / 2) and size - n (in that order)
// Files smaller than 3 samples are hashed whole, without the size prefix: the plain XXH64 of the file
const quickhash = async (filepath, sampleSize = QUICKHASH_SAMPLE_SIZE) => {
    if (!Number.isSafeInteger(sampleSize) || sampleSize < 1)
        throw new Error(`The sample size must be a positive integer: ${sampleSize}`);
    const { create64 } = await getHasher();
    const hasher = create64();
    const buffer = Buffer.alloc(HASH_CHUNK_SIZE);
    const handle = await fs.promises.open(filepath, 'r');
    try {
        const { size } = await handle.stat();
        if (size < 3 * sampleSize) {
            await update(hasher, handle, filepath, 0, size, buffer);
        } else {
            // The size prefix tells apart files of different sizes with the same samples
            const sizePrefix = Buffer.alloc(8);
            sizePrefix.writeBigUInt64BE(BigInt(size));
            hasher.update(sizePrefix);
            for (const offset of [0, Math.floor((size - sampleSize) / 2), size - sampleSize])
                await update(hasher, handle, filepath, offset, sampleSize, buffer);
        }
    } finally {
        await handle.close();
    }
    return hasher.digest().toString(16).padStart(16, '0');
};

// Get the cksum of a file, as the workflow does with File.get_cksum(unsafe=True)
// The sample size is to be changed in tests only
const getCksum = async (filepath, sampleSize = QUICKHASH_SAMPLE_SIZE) => {
    const { size } = await fs.promises.stat(filepath);
    const isUnsafe = size >= 3 * sampleSize;
    return `${size}-${isUnsafe ? '(UNSAFE)' : ''}${await quickhash(filepath, sampleSize)}`;
};

module.exports = { QUICKHASH_SAMPLE_SIZE, quickhash, getCksum };
