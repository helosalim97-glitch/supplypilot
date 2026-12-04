import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { parseMigrationFile, readMigrationFiles, runMigrations, type MigrationFile } from './runner';

/**
 * Checks for the migrations folder that CI runs before any database exists,
 * plus a database check that applies every migration to an empty database.
 */

export type MigrationProblemCode =
  | 'invalid_name'
  | 'duplicate_version'
  | 'version_gap'
  | 'empty_migration'
  | 'transaction_control';

export interface MigrationProblem {
  file: string;
  code: MigrationProblemCode;
  message: string;
}

export interface MigrationSource {
  fileName: string;
  sql: string;
}

/**
 * The runner wraps every migration in its own transaction, so a top-level
 * BEGIN/COMMIT/ROLLBACK would end that transaction early and leave a
 * half-applied migration recorded as done. PL/pgSQL blocks use `BEGIN`
 * without a semicolon and `END;`, so only statement-shaped lines match.
 */
const TRANSACTION_CONTROL = /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|END\s+TRANSACTION)\s*;/im;

/** Strips `--` line comments and `/* *\/` block comments; enough to tell an empty file apart. */
function withoutComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
}

/** Every problem in the folder, sorted by file name then code. An empty list means the folder is valid. */
export function findMigrationProblems(sources: MigrationSource[]): MigrationProblem[] {
  const problems: MigrationProblem[] = [];
  const parsed: MigrationFile[] = [];
  const fileByVersion = new Map<number, string>();

  for (const { fileName, sql } of sources) {
    let file: MigrationFile;
    try {
      file = parseMigrationFile(fileName, sql);
    } catch {
      problems.push({
        file: fileName,
        code: 'invalid_name',
        message: 'expected NNNN_snake_case_name.sql',
      });
      continue;
    }
    const first = fileByVersion.get(file.version);
    if (first !== undefined) {
      problems.push({
        file: fileName,
        code: 'duplicate_version',
        message: `version ${file.version} is also used by ${first}`,
      });
      continue;
    }
    fileByVersion.set(file.version, fileName);
    parsed.push(file);

    const body = withoutComments(sql);
    if (body.trim() === '') {
      problems.push({ file: fileName, code: 'empty_migration', message: 'the file has no SQL statements' });
    } else if (TRANSACTION_CONTROL.test(body)) {
      problems.push({
        file: fileName,
        code: 'transaction_control',
        message: 'remove BEGIN/COMMIT/ROLLBACK; the runner already wraps each migration in a transaction',
      });
    }
  }

  const versions = parsed.map((file) => file.version).sort((a, b) => a - b);
  let expected = 1;
  for (const version of versions) {
    if (version !== expected) {
      problems.push({
        file: fileByVersion.get(version)!,
        code: 'version_gap',
        message:
          expected === version - 1
            ? `version ${expected} is missing before it`
            : `versions ${expected}–${version - 1} are missing before it`,
      });
    }
    expected = version + 1;
  }

  return problems.sort((a, b) =>
    a.file === b.file ? a.code.localeCompare(b.code) : a.file < b.file ? -1 : 1,
  );
}

/** Reads every file in the folder (not only `.sql`), so a stray or misnamed file is reported. */
export async function readMigrationSources(dir: string): Promise<MigrationSource[]> {
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  return Promise.all(
    names.map(async (fileName) => ({ fileName, sql: await readFile(join(dir, fileName), 'utf8') })),
  );
}

export interface DatabaseCheckResult {
  applied: number[];
}

export class MigrationCheckError extends Error {}

/**
 * Applies every migration to a database that has never been migrated, runs the
 * runner a second time (it must find nothing to do), and compares the
 * recorded versions and checksums with the folder.
 */
export async function checkMigrationsOnDatabase(pool: Pool, dir: string): Promise<DatabaseCheckResult> {
  const { rows: existing } = await pool.query<{ found: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'schema_migrations'
     ) AS found`,
  );
  if (existing[0].found) {
    throw new MigrationCheckError(
      'schema_migrations already exists; run the check against an empty database',
    );
  }

  const files = await readMigrationFiles(dir);
  const applied = await runMigrations(pool, dir);
  const expected = files.map((file) => file.version).sort((a, b) => a - b);
  if (applied.join(',') !== expected.join(',')) {
    throw new MigrationCheckError(
      `applied ${applied.join(', ') || 'nothing'}, expected ${expected.join(', ')}`,
    );
  }

  const again = await runMigrations(pool, dir);
  if (again.length > 0) {
    throw new MigrationCheckError(`a second run applied ${again.join(', ')}; it should apply nothing`);
  }

  const { rows: recorded } = await pool.query<{ version: number; name: string; checksum: string }>(
    'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
  );
  const byVersion = new Map(files.map((file) => [file.version, file]));
  for (const row of recorded) {
    const file = byVersion.get(row.version);
    if (!file || file.name !== row.name || file.checksum !== row.checksum) {
      throw new MigrationCheckError(`schema_migrations row ${row.version}_${row.name} does not match the folder`);
    }
  }
  if (recorded.length !== files.length) {
    throw new MigrationCheckError(`schema_migrations has ${recorded.length} rows for ${files.length} files`);
  }

  return { applied };
}
