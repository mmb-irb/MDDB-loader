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