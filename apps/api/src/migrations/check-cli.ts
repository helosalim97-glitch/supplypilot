import { join } from 'node:path';
import { Pool } from 'pg';
import { checkMigrationsOnDatabase, findMigrationProblems, readMigrationSources } from './check';

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');

/**
 * `pnpm migrate:check` — validates the migrations folder; with DATABASE_URL
 * set it also applies everything to that (empty) database and re-runs it.
 * `--static` skips the database part even when DATABASE_URL is set.
 */
async function main(): Promise<void> {
  const problems = findMigrationProblems(await readMigrationSources(MIGRATIONS_DIR));
  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`${problem.file}: ${problem.code}: ${problem.message}`);
    }
    throw new Error(`${problems.length} problem(s) in the migrations folder`);
  }
  console.log('Migrations folder: OK');

  const databaseUrl = process.env.DATABASE_URL;
  if (process.argv.includes('--static') || !databaseUrl) {
    if (!databaseUrl) console.log('DATABASE_URL not set; database check skipped.');
    return;
  }

  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const { applied } = await checkMigrationsOnDatabase(pool, MIGRATIONS_DIR);
    console.log(`Database check: OK (applied ${applied.length} migrations, second run applied none)`);
  } finally {
    await pool.end();
  }
}

main().catch((error: Error) => {
  console.error(`Migration check failed: ${error.message}`);
  process.exitCode = 1;
});
