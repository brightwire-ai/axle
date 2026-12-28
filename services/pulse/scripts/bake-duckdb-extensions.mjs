// Build-time only: install the DuckDB httpfs (gs://, https) and azure (az://, plan unit A3) extensions into a
// directory that the runtime image ships. Spoke pulse pods have no egress to extensions.duckdb.org, so the runtime
// never INSTALLs; it only LOADs from PULSE_DUCKDB_EXTENSION_DIR.
import { DuckDBInstance } from '@duckdb/node-api';

const EXTENSIONS = ['httpfs', 'azure'];
const dir = process.argv[2];
if (!dir) throw new Error('usage: bake-duckdb-extensions.mjs <extension_directory>');
const instance = await DuckDBInstance.create(':memory:', { extension_directory: dir });
const conn = await instance.connect();
// INSTALL every extension before LOADing any: once httpfs is loaded, later INSTALLs download through it and need
// the system CA bundle, which the builder stage may not carry.
for (const ext of EXTENSIONS) await conn.run(`INSTALL ${ext}`);
for (const ext of EXTENSIONS) {
  await conn.run(`LOAD ${ext}`);
  const reader = await conn.runAndReadAll(
    `select installed, loaded from duckdb_extensions() where extension_name = '${ext}'`,
  );
  const row = reader.getRowObjects()[0];
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!row || !row.installed || !row.loaded) {
    console.error(`${ext} was not installed/loaded`, row);
    process.exit(1);
  }
}
console.log(`baked ${EXTENSIONS.join(', ')} into`, dir);
