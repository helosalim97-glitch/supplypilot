import { Pool } from 'pg';
import { loadConfig } from '../config';
import { seedDemo } from './seed';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** The demo seed is for local machines and CI only. */
export function refuseUnsafeTarget(databaseUrl: string, env: NodeJS.ProcessEnv, args: string[]): void {
  if (env.NODE_ENV === 'production') {
    throw new Error('refusing to seed demo data with NODE_ENV=production');
  }
  let host: string;
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    throw new Error('DATABASE_URL is not a valid URL');
  }
  if (!LOOPBACK.has(host) && !args.includes('--allow-remote')) {
    throw new Error(
      `refusing to seed demo data into ${host}; pass --allow-remote for a non-local database`,
    );
  }
}

async function main(): Promise<void> {
  const { databaseUrl } = loadConfig();
  refuseUnsafeTarget(databaseUrl, process.env, process.argv.slice(2));
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const result = await seedDemo(pool);
    console.log(
      result.created
        ? `Created the demo organization ${result.organizationId}.`
        : `Demo organization ${result.organizationId} already exists; only the tokens were renewed.`,
    );
    console.log(
      `  ${result.counts.skus} SKUs, ${result.counts.purchaseOrders} purchase orders, ` +
        `${result.counts.inventoryEvents} inventory events`,
    );
    console.log('Demo tokens (valid 30 days; earlier demo tokens are revoked):');
    for (const t of result.tokens) {
      console.log(`  ${t.role.padEnd(8)} ${t.email.padEnd(28)} ${t.token}`);
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error: Error) => {
    console.error(`Demo seed failed: ${error.message}`);
    process.exitCode = 1;
  });
}
