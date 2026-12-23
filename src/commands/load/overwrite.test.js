// Tests for loads which overwrite or skip data of a project already in the database
// They run the whole load command against the fake Mongo Memory Server of mddb-database
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('mddb-database');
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

// Questions to the user are answered by the tests, and any other question fails instead of waiting
jest.mock('../../utils/auxiliar-functions', () => ({
    ...jest.requireActual('../../utils/auxiliar-functions'),
    userConfirm: jest.fn(async question => {
        throw new Error(`Unexpected question: ${question}`);
    }),
    userConfirmDataLoad: jest.fn(),
}));
const { userConfirmDataLoad } = require('../../utils/auxiliar-functions');

// A real trajectory, used as the main trajectory and as every PCA projection
const XTC_FIXTURE = path.join(__dirname, '../../utils/xtc-decoder/fixtures/atoms-10.xtc');
// Another one, for the trajectories which change between loads
// Files identical to the loaded ones are not loaded again, so only changed files are overwritten
const NEW_XTC_FIXTURE = path.join(__dirname, '../../utils/xtc-decoder/fixtures/atoms-9.xtc');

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
        userConfirmDataLoad.mockReset();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(projectDir, { recursive: true, force: true });
    });

    const writeMdMetadata = metadata =>
        fs.writeFileSync(path.join(mdDir, 'metadata.json'), JSON.stringify(metadata));

    // Change an MD trajectory, so it is not identical to the loaded one
    const changeTrajectory = filename => fs.copyFileSync(NEW_XTC_FIXTURE, path.join(mdDir, filename));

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

    // Get the questions about overwriting data which include the given text
    const getQuestions = text => userConfirmDataLoad.mock.calls.map(([question]) => question)
        .filter(question => question.includes(text));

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
        changeTrajectory('mdt.pca_trajectory_01.xtc');
        changeTrajectory('mdt.pca_trajectory_02.xtc');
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
        changeTrajectory('mdt.pca_trajectory_02.xtc');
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

    it('replaces the analyses and keeps every file with --skip-files', async () => {
        await runLoad({});
        const before = await getMdState();
        await runLoad({ skipFiles: true });
        const after = await getMdState();
        // Same files with the same ids, the PCA projections included
        expect(after.files).toEqual(before.files);
        expect(after.analyses.pca).not.toBe(before.analyses.pca);
        expect(after.analyses.rmsd).not.toBe(before.analyses.rmsd);
    });

    it('keeps the PCA projections when only the pca analysis is included', async () => {
        await runLoad({});
        const before = await getMdState();
        await runLoad({ include: ['replica_1/mda.pca.json'] });
        const after = await getMdState();
        expect(after.files).toEqual(before.files);
        expect(after.analyses.pca).not.toBe(before.analyses.pca);
        expect(after.analyses.rmsd).toBe(before.analyses.rmsd);
    });

    it('keeps the other clusters analyses and the screenshots when only one clusters analysis is included', async () => {
        fs.writeFileSync(path.join(mdDir, 'mda.clusters_01.json'), JSON.stringify({ clusters: [1] }));
        fs.writeFileSync(path.join(mdDir, 'mda.clusters_02.json'), JSON.stringify({ clusters: [2] }));
        fs.writeFileSync(path.join(mdDir, 'mdf.clusters_01_screenshot_00.webp'), 'image 1');
        fs.writeFileSync(path.join(mdDir, 'mdf.clusters_02_screenshot_00.webp'), 'image 2');
        await runLoad({});
        const before = await getMdState();
        expect(before.files).toHaveProperty(['clusters_01_screenshot_00.webp']);
        expect(before.files).toHaveProperty(['clusters_02_screenshot_00.webp']);
        await runLoad({ include: ['replica_1/mda.clusters_01.json'] });
        const after = await getMdState();
        expect(after.files).toEqual(before.files);
        expect(after.analyses['clusters-01']).not.toBe(before.analyses['clusters-01']);
        expect(after.analyses['clusters-02']).toBe(before.analyses['clusters-02']);
    });

    it('changes nothing with --conserve', async () => {
        await runLoad({});
        const before = await getMdState();
        await runLoad({ overwrite: false, conserve: true });
        const after = await getMdState();
        expect(after.files).toEqual(before.files);
        expect(after.analyses).toEqual(before.analyses);
    });

    it('asks once before replacing the PCA projections, and keeps the pca analysis', async () => {
        await runLoad({});
        const before = await getMdState();
        changeTrajectory('mdt.pca_trajectory_01.xtc');
        changeTrajectory('mdt.pca_trajectory_02.xtc');
        userConfirmDataLoad.mockResolvedValue(true);
        await runLoad({ overwrite: false, skipAnalyses: true, skipTrajectories: true });
        const after = await getMdState();
        expect(after.files['pca_trajectory_01.bin']).not.toBe(before.files['pca_trajectory_01.bin']);
        expect(after.files['pca_trajectory_02.bin']).not.toBe(before.files['pca_trajectory_02.bin']);
        expect(after.analyses).toEqual(before.analyses);
        // The answer for the first projection applies to the second one
        const questions = userConfirmDataLoad.mock.calls.map(([question]) => question)
            .filter(question => question.includes('pca_trajectory'));
        expect(questions).toHaveLength(1);
        expect(questions[0]).toContain('The analysis itself is kept');
    });

    it('asks before replacing the pca analysis, and keeps its projections with --skip-files', async () => {
        await runLoad({});
        const before = await getMdState();
        userConfirmDataLoad.mockResolvedValue(true);
        await runLoad({ overwrite: false, skipFiles: true });
        const after = await getMdState();
        expect(after.files).toEqual(before.files);
        expect(after.analyses.pca).not.toBe(before.analyses.pca);
        const [question] = getQuestions('analysis named "pca"');
        expect(question).toContain('The 2 "pca" files are kept');
        // There is no other pca analysis
        expect(question).not.toContain('other "pca" analysis');
    });

    it('says the answer is used for any other clusters analysis, and mentions no files when there are none', async () => {
        fs.writeFileSync(path.join(mdDir, 'mda.clusters_01.json'), JSON.stringify({ clusters: [1] }));
        fs.writeFileSync(path.join(mdDir, 'mda.clusters_02.json'), JSON.stringify({ clusters: [2] }));
        await runLoad({});
        userConfirmDataLoad.mockResolvedValue(true);
        await runLoad({ overwrite: false, include: ['replica_1/mda.clusters_01.json'] });
        const [question] = getQuestions('analysis named "clusters-01"');
        // Only clusters-01 is in this load: the question must not say there are other analyses in it
        expect(question).toContain('The answer is also used for any other "clusters" analysis in this load');
        // Nothing else is kept since the group has no files
        expect(question).not.toContain('kept');
    });

    it('asks about every file of no analysis on its own', async () => {
        await runLoad({});
        const before = await getMdState();
        changeTrajectory('trajectory.xtc');
        fs.writeFileSync(path.join(mdDir, 'structure.pdb'), 'ATOM 2');
        // Conserve the structure only
        userConfirmDataLoad.mockImplementation(async question => !question.includes('"structure.pdb"'));
        await runLoad({ overwrite: false, skipAnalyses: true });
        const after = await getMdState();
        expect(getQuestions('"trajectory.bin"')).toHaveLength(1);
        expect(getQuestions('"structure.pdb"')).toHaveLength(1);
        expect(getQuestions('"trajectory.xtc"')).toHaveLength(1);
        expect(after.files['structure.pdb']).toBe(before.files['structure.pdb']);
        expect(after.files['trajectory.bin']).not.toBe(before.files['trajectory.bin']);
        expect(after.files['trajectory.xtc']).not.toBe(before.files['trajectory.xtc']);
    });

    it('replaces the pca group but not other analyses whose name starts with pca', async () => {
        fs.writeFileSync(path.join(mdDir, 'mda.pca_contacts.json'), JSON.stringify({ contacts: [1] }));
        await runLoad({});
        const before = await getMdState();
        expect(before.analyses).toHaveProperty(['pca-contacts']);
        // A new PCA, with its projections, and no pca-contacts analysis this time
        fs.rmSync(path.join(mdDir, 'mda.pca_contacts.json'));
        await runLoad({ skipTrajectories: true });
        const after = await getMdState();
        expect(after.analyses.pca).not.toBe(before.analyses.pca);
        expect(after.analyses['pca-contacts']).toBe(before.analyses['pca-contacts']);
    });

    it('replaces the whole clusters group in a full load, stale analyses and screenshots included', async () => {
        fs.writeFileSync(path.join(mdDir, 'mda.clusters_01.json'), JSON.stringify({ clusters: [1] }));
        fs.writeFileSync(path.join(mdDir, 'mda.clusters_02.json'), JSON.stringify({ clusters: [2] }));
        fs.writeFileSync(path.join(mdDir, 'mdf.clusters_01_screenshot_00.webp'), 'image 1');
        fs.writeFileSync(path.join(mdDir, 'mdf.clusters_02_screenshot_00.webp'), 'image 2');
        await runLoad({});
        const before = await getMdState();
        // The new clustering has a single cluster
        fs.rmSync(path.join(mdDir, 'mda.clusters_02.json'));
        fs.rmSync(path.join(mdDir, 'mdf.clusters_02_screenshot_00.webp'));
        await runLoad({ skipTrajectories: true });
        const after = await getMdState();
        expect(after.analyses['clusters-01']).not.toBe(before.analyses['clusters-01']);
        expect(after.files['clusters_01_screenshot_00.webp']).not.toBe(before.files['clusters_01_screenshot_00.webp']);
        expect(after.analyses).not.toHaveProperty(['clusters-02']);
        expect(after.files).not.toHaveProperty(['clusters_02_screenshot_00.webp']);
    });

    it('replaces stale pocket files in a full load and keeps them with --skip-files', async () => {
        fs.writeFileSync(path.join(mdDir, 'mda.pockets.json'), JSON.stringify({ pockets: [1, 2] }));
        fs.writeFileSync(path.join(mdDir, 'mdf.pocket_01.pdb'), 'ATOM 1');
        fs.writeFileSync(path.join(mdDir, 'mdf.pocket_02.pdb'), 'ATOM 2');
        await runLoad({});
        const first = await getMdState();
        expect(first.files).toHaveProperty(['pocket_02.pdb']);
        // The new pockets analysis finds a single pocket
        fs.rmSync(path.join(mdDir, 'mdf.pocket_02.pdb'));
        await runLoad({ skipTrajectories: true });
        const second = await getMdState();
        expect(second.analyses.pockets).not.toBe(first.analyses.pockets);
        expect(second.files['pocket_01.pdb']).not.toBe(first.files['pocket_01.pdb']);
        expect(second.files).not.toHaveProperty(['pocket_02.pdb']);
        // Loading the analysis alone keeps the pocket files
        await runLoad({ skipFiles: true });
        const third = await getMdState();
        expect(third.analyses.pockets).not.toBe(second.analyses.pockets);
        expect(third.files).toEqual(second.files);
    });

    it('conserves an analysis and its new files together when the user says no', async () => {
        await runLoad({});
        const before = await getMdState();
        userConfirmDataLoad.mockResolvedValue(false);
        await runLoad({ overwrite: false });
        const after = await getMdState();
        expect(after.files).toEqual(before.files);
        expect(after.analyses).toEqual(before.analyses);
        // The answer for the pca analysis is used for its projections
        expect(getQuestions('analysis named "pca"')).toHaveLength(1);
        expect(getQuestions('pca_trajectory')).toHaveLength(0);
    });

    it('loads project analyses and files with the same rules as the MD ones', async () => {
        fs.writeFileSync(path.join(projectDir, 'mda.pockets.json'), JSON.stringify({ pockets: [1, 2] }));
        fs.writeFileSync(path.join(projectDir, 'mdf.pocket_01.pdb'), 'ATOM 1');
        fs.writeFileSync(path.join(projectDir, 'mdf.pocket_02.pdb'), 'ATOM 2');
        // Get the project files and analyses, as name -> id
        const getProjectState = async () => {
            const project = await database.findProject(accession);
            const files = Object.fromEntries(project.files.map(file => [file.name, String(file.id)]));
            const analyses = Object.fromEntries(project.analyses.map(analysis => [analysis.name, String(analysis.id)]));
            for (const id of Object.values(analyses))
                expect(await database.analyses.findOne({ _id: new Database.ObjectId(id) })).not.toBeNull();
            return { files, analyses };
        };
        await runLoad({});
        const first = await getProjectState();
        expect(Object.keys(first.analyses)).toEqual(['pockets']);
        expect(Object.keys(first.files).sort()).toEqual(['pocket_01.pdb', 'pocket_02.pdb']);
        // A full load replaces the whole group
        fs.rmSync(path.join(projectDir, 'mdf.pocket_02.pdb'));
        await runLoad({ skipTrajectories: true });
        const second = await getProjectState();
        expect(second.analyses.pockets).not.toBe(first.analyses.pockets);
        expect(second.files['pocket_01.pdb']).not.toBe(first.files['pocket_01.pdb']);
        expect(second.files).not.toHaveProperty(['pocket_02.pdb']);
        // Loading the analysis alone keeps the files
        await runLoad({ skipFiles: true });
        const third = await getProjectState();
        expect(third.analyses.pockets).not.toBe(second.analyses.pockets);
        expect(third.files).toEqual(second.files);
        // Loading the files alone keeps the analysis
        fs.writeFileSync(path.join(projectDir, 'mdf.pocket_01.pdb'), 'ATOM 1 changed');
        await runLoad({ skipAnalyses: true, skipTrajectories: true });
        const fourth = await getProjectState();
        expect(fourth.analyses).toEqual(third.analyses);
        expect(fourth.files['pocket_01.pdb']).not.toBe(third.files['pocket_01.pdb']);
    });

    it('never deletes an analysis loaded by the same load when it replaces a group', async () => {
        fs.writeFileSync(path.join(mdDir, 'mda.clusters_02.json'), JSON.stringify({ clusters: [2] }));
        fs.writeFileSync(path.join(mdDir, 'mdf.clusters_02_screenshot_00.webp'), 'image 2');
        await runLoad({});
        const before = await getMdState();
        // A new clusters-01, which is loaded before the clusters-02 in the database is replaced with its group
        fs.writeFileSync(path.join(mdDir, 'mda.clusters_01.json'), JSON.stringify({ clusters: [1] }));
        fs.writeFileSync(path.join(mdDir, 'mdf.clusters_01_screenshot_00.webp'), 'image 1');
        await runLoad({ skipTrajectories: true });
        const after = await getMdState();
        expect(after.analyses).toHaveProperty(['clusters-01']);
        expect(after.analyses['clusters-02']).not.toBe(before.analyses['clusters-02']);
        expect(after.files).toHaveProperty(['clusters_01_screenshot_00.webp']);
        expect(after.files['clusters_02_screenshot_00.webp']).not.toBe(before.files['clusters_02_screenshot_00.webp']);
    });

    it('refuses collections with the format of a collection accession before loading anything', async () => {
        const writeCollections = id => fs.writeFileSync(path.join(projectDir, 'collections.json'),
            JSON.stringify([{ id, name: 'test', type: 'dataset' }]));
        for (const id of ['MDC-A000O', 'mdc-a000o']) {
            writeCollections(id);
            await expect(runLoad({})).rejects.toThrow('has the format of a collection accession');
            expect(await database.projects.findOne({ accession })).toBeNull();
            expect(await database.collection_refs.findOne({ id })).toBeNull();
        }
        writeCollections('mdc-1');
        await runLoad({});
        expect(await database.collection_refs.findOne({ id: 'mdc-1' })).not.toBeNull();
    });
});
