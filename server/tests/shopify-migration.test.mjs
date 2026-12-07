import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { Pool } from 'pg';

const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && !!process.env.TEST_DATABASE_URL;
test('explicit Node migration entry point installs additive schema then starts real app; ordinary startup is migration-free', { skip: !enabled }, async () => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/mulch_app_test$/);
  const pool = new Pool({ connectionString: url.toString(), max: 1 });
  const root = new URL('../../', import.meta.url);
  let child;
  try {
    for (const file of ['server/migrations/000_auth.sql', 'server/migrations/001_entitlements.sql', 'fee-service/migrations/001_fee_ledger.sql', 'server/migrations/002_app.sql']) {
      await pool.query(await readFile(new URL(file, root), 'utf8'));
    }
    const socket = createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
    const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
    let output = '';
    child = spawn(process.execPath, ['tools/start-with-shopify-migration.mjs'], {
      cwd: root, env: { PATH: process.env.PATH, DATABASE_URL: url.toString(), PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    const deadline = Date.now() + 10000;
    while (!output.includes('listener ready') && child.exitCode === null && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(output.includes('Explicit additive Shopify schema version 3 installed.'), output);
    assert.ok(output.includes('listener ready'), output);
    const installed = await pool.query("SELECT (SELECT count(*) FROM mulch_schema_migrations WHERE version=3) AS version_rows, (SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'mulch_shopify_%') AS table_count");
    assert.equal(Number(installed.rows[0].version_rows), 1);
    // Later additive app-credential migrations can coexist in the shared isolated cluster.
    assert.ok(Number(installed.rows[0].table_count) >= 7);
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    const privateRoute = await fetch(`http://127.0.0.1:${port}/api/stores`);
    assert.equal(privateRoute.status, 401);
    const startup = await readFile(new URL('server/src/start.js', root), 'utf8');
    assert.doesNotMatch(startup, /migrate|APPLY_MULCH_SHOPIFY_SCHEMA/);
    const exit = once(child, 'exit'); child.kill('SIGTERM');
    const [code] = await exit; assert.equal(code, 0);
    child = null;
  } finally {
    if (child && child.exitCode === null) { const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit; }
    await pool.end();
  }
});
