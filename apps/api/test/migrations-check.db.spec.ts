/**
 * Runs the database part of `migrate:check` against real PostgreSQL in a
 * throwaway schema. Skipped unless TEST_DATABASE_URL is set.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { checkMigrationsOnDatabase, MigrationCheckError } from '../src/migrations/check';
import { readMigrationFiles } from '../src/migrations/runner';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;

jest.setTimeout(60_000);

const MIGRATIONS_DIR = join(__dirname, '..', 'migrations');

describeDb('migration check on PostgreSQL', () => {
  const prefix = `migcheck_${process.pid}_${Date.now()}`;
  const schemas: string[] = [];
  let admin: Pool;

  async function poolFor(name: string): Promise<Pool> {
    const schema = `${prefix}_${name}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    schemas.push(schema);
    return new Pool({ connectionString: databaseUrl, max: 1, options: `-c search_path=${schema},public` });
  }

  beforeAll(() => {
    admin = new Pool({ connectionString: databaseUrl, max: 1 });
  });

  afterAll(async () => {
    if (!admin) return;
    for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  it('applies every committed migration to an empty schema and finds nothing left on a second run', async () => {
    const pool = await poolFor('fresh');
    try {
      const { applied } = await checkMigrationsOnDatabase(pool, MIGRATIONS_DIR);
      const files = await readMigrationFiles(MIGRATIONS_DIR);
      expect(applied).toEqual(files.map((file) => file.version));
    } finally {
      await pool.end();
    }
  });

  it('refuses a schema that was already migrated', async () => {
    const pool = await poolFor('again');
    try {
      await checkMigrationsOnDatabase(pool, MIGRATIONS_DIR);
      await expect(checkMigrationsOnDatabase(pool, MIGRATIONS_DIR)).rejects.toThrow(MigrationCheckError);
    } finally {
      await pool.end();
    }
  });

  it('fails when a migration does not apply and records nothing for it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'migcheck-'));
    const pool = await poolFor('broken');
    try {
      await writeFile(join(dir, '0001_ok.sql'), 'CREATE TABLE ok_table (id int);\n');
      await writeFile(join(dir, '0002_broken.sql'), 'CREATE TABLE broken (id int);\nSELECT missing_column FROM ok_table;\n');
      await expect(checkMigrationsOnDatabase(pool, dir)).rejects.toThrow(/missing_column/);
      const { rows } = await pool.query<{ version: number }>('SELECT version FROM schema_migrations');
      expect(rows.map((row) => row.version)).toEqual([1]);
      const { rows: tables } = await pool.query(
        `SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'broken'`,
      );
      expect(tables).toEqual([]);
    } finally {
      await pool.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
