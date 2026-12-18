import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const entry = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const dotToken = randomBytes(32).toString('base64url');
const builderToken = randomBytes(32).toString('base64url');
const neutralRepo = 'example-org/example-repo';
const sha = char => char.repeat(40);

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'builder-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data');
  const env = {
    SystemRoot: process.env.SystemRoot,
    BUILDER_INBOX_DOT_TOKEN: dotToken, BUILDER_INBOX_BUILDER_TOKEN: builderToken,
    BUILDER_INBOX_REPO: neutralRepo, BUILDER_INBOX_PORT: '0',
    BUILDER_INBOX_DATA_DIR: data,
  };
  return { env, root, data };
}

function waitFor(child, event) {
  return new Promise((resolve, reject) => { child.once(event, resolve); child.once('error', reject); });
}

test('actual CLI starts locally, accepts typed SDK operations, neither logs body nor tokens, and stores privately', { skip: process.platform === 'win32' }, async t => {
  const { env, data } = fixture(t);
  const child = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let errs = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', str => { out += str; });
  child.stderr.on('data', str => { errs += str; });
  const done = waitFor(child, 'exit');
  const client = new Client({ name: 'private-fixture-builder', version: '1.0.0' });
  try {
    const url = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('CLI startup timed out')), 3000);
      child.on('exit', code => { clearTimeout(deadline); reject(new Error('CLI exited before listening: ' + code)); });
      child.stdout.on('data', () => {
        const match = /http:\/\/127\.0\.0\.1:[0-9]+\/mcp/.exec(out);
        if (match) { clearTimeout(deadline); resolve(match[0]); }
      });
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + builderToken } },
    }));
    const sent = await client.callTool({ name: 'submit_handoff', arguments: {
      pr: 11, headSha: sha('a'), baseSha: sha('b'), testedTreeSha: sha('c'),
      ciUrl: 'https://github.com/' + neutralRepo + '/actions/runs/11', checks: [{ name: 'unit', status: 'passed' }],
      knownRisk: 'PRIVATE_SYNTHETIC_TEST_BODY',
    } });
    assert.equal(sent.structuredContent.created, true);
  } finally {
    await client.close();
    if (child.exitCode === null) child.kill('SIGTERM');
    await done;
  }
  const file = statSync(join(data, 'inbox.sqlite'));
  assert.ok(file.isFile());
  if (process.platform !== 'win32') {
    assert.equal(statSync(data).mode & 0o777, 0o700);
    assert.equal(file.mode & 0o777, 0o600);
  }
  for (const fragment of [dotToken, builderToken, 'PRIVATE_SYNTHETIC_TEST_BODY']) {
    assert.equal((out + errs).includes(fragment), false);
  }
});

test('startup is redacted on invalid settings, shared permissions and symlinked data', t => {
  const { env, root, data } = fixture(t);
  const run = overrides => spawnSync(process.execPath, [entry], { env: { ...env, ...overrides }, encoding: 'utf8' });
  const invalid = run({ BUILDER_INBOX_PORT: '8765/SENSITIVE_TEST_STRING' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid Builder Inbox configuration/);
  assert.doesNotMatch(invalid.stderr, /SENSITIVE_TEST_STRING/);
  const weak = run({ BUILDER_INBOX_DOT_TOKEN: builderToken });
  assert.equal(weak.status, 1);
  assert.doesNotMatch(weak.stderr, new RegExp(builderToken));
  assert.equal(existsSync(data), false);
  for (const ending of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
    assert.equal(run({ BUILDER_INBOX_REPO: neutralRepo + ending }).status, 1);
    assert.equal(existsSync(data), false);
  }
  if (process.platform === 'win32') return;
  mkdirSync(data, { mode: 0o755 });
  chmodSync(data, 0o755);
  assert.equal(run({}).status, 1);
  chmodSync(data, 0o700);
  symlinkSync(root, join(data, 'inbox.sqlite'));
  assert.equal(run({}).status, 1);
  symlinkSync(data, join(root, 'link'));
  assert.equal(run({ BUILDER_INBOX_DATA_DIR: join(root, 'link') }).status, 1);
});

test('CLI rejects a symlinked or writable intermediate directory before creating state', { skip: process.platform === 'win32' }, t => {
  const { env, root } = fixture(t);
  const owned = join(root, 'owned');
  const linked = join(root, 'linked');
  mkdirSync(owned, { mode: 0o700 });
  symlinkSync(owned, linked);
  const run = path => spawnSync(process.execPath, [entry], {
    env: { ...env, BUILDER_INBOX_DATA_DIR: path }, encoding: 'utf8', timeout: 2500,
  });
  assert.equal(run(join(linked, 'inside')).status, 1);
  assert.equal(existsSync(join(owned, 'inside')), false);
  chmodSync(owned, 0o773);
  assert.equal(run(join(owned, 'inside')).status, 1);
  assert.equal(existsSync(join(owned, 'inside')), false);
});
