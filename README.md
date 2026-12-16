## Requirements

Have Node.js and npm installed and working.

## Run script

`node index.js` or `./index.js`

A help menu will be displayed, please follow the instructions provided by the help

### `.env` file fields

⚠️ No sensible default value is provided for any of these fields, they **need to be defined** ⚠️

The DB user needs to have writing rights

| key              | value   | description                         |
| ---------------- | ------- | ----------------------------------- |
| DB_SERVER        | `<url>` | url of the db server                |
| DB_PORT          | number  | port of the db server               |
| DB_NAME          | string  | name of the db collection           |
| DB_AUTH_USER     | string  | db user                             |
| DB_AUTH_PASSWORD | string  | db password                         |
| DB_AUTHSOURCE    | string  | authentication db                   |
| ACCESSION_PREFIX | string  | prefix for the accession (ex: MCNS) |

### Questions and timeout

The loader asks the user to confirm some actions (e.g. overwrite data, or what to do after a failed load).
If nobody answers within `PROMPT_TIMEOUT` seconds (default `600`, `0` waits forever) the loader fails with an error and exits with code 1.
Nothing is confirmed, so no data is deleted or overwritten. This avoids containers started without a terminal waiting forever.

### Files already loaded

Every loaded file and trajectory (e.g. `trajectory.xtc` and the PCA projections) saves the cksum of its source file in its metadata, as `qh`.
It is the same cksum as the workflow `File.get_cksum(unsafe=True)`: `<size>-<quickhash>`, where the quickhash is the xxh64-sample of the biobb provenance.
Files of 96 MiB or more are hashed from 3 samples of 32 MiB only and their cksum is marked as `<size>-(UNSAFE)<quickhash>`.
A file is not loaded again, nor asked about, when the loaded one has the same cksum (and the same `.meta.json` metadata, if any).
Note that changes outside the samples of a large file go undetected: delete the loaded file first to load it again anyway.
Files loaded before cksums were saved have no `qh`, so they are handled as before.

Reference files (`file:` fields) save their `qh` as well. References are loaded again only when their version is newer (or with `--force-references`),
and then the files identical to the ones of the previous version (same field, file name, `qh` and `.meta.json` metadata) are kept instead of being loaded again.

## Development

### Make a new version

1. Update the version in `package.json`, `package-lock.json`, commit the changes and create a tag with:
```bash
npm version X.Y.Z
```
2. Push the changes and the tag to the repository:
```bash
git push
git push origin vX.Y.Z