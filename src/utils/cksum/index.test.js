const fs = require('fs');
const os = require('os');
const path = require('path');
const { QUICKHASH_SAMPLE_SIZE, quickhash, getCksum } = require('./index');
// Golden vectors shared with the workflow (test/data/input/quickhash_golden.json) and biobb_common
const golden = require('./quickhash_golden.json');

// The content of the golden vectors: bytes 0 to 255 repeated and cut to size
const goldenContent = size => {
    const content = Buffer.alloc(size);
    for (let i = 0; i < size; i++) content[i] = i % 256;
    return content;
};

describe('cksum', () => {
    let directory;
    beforeAll(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cksum-')); });
    afterAll(() => fs.rmSync(directory, { recursive: true }));
    const write = (name, content) => {
        const filepath = path.join(directory, name);
        fs.writeFileSync(filepath, content);
        return filepath;
    };

    it('uses the same scheme and sample size as the golden vectors', () => {
        expect(golden.algo).toBe('xxh64-sample');
        expect(golden.version).toBe(1);
        expect(QUICKHASH_SAMPLE_SIZE).toBe(golden.default_sample_size);
    });

    it.each(golden.vectors)('matches the golden quickhash of $size bytes with samples of $sample_size',
        async ({ size, sample_size, quickhash: expected }) => {
            const filepath = write(`golden-${size}-${sample_size}`, goldenContent(size));
            expect(await quickhash(filepath, sample_size)).toBe(expected);
        });

    it('marks the cksum as unsafe only for files of 3 samples or more', async () => {
        // Files of less than 3 samples are hashed whole: their cksum is safe
        const small = write('small', goldenContent(2999));
        expect(await getCksum(small, 1000)).toBe(`2999-${await quickhash(small, 1000)}`);
        expect(await getCksum(small)).toBe(`2999-${await quickhash(small, 1000)}`);
        const large = write('large', goldenContent(3000));
        expect(await getCksum(large, 1000)).toBe('3000-(UNSAFE)c5aeee0a60fe65ed');
    });

    it('fails with a missing file', async () => {
        await expect(getCksum(path.join(directory, 'missing'))).rejects.toThrow(/ENOENT/);
    });

    it('fails with a wrong sample size', async () => {
        const filepath = write('any', goldenContent(10));
        await expect(quickhash(filepath, 0)).rejects.toThrow(/sample size/);
    });
});
