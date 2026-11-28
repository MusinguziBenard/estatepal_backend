/**
 * Local connectivity check:  npm run check   (add --upload to test a real Cloudinary upload)
 * Same checks as GET /health/deep on Vercel.
 */
require('dotenv').config();

(async () => {
  const { runChecks } = require('../src/services/diagnostics');
  const result = await runChecks({ cloudinaryUpload: process.argv.includes('--upload') });
  console.log('\n─── EstatePal checks ─────────────────────');
  for (const [name, c] of Object.entries(result.checks)) {
    const detail = c.error || c.provider || (c.configured === false ? 'not configured' : 'ok');
    console.log(`  ${c.ok ? '✅' : '❌'} ${name.padEnd(12)} ${detail}`);
  }
  console.log('──────────────────────────────────────────\n');
  process.exit(result.ok ? 0 : 1);
})();
