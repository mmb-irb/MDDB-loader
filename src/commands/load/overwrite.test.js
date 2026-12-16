// Tests for loads which overwrite or skip data of a project already in the database
// They run the whole load command against the fake Mongo Memory Server of mddb-database
const fs = require('fs');
const os = require('os');
const path = require('path');
const getDatabase = require('../../database');
const load = require('./index');

// Mock the logger: its spinner keeps the event loop alive (see the delete command tests)
jest.mock('../../utils/logger', () => ({
    startLog: jest.fn(),
    updateLog: jest.fn(),
    successLog: jest.fn(),
    warnLog: jest.fn(),
    failLog: jest.fn(message => {
        throw new Error(message);
    }),
    stopFailLog: jest.fn(message => console.error(message)),
    printLog: jest.fn(),
    logText: jest.fn(),
    logTime: jest.fn(() => Date.now()),
    isLogRunning: jest.fn(() => false),
}));

// A real trajectory, used as the main trajectory and as every PCA projection
const XTC_FIXTURE = path.join(__dirname, '../../utils/xtc-decoder/fixtures/atoms-10.xtc');

describe('load command on an already loaded project', () => {
    let database;
    let projectDir;
    let mdDir;
    let accessions = 0;
    let accession;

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

    // A project directory with one MD, its trajectory, 2 PCA projections and 2 analyses
    beforeEach(() => {
        accessions += 1;
        accession = `TOVER${accessions}`;
        projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-overwrite-test-'));
        fs.writeFileSync(path.join(projectDir, 'metadata.json'), JSON.stringify({ NAME: 'test' }));
        fs.writeFileSync(path.join(projectDir, 'topology.json'), JSON.stringify({}));
        mdDir = path.join(projectDir, 'replica_1');
        fs.mkdirSync(mdDir);
        writeMdMetadata({ name: 'replica 1', frames: 10 });
        fs.writeFileSync(path.join(mdDir, 'structure.pdb'), 'ATOM');
        fs.copyFileSync(XTC_FIXTURE, path.join(mdDir, 'trajectory.xtc'));
        fs.copyFileSync(XTC_FIXTURE, path.join(mdDir, 'mdt.pca_trajectory_01.xtc'));
        fs.copyFileSync(XTC_FIXTURE, path.join(mdDir, 'mdt.pca_trajectory_02.xtc'));
        fs.writeFileSync(path.join(mdDir, 'mda.pca.json'), JSON.stringify({ eigenvalues: [2, 1] }));
        fs.writeFileSync(path.join(mdDir, 'mda.rmsd.json'), JSON.stringify({ data: [0, 1] }));
        // The load is chatty
        jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(projectDir, { recursive: true, force: true });
    });

    const writeMdMetadata = metadata =>
        fs.writeFileSync(path.join(mdDir, 'metadata.json'), JSON.stringify(metadata));

    // Run the load command as 'load <dir> -a <accession> -mdirs replica_1 -o -sc' plus the given options
    const runLoad = options => load({
        pdir: projectDir, mdirs: ['replica_1'], accession, overwrite: true, skipCounters: true, ...options,
    }, database);

    // Get the MD files and analyses in the database, as name -> id
    // Analyses are also checked in their collection, not only in the project
    const getMdState = async () => {
        const project = await database.findProject(accession);
        const md = project.mds[0];
        const files = Object.fromEntries(md.files.map(file => [file.name, String(file.id)]));
        const analyses = Object.fromEntries(md.analyses.map(analysis => [analysis.name, String(analysis.id)]));
        const storedAnalyses = await database.analyses.find({ project: project._id, md: 0 }).toArray();
        expect(storedAnalyses.map(analysis => analysis.name).sort()).toEqual(Object.keys(analyses).sort());
        const storedFiles = await database.files.find({ 'metadata.project': project._id, 'metadata.md': 0 }).toArray();
        expect(storedFiles.map(file => file.filename).sort()).toEqual(Object.keys(files).sort());
        // MD metadata is merged in the MD object itself
        return { files, analyses, md };
    };

    const PARSED_FILES = ['trajectory.bin', 'pca_trajectory_01.bin', 'pca_trajectory_02.bin'];

    it('loads everything the first time', async () => {
        await runLoad({});
        const state = await getMdState();
        expect(Object.keys(state.files).sort()).toEqual(
            [...PARSED_FILES, 'structure.pdb', 'trajectory.xtc'].sort());
        expect(Object.keys(state.analyses).sort()).toEqual(['pca', 'rmsd']);
    });

    it('updates only the metadata with --skip-files and --skip-analyses', async () => {
        await runLoad({});
        const before = await getMdState();
        writeMdMetadata({ name: 'replica 1', frames: 10, TEMP: 310 });
        await runLoad({ skipFiles: true, skipAnalyses: true });
        const after = await getMdState();
        // Same files and analyses, with the same ids: nothing was loaded again nor deleted
        expect(after.files).toEqual(before.files);
        expect(after.analyses).toEqual(before.analyses);
        expect(before.md.TEMP).toBeUndefined();
        expect(after.md.TEMP).toBe(310);
    });

    it('keeps the pca analysis when only the PCA projections are overwritten', async () => {
        await runLoad({});
        const before = await getMdState();
        await runLoad({ skipAnalyses: true, skipTrajectories: true });
        const after = await getMdState();
        // The projections are new
        expect(after.files['pca_trajectory_01.bin']).not.toBe(before.files['pca_trajectory_01.bin']);
        expect(after.files['pca_trajectory_02.bin']).not.toBe(before.files['pca_trajectory_02.bin']);
        // The analyses are the same
        expect(after.analyses).toEqual(before.analyses);
    });

    it('keeps the pca analysis when only a PCA projection is included', async () => {
        await runLoad({});
        const before = await getMdState();
        await runLoad({ include: ['replica_1/mdt.pca_trajectory_02.xtc'] });
        const after = await getMdState();
        expect(after.files['pca_trajectory_01.bin']).toBe(before.files['pca_trajectory_01.bin']);
        expect(after.files['pca_trajectory_02.bin']).not.toBe(before.files['pca_trajectory_02.bin']);
        expect(after.analyses).toEqual(before.analyses);
    });

    it('loads a missing pca analysis with its projections, and keeps it', async () => {
        await runLoad({});
        // The MD lost its pca analysis but kept the projections, as A04AK on 2026-12-15
        const project = await database.syncProject(accession);
        await project.deleteAnalysis('pca', 0, false);
        expect(Object.keys((await getMdState()).analyses)).toEqual(['rmsd']);
        await runLoad({});
        const after = await getMdState();
        expect(Object.keys(after.analyses).sort()).toEqual(['pca', 'rmsd']);
        expect(Object.keys(after.files).sort()).toEqual(
            [...PARSED_FILES, 'structure.pdb', 'trajectory.xtc'].sort());
    });

    it('replaces the whole pca group when the pca analysis is overwritten', async () => {
        await runLoad({});
        const before = await getMdState();
        // The new PCA has a single projection: the old second one must go away with the old analysis
        fs.rmSync(path.join(mdDir, 'mdt.pca_trajectory_02.xtc'));
        await runLoad({ skipTrajectories: true });
        const after = await getMdState();
        expect(after.analyses.pca).not.toBe(before.analyses.pca);
        expect(after.files['pca_trajectory_01.bin']).not.toBe(before.files['pca_trajectory_01.bin']);
        expect(after.files).not.toHaveProperty(['pca_trajectory_02.bin']);
        // Trajectories were skipped: the main one is the same
        expect(after.files['trajectory.bin']).toBe(before.files['trajectory.bin']);
    });
});
