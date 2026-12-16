// Tests for the loader database handler factory
// getDatabase() connects to mongo (a fake Mongo Memory Server in 'test' context) and
// returns a Database4Loader instance ready to operate on the database
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('mddb-database');
const getDatabase = require('./index');

describe('database getDatabase', () => {
    let database;

    // Connecting spins up a Mongo Memory Server, which can be slow
    // (it may need to download the mongod binary on the first run)
    beforeAll(async () => {
        // By default, Jest sets process.env.NODE_ENV = 'test'
        // Hide the console output emitted by the fake Mongo Memory Server setup
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            database = await getDatabase();
        } finally {
            logSpy.mockRestore();
            errorSpy.mockRestore();
        }
    }, 60000);

    afterAll(async () => {
        const client = database && database.client;
        if (client && 'close' in client) await client.close();
        if (client && client._mongod) await client._mongod.stop();
    });

    it('resolves to a connected loader database handler', () => {
        expect(database).toBeDefined();
        // It is a Database subclass set up as a local (non-global) node
        expect(database).toBeInstanceOf(Database);
        expect(database.isGlobal).toBe(false);
        // It starts with no inserted data nor issued accession to revert
        expect(database.inserted_data).toEqual([]);
        expect(database.new_accession_issued).toBe(false);
    });

    it('reports whether the database is locked for writing', async () => {
        const admin = database.client.db('admin');
        expect(await database.isWriteLocked()).toBe(false);
        await admin.command({ fsync: 1, lock: true });
        try {
            expect(await database.isWriteLocked()).toBe(true);
        } finally {
            await admin.command({ fsyncUnlock: 1 });
        }
        expect(await database.isWriteLocked()).toBe(false);
    });

    it('exposes the seeded collections', async () => {
        // The references collection is exposed under the 'uniprot_refs' key
        expect(await database.projects.countDocuments()).toBe(2);
        expect(await database.uniprot_refs.countDocuments()).toBe(2);
    });

    it('finds a seeded project by its accession', async () => {
        const found = await database.findProject('A0001');
        expect(found).not.toBeNull();
        expect(found.accession).toBe('A0001');
    });

    it('throws when finding a project with no id or accession', async () => {
        await expect(database.findProject()).rejects.toThrow('Missing ID or Accession');
    });

    it('returns null when syncing a non-existing project', async () => {
        expect(await database.syncProject('NONEXISTENT')).toBeNull();
    });

    it('uploads reference files found next to the references file', async () => {
        // The image path is relative to the references directory, not to where the loader runs
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reference-files-'));
        fs.mkdirSync(path.join(directory, 'reference_images'));
        fs.writeFileSync(path.join(directory, 'reference_images', 'pdb_1ABC.png'), 'image');
        const reference = { id: '1ABC', image: 'file:reference_images/pdb_1ABC.png', version: '0.0.1' };
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await database.loadReferenceIfProper('pdbs', reference, false, false, false, directory);
        } finally {
            logSpy.mockRestore();
            fs.rmSync(directory, { recursive: true, force: true });
        }
        // Only the file name is kept in the reference
        const loaded = await database.findReference('pdbs', '1ABC');
        expect(loaded.image).toBe('file:pdb_1ABC.png');
        const files = await database.db.collection('fs.files').find({ 'metadata.refid': '1ABC' }).toArray();
        expect(files.map(file => [file.filename, file.metadata.reftype, file.metadata.field]))
            .toEqual([['pdb_1ABC.png', 'pdbs', 'image']]);
    });

    it('keeps the reference files identical to the ones of the previous version', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reference-qh-'));
        const write = (name, content) => fs.writeFileSync(path.join(directory, name), content);
        const getFiles = async () => (await database.db.collection('fs.files')
            .find({ 'metadata.refid': '2XYZ' }).sort({ 'metadata.field': 1 }).toArray());
        // Load a version of the reference with an image and a logo
        const loadVersion = async (version, force = false) => {
            const reference = { id: '2XYZ', image: 'file:image.png', logo: 'file:logo.png', version };
            const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
            try {
                await database.loadReferenceIfProper('pdbs', reference, false, false, force, directory);
            } finally {
                logSpy.mockRestore();
            }
        };
        try {
            write('image.png', 'image');
            write('logo.png', 'logo');
            await loadVersion('0.0.1');
            const first = await getFiles();
            // Files save their cksum, the same as the workflow
            expect(first.map(file => [file.metadata.field, file.metadata.qh])).toEqual([
                ['image', '5-050d4627045d5f07'], ['logo', '4-24ac2a88650f73f5'],
            ]);
            // A new version with a new logo: the image is the same file, the logo is a new one
            write('logo.png', 'new logo');
            await loadVersion('0.0.2');
            const second = await getFiles();
            expect(second).toHaveLength(2);
            expect(second[0]._id).toEqual(first[0]._id);
            expect(second[1]._id).not.toEqual(first[1]._id);
            expect(second[1].metadata.qh).toMatch(/^8-/);
            expect((await database.findReference('pdbs', '2XYZ')).version).toBe('0.0.2');
            // Forcing the same version keeps all the files, while changed metadata loads the file again
            write('image.png.meta.json', JSON.stringify({ description: 'image' }));
            await loadVersion('0.0.2', true);
            const third = await getFiles();
            expect(third[0]._id).not.toEqual(first[0]._id);
            expect(third[0].metadata.description).toBe('image');
            expect(third[1]._id).toEqual(second[1]._id);
            const loaded = await database.findReference('pdbs', '2XYZ');
            expect([loaded.image, loaded.logo]).toEqual(['file:image.png', 'file:logo.png']);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    it('returns a project handler when syncing an existing project', async () => {
        const project = await database.syncProject('A0001');
        expect(project).not.toBeNull();
        expect(project.data.accession).toBe('A0001');
    });
});
