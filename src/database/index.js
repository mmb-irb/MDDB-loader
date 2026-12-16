// Files system
const fs = require('fs');
// Compare the metadata of loaded files
const { isDeepStrictEqual } = require('util');
// Import the MDDB database handler
const { databaseConnection, Database } = require('mddb-database');
// This utility displays in console a dynamic loading status
const logger = require('../utils/logger');
// Add colors in console
const chalk = require('chalk');
// This tool converts miliseconds (ms) to a more human friendly string (e.g. 1337000000 -> 15d 11h 23m 20s)
const prettyMs = require('pretty-ms');
// Load auxiliar functions
const {
    mongoidFormat,
    userConfirm,
    userConfirmOrphanDataDeletion,
    getMimeTypeFromFilename,
    loadJSON,
} = require('../utils/auxiliar-functions');
// The project class is used to handle database data from a specific project
const Project = require('./project');
// The reference class is used to handle database data from a specific reference
const Reference = require('./reference');
const { GRIDFS_CHUNK_BYTES, CHUNKS_PER_WRITE } = require('../utils/constants');

// Time for the chunks still in flight to land before deleting the chunks of a failed upload
const ABORT_SETTLE_MS = 2000;

// Set the loader-specific database handler class
class Database4Loader extends Database {
    constructor (client) {
        // The loader works only in local nodes so we set the 'isGlobal' parameter as false
        const isGlobal = false;
        super(client, isGlobal);
        // Keep track of the newly inserted data
        // This way, in case anything goes wrong, we can revert changes
        this.inserted_data = [];
        this.new_accession_issued = false;
        // Keep track of the currently inserting file
        // This way, in case anything goes wrong, we can delete orphan chunks
        this.currentUploadId = null;
    };

    // Get the generic name of a document by the collection it belongs to
    // Plural is returned by default but you can provide the number of ducments
    // Thus in case it is a single document the singular is returned
    // This is used for displaying only
    nameCollectionDocuments = (collectionKey, numberOfDocuments = 0) => {
        const collectionConfig = this.COLLECTIONS[collectionKey];
        const documentNames = collectionConfig.documentNames;
        if (!documentNames) throw new Error(`Not supported collection ${collectionKey}`);
        return numberOfDocuments === 1 ? documentNames.singular : documentNames.plural;
    }

    // Whether the database server is locked for writing (db.fsyncLock)
    // The MDDB backup service (mongo-backup) locks it while it dumps the database, and writes
    // made meanwhile do not fail: they wait until the lock is released, which may take hours
    // The '$ownOps' option lets users without admin privileges run 'currentOp'
    // The response still reports the server-wide 'fsyncLock' state
    isWriteLocked = async () => {
        const status = await this.client.db('admin').command({ currentOp: 1, $ownOps: true });
        return status.fsyncLock === true;
    }

    // Find a project by its id or accession
    // Return null if project does not exist
    findProject = async idOrAccession => {
        // WARNING: Here we must kill the process if the input id or accession is undefined or null
        // WARNING: The query would just return the first project in the database which is very dangerous
        if (!idOrAccession) throw new Error('Missing ID or Accession');
        // Set the project query
        let query;
        // If it is an object id we can directly query with it
        if (mongoidFormat.test(idOrAccession)) {
            // If it is a mongo object id already then use it as is
            if (idOrAccession.constructor === Database.ObjectId) query = idOrAccession;
            // If it is a string the set the mongo object id from it
            else query = new Database.ObjectId(idOrAccession);
        }
        // If it is an accession we have to query in a specific format
        else query = { accession: idOrAccession };
        // Find the already existing project in mongo
        const projectData = await this.projects.findOne(query);
        return projectData;
    }

    // Find an already existing project in the database and return the project data handler
    // Return null if the project does not exist
    syncProject = async idOrAccession => {
        // Find the already existing project in mongo
        const projectData = await this.findProject(idOrAccession);
        if (!projectData) return null;
        return new Project(projectData, this);
    }

    // Create a new project in the database and return the project data handler
    // An accession may be passed
    // If no accession is passed then a new accession is issued with the default format
    createProject = async (forcedAccession = null) => {
        // If the accession was forced then check it does not exists
        if (forcedAccession) {
            const previousProjectData = await this.projects.findOne({ accession: forcedAccession });
            if (previousProjectData) throw new Error(`Forced accession '${forcedAccession}' already exists`);
        }
        // Create a new project
        // DANI: El mdref está fuertemente hardcodeado, hay que pensarlo
        const newAccession = forcedAccession || await this.issueNewAccession();
        const projectData = {
            accession: newAccession,
            published: false,
            metadata: {},
            mds: [],
            mdref: 0,
            files: [],
            analyses: [],
            // Record the moment when this project was created
            creationDate: new Date(),
        };
        logger.startLog(`📝 Adding new database project`);
        // Load the new project
        const result = await this.projects.insertOne(projectData);
        // If the operation failed
        if (result.acknowledged === false) return logger.failLog(`📝 Failed to add new database project`);
        logger.successLog(`📝 Added new database project -> ${result.insertedId}`);
        // Update the project id
        projectData._id = result.insertedId;
        // Update the inserted data in case we need to revert the change
        this.inserted_data.push({
            name: 'new project',
            collection: this.projects,
            id: result.insertedId
        });
        // Set the new project handler and return it
        return new Project(projectData, this);
    }

    // Iterate over projects ids in the database
    iterateProjectIds = async function* (query = {}) {
        const availableProjects = await this.projects.find(query, { projection: { _id: true } });
        const projectCount = await availableProjects.count();
        console.log(`Iterating ${projectCount} project ids`);
        for await (const project of availableProjects) yield project._id;
    }

    // Iterate over projects in the database
    iterateProjects = async function* (query = {}) {
        const availableProjects = await this.projects.find(query, { projection: { _id: true } });
        const projectCount = await availableProjects.count();
        console.log(`Iterating ${projectCount} projects`);
        for await (const project of availableProjects) {
            yield this.syncProject(project._id);
        }
    }

    // Find a reference in the database from its type and id
    findReference = async (referenceType, referenceId) => {
        // Set the reference configuration
        const refereceConfig = this.REFERENCES[referenceType];
        const collection = this[refereceConfig.collectionName];
        const idField = refereceConfig.idField;
        // Check if the reference is already in the database
        const referenceQuery = { [idField]: referenceId };
        return await collection.findOne(referenceQuery);
    }

    // Find an already existing reference in the database and return the reference data handler
    // Return null if the reference does not exist
    syncReference = async (referenceType, referenceId) => {
        const refereceData = await this.findReference(referenceType, referenceId)
        if (!refereceData) return null;
        return new Reference(referenceType, refereceData, this);
    }

    // Add a new reference in the references collection in case it does not exist yet
    // Paths of the reference files ('file:' values) are relative to the directory, if passed
    loadReferenceIfProper = async (referenceType, referenceData, conserve, overwrite, force = false, directory = '') => {
        // Set a handler for the new reference
        const newReference = new Reference(referenceType, referenceData, this, directory);
        // Check if the reference is already in the database
        const previousReference = await this.syncReference(referenceType, newReference.id);
        // Fields of the files already loaded with the previous reference from identical files
        // These files are kept instead of being deleted and loaded again
        let keptFields = new Set();
        // If so we must compare previous and new reference data
        if (previousReference) {
            // If there are no changes or the new reference is older then there is nothing to upload
            // Unless the user has forced the load
            if (!force && newReference.version <= previousReference.version)
                return console.log(chalk.grey(`  The ${previousReference.label} is already in the database and updated`));
            keptFields = await newReference.findIdenticalFiles(previousReference);
            // Otherwise we must delete the old refernce, to purge any possible associated files
            // Then update the reference itself
            await previousReference.deleteReference(keptFields);
        }
        // Load the new reference, including its associated files
        await newReference.loadReference(keptFields);
    };

    // Check if a reference is still under usage
    // i.e. there is at least one project using it
    // Delete the reference otherwise
    deleteReferenceIfProper = async (referenceType, referenceId) => {
        // Make sure the reference exists
        const reference = await this.syncReference(referenceType, referenceId);
        if (!reference)
            return console.log(chalk.red(`The "${referenceType}" reference "${referenceId}" does not exist already`));
        // If the reference is still used by at least 1 project then stop here
        const count = await this.projects.count({ [reference.projectIdsField]: referenceId });
        if (count > 0)
            return console.log(chalk.grey(`The ${reference.label} is still used by ${count} other projects`));
        // Delete the reference from the database
        await reference.deleteReference();
    }

    // Check if a loaded file was loaded from an identical file: the qh in the metadata of its file document (fs.files)
    // is the cksum of the new file. Files loaded before cksums were saved have no qh, so they never are
    // If additional metadata is passed (e.g. from a .meta.json file) then all its fields must match as well
    isLoadedFromIdenticalFile = (fileDocument, cksum, additionalMetadata) => {
        const metadata = fileDocument.metadata || {};
        if (metadata.qh !== cksum) return false;
        if (!additionalMetadata) return true;
        return Object.entries(additionalMetadata).every(([key, value]) => isDeepStrictEqual(metadata[key], value));
    }

    // Get the additional metadata of a file to be loaded: the content of its metadata file (<file>.meta.json)
    // Return undefined if there is no metadata file
    getAdditionalMetadata = sourceFilepath => {
        const metadataFilepath = sourceFilepath + '.meta.json';
        if (!fs.existsSync(metadataFilepath)) return undefined;
        return loadJSON(metadataFilepath);
    }

    // Load a file with additional custom metadata to the database
    // Resolve with its file document (fs.files) once MongoDB has acknowledged it
    loadFile = async (sourceFilepath, filename, metadata, abort = null) => new Promise((resolve, reject) => {
        // If there is a metadata file associated to this file then load it
        const additionalMetadata = this.getAdditionalMetadata(sourceFilepath);
        const metadataExists = additionalMetadata !== undefined;
        if (metadataExists) Object.assign(metadata, additionalMetadata);
        // Start the logs
        const label = `${filename}${metadataExists ? ' (+ meta)' : ''}`; 
        logger.startLog(`💽 Loading new file: ${label}`);
        // Create variables to track the ammount of data to be passed and already passed
        const totalData = fs.statSync(sourceFilepath).size;
        let currentData = 0;
        const startTime = Date.now();
        // Start reading the file by streaming
        // Read several chunks at a time, since the driver inserts the chunks of one write at the same time
        const readStream = fs.createReadStream(sourceFilepath,
            { highWaterMark: GRIDFS_CHUNK_BYTES * CHUNKS_PER_WRITE } // 16 MiB buffer
        );
        // Open the mongo writable stream with a few customized options
        // All data uploaded to mongo by this way is stored in fs.chunks
        // fs.chunks is a default collection of mongo which is managed internally
        const uploadStream = this.bucket.openUploadStream(filename, {
            // Check that the file format is accepted. If not, change it to "octet-stream"
            contentType: getMimeTypeFromFilename(filename),
            metadata: metadata,
            chunkSizeBytes: GRIDFS_CHUNK_BYTES,
        });
        // The id of the current upload, to register the file in its project
        this.currentUploadId = uploadStream.id;
        // Progress rounded to 2 decimals. An empty file is complete from the start
        const getProgress = () => (totalData > 0 ? Math.round((currentData / totalData) * 10000) / 100 : 100);
        // If reading or uploading fails, delete the chunks already written and reject
        // Show the fail without throwing (failLog throws), so the promise is rejected
        let failed = false;
        const fail = async (error, message) => {
            if (failed) return;
            failed = true;
            logger.stopFailLog(message);
            readStream.destroy();
            await this.abortUpload(uploadStream);
            reject(error);
        };
        readStream.on('error', error =>
            fail(error, `💽 Failed to read file ${label} -> ${uploadStream.id} at ${getProgress()} % (${error.message})`));
        // E.g. MongoDB rejects a chunk or the file document. Without this listener the error would crash the loader
        uploadStream.on('error', error =>
            fail(error, `💽 Failed to load file ${label} -> ${uploadStream.id} at ${getProgress()} % (${error.message})`));
        // Output the percentaje of data already loaded to the logs
        readStream.on('data', async data => {
            // Sum the new data chunk number of bytes
            currentData += data.length;
            // Calculate the progress rounded to 2 decimals
            const progress = getProgress();
            // Calculate the amount of time we have been loading the file
            const time = prettyMs(Date.now() - logger.logTime());
            // Calculate upload speed
            const elapsedSeconds = (Date.now() - startTime) / 1000;
            const speedMBps = (currentData / elapsedSeconds / (1000 * 1000)).toFixed(2);
            // Update the logs
            logger.updateLog(`💽 Loading file ${label} -> ${uploadStream.id}\n  at ${progress} % (in ${time}) [${speedMBps} MB/s]`);
            // Pause and wait for the callback to resume
            readStream.pause();
            // Check that local buffer is sending data out before continue to prevent memory leaks
            uploadStream.write(data, 'utf8', async error => {
                // The error listener already rejected
                if (error) return;
                if (abort) await abort();
                readStream.resume();
            });
        });
        // At the end of the file, also of an empty one, which gives no data
        // The read stream is paused until every write is inserted, so this comes after the last one
        readStream.on('end', () => {
            uploadStream.end(error => {
                if (error) return;
                // Calculate final average speed
                const totalSeconds = (Date.now() - startTime) / 1000;
                const avgSpeedMBps = (currentData / totalSeconds / (1000 * 1000)).toFixed(2);
                // Display it through the logs
                logger.successLog(`💽 Loaded file ${label} -> ${uploadStream.id} (100 %) [avg: ${avgSpeedMBps} MB/s]`);
                // The driver only calls back once the file document is inserted and acknowledged, and keeps it
                resolve(uploadStream.gridFSFile);
            });
        });
    });

    // Delete the chunks of a failed upload, which would stay in the database without their file document
    // Other chunks of the same write may still be in flight when one fails: give them time to land first
    // Best effort, since the failure may also keep this from working, e.g. if MongoDB is not reachable
    abortUpload = async uploadStream => {
        await new Promise(resolve => setTimeout(resolve, ABORT_SETTLE_MS));
        try {
            await this.db.collection('fs.chunks').deleteMany({ files_id: uploadStream.id });
        } catch (error) {
            logger.printLog(chalk.yellow(`💽 Failed to delete the chunks of the failed upload ${uploadStream.id} (${error.message})`));
        }
    };

    // Delete a file from the database both from fs.files / fs.chunks
    deleteFile = async query => {
        // Find the file first
        const fileDescriptor = await this.files.findOne(query);
        if (!fileDescriptor) return console.log(chalk.red(` The following query does not match any file:\n`
            + ` ${JSON.stringify(query)}\n No file will be deleted.`));
        const filename = fileDescriptor.filename;
        const targetId = fileDescriptor._id;
        logger.startLog(`🗑️  Deleting file ${filename} <- ${targetId}`);
        const fileCursor = await this.bucket.find(targetId);
        const targetFile = await fileCursor.next();
        // The file should always exist at this point, but make sure it does
        if (targetFile) {
            // Delete the file from fs.files and its chunks from fs.chunks using the file id
            // GridFSBucket.delete has no callback but when it fails (i.e. file not found) it kills the process
            // https://mongodb.github.io/node-mongodb-native/6.3/classes/GridFSBucket.html#delete
            await this.bucket.delete(targetId);
            logger.successLog(`🗑️  Deleted file ${filename} <- ${targetId}`);
        }
        // However a desynchronization between projects and fs.files may happen if the loader is abuptly interrupted
        else {
            logger.warnLog(`🗑️  File ${filename} did not exist already <- ${targetId}`);
        }
    }

    // Given an id, find the document and the collection it belongs to
    findId = async id => {
        // Iterate over all collections until we find the id
        for await (const collectionKey of Object.keys(this.COLLECTIONS)) {
            const collection = this[collectionKey];
            const document = await collection.findOne({ _id: id });
            if (!document) continue;
            // If we had a match then return the data and some directions to it
            const referenceType = Object.keys(this.REFERENCES).find(key => {
                const referenceConfig = this.REFERENCES[key];
                if (referenceConfig.collectionName === collectionKey) return true;
            });
            return { document, collectionKey, referenceType };
        }
        // If there was no result then null is returned
        return null;
    }

    // Get the current counter number and immediately after update it
    // WARNING: This is the only safe way to prevent duplicates due to racing
    // Note that this is an atomic operation: the value is read and updated in one call
    // Thus there is no change for the value being read first, then changed by others, and finally updated
    // If you just want to read the counter then set the difference to 0
    useCounter = async difference => {
        // Show logs for the update only if there is an actual update
        const verbose = difference !== 0;
        // Start the log to reflect the counter update
        const differenceMessage = `${difference > 0 ? '+' : ''}${difference}`;
        if (verbose) logger.startLog(`🧮 Updating accession counter (${differenceMessage})`);
        // Get the current counter as we update it with the provided difference
        // Note that since MongoDB driver v6 findOneAndUpdate returns the matched document
        // directly unless includeResultMetadata is set to true, which restores the legacy
        // { value } result wrapper this code relies on
        const counter = await this.counters.findOneAndUpdate(
            { accessions: true },
            { $inc: { last: difference } },
            { includeResultMetadata: true });
        // This document is created in the database.setup, so it should exist already
        if (!counter || !counter.value) {
            if (verbose) logger.failLog(`🧮 Failed to update accession counter (${differenceMessage})`);
            throw new Error('Accession counter not found. Run the setup first.');
        }
        if (verbose) logger.successLog(`🧮 Updated accession counter (${differenceMessage})`);
        // Now calculate the new count and return it
        return counter.value.last + difference;
    };

    // Check if an accession is the last issued accession according to the counter
    getLastAccession = async () => {
        // First get the current count
        const currentCounter = await this.useCounter(0);
        // Conver the current count to its corresponding accession
        return currentCounter.toString(this.ALPHANUMERIC).toUpperCase();
    };

    // Create a new accession and add 1 to the last accession count
    // Note that this is the default accession but it is not mandatory to use this accession format
    // A custom accession may be forced through command line
    issueNewAccession = async () => {
        // First get the current count as we add one to the count
        const newCounter = await this.useCounter(1);
        // Set the new accession
        const newAccessionCode = newCounter.toString(this.ALPHANUMERIC).toUpperCase();
        // Make sure we did not reach the limit
        if (newAccessionCode.length > this.ACCESSION_CHARACTERS_LIMIT)
            throw new Error(`You have reached the limit of accession codes. Next would be ${accessionCode}`);
        // Make sure the new accession does not exist yet in the database
        const alreadyExistingProject = await this.projects.findOne({ accession: newAccessionCode });
        if (alreadyExistingProject) throw Error(`New issued accession ${newAccessionCode} already exists`);
        // Set the new accession issued flag as true
        // This allows to substract 1 from the counter if load is aborted to dont burn accessions
        this.new_accession_issued = true;
        // Return the new accession
        return newAccessionCode;
    };

    // Unload things loaded in the database during the last run
    revertLoad = async (confirmed = false) => {
        // Check if any data was loaded
        // If not, there is no point in asking the user
        if (this.inserted_data.length === 0 && this.new_accession_issued === false) return;
        // Stop the logs if it they are still alive
        // Note that we must not throw an error here or the changes would not be reverted
        if (logger.isLogRunning()) logger.stopFailLog(`Interrupted while doing: ${logger.logText()}`);
        // Ask the user if already loaded data is to be conserved or cleaned up
        const confirm = confirmed || await userConfirm(
            `There was some problem and load has been aborted. Confirm further instructions:
            C - Conserve already loaded data
            * - Delete already loaded data`);
        // If data is to be conserved there is nothing to do here
        if (confirm === 'C') return;
        // If a new accession was issued then substract 1 from the count
        // This means the last issued accession will be reused the next time we load a new project
        if (this.new_accession_issued) await this.useCounter(-1);
        // Delete inserted data one by one
        for (const data of this.inserted_data) {
            const collection = data.collection;
            if (collection === this.files) {
                await this.bucket.delete(data.id);
            } 
            else {
                const result = await data.collection.deleteOne({ _id: data.id });
                if (result.acknowledged === false) throw new Error(`Failed to delete ${data.name}`);
            }
            console.log(`🗑️  Deleted ${data.name} <- ${data.id}`);
        }
    };

    // Set the options counters which are missing
    // If the reset argument is passed then count again all fields, even if they already have a value
    updateOptionCounts = async () => {
        logger.startLog(`🧮 Updating option counters`);
        // Note that counts must be repeated for every different possible filtering query, e.g. published = true
        // To handle this we create a separated document in the 'counters' collection for every different expected query
        // Set the different expected queries which are not global, aim for no collection, and have no accession
        // Note that global option counts are to be handled by the monitor
        const optionQueries = [
            this.getProjectsFilter(false, false, undefined, false), // All
            this.getProjectsFilter(false, true, undefined, false), // Published only
        ]
        // Iterate the different query groups of counts
        for await (const query of optionQueries) {
            logger.updateLog(`🧮 Updating option counters for query ${JSON.stringify(query)}`);
            // Get the option counts
            // Make sure we are not using the saved counts, but we count from scratch!
            const options = await this.countOptions(query, this.OPTIONS_QUERY_FIELDS, true, false);
            if (options.error) {
                // If there error comes from the qery being empty then simply skip this query
                // This may happen in a starting database whcih may be almost empty
                if (options.code === '404') continue
                throw new Error(options.error);
            }
            // To allow specific field queries and projections in these counters we must get rid of dots
            // Otherwise there is no way to make reference to these fields
            // e.g. { fields: { 'metadata.WHATEVER' } } is not reachable as 'fields.metadata.WHATEVER'
            // To solve these matters we replace dots by '/'
            Object.keys(options).forEach(fieldName => {
                const renamedField = fieldName.replaceAll('.', '/');
                // If there are no dots in the name then stop here or we will delete the original
                // e.g. published
                if (renamedField === fieldName) return;
                options[renamedField] = options[fieldName];
                delete options[fieldName];
            });
            // Set the new counters object
            const newCounters = { query: query, fields: options };
            // Get the previous counts
            const previousCounters = await this.counters.findOne({ query: query });
            // Update the corresponding document in the counters collection if it already exists
            if (previousCounters) {
                // Replace the document in the database
                const result = await this.counters.replaceOne({ query: query }, newCounters);
                // If the operation failed
                if (result.acknowledged === false)
                    return logger.failLog(`🧮 Failed to replace old option counters for query ${JSON.stringify(query)}`);
            }
            // Insert the corresponding document in the counters collection if it does not exist yet
            else {
                // Insert the document in the database
                const result = await this.counters.insertOne(newCounters);
                // If the operation failed
                if (result.acknowledged === false)
                    return logger.failLog(`🧮 Failed to insert new option counters for query ${JSON.stringify(query)}`);
            }
        };
        logger.successLog(`🧮 Updated option counters`);
    }

    // Get the ids of orphan documents to be deleted in a given collection
    findOrphanData = async collectionKey => {
        // Get the collection
        const collection = this[collectionKey];
        if (!collection) throw new Error(`Collection ${collectionKey} does not exist`);
        // Get the collection parental details
        const parent = collection.parent;
        if (!parent) throw new Error(`Collection ${collectionKey} has no parenting`);
        console.log(`Searching for orphan ${this.nameCollectionDocuments(collectionKey)}`);
        // Get parent reference field values
        const parentCollection = this[parent.collectionKey];
        const projection = {};
        projection[parent.referenceField] = true;
        const parentCursor = await parentCollection.find({}, { projection });
        // Warn the user we are about to start the search since this may take a long time
        console.log(`  Searching for parent collection (${parent.collectionKey}) reference field (${parent.referenceField}) values`);
        // Consume the cursor thus running the query
        const parentResults = await parentCursor.toArray();
        // Mine the parent reference field values
        const parentValues = new Set();
        parentResults.forEach(result => {
            // Get the actual value
            // The reference field may be declared as 'metadata.REFERENCES' and thus we have to parse it
            const fields = parent.referenceField.split('.');
            let value = result;
            for (const field of fields) { value = value[field] };
            // Skip null/undefined values
            if (value === null || value === undefined) return;
            // If the value is an array then add every value on it
            if (value.constructor === Array) value.forEach(v => parentValues.add(v));
            // Otherwise simply add the value
            else parentValues.add(value);
        });
        // Get documents in the requested collection not having any parent value in their local fields
        const query = {};
        query[parent.localField] = { $nin: Array.from(parentValues) };
        console.log(`  Searching for current collection (${collectionKey}) documents not including any parent value in their local field (${parent.localField})`);
        const cursor = await collection.find(query, { projection: { _id: true } });
        const results = await cursor.toArray();
        // Get only the internal ids
        const resultIds = results.map(r => r._id);
        // Log the number of documents found
        const documentsName = this.nameCollectionDocuments(collectionKey, resultIds.length);
        console.log(`  Found ${resultIds.length} orphan ${documentsName} to delete`);
        // If there are no documents then we return null
        if (resultIds.length === 0) return null;
        console.log(`    e.g. ${resultIds[0]}`);
        return resultIds;
    }

    // Get the ids of orphan documents to be deleted in a given collection
    // DANI: This is the fastest aproach to the problem and it would show the progress
    // DANI: However it is not working properly and I think it is a Mongo problem
    // DANI: For some reason teh find command does not behave normally with the fs.chunks collection
    // DANI: It takes a lot to iterate over documents
    // DANI: Other collections also have this problem if a batch size is not specified
    // DANI: In the other hand, the aggregate command responds inmediately but it is not able to project iteratively
    // DANI: Chunks are heavy so it is very slow if not projected
    // DANI: If we project then the aggregate processes all docuemnts before responding
    // DANI: The distinc command has been tried and it is killed by overcoming a 64 Mb limit somewhere
    EXPERIMENTALfindOrphanData = async collectionKey => {
        // Get the collection
        const collection = this[collectionKey];
        if (!collection) throw new Error(`Collection ${collectionKey} does not exist`);
        // Get the collection parental details
        const parent = collection.parent;
        if (!parent) throw new Error(`Collection ${collectionKey} has no parenting`);
        console.log(`Searching for orphan ${this.nameCollectionDocuments(collectionKey)}`);
        // Get parent reference field values
        const parentCollection = this[parent.collectionKey];
        const parentProjection = {};
        parentProjection[parent.referenceField] = true;
        const parentCursor = await parentCollection.find({}, { projection: parentProjection });
        // Warn the user we are about to start the search since this may take a long time
        console.log(`  Getting all parent collection (${parent.collectionKey}) reference field (${parent.referenceField}) values`);
        // Consume the cursor thus running the query
        const parentResults = await parentCursor.toArray();
        // The reference field may be declared as 'metadata.REFERENCES' and thus we have to parse it
        const referenceFields = parent.referenceField.split('.');
        // Mine the parent reference field values
        const parentValues = new Set();
        parentResults.forEach(result => {
            // Get the actual value
            let value = result;
            for (const field of referenceFields) { value = value[field] };
            // Skip null/undefined values
            if (value === null || value === undefined) return;
            // If the value is an array then add every value on it
            if (value.constructor === Array) value.forEach(v => parentValues.add(v));
            // If the value is a mongo object id then keep only the id string
            if (value.constructor === Database.ObjectId) parentValues.add(value.toString());
            // Otherwise simply add the value
            else parentValues.add(value);
        });
        // Get documents in the requested collection not having any parent value in their local fields
        console.log(`  Getting all current collection (${collectionKey}) local field (${parent.localField}) values per id`);
        const projection = {};
        projection[parent.localField] = true;
        const cursor = await collection.find({}, { projection: projection });
        const totalCount = await collection.count();
        // Set the singular name of a document to be deleted, for the logs
        const singleDocumentName = this.nameCollectionDocuments(collectionKey, 1);
        // The reference field may be declared as 'metadata.REFERENCES' and thus we have to parse it
        const localFields = parent.localField.split('.');
        // Set a counter to keep the user updated of the processing progress
        let count = 1;
        logger.startLog(`Processing ${totalCount} ${this.nameCollectionDocuments(collectionKey)}`);
        // Now filter the results
        const filteredResultIds = [];
        // Get only ids from those results whose local field is not found among the parent values
        for await (const doc of cursor) {
            logger.updateLog(`Processing ${singleDocumentName} ${count}/${totalCount}`);
            count += 1;
            // Get the actual value
            let value = doc;
            for (const field of localFields) { value = value[field] };
            // If the value is a mongo object id then make it a string
            if (value.constructor === Database.ObjectId) value = value.toString();
            // If value is among the parent values then skip to the next
            if (parentValues.has(value)) continue;
            // If the value is not among the parent values then add the result id to the list of orphan ids
            filteredResultIds.push(doc._id);
        };
        // Log the number of documents found
        const documentsName = this.nameCollectionDocuments(collectionKey, filteredResultIds.length);
        logger.successLog(`Found ${filteredResultIds.length} orphan ${documentsName} to delete`);
        // If there are no documents then we return null
        if (filteredResultIds.length === 0) return null;
        console.log(`  e.g. ${filteredResultIds[0]}`);
        return filteredResultIds;
    }

    // Find and delete all orphan documents in a collection
    deleteOrphanData = async (collectionKey, confirmed = false) => {
        // Get orphan document ids
        const resultIds = await this.findOrphanData(collectionKey);
        if (!resultIds) return;
        // Ask the user before deleting
        const documentsName = this.nameCollectionDocuments(collectionKey, resultIds.length);
        const confirm = confirmed || await userConfirmOrphanDataDeletion(documentsName);
        if (!confirm) return;
        // Get the collection
        const collection = this[collectionKey];
        // If data deletion is confirmed then go ahead
        // Set the deleting function, which is different if we are to delete a bucket file
        // Note that deleting a file using the bucket also deletes all its chunks
        const deleteDocument = collectionKey === 'files'
            ? async id => this.bucket.delete(id)
            : async id => collection.deleteOne({ _id: id });
        // Set the singular name of a document to be deleted, for the logs
        const singleDocumentName = this.nameCollectionDocuments(collectionKey, 1);
        // Iterate over the found Ids
        let count = 1;
        for await (const id of resultIds) {
            const label = `${singleDocumentName} ${count}/${resultIds.length} <- ${id}`;
            logger.startLog(`🗑️  Deleting orphan ${label}`);
            await deleteDocument(id);
            logger.successLog(`🗑️  Deleted orphan ${label}`);
            count += 1;
        }
    }
}

// Connect to the database
// Then construct and return the database handler
const getDatabase = async () => {
    // Save the mongo database connection
    const client = await databaseConnection;
    // Instantiate the database handler
    return new Database4Loader(client);
};

module.exports = getDatabase;