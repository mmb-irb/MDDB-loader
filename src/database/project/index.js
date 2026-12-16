// Files system
const fs = require('fs');
// This utility displays in console a dynamic loading status
const logger = require('../../utils/logger');
// Add colors in console
const chalk = require('chalk');
// This tool converts miliseconds (ms) to a more human friendly string (e.g. 1337000000 -> 15d 11h 23m 20s)
const prettyMs = require('pretty-ms');
// Function to call constantly to a function with a timer
const throttle = require('lodash.throttle');
// Function to execute command and retrieve output line by line
const readAndParseTrajectory = require('../../utils/read-and-parse-trajectory');
// Load auxiliar functions
const {
    userConfirm,
    userConfirmDataLoad,
    getBasename,
    getMimeTypeFromFilename,
    getValueGetter,
    mdNameToDirectory,
    loadJSON,
    isNumber
} = require('../../utils/auxiliar-functions');
// Get metadata handlers
const { merge_metadata } = require('./metadata-handlers');
// Get constants
const { ANALYSIS_ASSOCIATED_FILES, MAX_DOCUMENT_SIZE, GRIDFS_CHUNK_BYTES, CHUNKS_PER_WRITE } = require('../../utils/constants');
// Calculate the exact size of a document as it would be stored in MongoDB
const { calculateObjectSize, ObjectId } = require('bson');

// Constants
const N_COORDINATES = 3; // x, y, z
// Time it takes to the trajectory uploading logs to refresh
const THROTTLE_TIME = 1000; // 1 second
// Time it takes to the trajectory uploading logs to complain if there is no progress
const TIMEOUT_WARNING = 30000; // 30 seconds
// Default time to wait for newly uploaded file documents to become visible in MongoDB
const FILE_DOCUMENT_TIMEOUT = 10000; // 10 seconds
    
// Set the project class
class Project {
    constructor (data, database) {
        // Store the current project data
        this.data = data;
        this.accession = this.data.accession;
        this.id = this.data._id;
        // Store the database handler
        this.database = database;
        // Fix data format issues
        // These may come from old project formats
        if (this.data.analyses === undefined) this.data.analyses = [];
        // Initialize totalSize if not present (for backward compatibility)
        if (this.data.totalSize === undefined) this.data.totalSize = 0;
        // Set an internal variable to store when the user confirms the load of a group of associated data
        // Thus there is no need to ask the user again for every file/analysis in the group
        this._confirmedAssociatedDataLoad = {};
        // Keep the ids of the analyses and files loaded through this handler, which lasts for one load
        // A group of associated data is replaced by the new data, so the new data is never part of the group
        this._loadedIds = new Set();
        // Allow command-line overrides for timeout behavior
        this.fileDocumentTimeoutMs = FILE_DOCUMENT_TIMEOUT;
    };

    // Update remote project data by overwritting it all with current project data
    updateRemote = async () => {
        logger.startLog(`📝 Updating database project "${this.accession}" data`);
        // Add last modification timestamp
        this.data.updateDate = new Date();
        // Replace remote project data by local project data
        const result = await this.database.projects.replaceOne({ _id: this.id }, this.data);
        if (result.acknowledged === false)
            return logger.failLog(`📝 Failed to update database project "${this.accession}" data`);
        logger.successLog(`📝 Updated database project "${this.accession}" data`);
    };

    // Calculate total simulation time from framestep and frames
    // Total time = framestep (ns) * frames
    // Also calculates and stores per-MD simulation times
    updateTotalTime = async () => {
        const projectMetadata = this.data.metadata;
        const framestep = projectMetadata?.FRAMESTEP;
        if (!framestep || !isNumber(framestep)) {
            console.log(chalk.grey('⏱️ Cannot calculate simulation times: FRAMESTEP not found in project metadata'));
            return 0;
        }

        let totalFrames = 0;
        let totalTime = 0;

        if (this.data.mds && this.data.mds.length > 0) {
            // Initialize array to store per-MD simulation times
            for (const [mdIndex, md] of Object.entries(this.data.mds)) {
                if (md.frames && isNumber(md.frames)) {
                    // Calculate per-MD simulation time
                    md.time = framestep * md.frames;
                    totalFrames += md.frames;
                    totalTime += md.time;
                } else {
                    // Store null for MDs without frames
                    console.log(chalk.grey(`  MD ${md.name || `replica_${parseInt(mdIndex)+1}`}: frames not found, cannot calculate simulation time`));
                }
            }
        }

        if (totalFrames === 0) {
            console.log(chalk.grey('⏱️ Cannot calculate simulation times: no frames found in MDs'));
            return 0;
        }

        // Store total simulation time
        this.data.totalTime = totalTime;
        this.data.totalFrames = totalFrames;
        console.log(`  ⏱️  Total simulation time: ${totalTime} ns`);
        console.log(`  🎞️  Total frames: ${totalFrames}`);
        return 1;
    };

    // Calculate and update the total size of all files in the project
    // This is done once at the end of the load process to avoid per-file overhead
    updateTotalSize = async () => {
        // Collect all file IDs from project files and MD files
        const allFileIds = [];
        
        // Add project-level files
        if (this.data.files && this.data.files.length > 0) {
            allFileIds.push(...this.data.files.map(f => f.id));
        }
        
        // Add MD-level files from each MD
        if (this.data.mds && this.data.mds.length > 0) {
            for (const md of this.data.mds) {
                if (md.files && md.files.length > 0) {
                    allFileIds.push(...md.files.map(f => f.id));
                }
            }
        }
        
        // If no files, set totalSize to 0
        if (allFileIds.length === 0) {
            this.data.totalSize = 0;
            console.log(`  📏 Total project size: 0 bytes (no files)`);
            return;
        }
        
        // Aggregate the total size from GridFS
        const result = await this.database.files.aggregate([
            { $match: { _id: { $in: allFileIds } } },
            { $group: { _id: null, totalBytes: { $sum: '$length' } } }
        ]).toArray();
        
        const totalBytes = result.length > 0 ? result[0].totalBytes : 0;
        this.data.totalSize = totalBytes;
        console.log(`  📏 Total project size: ${this.formatBytes(totalBytes)}`);
    };

    updateTotals = async () => {
        // Calculate and store the total size of all files in the project
        await this.updateTotalSize();
        if (this.updatedAnyMetadata) {
            // Calculate total simulation time
            await this.updateTotalTime();
        }
        // Save to remote
        await this.updateRemote();
    };

    // Format bytes to human-readable string
    formatBytes = (bytes) => {
        if (bytes === 0) return '0 bytes';
        const k = 1000;
        const sizes = ['bytes', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    };

    // Get a summary of the project contents
    logProjectSummary = async () => {
        const accessionLabel = this.accession || 'with no accession';
        console.log(`Project ${accessionLabel} (${this.id}) summary:`);
        // Show if there is a topology
        const topology = await this.getTopology();
        if (topology) console.log('- Topology');
        // Show the number of project files and analyses
        const projectFiles = this.data.files;
        const projectFilesCount = (projectFiles && projectFiles.length) || 0;
        if (projectFilesCount > 0) console.log(`- Project files: ${projectFilesCount}`);
        const projectAnalyses = this.data.analyses;
        const projectAnalysesCount = (projectAnalyses && projectAnalyses.length) || 0;
        if (projectAnalysesCount > 0) console.log(`- Project analyses: ${projectAnalysesCount}`);
        // Show the number of MDs
        // Get MDs not flagged as removed
        const mds = this.data.mds.filter(md => !md.removed);
        const mdCount = (mds && mds.length) || 0;
        if (mdCount > 0) console.log(`- MDs: ${mdCount}`);
        // Show the number of MD files and analyses
        let mdFilesCount = 0;
        let mdAnalysesCount = 0;
        for (const md of mds) {
            const mdFiles = md.files;
            mdFilesCount += (mdFiles && mdFiles.length) || 0;
            const mdAnalyses = md.analyses;
            mdAnalysesCount += (mdAnalyses && mdAnalyses.length) || 0;
        }
        if (mdFilesCount > 0) console.log(`- MD Files: ${mdFilesCount}`);
        if (mdAnalysesCount > 0) console.log(`- MD Analyses: ${mdAnalysesCount}`);
        // In case we produced no output say explicitly that the project is empty
        if (!topology && projectFilesCount === 0 && projectAnalysesCount === 0 &&
            mdCount === 0 && mdFilesCount === 0 && mdAnalysesCount === 0) console.log('  Project is empty');
    }

    // Get a summary of some specific MD contents
    logMDSummary = async mdIndex => {
        const accessionLabel = this.accession || 'with no accession';
        const md = this.data.mds[mdIndex];
        console.log(`MD ${md.name} from project ${accessionLabel} (${this.id}) summary:`);
        // Show the number of MD files and analyses
        const mdFiles = md.files;
        const mdFilesCount = (mdFiles && mdFiles.length) || 0;
        const mdAnalyses = md.analyses;
        const mdAnalysesCount = (mdAnalyses && mdAnalyses.length) || 0;
        if (mdFilesCount > 0) console.log(`- MD Files: ${mdFilesCount}`);
        if (mdAnalysesCount > 0) console.log(`- MD Analyses: ${mdAnalysesCount}`);
        // In case we produced no output say explicitly that the MD is empty
        if (mdFilesCount === 0 && mdAnalysesCount === 0) console.log('  MD is empty');
    }

    // Delete a project
    deleteProject = async (skipCounters = false) => {
        // Delete all project contents before deleteing the project itself to avoid having orphans in case of interruption
        // Delete the topology
        const topology = await this.getTopology();
        if (topology) await this.deleteTopology();
        // Delete project files
        const projectFiles = this.data.files || [];
        // WARNING: The project files list is truncated as files are deleted and thus we can not iterate over it
        // To avoid this problem we create a new list with project filenames
        const projectFilenames = projectFiles.map(file => file.name);
        for await (const filename of projectFilenames) {
            await this.deleteFile(filename, undefined, false);
        }
        // Delete project analyses
        const projectAnalyses = this.data.analyses || [];
        // WARNING: The project analyses list is truncated as analyses are deleted and thus we can not iterate over it
        // To avoid this problem we create a new list with project analysis names
        const projectAnalysisNames = projectAnalyses.map(analysis => analysis.name);
        for await (const analysisName of projectAnalysisNames) {
            await this.deleteAnalysis(analysisName, undefined, false);
        }
        // Delete every MD
        for await (const [mdIndex, md] of Object.entries(this.data.mds)) {
            // If the MD is flagged as removed then we skip it
            if (md.removed) continue;
            // Set the MD as removed and force it so we do not ask the user every time the reference MD is removed
            await this.removeMDirectory(+mdIndex, true);
        }
        // Delete the remote project document
        logger.startLog(`🗑️  Deleting project ${this.id}`);
        const result = await this.database.projects.deleteOne({ _id: this.id });
        if (!result) return logger.failLog(`🗑️  Failed to delete project ${this.id}`);
        logger.successLog(`🗑️  Deleted project ${this.id}`);
        // If this was the last issued project then reuse its accession for further projects
        const lastIssuedAccession = await this.database.getLastAccession();
        if (lastIssuedAccession === this.accession) await this.database.useCounter(-1);
        // Update option counters
        if (!skipCounters) await this.database.updateOptionCounts();
        // Remove references if they are not used by other projects
        const metadata = this.data.metadata;
        if (!metadata) return;
        // Iterate the different reference types
        // Iterate the different type of references (proteins, inchikeys, etc.)
        for await (const [ referenceType, refereceConfig ] of Object.entries(this.database.REFERENCES)) {
            const projectIdsField = refereceConfig.projectIdsField;
            const referenceIdsGetter = getValueGetter(projectIdsField);
            // Iterate the project reference ids
            const referenceIds = referenceIdsGetter(this.data);
            for await (const referenceId of referenceIds || []) {
                // Delete the reference if it is not used by other projects
                await this.database.deleteReferenceIfProper(referenceType, referenceId);
            }
        }
    }

    // Get the index of an already existing MD or null
    // To find the MD, guess its name using a directory
    // If inputs MDs are passed, MDs with an explicit 'mdir' are matched by directory first
    findMDIndexByDirectory = (directory, inputMds) => {
        // Check if the directory is explicitly declared in the inputs
        // If so, use the name in the inputs to find the MD
        const inputMd = inputMds && inputMds.find(md => md.mdir && getBasename(md.mdir) === getBasename(directory));
        if (inputMd) return this.findMDIndexByName(inputMd.name);
        // Get the last directory in the path
        const basename = getBasename(directory).toLowerCase();
        // For every MD, find out the directory it should have according to its name
        // Then check if it matches the requested directory
        // Otherwise return null and asume it is a new MD
        // Note that directories cannot be back-mapped to names since they may be missing forbidden characters
        for (const [mdIndex, md] of Object.entries(this.data.mds)) {
            const mdDirectory = md.name ? mdNameToDirectory(md.name) : `replica_${parseInt(mdIndex)+1}`;
            // Make sure the MD index is numeric or silent errors will happen
            if (mdDirectory === basename) return +mdIndex;
        }
        return null;
    }

    // Get the index of an already existing MD or null
    // To find the MD, use its name
    findMDIndexByName = name => {
        // For every MD, find out the directory it should have according to its name
        // Then check if it matches the requested directory
        // Otherwise return null and asume it is a new MD
        // Note that directories cannot be back-mapped to names since they may be missing forbidden characters
        for (const [mdIndex, md] of Object.entries(this.data.mds)) {
            // Make sure the MD index is numeric or silent errors will happen
            if (md.name === name) return +mdIndex;
        }
        return null;
    }

    // Add a new MD directory to the current project
    addMDirectory = async metadata => {
        // Set the index of the new MD
        const mdIndex = this.data.mds.length;
        // Create the new MD object and add it to project data
        const md = { name: undefined, files: [], analyses: [] };
        this.data.mds.push(md);
        // Update the remote
        this.data.mdcount = this.countAvailableMDs();
        await this.updateMdMetadata(metadata, mdIndex, false, false);
    }

    // Remove an existing MD directory
    // Note that MDs are handled thorugh indices so we can not simply remove an MD object from the project MDs list
    // Instead we remove its content and add a tag to mark it as removed
    removeMDirectory = async (mdIndex, forced = false) => {
        // Delete all MD contents before deleteing the project itself to avoid having orphans in case of interruption
        const md = this.data.mds[mdIndex];
        // Delete MD files
        const mdFiles = md.files || [];
        // WARNING: The MD files list is truncated as files are deleted and thus we can not iterate over it
        // To avoid this problem we create a new list with MD filenames
        const mdFilenames = mdFiles.map(file => file.name);
        for await (const filename of mdFilenames) {
            await this.deleteFile(filename, mdIndex, false);
        }
        // Delete MD analyses
        const mdAnalyses = md.analyses || [];
        // WARNING: The MD analyses list is truncated as analyses are deleted and thus we can not iterate over it
        // To avoid this problem we create a new list with MD analysis names
        const mdAnalysisNames = mdAnalyses.map(analysis => analysis.name);
        for await (const analysisName of mdAnalysisNames) {
            await this.deleteAnalysis(analysisName, mdIndex, false);
        }
        // Replace the current MD object with a new object which conserves the name and is flagged as 'removed'
        console.log(`MD ${md.name} will be flagged as removed`);
        const residualMD = { name: md.name, removed: true };
        this.data.mds[mdIndex] = residualMD
        // If this was the reference MD then we must change the reference MD
        // WARNING: This is to be done after the MD has been marked as removed
        // Otherwise the MD would still be 'available' as reference MD
        if (this.data.mdref === mdIndex) {
            // If this is forced then we automatically assign a new reference MD
            if (forced) this.data.mdref = this.findAvailableMDIndex();
            // Otherwise we ask the user which is to be the next reference MD
            else this.data.mdref = await this.setNewReferenceMD();
        }
        this.data.mdcount = this.countAvailableMDs();
        // Update the remote
        await this.updateRemote();
    }

    // Find the first available (i.e. not removed) MD index
    // Return null if all MDs are removed
    findAvailableMDIndex = () => {
        for (const [mdIndex, md] of Object.entries(this.data.mds)) {
            if (md.removed) continue;
            return +mdIndex;
        }
        return null;
    }

    // Find all available (i.e. not removed) MD indices
    findAvailableMDIndices = () => {
        const availableMDIndices = [];
        for (const [mdIndex, md] of Object.entries(this.data.mds)) {
            if (md.removed) continue;
            availableMDIndices.push(+mdIndex);
        }
        return availableMDIndices;
    }

    // Count the number of available (i.e. not removed) MDs
    countAvailableMDs = () => {
        let count = 0;
        for (const md of this.data.mds) {
            if (!md.removed) count++;
        }
        return count;
    }

    // Return a new referece MD index after asking the user
    // Return null if all MDs are removed
    setNewReferenceMD = async () => {
        // Get available MDs to offer to the user as possible reference MDs
        const availableMDIndices = this.findAvailableMDIndices();
        // If there are no available MDs then return null
        if (availableMDIndices.length === 0) {
            console.log('There are no more available MDs left. Reference MD will become null');
            return null;
        }
        // If there is just one available MDs then return it
        if (availableMDIndices.length === 1) {
            const newReferenceMDIndex = availableMDIndices[0];
            const newReferenceMD = this.data.mds[newReferenceMDIndex];
            console.log(`There is only one available MD left: ${newReferenceMD.name}. This will become the new reference MD`);
            return newReferenceMD;
        }
        // List all available (i.e. not removed) MDs
        const availableMDTitles = [];
        for (const mdIndex of availableMDIndices) {
            const md = this.data.mds[mdIndex];
            availableMDTitles.push(`  ${mdIndex} - ${md.name}`);
        }
        // Ask for user confirm until we get an acceptable answer
        while (true) {
            // Ask the user
            const userAnswer = await userConfirm(
                `The MD we are deleting is the reference MD. A new reference MD is to be assigned:\n${
                    availableMDTitles.join('\n')
                }`
            );
            // Make sure the user response is a number (an MD index)
            const userRequestedMdIndex = +userAnswer;
            if (Number.isNaN(userRequestedMdIndex)) {
                console.log('The answer is expected to be a number.')
                continue;
            }
            // Make sure the user requested MD index is among the available MDs
            if (!availableMDIndices.includes(userRequestedMdIndex)) {
                console.log(`The requested MD index (${userRequestedMdIndex}) is not available.`);
                continue;
            }
            // Return the requested MD index
            return userRequestedMdIndex;
        }
    }

    // Set a handler to update metadata
    // If no MD directory is passed then update project metadata
    updateProjectMetadata = async (newMetadata, conserve, overwrite) => {
        // Get current metadata
        // Note that project metadata is in a field called 'metadata'
        const previousMetadata = this.data.metadata;
        // If there is no metadata then simply add it
        if (!previousMetadata) {
            this.data.metadata = newMetadata;
            await this.updateRemote();
            this.updatedAnyMetadata = true;
            return;
        }
        // If there is an already existing metadata then we modify it and send it back to mongo
        // WARNING: Note that values in current metadata which are missing in new metadata will remain
        // This makes sense since we are 'appending' new data
        const changed = await merge_metadata(previousMetadata, newMetadata, conserve, overwrite);
        // If there were no changes in metadata then there is no need to update remote project data
        if (!changed) return console.log(chalk.grey(`Project metadata is already up to date`));
        // Finally, load the modified current metadata object into mongo
        await this.updateRemote();
        this.updatedAnyMetadata = true;
    };


    // Set a handler to update metadata
    // If no MD directory is passed then update project metadata
    updateMdMetadata = async (newMetadata, mdIndex, conserve, overwrite) => {
        // Get current metadata
        // Note that MD metadata is in every MD object
        const mdData = this.data.mds[mdIndex];
        // At this point metadata should exist
        if (!mdData) throw new Error(`MD with index ${mdIndex} does not exist`);
        // Update the MD object with the MD metadata
        const changed = await merge_metadata(mdData, newMetadata, conserve, overwrite);
        // If there were no changes in metadata then there is no need to update remote project data
        if (!changed) return console.log(chalk.grey(`MD metadata is already up to date`));
        // Finally, load the new mds object into mongo
        await this.updateRemote();
        this.updatedAnyMetadata = true;
    };

    // Check if there is a previous document already saved
    // If so, check if we must delete it or conserve it
    forestallTopologyLoad = async (newTopology, conserve, overwrite) => {
        // Check if current project already has a topology in the database
        const exist = await this.database.topologies.findOne({ project: this.id });
        // In case it does not exist we are done
        if (!exist) return true;
        // In case it exists and the 'conserve' flag has been passed we end here
        if (conserve) {
            console.log(chalk.grey(`There is already a topology in this project -> Not loaded (conserve)`));
            return false;
        }
        // Check if both documents are identical
        // In this case we stop here since it makes not sense uploading the same
        if (JSON.stringify(exist) === JSON.stringify(newTopology)) return false;
        // Ask the user in case the 'overwrite' flag has not been passed
        const message = 'There is already a topology in this project.';
        const confirm = overwrite ? true : await userConfirmDataLoad(message);
        // If the user has asked to conserve current data then abort the process
        if (!confirm) return false;
        // We must delete the current document in mongo
        await this.deleteTopology();
        return true;
    };

    // Set handler to update the topologies collection, which is not coordinated with 'projects'
    // Check if there is already a loaded value different from the the new value to warn the user
    loadTopology = async (newTopology, conserve, overwrite) => {
        // Anticipate the load and delete previous topology if necessary
        const userConsent = await this.forestallTopologyLoad(newTopology, conserve, overwrite);
        if (!userConsent) return;
        logger.startLog(`💽 Loading topology data`);
        // Upload the new topology
        const result = await this.database.topologies.insertOne(newTopology);
        if (result.acknowledged === false) return logger.failLog(`💽 Failed to load new topology data`);
        logger.successLog(`💽 Loaded new topology data -> ${result.insertedId}`);
        // Update the inserted data in case we need to revert the change
        this.database.inserted_data.push({
            name: 'new topology',
            collection: this.database.topologies,
            id: result.insertedId
        });
    };

    // Get the current project topology
    getTopology = async () => {
        return await this.database.topologies.findOne({ project: this.id });
    }

    // Delete the current project topology
    deleteTopology = async () => {
        logger.startLog(`🗑️  Deleting topology data`);
        const result = await this.database.topologies.deleteOne({ project: this.id });
        if (!result) return logger.failLog(`🗑️  Failed to delete topology data`);
        logger.successLog(`🗑️  Deleted topology data`);
    };

    // Get a text to say which MD we are talking about in the logs, or nothing for project data
    mdLabel = mdIndex => isNumber(mdIndex) ? ` in MD "${this.data.mds[mdIndex].name}"` : '';

    // Get the MD index corresponding list of available files
    getAvailableFiles = mdIndex => isNumber(mdIndex)
        ? this.data.mds[mdIndex].files
        : this.data.files;

    // Check if there is a previous file with the same name
    // If so, check if we must delete it or conserve it
    // Only the file itself is replaced: the analysis it belongs to (e.g. pca for the PCA projections) is kept
    // Otherwise a load which skips or does not include the analysis would leave the MD without it
    // When the analysis is overwritten as well, its whole group of files is deleted along with it,
    // since analyses are loaded before files
    forestallFileLoad = async (filename, mdIndex, conserve, overwrite) => {
        // Find the file summary
        const alreadyExistingFile = this.findFile(filename, mdIndex);
        // If the new file is not among the current files then there is no problem
        if (!alreadyExistingFile) return true;
        // Check if the load was previously confirmed for the associated data group
        // Files of no analysis are in no group, so the user is asked about each of them
        const associatedDataLabel = this.findFileAssociatedDataLabel(filename);
        const previousConfirm = associatedDataLabel === null
            ? undefined
            : this.getAssociatedDataLoadConfirmation(mdIndex, associatedDataLabel);
        // In case it exists and the 'conserve' flag has been passed we end here
        if (conserve) {
            console.log(chalk.grey(`There is already a file named "${filename}"${this.mdLabel(mdIndex)} -> Not loaded (conserve)`));
            return false;
        }
        if (previousConfirm === false) return false;
        // Note that here we do not check if files are identical since they may be huge
        // Ask the user in case the 'overwrite' flag has not been passed
        let confirm = overwrite || previousConfirm === true;
        if (!confirm) {
            let message = `There is already a file named "${filename}"${this.mdLabel(mdIndex)}.`;
            // The answer is saved for the other files of the same analysis, if this load brings any
            if (associatedDataLabel) message += ` The answer is also used for any other file of the ` +
                `"${associatedDataLabel}" analysis in this load. The analysis itself is kept.`;
            // Ask the user
            confirm = await userConfirmDataLoad(message);
            // Save the result for the whole group of associated data, if any
            if (associatedDataLabel !== null)
                this.setAssociatedDataLoadConfirmation(mdIndex, associatedDataLabel, confirm);
        }
        // If the user has asked to conserve current data then abort the process
        if (!confirm) return false;
        // Delete the current file from the database, but not the analysis it belongs to
        await this.deleteFile(filename, mdIndex, false);
        return true;
    };

    // Load a file using the mongo gridfs bucket
    // The cksum of the source file, if passed, is saved in the file metadata as 'qh'
    loadFile = async (filename, mdIndex, sourceFilepath, abort, cksum) => {
        // Set the default metadata
        const metadata = { project: this.id, md: mdIndex };
        if (cksum) metadata.qh = cksum;
        // Wrap all this function inside a promise which is resolved by the stream
        // It resolves with the file document, once MongoDB has acknowledged it
        const fileDocument = await this.database.loadFile(sourceFilepath, filename, metadata, abort);
        // Wait until the file document is visible in Mongo before registering it in the project
        // Only needed if the driver did not return it: reads go to the primary, which already acknowledged it,
        // and reading it back would cost one more round trip for every file
        // We check every 500ms until the timeout
        const waitForFileDocument = async fileId => {
            const timeoutMs = this.fileDocumentTimeoutMs;
            const pollIntervalMs = 500;
            const startTime = Date.now();
            while (Date.now() - startTime < timeoutMs) {
                const result = await this.database.files.findOne({ _id: fileId });
                if (result !== null) return result;
                await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
            }
            throw new Error(`File not found with id: ${fileId}`);
        };
        const uploadedFileId = this.database.currentUploadId;
        if (!fileDocument) await waitForFileDocument(uploadedFileId);
        // Update project data as the new file has been loaded
        await this._addProjectFile(filename, mdIndex, uploadedFileId);
        // Remove this id from the current upload id
        this.database.currentUploadId = null;
    }

    // Load a file using the mongo gridfs bucket
    // If a box filename is passed then box vectors are loaded as well in a separated file
    // The cksum of the source trajectory, if passed, is saved in the file metadata as 'qh'
    loadTrajectoryFile = async (filename, mdIndex, sourceFilepath, gromacsCommand, abort, boxFilename, cksum) => {
        // Get the filename alone, without the whole path, for displaying
        const basename = getBasename(sourceFilepath);
        // Display the start of this process in console
        logger.startLog(`💽 Loading trajectory file '${basename}' as '${filename}'`);
        // Track the current frame
        let frameCount = 0;
        let timeoutID;
        const startTime = Date.now();
        let bytesWritten = 0;
        const totalFrames = this.data.mds[mdIndex]?.frames || 0;
        // This throttle wrap makes the function not to be called more than once in a time range (1 second)
        const updateLogs = throttle(() => {
            // Update logs periodically to show the user the time taken for the running process
            const timeTaken = prettyMs(Date.now() - logger.logTime());
            // Calculate upload speed
            const elapsedSeconds = (Date.now() - startTime) / 1000;
            const speedMBps = elapsedSeconds > 0 ? (bytesWritten / elapsedSeconds / (1000 * 1000)).toFixed(2) : '0.00';
            // Calculate percentage of data written (only if totalFrames is known from metadata.json)
            const progressInfo = totalFrames > 0 
                ? `${((frameCount / totalFrames) * 100).toFixed(1)}% `
                : '';
            logger.updateLog(`💽 Loading trajectory file '${basename}' as '${filename}' [${this.database.currentUploadId}]\n`+
                `     ${progressInfo}(frame ${frameCount}${totalFrames > 0 ? '/' + totalFrames : ''} in ${timeTaken}) [${speedMBps} MB/s]`);
            // Warn user if the process is stuck
            // "setTimeout" and "clearTimeout" are node built-in functions
            // "clearTimeout" cancels the timeout (only if is is already set, in this case)
            if (timeoutID) clearTimeout(timeoutID);
            // "setTimeout" executes a function after a specific amount of time
            // First argument is the function to be executed and the second argument is the time
            // In this case, a warning message is added to the logs after 30 seconds
            timeoutID = setTimeout(() => {
                const message = ' ⚠️  Timeout warning: nothing happened in the last 30 seconds.';
                logger.updateLog(`${logger.logText()} ${chalk.yellow(message)}`);
            }, TIMEOUT_WARNING);
        }, THROTTLE_TIME);
        // Set a function which adds one to to the frame counter
        // This function is then passed to the trajectory reader/parser
        const addOneFrame = () => {
            frameCount += 1
            updateLogs();
        };
        // Open a second upload stream for the box vectors, if requested
        let boxUploadStream;
        let boxCount = 0;
        if (boxFilename) {
            boxUploadStream = this.database.bucket.openUploadStream(boxFilename, {
                filename: boxFilename,
                contentType: 'application/octet-stream',
                metadata: { project: this.id, md: mdIndex },
            });
        }
        // Set a function which writes a box to the box upload stream
        // Note that we do not wait for the drain here
        // Box data is tiny compared to coordinates so the coordinates backpressure is enough
        const addOneBox = boxUploadStream && (box => {
            boxCount += 1;
            boxUploadStream.write(box);
        });
        await new Promise(async (resolve, reject) => {
            // Set initial metadata for the file document
            const metadata = { project: this.id, md: mdIndex };
            // Open an upload stream to mongo
            // All data uploaded to mongo by this way is stored in fs.chunks
            // fs.chunks is a default collection of mongo which is managed internally
            const uploadStream = this.database.bucket.openUploadStream(filename, {
                filename: filename,
                contentType: 'application/octet-stream',
                metadata: metadata,
                chunkSizeBytes: GRIDFS_CHUNK_BYTES,
            });
            // The resulting id of the current upload stream is saved as an environment variable
            // In case of abort, this id is used by the automatic cleanup to find orphan chunks
            this.database.currentUploadId = uploadStream.id;
            // If there is an error then display the end of this process as failure in console
            // Without throwing (failLog throws), so the promise is rejected
            // Delete the chunks already written before rejecting, since the loader exits right after
            uploadStream.on('error', async error => {
                logger.stopFailLog(`💽 Failed to load trajectory file '${basename}' as '${filename}' [${uploadStream.id}] (${error.message})`);
                await this.database.abortUpload(uploadStream);
                reject(error);
            });
            // Read the trajectory file, which is decoded in a parallel thread
            // Its coordinates come frame by frame, as float32 binary data in Ångstroms
            const trajectoryCoordinates = readAndParseTrajectory(sourceFilepath, gromacsCommand, addOneFrame, abort, addOneBox);
            // Set a timeout
            let timeout;
            // The coordinates come in small pieces. Gather them and write several chunks at a time,
            // since the driver inserts the chunks of one write at the same time
            const writeBytes = GRIDFS_CHUNK_BYTES * CHUNKS_PER_WRITE;
            let pieces = [];
            let piecesBytes = 0;
            const writePieces = async () => {
                const keepGoing = uploadStream.write(Buffer.concat(pieces, piecesBytes));
                pieces = [];
                piecesBytes = 0;
                // In case of overload stop writing streams and wait until the drain is resolved
                if (!keepGoing) {
                    // Stop the loop here until the drain signal is sent
                    await new Promise(next => uploadStream.once('drain', next));
                    // Once passed, we remove the timeout
                    if (timeout) clearTimeout(timeout);
                }
            };
            // Iterate over buffers of binary coordinates
            try {
                for await (const coordinates of trajectoryCoordinates) {
                    // Track bytes written
                    bytesWritten += coordinates.length;
                    pieces.push(coordinates);
                    piecesBytes += coordinates.length;
                    if (piecesBytes >= writeBytes) await writePieces();
                }
            } catch (error) {
                // The trajectory could not be read, e.g. the file is damaged
                // Fail as when the upload fails. Otherwise part of the trajectory would stay in the database
                // and this promise would never end, since nothing catches errors thrown here
                updateLogs.cancel();
                if (timeoutID) clearTimeout(timeoutID);
                logger.stopFailLog(`💽 Failed to read trajectory file '${basename}' to load it as '${filename}' [${uploadStream.id}] (${error.message})`);
                await this.database.abortUpload(uploadStream);
                // The box file will never be finished either
                if (boxUploadStream) await this.database.abortUpload(boxUploadStream);
                return reject(error);
            }
            // Write the last pieces
            if (piecesBytes > 0) await writePieces();
            // Update the logs
            updateLogs.cancel();
            if (timeoutID) clearTimeout(timeoutID);
            logger.updateLog(`💽 All trajectory frames loaded (${frameCount}). Waiting for Mongo...`);
            // Wait until one of the endings has ended and stop any reamining timeout
            uploadStream.end(async error => {
                // The error listener already rejected
                if (error) return;
                // This callback is async, so anything thrown here must reject the promise, or nothing would catch it
                try {
                    // Remove the timeout
                    if (timeout) clearTimeout(timeout);
                    // Check we actually loaded any frame
                    if (frameCount === 0) {
                        // Delete the wrong trajectory entry
                        // WARNING: If not deleted here, it would create a duplicate entry
                        await this.database.bucket.delete(uploadStream.id);
                        const message = `💽 Failed to load any frame in trajectory file '${basename}' as '${filename}' [${uploadStream.id}] -> Check the file is not empty or truncated`;
                        logger.stopFailLog(message);
                        // Stop here: the file is deleted, so it must not be updated nor registered
                        return reject(new Error(message));
                    }
                    // Display the end of this process as success in console
                    const totalSeconds = (Date.now() - startTime) / 1000;
                    const avgSpeedMBps = (bytesWritten / totalSeconds / (1000 * 1000)).toFixed(2);
                    logger.successLog(
                        `💽 Loaded trajectory file '${basename}' as '${filename}' [${uploadStream.id}]\n(${frameCount} frames) [avg: ${avgSpeedMBps} MB/s]`);
                    // Add the number of frames to the matadata object
                    metadata.frames = frameCount;
                    // Calculate the number of atoms in the loaded trajectory and add it to the metadata object
                    metadata.atoms = uploadStream.length / frameCount / Float32Array.BYTES_PER_ELEMENT / N_COORDINATES;
                    // Add the cksum of the source trajectory, to know if it is already loaded the next time
                    if (cksum) metadata.qh = cksum;
                    // Updated the recently created file document with additional metadata
                    const result = await this.database.files.findOneAndUpdate({ _id: uploadStream.id }, { $set: { metadata: metadata } }, { includeResultMetadata: true });
                    // If the operation failed then warn the user
                    if (result.acknowledged === false) throw new Error(`Failed to update file data`);
                    if (result.value === null) throw new Error(`File not found`);
                    resolve();
                } catch (error) {
                    reject(error);
                }
            });
        });
        // Update project data as the new file has been loaded
        await this._addProjectFile(filename, mdIndex, this.database.currentUploadId);
        // Remove this id from the current upload id
        this.database.currentUploadId = null;
        // If there is no box then we are done
        if (!boxUploadStream) return;
        // Wait for the box upload to finish
        await new Promise(resolve => boxUploadStream.end(resolve));
        // Make sure we have one box per frame
        if (boxCount !== frameCount) throw new Error(
            `Number of boxes (${boxCount}) does not match the number of frames (${frameCount}) in trajectory '${basename}'`);
        // Add the number of frames to the box file metadata
        const boxMetadata = { project: this.id, md: mdIndex, frames: boxCount };
        const boxResult = await this.database.files.findOneAndUpdate({ _id: boxUploadStream.id }, { $set: { metadata: boxMetadata } }, { includeResultMetadata: true });
        if (boxResult.acknowledged === false) throw new Error(`Failed to update file data`);
        if (boxResult.value === null) throw new Error(`File not found`);
        logger.successLog(`💽 Loaded box vectors as '${boxFilename}' [${boxUploadStream.id}] (${boxCount} frames)`);
        // Update project data as the new box file has been loaded
        await this._addProjectFile(boxFilename, mdIndex, boxUploadStream.id);
    }

    // Update the project to register that a file has been loaded
    // WARNING: Note that this function will not check for previously existing file with identical name
    // WARNING: This should be done by the forestallFileLoad function previously
    _addProjectFile = async (filename, mdIndex, id) => {
        // Get a list of available files
        const availableFiles = this.getAvailableFiles(mdIndex);
        // Add the new file to the list and update the remote project
        availableFiles.push({ name: filename, id: id });
        this._loadedIds.add(String(id));
        await this.updateRemote();
        // Update the inserted data in case we need to revert the change
        this.database.inserted_data.push({
            name: filename + ' file',
            collection: this.database.files,
            id: id
        });
    };

    // Find a file in this project
    findFile = (filename, mdIndex) => {
        // Get a list of available files
        const availableFiles = this.getAvailableFiles(mdIndex);
        // Find the file summary
        return availableFiles.find(file => file.name === filename);
    }

    // Check if a file is already loaded from the same source file: its cksum matches the 'qh' in the metadata
    // Files loaded before cksums were saved have no 'qh' and so they are never already loaded
    // If expected metadata is passed (e.g. from a .meta.json file) then all its fields must match as well
    isFileLoaded = async (filename, mdIndex, cksum, expectedMetadata) => {
        const currentFile = this.findFile(filename, mdIndex);
        if (!currentFile) return false;
        const fileDocument = await this.database.files.findOne({ _id: currentFile.id });
        if (!fileDocument) throw new Error(`File ${filename}${this.mdLabel(mdIndex)} is in the project but not in the database (${currentFile.id})`);
        if (!this.database.isLoadedFromIdenticalFile(fileDocument, cksum, expectedMetadata)) return false;
        console.log(chalk.grey(`File "${filename}"${this.mdLabel(mdIndex)} is already loaded from an identical file (${cksum}) -> Not loaded`));
        return true;
    }

    // Delete a file both from fs.files / fs.chunks and from the project data
    deleteFile = async (filename, mdIndex, handleAssociatedData = true) => {
        // Get a list of available files
        const availableFiles = this.getAvailableFiles(mdIndex);
        // Find the file summary
        const currentFile = availableFiles.find(file => file.name === filename);
        // Find the file summary
        if (!currentFile)
            throw new Error(`File ${filename} is not in the available files list (MD index ${mdIndex})`);
        // If there is data associated to this analysis then delete the whole group of data instead
        if (handleAssociatedData) {
            const associatedDataLabel = this.findFileAssociatedDataLabel(filename);
            const associatedData = associatedDataLabel &&
                await this.findAssociatedData(associatedDataLabel, mdIndex);
            if (associatedData && associatedData.count > 1)
                return await this.deleteAssociatedData(associatedData);
        }
        // Move the file entry from the project files list to the pending deletions list in a single update
        // Thus the project never points to a file which may not exist
        // If the process is interrupted then the pending deletion is resumed the next time
        const fileIndex = availableFiles.indexOf(currentFile);
        availableFiles.splice(fileIndex, 1);
        const pendingDeletion = this._addPendingDeletion('file', currentFile, mdIndex);
        await this.updateRemote();
        await this._deleteFileData(pendingDeletion);
        await this._removePendingDeletion(pendingDeletion);
    }

    // Delete a file from fs.files / fs.chunks
    // The file must be already removed from the project files list
    _deleteFileData = async ({ name, id }) => {
        logger.startLog(`🗑️  Deleting file ${name} <- ${id}`);
        const fileCursor = await this.database.bucket.find(id);
        const targetFile = await fileCursor.next();
        // The file may be missing if a previous deletion was interrupted after deleting it
        // The project entry is already removed so this is just reported
        if (!targetFile) return logger.warnLog(`🗑️  File ${name} did not exist already <- ${id}`);
        // Delete the file from fs.files and its chunks from fs.chunks using the file id
        // GridFSBucket.delete has no callback but when it fails (i.e. file not found) it kills the process
        // https://mongodb.github.io/node-mongodb-native/6.3/classes/GridFSBucket.html#delete
        await this.database.bucket.delete(id);
        logger.successLog(`🗑️  Deleted file ${name} <- ${id}`);
    }

    // Register a deletion in progress in the project data
    // Files and analyses are removed from the project before they are actually deleted
    // This record allows to resume the deletion if it is interrupted and to trace orphan data
    // Note that the remote project is not updated here
    _addPendingDeletion = (type, entry, mdIndex) => {
        if (!this.data.pending_deletions) this.data.pending_deletions = [];
        const pendingDeletion = {
            type,
            name: entry.name,
            id: entry.id,
            md: isNumber(mdIndex) ? mdIndex : null,
            date: new Date(),
        };
        this.data.pending_deletions.push(pendingDeletion);
        return pendingDeletion;
    }

    // Remove a deletion from the pending deletions list once it is completed and update the remote project
    _removePendingDeletion = async pendingDeletion => {
        const pendingDeletions = this.data.pending_deletions;
        const index = pendingDeletions.indexOf(pendingDeletion);
        if (index === -1) throw new Error(`Pending deletion of ${pendingDeletion.type} ${pendingDeletion.name} not found`);
        pendingDeletions.splice(index, 1);
        if (pendingDeletions.length === 0) delete this.data.pending_deletions;
        await this.updateRemote();
    }

    // Complete deletions which were interrupted in previous runs
    resumePendingDeletions = async () => {
        const pendingDeletions = this.data.pending_deletions;
        if (!pendingDeletions || pendingDeletions.length === 0) return;
        console.log(chalk.yellow(`There are ${pendingDeletions.length} deletions which were interrupted in previous runs. Resuming them now.`));
        // Copy the list since it is truncated as deletions are completed
        for await (const pendingDeletion of [...pendingDeletions]) {
            if (pendingDeletion.type === 'file') await this._deleteFileData(pendingDeletion);
            else if (pendingDeletion.type === 'analysis') await this._deleteAnalysisData(pendingDeletion);
            else throw new Error(`Unknown pending deletion type '${pendingDeletion.type}'`);
            await this._removePendingDeletion(pendingDeletion);
        }
    }

    // Rename a file, both in the files collection and in project data
    renameFile = async (filename, mdIndex, newFilename) => {
        // Find the file summary
        const currentFile = this.findFile(filename, mdIndex);
        if (!currentFile) throw new Error(`File ${filename} is not in the available files list (MD index ${mdIndex})`);
        logger.startLog(`📝 Renaming file ${filename} from MD with index ${mdIndex} (${currentFile.id}) as ${newFilename}`);
        // Update filename in the files collection document
        const result = await this.database.files.findOneAndUpdate({ _id: currentFile.id }, { $set: { filename: newFilename }}, { includeResultMetadata: true });
        if (result.acknowledged === false) return logger.failLog(`📝 Failed to renamed file ${filename} from MD with index ${mdIndex} (${currentFile.id}) as ${newFilename}`);
        logger.successLog(`📝 Renamed file ${filename} from MD with index ${mdIndex} (${currentFile.id}) as ${newFilename}`);
        // Rename the file object name and update the project
        currentFile.name = newFilename;
        await this.updateRemote();
    }

    // Get the MD index corresponding list of available analyses
    getAvailableAnalyses = mdIndex => isNumber(mdIndex)
        ? this.data.mds[mdIndex].analyses
        : this.data.analyses;

    // Check if there is a previous analysis with the same name
    // If so, check if we must delete it or conserve it
    // DANI: En teoría no existen los análisis de proyecto, pero le doy soporte porque me los pedirán pronto (imagino)
    // If 'replaceGroup' is set then the whole group of associated data (e.g. the pca analysis and its projections)
    // is deleted, so no file of the previous analysis is left. Otherwise only the analysis itself is deleted
    forestallAnalysisLoad = async (name, mdIndex, conserve, overwrite, replaceGroup = true) => {
        // Find the already existing analysis, if any
        const alreadyExistingAnalysis = this.findAnalysis(name, mdIndex);
        // If the new analysis is not among the current analyses then there is no problem
        if (!alreadyExistingAnalysis) return true;
        // Check if the load was previously confirmed for the associated data group
        const associatedDataLabel = this.findAnalysisAssociatedDataLabel(name);
        const previousConfirm = this.getAssociatedDataLoadConfirmation(mdIndex, associatedDataLabel);
        // In case it exists and the 'conserve' flag has been passed we end here
        if (conserve) {
            console.log(chalk.grey(`There is already an analysis named "${name}"${this.mdLabel(mdIndex)} -> Not loaded (conserve)`));
            return false;
        }
        if (previousConfirm === false) return false;
        // Note that here we do not check if analyses are identical since they may be huge
        // Ask the user in case the 'overwrite' flag has not been passed
        let confirm = overwrite || previousConfirm === true;
        if (!confirm) {
            // Find if there is data associated to this analysis
            let message = `There is already an analysis named "${name}" in this project.`;
            const associatedData = await this.findAssociatedData(associatedDataLabel, mdIndex);
            // Only this analysis is replaced: say what is kept and what else the answer applies to
            // The answer is saved for the other analyses of the group, if this load brings any
            if (!replaceGroup) {
                const otherAnalysisCount = associatedData.analyses.filter(analysis => analysis.name !== name).length;
                const fileCount = associatedData.files.length;
                if (otherAnalysisCount > 0)
                    message += ` The answer is also used for any other "${associatedDataLabel}" analysis in this load.`;
                if (fileCount > 0)
                    message += ` The ${fileCount} "${associatedDataLabel}" files are kept, since this load brings no new ones.`;
            }
            else if (associatedData.count > 1) {
                const analysisCount = associatedData.analyses.length;
                const fileCount = associatedData.files.length;
                message += (` This analysis is part of a group of associated data.` +
                    ` The group includes ${analysisCount} analyses and ${fileCount} files.` +
                    ` These analyses and files will be overwritten or conserved together.`);
            }
            // Ask the suer
            confirm = await userConfirmDataLoad(message);
            // Save the result for the whole group of associated data
            this.setAssociatedDataLoadConfirmation(mdIndex, associatedDataLabel, confirm);
        }
        // If the user has asked to conserve current data then abort the process
        if (!confirm) return false;
        // Delete the current analysis from the database, along with its group if requested
        await this.deleteAnalysis(name, mdIndex, replaceGroup);
        return true;
    };

    // Make sure an analysis fits in a single MongoDB document before trying to load it
    // Otherwise MongoDB rejects it with an obscure error which does not say which analysis failed
    // This must be checked before any previous analysis is deleted in favour of the new one
    checkAnalysisSize = (analysis, mdIndex, filepath) => {
        // Measure the document exactly as loadAnalysis will insert it
        const document = { ...analysis, project: this.id, _id: new ObjectId() };
        if (mdIndex !== undefined) document.md = mdIndex;
        const size = calculateObjectSize(document);
        if (size <= MAX_DOCUMENT_SIZE) return;
        const toMiB = bytes => (bytes / 1024 / 1024).toFixed(2);
        const location = mdIndex === undefined ? 'project' : `MD index ${mdIndex}`;
        throw new Error(`Analysis '${analysis.name}' (${location}) from ${filepath} is too large to be loaded: ` +
            `its document would take ${toMiB(size)} MiB but MongoDB documents can not exceed ${toMiB(MAX_DOCUMENT_SIZE)} MiB`);
    }

    // Load a new analysis
    // The analysis object contains a name and a value (the actual content)
    // In this function we also asign the project and the md index
    // WARNING: Note that this function will not check for previously existing analysis with identical name
    // WARNING: This is done previously by the forestallAnalysisLoad function
    loadAnalysis = async (analysis, mdIndex) => {
        analysis.project = this.id;
        if (mdIndex !== undefined) analysis.md = mdIndex;
        logger.startLog(`💽 Loading analysis ${analysis.name}`);
        // Insert a new document in the analysis collection
        const result = await this.database.analyses.insertOne(analysis);
        if (result.acknowledged === false) return logger.failLog(`💽 Failed to load analysis ${analysis.name}`);
        logger.successLog(`💽 Loaded analysis ${analysis.name} -> ${result.insertedId}`);
        // Get a list of available analyses
        const availableAnalyses = this.getAvailableAnalyses(mdIndex);
        // Update the project to register that an analysis has been loaded
        availableAnalyses.push({ name: analysis.name, id: result.insertedId });
        this._loadedIds.add(String(result.insertedId));
        await this.updateRemote();
        // Update the inserted data in case we need to revert the change
        this.database.inserted_data.push({
            name: analysis.name + ' analysis',
            collection: this.database.analyses,
            id: result.insertedId
        });
    }

    // Find an analysis in this project
    findAnalysis = (name, mdIndex) => {
        // Get a list of available analyses
        const availableAnalyses = this.getAvailableAnalyses(mdIndex);
        // Find the analysis summary
        return availableAnalyses.find(analysis => analysis.name === name);
    }

    // Delete an analysis both from its collection and from the project data
    deleteAnalysis = async (name, mdIndex, handleAssociatedData = true) => {
        // Get a list of available analyses
        const availableAnalyses = this.getAvailableAnalyses(mdIndex);
        // Get the current analysis
        const currentAnalysis = availableAnalyses.find(analysis => analysis.name === name);
        if (!currentAnalysis)
            throw new Error(`Analysis ${name} is not in the available analyses list (MD index ${mdIndex})`);
        // If there is data associated to this analysis then delete the whole group of data instead
        if (handleAssociatedData) {
            const associatedDataLabel = this.findAnalysisAssociatedDataLabel(name)
            const associatedData = await this.findAssociatedData(associatedDataLabel, mdIndex);
            if (associatedData.count > 1) return await this.deleteAssociatedData(associatedData);
        }
        // Move the analysis entry from the project analyses list to the pending deletions list in a single update
        // If the process is interrupted then the pending deletion is resumed the next time
        const analysisIndex = availableAnalyses.indexOf(currentAnalysis);
        availableAnalyses.splice(analysisIndex, 1);
        const pendingDeletion = this._addPendingDeletion('analysis', currentAnalysis, mdIndex);
        await this.updateRemote();
        await this._deleteAnalysisData(pendingDeletion);
        await this._removePendingDeletion(pendingDeletion);
    }

    // Delete an analysis from the analyses collection
    // The analysis must be already removed from the project analyses list
    // Note that a null MD index matches project analyses, which have no MD index
    _deleteAnalysisData = async ({ name, id, md }) => {
        logger.startLog(`🗑️  Deleting analysis ${name} (MD index ${md})`);
        const result = await this.database.analyses.deleteOne({
            name: name,
            project: this.id,
            md: md
        });
        if (result.acknowledged === false) logger.failLog(`🗑️  Failed to delete analysis ${name} (MD index ${md})`);
        // The analysis may be missing if a previous deletion was interrupted after deleting it
        if (result.deletedCount === 0) return logger.warnLog(`🗑️  Analysis ${name} did not exist already (MD index ${md}) <- ${id}`);
        logger.successLog(`🗑️  Deleted analysis ${name} from MD with index ${md} <- ${id}`);
    }

    // Rename an analysis, both in the analyses collection and in project data
    renameAnalysis = async (oldName, mdIndex, newName) => {
        // Find the analysis document
        const currentAnalysis = this.findAnalysis(oldName, mdIndex);
        if (!currentAnalysis) throw new Error(`Analysis ${oldName} is not in the available analyses list (MD index ${mdIndex})`);
        logger.startLog(`📝 Renaming analysis ${oldName} from MD with index ${mdIndex} (${currentAnalysis.id}) as ${newName}`);
        // Update analysis name in the analyses collection document
        const result = await this.database.analyses.findOneAndUpdate({ _id: currentAnalysis.id }, { $set: { name: newName }}, { includeResultMetadata: true });
        if (result.acknowledged === false) return logger.failLog(`📝 Failed to renamed analysis ${oldName} from MD with index ${mdIndex} (${currentAnalysis.id}) as ${newName}`);
        logger.successLog(`📝 Renamed analysis ${oldName} from MD with index ${mdIndex} (${currentAnalysis.id}) as ${newName}`);
        // Rename the analysis object name and update the project
        currentAnalysis.name = newName;
        await this.updateRemote();
    }

    // Given a file, find if there is any analysis it is related to
    findFileAssociatedDataLabel = filename => {
        // Iterate analysis associated files until we find this file
        for (const [analysisName, associatedFiles] of Object.entries(ANALYSIS_ASSOCIATED_FILES)) {
            for (const associatedFile of associatedFiles) {
                if (filename.match(associatedFile)) return analysisName;
            }
        }
        // If no analysis was found to be associated then return null
        return null;
    }

    // Get the analysis core name
    // e.g. if the name is 'clusters-01' then get the 'clusters'
    findAnalysisAssociatedDataLabel = analysisName => {
        return analysisName.replace(/-[0-9]*$/i, '');
    }

    // Delete a group of related analyses and files
    // The data label is the name of the index analysis
    // e.g. 'pca', 'clusters', etc.
    // Analyses and files loaded by the current load are left out: they replace the group, they are not part of it
    // e.g. a load bringing clusters-01 (new) and clusters-02 (already in the database) loads clusters-01 first,
    // and replacing the group of the previous clusters-02 must not delete it
    findAssociatedData = async (dataLabel, mdIndex) => {
        const isPreviousData = data => !this._loadedIds.has(String(data.id));
        // Get a list of available analyses
        const availableAnalyses = this.getAvailableAnalyses(mdIndex).filter(isPreviousData);
        // Filter the analysis related to the core name: the analysis itself and its numbered parts (e.g. clusters-01)
        // Other analyses which only start with the name (e.g. pca-contacts) are not part of the group
        const analysesRegExp = new RegExp(`^${dataLabel}(-[0-9]*)?$`);
        const associatedAnalyses = availableAnalyses.filter(
            analysis => analysis.name.match(analysesRegExp));
        // Get a list of available files
        const availableFiles = this.getAvailableFiles(mdIndex).filter(isPreviousData);
        // Find out which files are related to the analysis
        const associtedFiles = [];
        const associatedFileRegExps = ANALYSIS_ASSOCIATED_FILES[dataLabel] || [];
        for (const fileRegExp of associatedFileRegExps) {
            for (const availableFile of availableFiles) {
                if (availableFile.name.match(fileRegExp))
                    associtedFiles.push(availableFile);
            }
        }
        // Count the amount of findings we had
        const count = associatedAnalyses.length + associtedFiles.length;
        // Return the findings
        return {
            analyses: associatedAnalyses,
            files: associtedFiles,
            count: count,
            mdIndex,
        };
    }

    // Delete a group of associated analyses and files
    deleteAssociatedData = async associatedData => {
        // Delete associated analyses
        for await(const analysis of associatedData.analyses) {
            await this.deleteAnalysis(analysis.name, associatedData.mdIndex, false);
        }
        // Delete associated files
        for await(const file of associatedData.files) {
            await this.deleteFile(file.name, associatedData.mdIndex, false);
        }
    }

    // Check if a group of associated data has been confirmed to be loaded for a specific MD
    getAssociatedDataLoadConfirmation = (mdIndex, dataLabel) => {
        const mdConfirmations = this._confirmedAssociatedDataLoad[mdIndex] || {};
        return mdConfirmations[dataLabel];
    }
    // Store if a group of associated data has been confirmed to be loaded for a specific MD
    setAssociatedDataLoadConfirmation = (mdIndex, dataLabel, confirmation) => {
        const mdConfirmations = this._confirmedAssociatedDataLoad[mdIndex] || {};
        if (this._confirmedAssociatedDataLoad[mdIndex] === undefined)
            this._confirmedAssociatedDataLoad[mdIndex] = mdConfirmations;
        mdConfirmations[dataLabel] = confirmation;
    }

    // Set if the project is to be published
    setPublished = async published => {
        // If project is already in the desired status then do nothing
        if (this.data.published === published) return;
        // Update the project published status
        this.data.published = published;
        await this.updateRemote();
    };

}

module.exports = Project