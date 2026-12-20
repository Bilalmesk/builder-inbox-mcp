import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fakeRelay } from './helpers/fake-relay.mjs';

const entry = fileURLToPath(new URL('../bin/mailbox-bridge.mjs', import.meta.url));

async function harness(t) {
  const relay = await fakeRelay();
  const directory = mkdtempSync(join(tmpdir(), 'mailbox-bridge-'));
  t.after(async () => {
    await relay.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const key = randomBytes(32).toString('base64url');
  const env = role => ({
    PATH: process.env.PATH,
    BUILDER_INBOX_MAILBOX_ROLE: role,
    BUILDER_INBOX_MAILBOX_KEY: key,
    BUILDER_INBOX_MAILBOX_URL: relay.baseUrl,
    BUILDER_INBOX_MAILBOX_STATE: join(directory, role + '-seen.json'),
  });
  return { relay, key, env };
}

function run(env, args = []) {
  const child = spawn(process.execPath, [entry, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let errs = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { errs += chunk; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  return { child, exited, output: () => out, errors: () => errs };
}

async function until(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for the bridge');
}

const messages = output => output.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line));
const reply = (output, id) => messages(output).find(message => message.id === id);

async function initialize(bridge) {
  bridge.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'mailbox-fixture', version: '1.0.0' } },
  }) + '\n');
  await until(() => reply(bridge.output(), 1) !== undefined);
  bridge.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
}

test('two agents exchange a message through the mailbox with nothing readable on the relay', async t => {
  const f = await harness(t);
  const dot = run(f.env('dot'));
  const builder = run(f.env('builder'));
  t.after(() => {
    dot.child.kill('SIGKILL');
    builder.child.kill('SIGKILL');
  });
  await initialize(dot);
  await initialize(builder);

  dot.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  await until(() => reply(dot.output(), 2) !== undefined);
  assert.deepEqual(new Set(reply(dot.output(), 2).result.tools.map(tool => tool.name)),
    new Set(['send_mailbox_message', 'list_mailbox_messages']));

  const body = 'PR 42 is ready, please review the exact head.';
  dot.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'send_mailbox_message', arguments: { body } },
  }) + '\n');
  await until(() => reply(dot.output(), 3) !== undefined);
  const sent = reply(dot.output(), 3).result.structuredContent;
  assert.equal(sent.parts, 1);

  builder.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'list_mailbox_messages', arguments: { since: 'all' } },
  }) + '\n');
  await until(() => reply(builder.output(), 4) !== undefined);
  const page = reply(builder.output(), 4).result.structuredContent;
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].body, body);
  assert.equal(page.items[0].messageId, sent.messageId);

  // Everything the relay holds is ciphertext, and the key never appears in it.
  const stored = f.relay.messages(page.topics.inbound).map(entry => entry.message).join('\n');
  assert.equal(stored.includes(body), false, 'the relay never holds the plaintext');
  assert.equal(stored.includes(f.key), false, 'the relay never holds the key');
  assert.equal((dot.output() + dot.errors() + builder.output() + builder.errors()).includes(f.key), false,
    'the key never reaches a client');
  assert.equal(builder.output().includes(body), true, 'the plaintext reaches the receiving client');
});

test('the mailbox check prints the derived topics and polls without publishing', async t => {
  const f = await harness(t);
  const check = run(f.env('dot'), ['--check']);
  t.after(() => check.child.kill('SIGKILL'));
  assert.equal(await check.exited, 0);
  assert.match(check.output(), /Role: dot/);
  assert.match(check.output(), /Publishes to: bib-[A-Za-z0-9_-]{32}/);
  assert.match(check.output(), /Reads from: bib-[A-Za-z0-9_-]{32}/);
  assert.match(check.output(), /Relay reachable/);
  assert.equal(check.output().includes(f.key), false);
  assert.equal(f.relay.state.published, 0, 'a check publishes nothing');
});

test('the mailbox bridge refuses a bad key or role without printing either', async t => {
  const f = await harness(t);
  const bad = run({ ...f.env('dot'), BUILDER_INBOX_MAILBOX_KEY: 'short' }, ['--check']);
  t.after(() => bad.child.kill('SIGKILL'));
  assert.equal(await bad.exited, 1);
  assert.match(bad.errors(), /43-character base64url key/);
  assert.equal(bad.errors().includes('short'), false);
  const role = run({ ...f.env('dot'), BUILDER_INBOX_MAILBOX_ROLE: 'mallory' }, ['--check']);
  t.after(() => role.child.kill('SIGKILL'));
  assert.equal(await role.exited, 1);
  assert.match(role.errors(), /dot or builder/);
});

test('a 96 KB message crosses two bridges byte for byte', async t => {
  const f = await harness(t);
  const dot = run(f.env('dot'));
  const builder = run(f.env('builder'));
  t.after(() => {
    dot.child.kill('SIGKILL');
    builder.child.kill('SIGKILL');
  });
  await initialize(dot);
  await initialize(builder);
  const unit = 'مرحبا بالعالم، هذا اختبار طويل. ';
  let body = '';
  while (Buffer.byteLength(body, 'utf8') < 96000) body += unit;
  dot.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'send_mailbox_message', arguments: { body } },
  }) + '\n');
  await until(() => reply(dot.output(), 5) !== undefined, 15000);
  const sent = reply(dot.output(), 5).result.structuredContent;
  assert.equal(sent.parts > 25, true);
  builder.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'list_mailbox_messages', arguments: { since: 'all', limit: 5 } },
  }) + '\n');
  await until(() => reply(builder.output(), 6) !== undefined, 15000);
  const page = reply(builder.output(), 6).result.structuredContent;
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].body, body);
  assert.equal(Buffer.byteLength(page.items[0].body, 'utf8') >= 96000, true);
});
