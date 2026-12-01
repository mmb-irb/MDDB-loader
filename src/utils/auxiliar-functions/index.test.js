// userConfirm must not wait forever when nobody can answer (e.g. a container started with 'podman run -d')

// Requiring mddb-database starts a fake Mongo that keeps jest from exiting, and it is not needed here
jest.mock('mddb-database', () => ({ Database: class {} }));

describe('userConfirm timeout', () => {
    const originalTimeout = process.env.PROMPT_TIMEOUT;
    let userConfirm;

    beforeEach(() => {
        jest.resetModules();
        // A prompt nobody answers
        jest.doMock('prompts', () => jest.fn(() => new Promise(() => {})));
        ({ userConfirm } = require('./index'));
    });
    afterEach(() => {
        if (originalTimeout === undefined) delete process.env.PROMPT_TIMEOUT;
        else process.env.PROMPT_TIMEOUT = originalTimeout;
        jest.dontMock('prompts');
    });

    test('fails when nobody answers in time', async () => {
        process.env.PROMPT_TIMEOUT = '0.05';
        await expect(userConfirm('Continue?')).rejects.toThrow(/Nobody answered in 0.05 seconds/);
    });

    test('after a timeout the next questions fail right away', async () => {
        process.env.PROMPT_TIMEOUT = '0.05';
        await expect(userConfirm('First?')).rejects.toThrow(/Nobody answered/);
        await expect(userConfirm('Second?')).rejects.toThrow(/Not asking again/);
    });

    test('rejects an invalid PROMPT_TIMEOUT', async () => {
        process.env.PROMPT_TIMEOUT = 'soon';
        await expect(userConfirm('Continue?')).rejects.toThrow(/PROMPT_TIMEOUT must be/);
    });

    test('returns the answer when the user answers', async () => {
        jest.resetModules();
        jest.doMock('prompts', () => jest.fn(async () => ({ confirm: 'Y' })));
        process.env.PROMPT_TIMEOUT = '5';
        ({ userConfirm } = require('./index'));
        await expect(userConfirm('Continue?')).resolves.toBe('Y');
    });
});
