#!/usr/bin/env node

// Allow reading to the current working directory
const process = require('process');
// Load .env file but let variables already set in the environment take priority
const dotenvLoad = require('dotenv').config({ path: __dirname + '/.env', override: false });

// The environment can be provided also through the command line as environment variables
// e.g. NODE_ENV=production node index.js load /path/to/project
// If that is the case, we should not rely on the .env file and thus we can skip 
// checking if there was any error loading the .env file

// if (dotenvLoad.error) throw dotenvLoad.error;

// "yargs" is a library used to manage script calls from unix console
const yargs = require('yargs');

// Import auxiliar functions
const { idOrAccessionCoerce } = require('./src/utils/auxiliar-functions');
// Hanlde the setup before any command is run
const commonHandler = require('./src/commands');

// -----------------------------------------------------------------------------------------

// Execute different functions and scripts according to the input commands and options
// Display help info when this script is called with no commands or with a "--help" commands
// yargs API: https://github.com/yargs/yargs/blob/HEAD/docs/api.md
yargs
    // load
    .command({
        command: 'load <pdir>', // Command name and positional arguments. Useful for the help
        desc: 'load data from specified file or folder', // Command description. Useful for the help
        builder: yargs => yargs
            // All values from options and positionals are saved at the "argv" object (explained below)
            // project directory
            .positional('pdir', {
                alias: 'project-directory',
                describe: 'Project directory containing all files to be loaded',
                type: 'string'
            })
            // --accession
            .option('a', {
                alias: 'accession',
                description: 'Set the accession.\n' +
                    'Use this to append new data to an already existing project.\n' +
                    'Also use this to create a new project with a specific accession.',
                type: 'string',
                default: null,
                coerce: idOrAccessionCoerce,
            })
            // --conserve
            .option('c', {
                alias: 'conserve',
                description: 'Restrict the data append so the user is never asked and new data is loaded only when there is no conflict',
                type: 'boolean',
                default: false,
            })
            // --overwrite
            .option('o', {
                alias: 'overwrite',
                description: 'Priorize the data append so the user is never asked and current data is overwritten when there is any conflict',
                type: 'boolean',
                default: false,
            })
            // --force-references
            .option('fr', {
                alias: 'force-references',
                description: 'Load references even if their version is equal or lower than the one in the database. ' +
                    'The reference in the database is replaced',
                type: 'boolean',
                default: false,
            })
            // --md-directories
            .option('mdirs', {
                alias: 'md-directories',
                description: 'Set which MD directories are to be loaded',
                type: 'array'
            })
            // --include
            .option('i', {
                alias: 'include',
                description: 'Load only the specified files',
                type: 'array',
            })
            // --exclude
            .option('e', {
                alias: 'exclude',
                description: 'Load all but the specified files',
                type: 'array',
            })
            // --skip-trajectories
            .option('st', {
                alias: 'skip-trajectories',
                description: 'Skip the load of the main trajectory file (trajectory.xtc), both in the binary format (bin) and as is',
                type: 'boolean',
                default: false,
            })
            // --skip-files
            .option('sf', {
                alias: 'skip-files',
                description: 'Skip the load of any file (pdb, xtc, ...), ' +
                    'including the parsed trajectories (trajectory.bin and PCA projections)',
                type: 'boolean',
                default: false,
            })
            // --skip-analyses
            .option('sa', {
                alias: 'skip-analyses',
                description: 'Skip the load of any analyses (md.whatever.json files)',
                type: 'boolean',
                default: false,
            })
            // --skip-counters
            .option('sc', {
                alias: 'skip-counters',
                description: 'Skip the update of the option counters at the end of the load.\n' +
                    'Useful when loading many projects in a row. Run the \'count\' command at the end to update them',
                type: 'boolean',
                default: false,
            })
            // --gromacs-path
            .option('gro', {
                alias: 'gromacs-path', // Option name. Useful for the help
                description: 'Not used any more: trajectories are loaded with no need of gromacs', // Option description. Useful for the help
                type: 'string',
                default: null,
                coerce: idOrAccessionCoerce,
            })
            // --timeout-ms
            .option('t', {
                alias: 'timeout',
                description: 'Wait time in seconds for a newly uploaded file document to become visible in MongoDB. ' +
                    'Only used if the MongoDB driver does not return the document once inserted, which current drivers do',
                type: 'integer',
                default: null,
            }),
        handler: commonHandler('load'), // Call the command script with the command name as argument
    })
    // book
    .command({
        command: 'book <count>',
        desc: 'create empty projects in order to book their accessions',
        builder: yargs => yargs
            // count
            .positional('count', {
                describe: 'Number of projects to book',
                type: 'integer',
            }),
        handler: commonHandler('book'),
    })
    // publish
    .command({
        command: 'publish <id|accession>',
        desc: 'set as "published" a specified project by its accession or internal id',
        builder: yargs => yargs
            // id
            .positional('id', {
                describe: 'ID to process',
                type: 'string',
                coerce: idOrAccessionCoerce,
            }),
        handler: commonHandler('publish'),
    })
    // unpublish
    .command({
        command: 'unpublish <id|accession>',
        desc: 'set as NOT "published" a specified project by its accession or internal id',
        builder: yargs => yargs
            // id
            .positional('id', {
                describe: 'ID or accession to unpublish',
                type: 'string',
                coerce: idOrAccessionCoerce,
            }),
        handler: commonHandler('unpublish'),
    })
    // publish many
    .command({
        command: 'publishall <query>',
        desc: 'Set as "published" multiple projects at once using a query\n' + 
              'Example: publishall \'{\"metadata.COLLECTIONS\": [\"mdbind\"]}\'',
        builder: yargs => yargs
            .positional('query', {
                description: 'Use a query to select projects to be published',
                type: 'string',
            }),
        handler: commonHandler('publishall'),
    })
    // unpublish many
    .command({
        command: 'unpublishall <query>',
        desc: 'Set as NOT "published" multiple projects at once using a query\n' + 
              'Example: unpublishall \'{\"metadata.COLLECTIONS\": [\"mdbind\"]}\'',
        builder: yargs => yargs
            .positional('query', {
                description: 'Use a query to select projects to be unpublished',
                type: 'string',
            }),
        handler: commonHandler('unpublishall'),
    })
    // list
    // DANI: Nunca lo uso
    .command({
        command: 'list',
        desc: 'list all projects and their status',
        builder: yargs => yargs
            .option('l', {
                alias: 'limit',
                description: 'Limit the number of rows shown in the table',
                type: 'integer',
                default: null,
            }),
        handler: commonHandler('list'),
    })
    // delete
    .command({
        command: 'delete [id]',
        aliases: ['drop', 'erase', 'remove'],
        desc: 'Delete any document by its ID. To clean up a published project, you must first unpublish it',
        builder: yargs => yargs
            // --confirm
            .option('y', {
                alias: 'confirm',
                description: 'Confirm already, so the user is never asked for confirmation before deletion',
                type: 'boolean',
                default: false,
            })
            // --skip-counters
            .option('sc', {
                alias: 'skip-counters',
                description: 'Skip the update of the option counters after deleting a project.\n' +
                    'Useful when deleting many projects in a row. Run the \'count\' command at the end to update them',
                type: 'boolean',
                default: false,
            })
            // id
            .positional('id', {
                describe: 'ID of document to delete',
                type: 'string',
                coerce: idOrAccessionCoerce,
            }),
        handler: commonHandler('delete'),
    })
    // cleanup
    // NOTE: ask user to unpublish before cleaning up, to make them think twice
    // NOTE: about what they're about to do since there is no going back from that
    .command({
        command: 'cleanup',
        aliases: ['clean', 'clear'],
        desc: 'Remove orphan data',
        builder: yargs => yargs
            // --confirm
            .option('y', {
                alias: 'confirm',
                description: 'Confirm already, so the user is never asked for confirmation before deletion',
                type: 'boolean',
                default: false,
            }),
        handler: commonHandler('cleanup'),
    })
    // setup
    .command({
        command: 'setup',
        aliases: ['install'],
        desc: 'Setup the database collections and configure their indexation',
        builder: yargs => yargs,
        handler: commonHandler('setup'),
    })
    // update
    .command({
        command: 'update',
        aliases: ['upgrade'],
        desc: 'Update the database schema and data to the latest version',
        builder: yargs => yargs
            .options('force', {
                alias: 'f',
                description: 'Apply the update even if the database is already at the latest version',
                type: 'boolean',
                default: false,
            })
            .options('verbose', {
                alias: 'v',
                description: 'Display detailed information about the update process',
                type: 'boolean',
                default: false,
            }),
        handler: commonHandler('update'),
    })
    // count
    .command({
        command: 'count',
        aliases: ['counters'],
        desc: 'Update the option counters from scratch',
        builder: yargs => yargs,
        handler: commonHandler('count'),
    })
    // check
    .command({
        command: 'check',
        desc: 'print the number of projects in the database',
        builder: yargs => yargs,
        handler: commonHandler('check'),
    })
    .demandCommand() // Demand a minimmum of 1 command
    .strict()
    // Display all descriptions when the command --help is asked or there is no command
    .help().argv; // "argv" is a normal object passed from yargs library
// This object contains the input values of options and positionals from the command
// e.g. in load command, argv contains the values of {folder, gromacs-path}

// in case an exception manages to escape us
process.on('unhandledRejection', error => {
    console.error('Unhandled rejection');
    console.error(error);
});
