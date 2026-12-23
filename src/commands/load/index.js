// File system
const fs = require('fs');
// Visual tool which allows to add colors in console
const chalk = require('chalk');
// This tool converts miliseconds (ms) to a more human friendly string
// (e.g. 1337000000 -> 15d 11h 23m 20s)
const prettyMs = require('pretty-ms');
// Load auxiliar functions
const {
  directoryCoerce,
  getBasename,
  loadJSON,
  loadYAMLorJSON
} = require('../../utils/auxiliar-functions');
// Displays data in console inside a big colorful rectangle
const printHighlight = require('../../utils/print-highlight');
// Import the format of collection accessions
const { COLLECTION_ACCESSION_PATTERN } = require('mddb-database/utils/constants');
// Cksum of the files, the same as in the workflow, to know if they are already loaded
const { getCksum } = require('../../utils/cksum');
// Local scripts listed in order of execution
const getAbortingFunction = require('./abort');
const {
  findWildcardPaths,
  findMdDirectories,
  parseDirectories
} = require('./handle-directories');
const findAllFiles = require('./find-all-files');
const categorizeFiles = require('./categorize-files');
// Get loader register handlers
const { leaveRegister, findRegisteredId, removeRegister } = require('./loader-register');

// Set some essential files we need for a new entry to work in the web client
// Keys correspond to the file keys in the file categorizer
// Values correspond to the human-firendly label to be shown in the logs when they are missing
const ESSENTIAL_PROJECT_FILES = {
  metadataFile: 'project metadata file',
  topologyDataFile: 'project topology data file'
};
const ESSENTIAL_MD_FILES = {
  metadataFile: 'MD metadata file',
  structureFile: 'MD structure file',
  mainTrajectory: 'MD trajectory file'
};

// Set which project files are references
const REFERENCE_FILES_CATEGORIES = new Set([
  'proteinReferencesDataFile',
  'inchikeyReferencesDataFile',
  'pdbReferencesDataFile',
  'chainReferencesDataFile',
  'collectionReferencesDataFile',
])

// Given a analysis filename, get the name of the analysis from the filename itself
const ANALYSIS_PATTERN = new RegExp('^mda.([A-Za-z0-9_-]*).json$');
const nameAnalysis = filepath => {
  // Get the filename in case the analysis is inside a subdirectory
  const filename = getBasename(filepath);
  // Mine the file name without header and without extension tail
  const match = filename.match(ANALYSIS_PATTERN);
  if (!match) throw new Error(`Filename ${filename} has not the expected analysis filename format`);
  let name = match[1];
  // Legacy fixes
  if (name === 'rmsf') name = 'fluctuation';
  name = name.replaceAll('_', '-');
  // Return the final name
  return name;
};

// Given a file to be uploaded as it is, get its name once loaded in the database
// In case the filename starts with 'mdf.' the database filename has no prefix
const getFileDatabaseName = file => {
  const filename = getBasename(file);
  return filename.slice(0, 4) === 'mdf.' ? filename.slice(4) : filename;
};

// Given a trajectory to be parse-loaded, get its name once loaded in the database
// In case the filename starts with 'mdt.' the database filename has no prefix
const getTrajectoryDatabaseName = file => {
  const filename = getBasename(file).replace('.xtc', '.bin');
  return filename.slice(0, 4) === 'mdt.' ? filename.slice(4) : filename;
};

// Load data from the specified folder into mongo
const load = async (
  // Command additional arguments
  {
    pdir,
    mdirs,
    accession,
    include,
    exclude,
    conserve,
    overwrite,
    forceReferences,
    skipTrajectories,
    skipFiles,
    skipAnalyses,
    skipCounters,
    timeout,
  },
  // Database handler
  database,
) => {
  // Run the database setup
  // This makes only sense the first time but it is run always just in case there is a new collection
  await database.setup();
  // Set the aborting function in case the load is interrupted further
  const checkAbort = getAbortingFunction(database);

  // Save the current time
  const startTime = Date.now();
  console.log(chalk.cyan(`== Load of '${pdir}'`));

  // Set the project directory
  const projectDirectory = directoryCoerce(pdir);
  // Guess MD directories in case they are missing
  const mdDirectories = mdirs ? parseDirectories(projectDirectory, mdirs) : findMdDirectories(projectDirectory);

  // Note that include and exclude arguments are 'undefined' when not passed by the user
  // If passed empty, which should not happen, they become an empty array
  // This may happen when using an empty variable as input (e.g. -i $accidentally_empty_variable)
  // This may be dangerous because an empty include becomes all files and an empty exlcude will not exclude
  // For this reason, if this happens we must stop here and warn the user
  if (include && include.length === 0)
    throw new Error(`The 'include' option is empty. This should not happen. Load has been stopped to prevent damage.`);
  if (exclude && exclude.length === 0)
    throw new Error(`The 'exclude' option is empty. This should not happen. Load has been stopped to prevent damage.`);

  // Make sure both include and exclude options are not passed together since they are not compatible
  if (include && exclude)
    throw new Error(`Options 'include' and 'exclude' are not compatible. Please use only one of them at a time`);

  // Parse the included files
  const includedFiles = findWildcardPaths(projectDirectory, include);
  if (include && includedFiles.length === 0) throw new Error('No files were found among included');

  // Parse the excluded files
  const excludedFiles = findWildcardPaths(projectDirectory, exclude);

  // Find all available files according to the input paths
  const [projectFiles, mdFiles] = findAllFiles(projectDirectory, mdDirectories, includedFiles, excludedFiles);

  // Find all files in the "projectDirectory" argument path and classify them
  // Classification is performed according to file names
  const [categorizedProjectFiles, categorizedMdFiles] = await categorizeFiles(projectFiles, mdFiles);

  // Get the cksum of a file to be loaded, the same as the workflow File.get_cksum(unsafe=True)
  // If the file is already loaded from an identical file then it is not loaded again
  // Cksums are kept since the main trajectory is loaded twice: parsed and as it is
  const cksums = new Map();
  const getFileCksum = async filepath => {
    if (!cksums.has(filepath)) cksums.set(filepath, await getCksum(filepath));
    return cksums.get(filepath);
  };

  // Get the trajectory files to be parse-loaded for every MD directory
  // Parsed trajectories are stored as files (e.g. trajectory.bin), so skipping files skips all of them
  // If only trajectories are to be skipped then the main trajectory (trajectory.xtc) is ignored
  // Note that additional trajectories (e.g. PCA projections) are still loaded in this case
  const getParsedTrajectoryFiles = directoryFiles => skipFiles ? [] : [
    skipTrajectories ? undefined : directoryFiles.mainTrajectory,
    ...directoryFiles.uploadableTrajectories
  ].filter(file => file && file.length !== 0);

  // Get the project files to be uploaded as they are
  const getLoadableProjectFiles = () => skipFiles ? [] : [
    categorizedProjectFiles.topologyFile,
    ...categorizedProjectFiles.itpFiles,
    categorizedProjectFiles.populationsDataFile,
    ...categorizedProjectFiles.uploadableFiles
  ].filter(file => file && file.length !== 0);

  // Get the files to be uploaded as they are for every MD directory
  // If trajectories are to be skipped then the main trajectory (trajectory.xtc) is not uploaded either
  const getLoadableMdFiles = directoryFiles => skipFiles ? [] : [
    directoryFiles.topologyFile,
    directoryFiles.structureFile,
    skipTrajectories ? undefined : directoryFiles.mainTrajectory,
    ...directoryFiles.uploadableFiles,
  ].filter(file => file && file.length !== 0);

  // Get the groups of associated data (e.g. pca and its projections) this load brings new files for
  // Overwriting an analysis of these groups replaces the whole group, so no file of the previous analysis is left
  // Overwriting any other analysis replaces only the analysis itself and keeps its files
  // Otherwise a load which skips the files (--skip-files) or does not include them would leave the analysis without them
  const getGroupsWithNewFiles = (loadableFiles, trajectoryFiles) => new Set([
    ...loadableFiles.map(getFileDatabaseName),
    ...trajectoryFiles.map(getTrajectoryDatabaseName),
  ].map(filename => project.findFileAssociatedDataLabel(filename)).filter(label => label !== null));

  // Make sure no collection has an id with the format of a collection accession (e.g. 'MDC-A0001')
  // Accessions are issued by the global database only and the API would search these ids as accessions
  // This is checked before writing anything in the database so the load does not stop halfway
  const collectionsFile = categorizedProjectFiles.collectionReferencesDataFile;
  if (collectionsFile) {
    const collections = await loadJSON(projectDirectory + collectionsFile);
    if (!collections) throw new Error(`There is something wrong with the references file ${projectDirectory + collectionsFile}`);
    for (const { id } of collections) {
      if (COLLECTION_ACCESSION_PATTERN.test(id)) throw new Error(
        `Collection id "${id}" has the format of a collection accession, which is reserved. Please use another id. Nothing has been loaded.`);
    }
  }

  // Set a function to load references
  // We se it this early because it may be used now or later in the code
  // Set the input files to be read for every different reference type
  const loadReferences = async () => {
    // Set the input files to be read for every different reference type
    const referenceInputDataFiles = {
      proteins: categorizedProjectFiles.proteinReferencesDataFile,
      inchikeys: categorizedProjectFiles.inchikeyReferencesDataFile,
      pdbs: categorizedProjectFiles.pdbReferencesDataFile,
      chains: categorizedProjectFiles.chainReferencesDataFile,
      collections: categorizedProjectFiles.collectionReferencesDataFile,
    };
    // Iterate the different type of references (proteins, inchikeys, PDBs and chains)
    for await (const referenceType of Object.keys(database.REFERENCES)) {
      // Get the input data filepath
      const referenceInputDataFile = referenceInputDataFiles[referenceType];
      // If there is no input data filepath then go to the next reference
      if (!referenceInputDataFile) continue;
      // Load the reference input data
      const referenceInputDataFilepath = projectDirectory + referenceInputDataFile;
      const referenceInputData = await loadJSON(referenceInputDataFilepath);
      if (!referenceInputData)
        throw new Error(`There is something wrong with the references file ${referenceInputDataFilepath}`);
      // Iterate over the different references among the input data
      for await (const referenceData of referenceInputData) {
        // Load the reference data itself
        // Files of the reference are next to the references file
        await database.loadReferenceIfProper(referenceType, referenceData, conserve, overwrite, forceReferences,
          projectDirectory);
      }
    }
  }

  // Check if the available files are references only
  // If this is the case then we don't really need a project to upload

  // Get categories of project and MD files which are not empty arrays or undefined
  const nonEmptyProjectCategories = Object.keys(categorizedProjectFiles).filter(
    category => categorizedProjectFiles[category] !== undefined &&
      categorizedProjectFiles[category].length !== 0);
  const nonEmptMDCategories = [];
  Object.values(categorizedMdFiles).forEach(currentMdFIles => {
    Object.keys(currentMdFIles).forEach(category => {
      if (currentMdFIles[category] !== undefined && currentMdFIles[category].length !== 0)
        nonEmptMDCategories.push(category);
    });
  });
  
  // If all categories belong to references then simply load them and exit
  const allReferences = nonEmptMDCategories.length === 0 && nonEmptyProjectCategories.every(
    category => REFERENCE_FILES_CATEGORIES.has(category));
  if (allReferences) {
    await loadReferences();
    // At the end of the load update the option counters
    if (!skipCounters) await database.updateOptionCounts();
    return () => {
      console.log(
        chalk.cyan(`== finished loading '${projectDirectory}' in ${prettyMs(Date.now() - startTime)} with references only`),
      );
    };
  }

  // Set a function to verify we have the essential files required for the project to run flawlessly in the web
  // Do not run it yet, since we only care about this if it is a new project load
  const hasEssentials = () => {
    const missingFiles = [];
    // Check project files
    for (const [essentialFile, logMessage] of Object.entries(ESSENTIAL_PROJECT_FILES)) {
      if (!categorizedProjectFiles[essentialFile]) missingFiles.push(logMessage);
    }
    // Make sure there is at least 1 MD
    if (Object.keys(categorizedMdFiles).length === 0) {
      console.log('There must be at least one MD');
      return false
    }
    // Iterate MDs
    for (const [mdDirectory, availableMdFiles] of Object.entries(categorizedMdFiles)) {
      // Check MD files
      for (const [essentialFile, logMessage] of Object.entries(ESSENTIAL_MD_FILES)) {
        if (!availableMdFiles[essentialFile]) missingFiles.push(`${logMessage} in ${mdDirectory}`);
      }
    }
    // If we are missing at least 1 file then log it and return false
    if (missingFiles.length > 0) {
      console.log('Missing essential files: ' + missingFiles.join(', '));
      return false
    }
    return true;
  };

  // Make sure every new MD has the number of frames in its metadata
  // An MD is new when its metadata name does not match any MD in the existing project
  // If there is no existing project yet then all MDs are new
  // This is checked before writing anything in the database so the load does not stop halfway
  const checkNewMdsHaveFrames = async existingProject => {
    for (const [mdir, directoryFiles] of Object.entries(categorizedMdFiles)) {
      const mdMetadataFile = directoryFiles.metadataFile;
      // MDs with no metadata are never new, they are matched by directory further
      if (!mdMetadataFile) continue;
      const mdMetadataFilepath = mdir + '/' + mdMetadataFile;
      const mdMetadata = await loadJSON(mdMetadataFilepath);
      if (!mdMetadata) throw new Error(`There is something wrong with the MD metadata file in ${mdir}`);
      const isNewMD = !existingProject || existingProject.findMDIndexByName(mdMetadata.name) === null;
      if (!isNewMD) continue;
      if (mdMetadata.frames === undefined || mdMetadata.frames === null)
        throw new Error(`Missing 'frames' in the metadata of new MD '${mdMetadata.name}' (${mdMetadataFilepath}). The whole load has been stopped.`);
    }
  };

  // Read the inputs file
  // Inputs file is not to be loaded but it may contain parameters which are to be considered during the load
  const inputsFile = categorizedProjectFiles.inputsFile;
  const inputs = inputsFile && loadYAMLorJSON(projectDirectory + inputsFile);

  // Find if there is a prefeined accession to use such as:
  // 1 - A command line forced accession (-a)
  // 2 - A metadata forced accession
  // 3 - A register from a previous run
  // If no accession is predefined we asume it is a new project and we create it
  // Set the project data handler and update the 'isNewProject' variable accordingly
  // This part of the code is set as a function just to use return
  let isNewProject = false;
  const registeredId = findRegisteredId(projectDirectory);
  const project = await (async () => {
    // If we have a forced accession in the coomand line or in the metadata then use it
    const forcedAccession = accession || (inputs && inputs.accession);
    if (forcedAccession) {
      console.log('Forced accession: ' + forcedAccession);
      // Make sure the forced accession has no white spaces
      // This would be a problem further in the web client
      if (forcedAccession.includes(' ')) throw new Error(`Accessions must not include white spaces`);
      // Make sure the forced accession has no white spaces
      // This would be a problem further when separating the accession from the MD number
      if (forcedAccession.includes('.')) throw new Error(`Accessions must not include dots`);
      // If the project exists then we sync it
      const alreadyExistingProject = await database.syncProject(forcedAccession);
      if (alreadyExistingProject) {
        await checkNewMdsHaveFrames(alreadyExistingProject);
        return alreadyExistingProject;
      }
      // Check we have the essentials
      if (!hasEssentials()) throw new Error(`Missing essential files`);
      await checkNewMdsHaveFrames(null);
      // If the project does not exist then create it and set its accession as requested
      isNewProject = true;
      return await database.createProject(forcedAccession);
    }
    // If we had a register then check it belongs to an existing project
    if (registeredId) {
      const alreadyExistingProject = await database.syncProject(registeredId);
      // If we had a register and the project exists then use it
      if (alreadyExistingProject) {
        await checkNewMdsHaveFrames(alreadyExistingProject);
        return alreadyExistingProject;
      }
      // If we had a register but the project does not exist then print a warning but keep going and create a new project
      // Also remove the register since it is not valid anymore
      console.log(chalk.yellow(`WARNING: There was a register of project '${registeredId}' but it does not exist anymore`));
      removeRegister(projectDirectory);
    }
    // Check we have the essentials
    if (!hasEssentials()) throw new Error(`Missing essential files`);
    await checkNewMdsHaveFrames(null);
    // If there is no valid predefined accession then create a new project with a default formatted accession
    isNewProject = true;
    return await database.createProject();
  })();

  if (timeout !== null && timeout !== undefined) {
    project.fileDocumentTimeoutMs = timeout * 1000;
  }

  // Display the project id. It may be useful if the load is abruptly interrupted to clean
  console.log(chalk.cyan(`== Project '${project.data.accession}'`));

  // Complete deletions which were interrupted in previous runs, if any
  await project.resumePendingDeletions();

  // If the project was previously booked, unmark it as booked since we're now loading real data
  if (project.data.booked) {
    delete project.data.booked;
    await project.updateRemote();
    console.log('Project was previously booked and is now being loaded with data');
  }
  
  // Leave a register of the project id and the load details
  leaveRegister(projectDirectory, project);

  // Check if the load has been aborted at this point
  await checkAbort();

  // Load analysis files of the project (MD index undefined) or of an MD
  // Analysis paths are relative to the directory, which ends with a slash
  // Groups with new files are the groups of associated data this load brings new files for
  const loadAnalyses = async (analysisFiles, directory, mdIndex, groupsWithNewFiles) => {
    if (skipAnalyses) return;
    // Iterate over the different analysis files
    for await (const file of analysisFiles) {
      // Check if the load has been aborted before each analysis load
      await checkAbort();
      // Get the standard name of the analysis
      const name = nameAnalysis(file);
      if (!name) continue;
      // Read the analysis data
      const filepath = directory + file;
      const content = await loadJSON(filepath);
      // If mining was unsuccessful return undefined value
      if (!content) throw new Error(`There is something wrong with the ${name} analysis file`);
      const analysis = { name: name, value: content };
      // Make sure the analysis fits in the database before deleting any previous analysis
      project.checkAnalysisSize(analysis, mdIndex, filepath);
      // Handle any conflicts and ask the user if necessary
      // Delete previous analyses in case we want to overwrite data
      const replaceGroup = groupsWithNewFiles.has(project.findAnalysisAssociatedDataLabel(name));
      const confirm = await project.forestallAnalysisLoad(name, mdIndex, conserve, overwrite, replaceGroup);
      if (!confirm) continue;
      // Upload new data to the database
      await project.loadAnalysis(analysis, mdIndex);
    }
  };

  // Load files of the project (MD index undefined) or of an MD as they are
  // File paths are relative to the directory, which ends with a slash
  const loadFiles = async (files, directory, mdIndex) => {
    for await (const file of files) {
      // Check if the load has been aborted at this point
      await checkAbort();
      // Set the name of the file once loaded in the database
      const databaseFilename = getFileDatabaseName(file);
      // Set the path to the current file
      const filepath = directory + file;
      // Skip the file if it is already loaded from an identical file, with the same additional metadata
      const cksum = await getFileCksum(filepath);
      const additionalMetadata = database.getAdditionalMetadata(filepath);
      if (await project.isFileLoaded(databaseFilename, mdIndex, cksum, additionalMetadata)) continue;
      // Handle any conflicts and ask the user if necessary
      // Delete previous files in case we want to overwrite data
      const confirm = await project.forestallFileLoad(databaseFilename, mdIndex, conserve, overwrite);
      if (!confirm) continue;
      // Load the actual file
      await project.loadFile(databaseFilename, mdIndex, filepath, checkAbort, cksum);
    }
  };

  // ---- Metadata ----

  // Load project metadata, which is expected to have most of the metadata
  const projectMetadataFile = categorizedProjectFiles.metadataFile;
  if (projectMetadataFile) {
    console.log('Loading project metadata');
    const projectMetadataFilepath = projectDirectory + projectMetadataFile;
    const projectMetadata = await loadJSON(projectMetadataFilepath);
    if (!projectMetadata) throw new Error('There is something wrong with the project metadata file');
    await project.updateProjectMetadata(projectMetadata, conserve, overwrite);
  }

  // Check if the load has been aborted at this point
  await checkAbort();

  // ---- References ----

  // Load reference files
  await loadReferences();

  // Check if the load has been aborted at this point
  await checkAbort();

  // ---- Topology ----

  // Load the basic topology using the pdb file
  const topologyDataFile = categorizedProjectFiles.topologyDataFile;
  if (topologyDataFile) {
    // Load topology
    const topologyDataFilepath = projectDirectory + topologyDataFile;
    const topology = await loadJSON(topologyDataFilepath);
    if (!topology) throw new Error('There is something wrong with the topology data file')
    // Add the current project id to the topology object
    topology.project = project.id;
    // Load it to mongo
    await project.loadTopology(topology, conserve, overwrite);
  }

  // Note that there are no trajectories or analyses expected to be in the project nowadays
  // This may change in the future however

  // ---- Analyses ----

  await loadAnalyses(categorizedProjectFiles.analysisFiles, projectDirectory, undefined,
    getGroupsWithNewFiles(getLoadableProjectFiles(), []));

  // ---- Files ----

  await loadFiles(getLoadableProjectFiles(), projectDirectory, undefined);

  // Check if the load has been aborted at this point
  await checkAbort();

  // ---------------------------
  // ----- MD Directories ------
  // ---------------------------
  // Iterate over the different MD directores
  for await (const mdir of mdDirectories) {
    console.log(chalk.cyan(`== MD directory '${mdir}'`));
    let mdName;
    let mdIndex;
    let isNewMD = false;
    // Get the MD directory files
    const directoryFiles = categorizedMdFiles[mdir];
    // Get the metadata filename
    const mdMetadataFile = directoryFiles.metadataFile;
    if (mdMetadataFile) {
      // Load the metadata file
      const mdMetadata = await loadJSON(mdir + '/' + mdMetadataFile);
      if (!mdMetadata) throw new Error(`There is something wrong with the MD metadata file in ${mdir}`);
      // Use the metadata name to find out if the MD already exists and which is its index
      mdName = mdMetadata.name;
      mdIndex = project.findMDIndexByName(mdName);
      if (mdIndex === null) {
        isNewMD = true;
        mdIndex = project.data.mds.length;
        await project.addMDirectory(mdMetadata);
      }
      else{
        // Finally load the rest of the metadata
        await project.updateMdMetadata(mdMetadata, mdIndex, conserve, overwrite);
      }
      
    }
    // If no metadata is found
    else {
      mdIndex = project.findMDIndexByDirectory(mdir, inputs && inputs.mds);
      // If the MD is new and there is no metadata we must stop here
      if (mdIndex === null) {
        const expectedKeys = Object.values(project.data.mds).map(md => md.name).join(', ');
        console.log(chalk.red(`Can't find which MD corresponds to MD directory '${mdir}'. Expected MD names: ${expectedKeys}. This directory will be skipped.`));
        continue;
      }
      // Get the MD name from the already existing metadata
      mdName = project.data.mds[mdIndex].name;
    }
    // Get the MD name form the metadata
    console.log(`== MD directory '${mdir}' named as '${mdName}' (MD index ${mdIndex})`);

    // Check if the load has been aborted at this point
    await checkAbort();

    // ---- Analyses ----

    // Analyses go before files since overwriting an analysis deletes its files (e.g. cluster screenshots)
    await loadAnalyses(directoryFiles.analysisFiles, mdir + '/', mdIndex,
      getGroupsWithNewFiles(getLoadableMdFiles(directoryFiles), getParsedTrajectoryFiles(directoryFiles)));

    // Check if the load has been aborted at this point
    await checkAbort();

    // ---- Trajectories ----

    // Load trajectories into the database
    // Get trajectory files which are to be loaded to the database in a parsed way
    const trajectoryFiles = getParsedTrajectoryFiles(directoryFiles);
    // Iterate over the different trajectory files
    for (const file of trajectoryFiles) {
      // Check if the load has been aborted at this point
      await checkAbort();
      // Set the name of the file once loaded in the database
      const databaseFilename = getTrajectoryDatabaseName(file);
      // Box vectors are loaded only for the main trajectory and only when the box is dynamic
      // Constant boxes are already in the metadata
      // The project metadata has the box of the reference MD and other MDs have their box in their metadata only if it is different
      // Note that the MD box may be null if this MD has no box
      const isMainTrajectory = file === directoryFiles.mainTrajectory;
      const mdMetadata = project.data.mds[mdIndex]?.metadata;
      const mdBox = mdMetadata && 'BOX' in mdMetadata ? mdMetadata.BOX : project.data.metadata?.BOX;
      const boxFilename = isMainTrajectory && mdBox === 'dyn' ? database.STANDARD_BOX_FILENAME : undefined;
      // Set the path to the current file
      const trajectoryPath = mdir + '/' + file;
      // Skip the trajectory if it is already loaded from an identical file
      // The main trajectory must have the box file only if the box is dynamic, or it is loaded again to fix it
      const cksum = await getFileCksum(trajectoryPath);
      const hasBoxFile = Boolean(project.findFile(database.STANDARD_BOX_FILENAME, mdIndex));
      const isBoxCurrent = !isMainTrajectory || Boolean(boxFilename) === hasBoxFile;
      if (isBoxCurrent && await project.isFileLoaded(databaseFilename, mdIndex, cksum)) continue;
      // Handle any conflicts and ask the user if necessary
      // Delete previous files in case we want to overwrite data
      const confirm = await project.forestallFileLoad(databaseFilename, mdIndex, conserve, overwrite);
      if (!confirm) continue;
      // The previous box file belongs to the previous trajectory so it must go away as well
      if (isMainTrajectory && project.findFile(database.STANDARD_BOX_FILENAME, mdIndex))
        await project.deleteFile(database.STANDARD_BOX_FILENAME, mdIndex);
      // Load the trajectory parsedly
      await project.loadTrajectoryFile(
        databaseFilename,
        mdIndex,
        trajectoryPath,
        null, // The gromacs command: trajectories are read with no need of Gromacs now
        checkAbort,
        boxFilename,
        cksum
      );
    }

    // ---- Files ----

    await loadFiles(getLoadableMdFiles(directoryFiles), mdir + '/', mdIndex);

  }
  // Update total size, time and frames
  await project.updateTotals();

  // At the end of the load update the option counters
  // DANI: Adding 1 to the values of this project would be way faster but it would not be reliable
  // DANI: To make sure numbers match we would need to substract at the begining to the load and add at the end
  // DANI: Interrupted loads would mess numbers silently. If we always update numbers from scratch this will be solved on its own
  // DANI: Alternatively I could update specific values from the counters every time they are updated, but this is too much work
  // DANI: This solution is easy and reliable, at the cost of making the process a bit slower
  // Counters may be skipped (e.g. when loading many projects in a row) and updated at the end with the 'count' command
  if (!skipCounters) await database.updateOptionCounts();
  

  return () => {
    console.log(
      chalk.cyan(`== finished loading '${projectDirectory}' in ${prettyMs(Date.now() - startTime)} with id:`),
    );
    printHighlight(project.data.accession);
  };
};

module.exports = load;