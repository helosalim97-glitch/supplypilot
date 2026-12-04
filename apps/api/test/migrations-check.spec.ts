import { join } from 'node:path';
import { findMigrationProblems, readMigrationSources } from '../src/migrations/check';

const src = (fileName: string, sql = 'CREATE TABLE t (id int);') => ({ fileName, sql });

describe('migration folder check', () => {
  it('accepts the committed migrations folder', async () => {
    const sources = await readMigrationSources(join(__dirname, '..', 'migrations'));
    expect(sources.length).toBeGreaterThan(0);
    expect(findMigrationProblems(sources)).toEqual([]);
  });

  it('accepts a contiguous set starting at 1', () => {
    expect(findMigrationProblems([src('0002_b.sql'), src('0001_a.sql'), src('0003_c.sql')])).toEqual([]);
  });

  it('reports badly named and stray files', () => {
    const problems = findMigrationProblems([src('0001_a.sql'), src('README.md'), src('0002-Add.sql')]);
    expect(problems.map((p) => [p.file, p.code])).toEqual([
      ['0002-Add.sql', 'invalid_name'],
      ['README.md', 'invalid_name'],
    ]);
  });

  it('reports a version used twice', () => {
    const problems = findMigrationProblems([src('0001_a.sql'), src('0001_b.sql')]);
    expect(problems).toEqual([
      { file: '0001_b.sql', code: 'duplicate_version', message: 'version 1 is also used by 0001_a.sql' },
    ]);
  });

  it('reports gaps, including a set that does not start at 1', () => {
    const problems = findMigrationProblems([src('0002_b.sql'), src('0003_c.sql'), src('0006_f.sql')]);
    expect(problems.map((p) => [p.file, p.code, p.message])).toEqual([
      ['0002_b.sql', 'version_gap', 'version 1 is missing before it'],
      ['0006_f.sql', 'version_gap', 'versions 4–5 are missing before it'],
    ]);
  });

  it('reports files with only comments or whitespace', () => {
    const problems = findMigrationProblems([
      src('0001_a.sql', '-- nothing yet\n/* later */\n  \n'),
    ]);
    expect(problems.map((p) => p.code)).toEqual(['empty_migration']);
  });

  it.each([
    'BEGIN;\nCREATE TABLE t (id int);\nCOMMIT;',
    'CREATE TABLE t (id int);\ncommit ;',
    'START TRANSACTION;\nSELECT 1;',
    'SELECT 1;\n  ROLLBACK;',
  ])('reports top-level transaction control: %j', (sql) => {
    expect(findMigrationProblems([src('0001_a.sql', sql)]).map((p) => p.code)).toEqual([
      'transaction_control',
    ]);
  });

  it('allows PL/pgSQL blocks and transaction words in comments', () => {
    const sql = `
      -- COMMIT; is done by the runner
      CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RETURN NEW;
      END;
      $$;
      /* ROLLBACK; would be wrong here */`;
    expect(findMigrationProblems([src('0001_a.sql', sql)])).toEqual([]);
  });
});
