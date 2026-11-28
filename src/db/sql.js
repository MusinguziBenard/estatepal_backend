// src/db/sql.js
// Optional raw-Postgres client. The API itself talks to Supabase over REST and does NOT
// need DATABASE_URL; this is only loaded lazily by diagnostics / one-off scripts.
// Keep the pool tiny: serverless instances multiply, and so would connections.
const postgres = require('postgres');

if (!process.env.DATABASE_URL) {
  console.warn('[db/sql] DATABASE_URL is not set — SQL queries will fail.');
}

const sql = postgres(process.env.DATABASE_URL, {
  prepare: false, // required for Supabase's transaction pooler (port 6543)
  max: 2,
  idle_timeout: 20,
  connect_timeout: 10,
  onnotice: () => {},
});

module.exports = { sql };
