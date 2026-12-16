/**
 * Apply SQL migrations against Postgres (DATABASE_URL required).
 *
 *   npm run migrate              → sql/schema.sql (full, idempotent)
 *   npm run migrate -- v5        → sql/migration_v5_engagement.sql
 *   npm run migrate -- v6        → sql/migration_v6_marketplace.sql
 *   npm run migrate -- v7        → sql/migration_v7_popups.sql
 *   npm run migrate -- path/to.sql
 *
 * Without DATABASE_URL, prints instructions for Supabase SQL Editor.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const arg = process.argv[2];

function resolveSqlFile() {
  if (!arg) return path.join(root, 'sql', 'schema.sql');
  if (arg === 'v5' || arg === 'migration_v5') {
    return path.join(root, 'sql', 'migration_v5_engagement.sql');
  }
  if (arg === 'v6' || arg === 'migration_v6') {
    return path.join(root, 'sql', 'migration_v6_marketplace.sql');
  }
  if (arg === 'v7' || arg === 'migration_v7' || arg === 'popups') {
    return path.join(root, 'sql', 'migration_v7_popups.sql');
  }
  if (path.isAbsolute(arg)) return arg;
  return path.join(root, arg);
}

function loadSql(file) {
  let sql = fs.readFileSync(file, 'utf8');
  // Guard against accidental literal \n sequences that break Postgres
  sql = sql.replace(/\\n/g, '\n');
  return sql;
}

async function main() {
  const file = resolveSqlFile();
  if (!fs.existsSync(file)) {
    console.error('SQL file not found:', file);
    process.exit(1);
  }

  const sql = loadSql(file);
  const dbUrl = process.env.DATABASE_URL;

  if (!dbUrl) {
    console.log(`
═══════════════════════════════════════════════════════════
  EstatePal — apply SQL in Supabase
═══════════════════════════════════════════════════════════

1. Open https://supabase.com/dashboard → your project → SQL Editor
2. Paste the contents of:
   ${path.relative(root, file)}
3. Click Run

Or set DATABASE_URL=postgresql://... in .env and re-run:
  npm run migrate
  npm run migrate -- v5
  npm run migrate -- v6
  npm run migrate -- v7
`);
    return;
  }

  console.log('Applying:', path.relative(root, file));
  const { Client } = require('pg');
  const client = new Client({
    connectionString: dbUrl,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query(sql);
    console.log('OK — schema/migration applied successfully.');
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error('\nMigration failed:', e.message);
  if (e.position) console.error('Error position:', e.position);
  console.error('\nTip: Prefer Supabase SQL Editor with sql/migration_v5_engagement.sql');
  console.error('     or fix schema.sql and retry: npm run migrate -- v5');
  process.exit(1);
});
