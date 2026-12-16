// Tests for not loading again the files and trajectories already loaded from identical files
// getDatabase() connects to a fake Mongo Memory Server in 'test' context
const fs = require('fs');
const os = require('os');
const path = require('path');
const getDatabase = require('../../database');
const load = require('./index');
// Trajectories are decoded in a worker thread. The tests give the frames instead
jest.mock('../../utils/read-and-parse-trajectory', () => jest.fn());
const readAndParseTrajectory = require('../../utils/read-and-parse-trajectory');

describe('load command with files already loaded', () => {
    let database;
    let projectDir;
    // Every test loads its own project
    let accession;
    let projects = 0;

    beforeAll(async () => {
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
    }, 60000);

    afterEach(() => {
        fs.rmSync(projectDir, { recursive: true, force: true });
    });

    // Write a project with one MD and a PCA projection
    const writeProject = () => {
        projects += 1;
        accession = `CKSUM${projects}`;
        projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-cksum-test-'));
        fs.writeFileSync(path.join(projectDir, 'metadata.json'), JSON.stringify({ NAME: 'Cksum test' }));
        fs.writeFileSync(path.join(projectDir, 'topology.json'), JSON.stringify({}));
        fs.writeFileSync(path.join(projectDir, 'topology.tpr'), 'project topology');
        const mdDir = path.join(projectDir, 'replica_1');
        fs.mkdirSync(mdDir);
        fs.writeFileSync(path.join(mdDir, 'metadata.json'), JSON.stringify({ name: 'replica 1', frames: 2 }));
        fs.writeFileSync(path.join(mdDir, 'structure.pdb'), 'structure');
        fs.writeFileSync(path.join(mdDir, 'trajectory.xtc'), 'trajectory');
        fs.writeFileSync(path.join(mdDir, 'mdt.pca_projection_00.xtc'), 'projection');
        return mdDir;
    };

    // Every trajectory has 2 frames of 3 atoms, with their boxes if requested
    const mockTrajectories = () => readAndParseTrajectory.mockImplementation(
        async function* (filepath, gromacsCommand, addOneFrame, abort, addOneBox) {
            for (let frame = 0; frame < 2; frame++) {
                addOneFrame();
                if (addOneBox) addOneBox(Buffer.alloc(9 * 4));
                yield Buffer.alloc(3 * 3 * 4);
            }
        });

    // Load the project quietly and return the names of the files uploaded
    const runLoad = async () => {
        const uploads = [];
        const openUploadStream = database.bucket.openUploadStream.bind(database.bucket);
        const spy = jest.spyOn(database.bucket, 'openUploadStream').mockImplementation((filename, options) => {
            uploads.push(filename);
            return openUploadStream(filename, options);
        });
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await load({ pdir: projectDir, mdirs: ['replica_1'], accession, skipCounters: true, overwrite: true }, database);
        } finally {
            spy.mockRestore();
            logSpy.mockRestore();
        }
        return uploads.sort();
    };

    // The box of the MD is in its metadata, as the workflow writes it when it is not the project box
    const writeMdMetadata = (mdDir, metadata) =>
        fs.writeFileSync(path.join(mdDir, 'metadata.json'), JSON.stringify({ name: 'replica 1', frames: 2, metadata }));

    const getFileDocument = async (name, md) => {
        const project = await database.projects.findOne({ accession });
        return database.files.findOne({ filename: name, 'metadata.project': project._id, 'metadata.md': md });
    };

    it('loads again only the files and trajectories which changed', async () => {
        mockTrajectories();
        const mdDir = writeProject();
        expect(await runLoad()).toEqual([
            'pca_projection_00.bin', 'structure.pdb', 'topology.tpr', 'trajectory.bin', 'trajectory.xtc',
        ]);
        // Every file has the cksum of its source file, the same as the workflow
        expect((await getFileDocument('trajectory.bin', 0)).metadata.qh).toBe('10-0c15a2e5f82305c0');
        expect((await getFileDocument('trajectory.xtc', 0)).metadata.qh).toBe('10-0c15a2e5f82305c0');
        // Nothing is loaded again from identical files
        expect(await runLoad()).toEqual([]);
        // Changed files are loaded again, with their new cksum
        fs.writeFileSync(path.join(mdDir, 'trajectory.xtc'), 'new trajectory');
        fs.writeFileSync(path.join(mdDir, 'mdt.pca_projection_00.xtc'), 'new projection');
        fs.writeFileSync(path.join(projectDir, 'topology.tpr'), 'new project topology');
        expect(await runLoad()).toEqual(['pca_projection_00.bin', 'topology.tpr', 'trajectory.bin', 'trajectory.xtc']);
        expect((await getFileDocument('trajectory.bin', 0)).metadata.qh).toMatch(/^14-/);
        // A file whose additional metadata changed is loaded again
        fs.writeFileSync(path.join(mdDir, 'structure.pdb.meta.json'), JSON.stringify({ description: 'new' }));
        expect(await runLoad()).toEqual(['structure.pdb']);
        expect(await runLoad()).toEqual([]);
        // The project keeps one entry for each file
        const project = await database.projects.findOne({ accession });
        expect(project.files.map(file => file.name).sort()).toEqual(['topology.tpr']);
        expect(project.mds[0].files.map(file => file.name).sort()).toEqual([
            'pca_projection_00.bin', 'structure.pdb', 'trajectory.bin', 'trajectory.xtc',
        ]);
    });

    it('loads the main trajectory again if its box file is missing or left over', async () => {
        mockTrajectories();
        const mdDir = writeProject();
        const box = database.STANDARD_BOX_FILENAME;
        expect(await runLoad()).toContain('trajectory.bin');
        expect(await getFileDocument(box, 0)).toBeNull();
        // The box is dynamic now: the trajectory is loaded again with its box vectors
        writeMdMetadata(mdDir, { BOX: 'dyn' });
        expect(await runLoad()).toEqual([box, 'trajectory.bin']);
        expect((await getFileDocument(box, 0)).metadata.frames).toBe(2);
        expect(await runLoad()).toEqual([]);
        // The box is not dynamic any more: the trajectory is loaded again without the box file
        writeMdMetadata(mdDir, { BOX: null });
        expect(await runLoad()).toEqual(['trajectory.bin']);
        expect(await getFileDocument(box, 0)).toBeNull();
        expect(await runLoad()).toEqual([]);
    });
});
