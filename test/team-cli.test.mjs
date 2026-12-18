import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const token = () => randomBytes(32).toString('base64url');
const cli = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const plannerKey = 'BUILDER_INBOX_TEAM_TOKEN_PLANNER';
const workerKey = 'BUILDER_INBOX_TEAM_TOKEN_WORKER';
const roster = [
  { id: 'planner', tokenEnv: plannerKey, capabilities: ['messages:send', 'messages:read'] },
  { id: 'worker', tokenEnv: workerKey, capabilities: ['messages:read'] },
];

function environment(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'team-cli-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return {
    SystemRoot: process.env.SystemRoot,
    BUILDER_INBOX_REPO: 'example-org/example-repo',
    BUILDER_INBOX_DATA_DIR: join(root, 'db-dir'),
    BUILDER_INBOX_PORT: '0',
    BUILDER_INBOX_DOT_TOKEN: token(),
    BUILDER_INBOX_BUILDER_TOKEN: token(),
    [plannerKey]: token(),
    [workerKey]: token(),
    BUILDER_INBOX_TEAM_ROSTER: JSON.stringify(roster),
  };
}

test('CLI reads roster env by reference, accepts native MCP calls, and does not log private text or tokens',
  { skip: process.platform === 'win32' }, async t => {
    const env = environment(t);
    const child = spawn(process.execPath, [cli], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    let out = '';
    let errs = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { errs += chunk; });
    const clients = [];
    const privateText = 'LOCAL_SYNTHETIC_PRIVATE_MESSAGE';
    try {
      const endpoint = await new Promise((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error('CLI did not listen')), 3000);
        child.once('exit', status => { clearTimeout(deadline); reject(new Error('Unexpected CLI exit ' + status)); });
        child.stdout.on('data', () => {
          const found = /http:\/\/127\.0\.0\.1:[0-9]+\/mcp/.exec(out);
          if (found) { clearTimeout(deadline); resolve(found[0]); }
        });
      });
      for (const name of [plannerKey, workerKey]) {
        const client = new Client({ name: 'synthetic-team-client', version: '1.0.0' });
        clients.push(client);
        await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
          requestInit: { headers: { Authorization: 'Bearer ' + env[name] } },
        }));
      }
      const sent = await clients[0].callTool({ name: 'send_team_message', arguments: {
        requestId: randomUUID(), recipient: 'worker', body: privateText,
      } });
      assert.equal(sent.structuredContent.created, true);
      const received = await clients[1].callTool({ name: 'list_team_messages', arguments: {} });
      assert.equal(received.structuredContent.items[0].body, privateText);
      assert.equal(received.structuredContent.items[0].sender, 'planner');
    } finally {
      await Promise.all(clients.map(client => client.close()));
      if (child.exitCode === null) child.kill('SIGTERM');
      assert.equal(await exit, 0);
    }
    for (const fragment of [privateText, env[workerKey], env[plannerKey], env.BUILDER_INBOX_DOT_TOKEN]) {
      assert.equal((out + errs).includes(fragment), false);
    }
  });

test('malformed, unauthorized env references and missing or overlapping tokens fail closed before SQLite', t => {
  const env = environment(t);
  const bad = [
    { BUILDER_INBOX_TEAM_ROSTER: 'not JSON PRIVATE_ROSTER_DATA' },
    { [workerKey]: undefined },
    { [workerKey]: env[plannerKey] },
    { [workerKey]: env.BUILDER_INBOX_DOT_TOKEN },
    { BUILDER_INBOX_TEAM_ROSTER: JSON.stringify([roster[0], { ...roster[1], tokenEnv: plannerKey }]) },
    { BUILDER_INBOX_TEAM_ROSTER: JSON.stringify([{ ...roster[0], tokenEnv: 'GITHUB_TOKEN' }]) },
  ];
  for (const overrides of bad) {
    const child = spawnSync(process.execPath, [cli], {
      env: { ...env, ...overrides }, encoding: 'utf8', timeout: 3500,
    });
    assert.equal(child.status, 1, 'must fail instead of listening');
    assert.match(child.stderr, /Invalid Builder Inbox configuration/);
    assert.doesNotMatch(child.stderr, /PRIVATE_ROSTER_DATA/);
    assert.equal(child.stderr.includes(env[plannerKey]), false);
    assert.equal(existsSync(env.BUILDER_INBOX_DATA_DIR), false);
  }
});
