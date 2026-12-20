import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openServer } from '../src/server.mjs';

const entry = fileURLToPath(new URL('../bin/remote-bridge.mjs', import.meta.url));
const repo = 'example-org/example-repo';
const token = () => randomBytes(32).toString('base64url');

async function harness(t) {
  const dotToken = token();
  const builderToken = token();
  const server = await openServer({
    dotToken, builderToken, repo, dbPath: ':memory:', port: 0,
    remote: { host: '127.0.0.1', port: 0 },
  });
  t.after(() => server.close());
  const env = (key = dotToken, role = 'dot') => ({
    PATH: process.env.PATH,
    BUILDER_INBOX_REMOTE_HOST: '127.0.0.1',
    BUILDER_INBOX_REMOTE_PORT: String(server.remotePort),
    BUILDER_INBOX_REMOTE_ROLE: role,
    BUILDER_INBOX_REMOTE_KEY: key,
  });
  return { server, dotToken, builderToken, env };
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

test('the bridge gives a local MCP client the remote inbox over stdio', async t => {
  const f = await harness(t);
  const bridge = run(f.env());
  t.after(() => bridge.child.kill('SIGKILL'));
  bridge.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bridge-fixture', version: '1.0.0' } },
  }) + '\n');
  await until(() => reply(bridge.output(), 1) !== undefined);
  assert.equal(reply(bridge.output(), 1).result.serverInfo.name, 'builder-inbox');
  bridge.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  bridge.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  await until(() => reply(bridge.output(), 2) !== undefined);
  const tools = new Set(reply(bridge.output(), 2).result.tools.map(tool => tool.name));
  assert.deepEqual(tools, new Set(['list_handoffs', 'acknowledge_handoff', 'record_review', 'claim_handoff', 'release_claim']));
  bridge.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_handoffs', arguments: {} },
  }) + '\n');
  await until(() => reply(bridge.output(), 3) !== undefined);
  assert.deepEqual(reply(bridge.output(), 3).result.structuredContent.handoffs, []);
  bridge.child.stdin.end();
  assert.equal(await bridge.exited, 0);
  for (const fragment of [f.dotToken, Buffer.from(f.dotToken, 'base64url').toString('latin1')]) {
    assert.equal((bridge.output() + bridge.errors()).includes(fragment), false);
  }
});

test('the bridge check reports the role and its tools', async t => {
  const f = await harness(t);
  const bridge = run(f.env(f.builderToken, 'builder'), ['--check']);
  t.after(() => bridge.child.kill('SIGKILL'));
  assert.equal(await bridge.exited, 0);
  assert.match(bridge.output(), /Connected to bib:\/\/127\.0\.0\.1:\d+ as builder\./);
  assert.match(bridge.output(), /Tools: submit_handoff/);
  assert.equal(bridge.errors(), '');
  assert.equal(bridge.output().includes(f.builderToken), false);
});

test('the bridge refuses a key the inbox does not accept for that role', async t => {
  const f = await harness(t);
  const wrong = token();
  const bridge = run(f.env(wrong), ['--check']);
  t.after(() => bridge.child.kill('SIGKILL'));
  assert.equal(await bridge.exited, 1);
  assert.match(bridge.errors(), /did not accept this connection/);
  assert.equal(bridge.errors().includes(wrong), false);
});

test('the bridge exits when its connection closes so the client can restart it', async t => {
  const f = await harness(t);
  const bridge = run(f.env());
  t.after(() => bridge.child.kill('SIGKILL'));
  bridge.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bridge-fixture', version: '1.0.0' } },
  }) + '\n');
  await until(() => reply(bridge.output(), 1) !== undefined);
  await f.server.close();
  assert.equal(await bridge.exited, 1);
  assert.match(bridge.errors(), /connection closed/);
});

test('an oversized request gets an error and the bridge keeps serving', async t => {
  const f = await harness(t);
  const bridge = run(f.env());
  t.after(() => bridge.child.kill('SIGKILL'));
  bridge.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bridge-fixture', version: '1.0.0' } },
  }) + '\n');
  await until(() => reply(bridge.output(), 1) !== undefined);
  bridge.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/list', params: { pad: 'x'.repeat(70000) },
  }) + '\n');
  await until(() => reply(bridge.output(), 2) !== undefined);
  assert.equal(reply(bridge.output(), 2).error.code, -32600);
  bridge.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\n');
  await until(() => reply(bridge.output(), 3) !== undefined);
  assert.equal(Array.isArray(reply(bridge.output(), 3).result.tools), true);
  assert.equal(bridge.child.exitCode, null, 'the bridge is still running');
});
