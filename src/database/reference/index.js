// Files system
const fs = require('fs');
const path = require('path');
// This utility displays in console a dynamic loading status
const logger = require('../../utils/logger');
// Add colors in console
const chalk = require('chalk');
// Load auxiliar functions
const { getBasename } = require('../../utils/auxiliar-functions');
// Cksum of the files, the same as in the workflow, to know if they are already loaded
const { getCksum } = require('../../utils/cksum');
// Import a version handler
const Version = require('../../utils/version');

// Set the reference class
class Reference {
    // Paths of associated files ('file:' values) are relative to the directory, if passed
    constructor (type, data, database, directory = '') {
        // Store the current reference data
        this.type = type;
        this.data = data;
        this.directory = directory;
        // Store the database handler
        this.database = database;
        // Get some additional values from the database
        const config = this.database.REFERENCES[this.type];
        this.collection = this.database[config.collectionName];
        this.idField = config.idField;
        this.id = this.data[this.idField];
        this.projectIdsField = config.projectIdsField;
        this.label = `"${this.type}" reference "${this.id}"`;
        this.version = new Version(this.data.version);
        // Always use this query to find the reference in the database
        this.referenceQuery = { [this.idField]: this.id }
        // Note that the version is included in the query for safety reasons
        // Otherwise we could overwrite a newer reference while this is obsolete
        if (this.data.version) this.referenceQuery.version = this.version.toString();
    };

    // Update remote reference data by overwritting it all with current reference data
    // WARNING: Be sure you are updating this reference, and not a newer version
    updateRemote = async () => {
        logger.startLog(`📝 Updating database ${this.label} data`);
        // Replace remote reference data by local reference data
        // Include the version in the query for safety reasons
        // Otherwise we could overwrite a newer reference while this is obsolete
        const result = await this.collection.replaceOne(this.referenceQuery, this.data);
        if (result.acknowledged === false)
            return logger.failLog(`📝 Failed to update database ${this.label} data`);
        logger.successLog(`📝 Updated database ${this.label} data`);
    };

    // Iterate files associated to this reference
    // To do so, check its shallowest values and look for the 'file:' header
    iterateAssociatedFiles = function* () {
        for (const [field, value] of Object.entries(this.data)) {
            // Check if the following value is a reference to a file
            if (typeof value !== 'string') continue;
            if (!value.startsWith('file:')) continue;
            const filename = value.slice(5);
            yield [field, filename];
        }
    }

    // Get the path of an associated file, which must exist
    getAssociatedFilePath = (field, relativeFilePath) => {
        const filePath = path.join(this.directory, relativeFilePath);
        if (!fs.existsSync(filePath))
            throw new Error(`The ${this.label} has a missing associated file ` +
                `(${field}: 'file:${filePath}') but the file in "${filePath}" is missing.`);
        return filePath;
    }

    // Get the query to find a file of this reference in the files collection
    getFileQuery = (filename, field) => ({
        filename: filename,
        'metadata.reftype': this.type,
        'metadata.refid': this.id,
        'metadata.field': field,
    });

    // Find the files of this reference which are already loaded with the previous reference from identical files
    // They must have the same field and filename, and the same .meta.json metadata, if any
    // Return the fields of these files
    findIdenticalFiles = async previousReference => {
        const identicalFields = new Set();
        const previousFilenames = new Map(previousReference.iterateAssociatedFiles());
        for (const [field, relativeFilePath] of this.iterateAssociatedFiles()) {
            const filePath = this.getAssociatedFilePath(field, relativeFilePath);
            const fileName = getBasename(filePath);
            if (previousFilenames.get(field) !== fileName) continue;
            const fileDocument = await this.database.files.findOne(previousReference.getFileQuery(fileName, field));
            if (!fileDocument) continue;
            const cksum = await getCksum(filePath);
            const additionalMetadata = this.database.getAdditionalMetadata(filePath);
            if (!this.database.isLoadedFromIdenticalFile(fileDocument, cksum, additionalMetadata)) continue;
            console.log(chalk.grey(`  File "${fileName}" (${field}) of the ${this.label} is already loaded from an identical file (${cksum}) -> Not loaded`));
            identicalFields.add(field);
        }
        return identicalFields;
    }

    // Delete a file and update the remote reference accordingly
    deleteFile = async (filename, field) => {
        // Delete the file
        await this.database.deleteFile(this.getFileQuery(filename, field));
        // Update the reference metadata accordingly
        this.data[field] = null;
        await this.updateRemote();
    }

    // Add a new reference in the references collection in case it does not exist yet
    // Files in the kept fields are already loaded (from identical files) so they are not loaded again
    loadReference = async (keptFields = new Set()) => {
        // Check if the reference has any files to be uploaded with it
        // To do so, check its shallowest values and look for the 'file:' header
        for await (const [field, relativeFilePath] of this.iterateAssociatedFiles()) {
            // Make sure the file exists
            const filePath = this.getAssociatedFilePath(field, relativeFilePath);
            // Get the file name
            const fileName = getBasename(filePath);
            // Now load the file including its metadata and its cksum, unless it is already loaded
            if (!keptFields.has(field)) {
                const fileMetadata = { reftype: this.type, refid: this.id, field: field, qh: await getCksum(filePath) };
                await this.database.loadFile(filePath, fileName, fileMetadata);
            }
            // If the load was sucessful then make sure to leave only the filename in the reference data
            if (relativeFilePath !== fileName) this.data[field] = `file:${fileName}`;
        }
        // Otherwise load the new reference data as it is
        logger.startLog(`💽 Loading ${this.label}`);
        // Load the new reference
        const result = await this.collection.insertOne(this.data);
        // If the operation failed
        if (result.acknowledged === false) return logger.failLog(`💽 Failed to load ${this.label}`);
        logger.successLog(`💽 Loaded new ${this.label} -> ${result.insertedId}`);
        // Update the inserted data in case we need to revert the change
        this.database.inserted_data.push({
            name: `new ${this.label}`,
            collection: this.collection,
            id: result.insertedId
        });
    };

    // Delete the reference from the database
    // Files in the kept fields are not deleted, since they are kept for the new version of the reference
    deleteReference = async (keptFields = new Set()) => {
        // Delete all reference files
        for await (const [field, filename] of this.iterateAssociatedFiles()) {
            if (keptFields.has(field)) continue;
            await this.deleteFile(filename, field);
        }
        // Delete the reference
        logger.startLog(`🗑️  Deleting ${this.label}`);
        const result = await this.collection.deleteOne(this.referenceQuery);
        if (!result)
            return logger.failLog(`🗑️  Failed to delete ${this.label}`);
        if (result.deleteCount === 0)
            return logger.failLog(`🗑️  No reference was found using query ${this.referenceQuery}`);
        logger.successLog(`🗑️  Deleted ${this.label}`);
    }
};

module.exports = Reference