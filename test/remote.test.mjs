import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, generateKeyPairSync, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { connect as netConnect, createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { connectSealed, openSealedListener } from '../src/sealed.mjs';
import { openServer } from '../src/server.mjs';
import { tap } from './helpers/tap.mjs';

const main = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const bridge = fileURLToPath(new URL('../bin/remote-bridge.mjs', import.meta.url));
const repo = 'example-org/example-repo';
const token = () => randomBytes(32).toString('base64url');
const key = { pr: 42, headSha: 'a'.repeat(40) };
const report = {
  ...key, baseSha: 'b'.repeat(40), testedTreeSha: 'c'.repeat(40),
  ciUrl: 'https://github.com/example-org/example-repo/actions/runs/123456',
  checks: [{ name: 'unit', status: 'passed' }], knownRisk: 'synthetic sealed fixture',
};
const helloBytes = role => 6 + Buffer.byteLength(role, 'latin1') + 64;

async function harness(t, { remote = {}, teamMembers } = {}) {
  const dotToken = token();
  const builderToken = token();
  const server = await openServer({
    dotToken, builderToken, repo, dbPath: ':memory:', port: 0, teamMembers,
    remote: { host: '127.0.0.1', port: 0, handshakeTimeoutMs: 400, ...remote },
  });
  const opened = [];
  t.after(async () => {
    for (const connection of opened) connection.close();
    await server.close();
  });
  async function open(role, secret = dotToken) {
    const connection = await connectSealed({
      host: '127.0.0.1', port: server.remotePort, role, key: secret, handshakeTimeoutMs: 2000,
    });
    opened.push(connection);
    return connection;
  }
  return { server, dotToken, builderToken, open, port: server.remotePort };
}

function session(connection) {
  let next = 0;
  const pending = new Map();
  connection.onmessage = message => {
    const entry = pending.get(message.id);
    if (entry) {
      pending.delete(message.id);
      entry.resolve(message);
    }
  };
  connection.onclose = () => {
    for (const entry of pending.values()) entry.reject(new Error('sealed connection closed'));
    pending.clear();
  };
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('rpc timeout'));
    }, 5000);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    try {
      connection.send({ jsonrpc: '2.0', id, method, params });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
  const notify = method => connection.send({ jsonrpc: '2.0', method });
  connection.listen();
  const tool = async (name, args) => {
    const reply = await call('tools/call', { name, arguments: args });
    assert.equal(reply.error, undefined);
    return reply.result;
  };
  return { call, notify, tool };
}

async function start(connection) {
  const client = session(connection);
  const initialized = await client.call('initialize', {
    protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'sealed-fixture', version: '1.0.0' },
  });
  assert.equal(initialized.error, undefined);
  client.notify('notifications/initialized');
  return client;
}

const names = reply => new Set(reply.result.tools.map(tool => tool.name));

// The client half of the first flight, so a test can present a key the server
// does not hold for that role.
function hello(role, secret) {
  const psk = typeof secret === 'string' ? Buffer.from(secret, 'base64url') : secret;
  const { publicKey } = generateKeyPairSync('x25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const roleBytes = Buffer.from(role, 'latin1');
  const base = Buffer.from(hkdfSync('sha256', psk, Buffer.alloc(0),
    Buffer.from('builder-inbox sealed hello v1'), 32));
  const mac = createHmac('sha256', base).update(Buffer.concat([
    Buffer.from('builder-inbox sealed client v1'), Buffer.from([roleBytes.length]), roleBytes, raw,
  ])).digest();
  return Buffer.concat([Buffer.from('BIBX', 'latin1'), Buffer.from([1]), Buffer.from([roleBytes.length]),
    roleBytes, raw, mac]);
}

function probe(port, bytes, waitMs = 1500) {
  return new Promise(resolve => {
    const socket = netConnect({ host: '127.0.0.1', port });
    const chunks = [];
    let settled = false;
    const finish = closed => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ bytes: Buffer.concat(chunks), closed });
    };
    socket.on('connect', () => { if (bytes) socket.write(bytes); });
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('close', () => finish(true));
    socket.on('error', () => finish(true));
    setTimeout(() => finish(false), waitMs);
  });
}

function post(url, { headers = {}, body = '{}' } = {}) {
  const endpoint = new URL(url);
  return new Promise((resolve, reject) => {
    const raw = request({
      hostname: endpoint.hostname, port: endpoint.port, method: 'POST', path: endpoint.pathname,
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        Accept: 'application/json, text/event-stream', ...headers,
      },
    }, res => {
      let response = '';
      res.on('data', chunk => { response += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, response }));
      res.on('error', reject);
    });
    raw.on('error', reject);
    raw.end(body);
  });
}

test('the sealed listener carries the builder and reviewer flow for its own roles', async t => {
  const f = await harness(t);
  assert.match(f.server.remoteUrl, /^bib:\/\/127\.0\.0\.1:\d+$/);
  const builder = await start(await f.open('builder', f.builderToken));
  assert.deepEqual(names(await builder.call('tools/list', {})),
    new Set(['submit_handoff', 'list_handoffs', 'claim_handoff', 'release_claim']));
  assert.equal((await builder.tool('submit_handoff', report)).structuredContent.created, true);

  const dot = await start(await f.open('dot', f.dotToken));
  assert.deepEqual(names(await dot.call('tools/list', {})),
    new Set(['list_handoffs', 'acknowledge_handoff', 'record_review', 'claim_handoff', 'release_claim']));
  assert.deepEqual((await dot.tool('list_handoffs', { pr: 42 })).structuredContent.handoffs[0].handoff, report);
  assert.equal((await dot.tool('acknowledge_handoff', key)).structuredContent.acknowledgedAt > 0, true);
  const review = { ...key, verdict: 'changes_requested', note: 'Synthetic sealed review' };
  assert.equal((await dot.tool('record_review', review)).structuredContent.reviewedAt > 0, true);
  assert.equal((await dot.tool('submit_handoff', report)).isError, true);
});

test('the sealed listener answers nothing to a peer that cannot prove a role key', async t => {
  const f = await harness(t);
  for (const [label, bytes] of [
    ['a connection that sends nothing', undefined],
    ['an HTTP probe', Buffer.from('GET /mcp HTTP/1.1\r\nHost: example.invalid\r\n\r\n')],
    ['a wrong key', hello('dot', randomBytes(32))],
    ['an unknown role', hello('mallory', f.dotToken)],
    ['a key presented under another role', hello('builder', f.dotToken)],
    ['a truncated handshake', hello('dot', f.dotToken).subarray(0, 40)],
  ]) {
    const outcome = await probe(f.port, bytes, 1200);
    assert.equal(outcome.bytes.length, 0, label + ' must get no reply');
    assert.equal(outcome.closed, true, label + ' must be dropped');
  }
  const accepted = await probe(f.port, hello('dot', f.dotToken), 1200);
  assert.equal(accepted.bytes.length, 69, 'a key holder gets exactly the server hello');
});

test('a recorded session cannot be replayed into the inbox', async t => {
  const f = await harness(t);
  const relay = await tap({ host: '127.0.0.1', port: f.port });
  t.after(() => relay.close());
  const connection = await connectSealed({ host: relay.host, port: relay.port, role: 'builder', key: f.builderToken });
  const builder = await start(connection);
  assert.equal((await builder.tool('submit_handoff', report)).structuredContent.created, true);
  connection.close();
  await new Promise(resolve => setTimeout(resolve, 100));
  const captured = relay.sent();
  assert.ok(captured.length > helloBytes('builder') + 4);

  const replay = await probe(f.port, captured, 1500);
  assert.equal(replay.closed, true);
  assert.equal(replay.bytes.length, 69, 'only a fresh server hello answers a replayed handshake');

  const fresh = await start(await f.open('builder', f.builderToken));
  assert.equal((await fresh.tool('list_handoffs', {})).structuredContent.handoffs.length, 1);
});

test('a frame replayed on its own connection is rejected and ends the connection', async t => {
  const f = await harness(t);
  const handshake = helloBytes('builder');
  let buffer = Buffer.alloc(0);
  let offset = 0;
  let frames = 0;
  let replayed = false;
  const relay = await tap({ host: '127.0.0.1', port: f.port }, {
    transform: (chunk, send) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (offset === 0) offset = handshake;
      while (offset + 4 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        if (offset + 4 + length + 16 > buffer.length) break;
        frames += 1;
        if (frames === 3 && !replayed) {
          replayed = true;
          const frame = Buffer.from(buffer.subarray(offset, offset + 4 + length + 16));
          // Replay the already accepted frame on the same connection, after its reply.
          setTimeout(() => send(frame), 150);
        }
        offset += 4 + length + 16;
      }
      return [chunk];
    },
  });
  t.after(() => relay.close());
  const connection = await connectSealed({ host: relay.host, port: relay.port, role: 'builder', key: f.builderToken });
  const builder = await start(connection);
  assert.equal((await builder.tool('submit_handoff', report)).structuredContent.created, true);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(replayed, true, 'the tap replayed one accepted frame');
  assert.equal(connection.closed, true, 'the server dropped the connection');
  const fresh = await start(await f.open('builder', f.builderToken));
  assert.equal((await fresh.tool('list_handoffs', {})).structuredContent.handoffs.length, 1);
});

test('a tampered frame is dropped and changes nothing', async t => {
  const f = await harness(t);
  const target = helloBytes('builder') + 4 + 2;
  let offset = 0;
  const relay = await tap({ host: '127.0.0.1', port: f.port }, {
    transform: chunk => {
      const copy = Buffer.from(chunk);
      if (offset <= target && target < offset + copy.length) copy[target - offset] ^= 0x40;
      offset += chunk.length;
      return [copy];
    },
  });
  t.after(() => relay.close());
  const connection = await connectSealed({ host: relay.host, port: relay.port, role: 'builder', key: f.builderToken });
  await assert.rejects(start(connection), /closed|timeout/);
  const fresh = await start(await f.open('builder', f.builderToken));
  assert.deepEqual((await fresh.tool('list_handoffs', {})).structuredContent.handoffs, []);
});

test('oversized and malformed frames are dropped without a reply and without stopping the listener', async t => {
  const f = await harness(t);
  const outcome = await new Promise(resolve => {
    const raw = netConnect({ host: '127.0.0.1', port: f.port });
    const chunks = [];
    raw.on('data', chunk => chunks.push(chunk));
    raw.once('close', () => resolve(Buffer.concat(chunks)));
    raw.once('error', () => resolve(Buffer.concat(chunks)));
    raw.once('connect', async () => {
      raw.write(hello('dot', f.dotToken));
      await new Promise(done => setTimeout(done, 100));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(0xffffffff, 0);
      raw.write(header);
    });
  });
  assert.equal(outcome.length, 69, 'only the server hello precedes the drop');

  for (const [label, bytes] of [
    ['a zero-length role', Buffer.concat([Buffer.from('BIBX', 'latin1'), Buffer.from([1, 0])])],
    ['an oversized role', Buffer.concat([Buffer.from('BIBX', 'latin1'), Buffer.from([1, 33])])],
    ['a wrong magic value', Buffer.concat([Buffer.from('HTTP', 'latin1'), Buffer.from([1, 3]), Buffer.from('dot')])],
  ]) {
    const dropped = await probe(f.port, bytes, 1200);
    assert.equal(dropped.bytes.length, 0, label);
    assert.equal(dropped.closed, true, label);
  }

  const connection = await connectSealed({
    host: '127.0.0.1', port: f.port, role: 'dot', key: f.dotToken, frameTimeoutMs: 1000,
  });
  t.after(() => connection.close());
  const raw = netConnect({ host: '127.0.0.1', port: f.port });
  const chunks = [];
  raw.on('data', chunk => chunks.push(chunk));
  const closed = new Promise(resolve => raw.once('close', resolve));
  await new Promise(resolve => raw.once('connect', resolve));
  raw.write(hello('dot', f.dotToken));
  await new Promise(resolve => setTimeout(resolve, 100));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(0, 0);
  raw.write(header);
  await closed;
  assert.equal(Buffer.concat(chunks).length, 69, 'a zero-length frame is dropped the same way');

  const fresh = await start(await f.open('dot', f.dotToken));
  assert.deepEqual((await fresh.tool('list_handoffs', {})).structuredContent.handoffs, []);
});

test('the optional allow list drops every other address', async t => {
  const closed = await harness(t, { remote: { allow: ['203.0.113.9'] } });
  const refused = await probe(closed.port, hello('dot', closed.dotToken), 1200);
  assert.equal(refused.bytes.length, 0);
  assert.equal(refused.closed, true);
  await assert.rejects(connectSealed({ host: '127.0.0.1', port: closed.port, role: 'dot', key: closed.dotToken }));

  const open = await harness(t, { remote: { allow: ['127.0.0.1'] } });
  const allowed = await start(await open.open('dot', open.dotToken));
  assert.equal((await allowed.call('tools/list', {})).error, undefined);
});

test('a client refuses a host that cannot prove the key', async t => {
  const impostor = netServer(socket => {
    socket.once('data', () => {
      socket.write(Buffer.concat([Buffer.from('BIBX', 'latin1'), Buffer.from([1]), randomBytes(32), randomBytes(32)]));
    });
  });
  await new Promise(resolve => impostor.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => impostor.close(resolve)));
  await assert.rejects(
    connectSealed({ host: '127.0.0.1', port: impostor.address().port, role: 'dot', key: token() }),
    error => error.code === 'auth');
});

test('sealed team actors see only their own capabilities', async t => {
  const teamMembers = [
    { id: 'planner', token: token(), capabilities: ['messages:send', 'messages:read', 'tasks:create', 'tasks:read'] },
    { id: 'worker', token: token(), capabilities: ['messages:send', 'messages:read', 'tasks:read', 'tasks:work'] },
  ];
  const f = await harness(t, { teamMembers });
  const planner = await start(await f.open('planner', teamMembers[0].token));
  assert.deepEqual(names(await planner.call('tools/list', {})),
    new Set(['send_team_message', 'list_team_messages', 'create_team_task', 'list_team_tasks']));
  const mislabelled = await probe(f.port, hello('dot', teamMembers[0].token), 1200);
  assert.equal(mislabelled.bytes.length, 0, 'a team key cannot claim the dot role');
  const dot = await start(await f.open('dot', f.dotToken));
  assert.deepEqual(names(await dot.call('tools/list', {})),
    new Set(['list_handoffs', 'acknowledge_handoff', 'record_review', 'claim_handoff', 'release_claim']));
});

test('no key material or message text crosses the wire in the clear', async t => {
  const f = await harness(t);
  const relay = await tap({ host: '127.0.0.1', port: f.port });
  t.after(() => relay.close());
  const connection = await connectSealed({ host: relay.host, port: relay.port, role: 'builder', key: f.builderToken });
  const builder = await start(connection);
  const marker = 'PRIVATE_SEALED_BODY_MARKER';
  assert.equal((await builder.tool('submit_handoff', { ...report, knownRisk: marker })).structuredContent.created, true);
  connection.close();
  await new Promise(resolve => setTimeout(resolve, 100));
  const both = Buffer.concat([relay.sent(), relay.replies()]);
  for (const fragment of [
    Buffer.from(f.builderToken, 'base64url'), Buffer.from(f.builderToken, 'latin1'),
    Buffer.from(f.dotToken, 'base64url'), Buffer.from(marker, 'latin1'),
    Buffer.from(report.ciUrl, 'latin1'),
  ]) {
    assert.equal(both.includes(fragment), false, 'traffic carries no plaintext key or message');
  }
});

test('the loopback listener and the sealed listener share one inbox', async t => {
  const f = await harness(t);
  const builder = await start(await f.open('builder', f.builderToken));
  await builder.tool('submit_handoff', report);
  const reply = await post(f.server.url, {
    headers: { Authorization: 'Bearer ' + f.dotToken },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_handoffs', arguments: {} } }),
  });
  assert.equal(reply.status, 200);
  assert.equal(JSON.parse(reply.response).result.structuredContent.handoffs[0].handoff.headSha, key.headSha);
});

test('remote mode is absent unless it is configured', async t => {
  const server = await openServer({
    dotToken: token(), builderToken: token(), repo, dbPath: ':memory:', port: 0,
  });
  t.after(() => server.close());
  assert.equal(server.remoteUrl, undefined);
  assert.equal(server.remotePort, undefined);
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
});

test('a handshake with an unusable key point is dropped without a reply', async t => {
  const f = await harness(t);
  const roleBytes = Buffer.from('dot', 'latin1');
  const base = Buffer.from(hkdfSync('sha256', Buffer.from(f.dotToken, 'base64url'), Buffer.alloc(0),
    Buffer.from('builder-inbox sealed hello v1'), 32));
  const zero = Buffer.alloc(32);
  const mac = createHmac('sha256', base).update(Buffer.concat([
    Buffer.from('builder-inbox sealed client v1'), Buffer.from([roleBytes.length]), roleBytes, zero,
  ])).digest();
  const outcome = await probe(f.port, Buffer.concat([
    Buffer.from('BIBX', 'latin1'), Buffer.from([1]), Buffer.from([roleBytes.length]), roleBytes, zero, mac,
  ]), 1200);
  assert.equal(outcome.bytes.length, 0);
  assert.equal(outcome.closed, true);
});

test('a frame that stops mid-body closes the connection', async t => {
  const f = await harness(t, { remote: { frameTimeoutMs: 300 } });
  const outcome = await new Promise(resolve => {
    const raw = netConnect({ host: '127.0.0.1', port: f.port });
    const chunks = [];
    raw.on('data', chunk => chunks.push(chunk));
    raw.once('close', () => resolve(Buffer.concat(chunks)));
    raw.once('error', () => resolve(Buffer.concat(chunks)));
    raw.once('connect', async () => {
      raw.write(hello('dot', f.dotToken));
      await new Promise(done => setTimeout(done, 100));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(100, 0);
      raw.write(Buffer.concat([header, randomBytes(10)]));
    });
  });
  assert.equal(outcome.length, 69);
});

test('the CLI starts a sealed listener that the bridge reaches', { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'builder-remote-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dotToken = token();
  const builderToken = token();
  const port = await new Promise((resolve, reject) => {
    const probeServer = netServer();
    probeServer.once('error', reject);
    probeServer.listen(0, '127.0.0.1', () => {
      const bound = probeServer.address().port;
      probeServer.close(() => resolve(bound));
    });
  });
  const child = spawn(process.execPath, [main], {
    env: {
      SystemRoot: process.env.SystemRoot,
      BUILDER_INBOX_DOT_TOKEN: dotToken, BUILDER_INBOX_BUILDER_TOKEN: builderToken,
      BUILDER_INBOX_REPO: repo, BUILDER_INBOX_PORT: '0',
      BUILDER_INBOX_DATA_DIR: join(root, 'data'),
      BUILDER_INBOX_REMOTE: '1', BUILDER_INBOX_REMOTE_HOST: '127.0.0.1',
      BUILDER_INBOX_REMOTE_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let errs = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { errs += chunk; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
  });
  const expected = 'bib://127.0.0.1:' + port;
  const deadline = Date.now() + 5000;
  while (!out.includes(expected) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.match(out, new RegExp('sealed listener at ' + expected));
  const check = spawnSync(process.execPath, [bridge, '--check'], {
    env: {
      PATH: process.env.PATH,
      BUILDER_INBOX_REMOTE_HOST: '127.0.0.1', BUILDER_INBOX_REMOTE_PORT: String(port),
      BUILDER_INBOX_REMOTE_ROLE: 'builder', BUILDER_INBOX_REMOTE_KEY: builderToken,
    },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /Connected to bib:\/\/127\.0\.0\.1:\d+ as builder\./);
  assert.match(check.stdout, /submit_handoff/);
  for (const fragment of [dotToken, builderToken]) {
    assert.equal((out + errs + check.stdout + check.stderr).includes(fragment), false);
  }
});

test('remote configuration fails closed without creating state or printing a key', t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'builder-remote-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dotToken = token();
  const builderToken = token();
  const data = join(root, 'data');
  const env = {
    SystemRoot: process.env.SystemRoot,
    BUILDER_INBOX_DOT_TOKEN: dotToken, BUILDER_INBOX_BUILDER_TOKEN: builderToken,
    BUILDER_INBOX_REPO: repo, BUILDER_INBOX_PORT: '0', BUILDER_INBOX_DATA_DIR: data,
  };
  const run = overrides => spawnSync(process.execPath, [main], {
    env: { ...env, ...overrides }, encoding: 'utf8', timeout: 5000,
  });
  for (const overrides of [
    { BUILDER_INBOX_REMOTE: 'yes' },
    { BUILDER_INBOX_REMOTE: '1' },
    { BUILDER_INBOX_REMOTE: '1', BUILDER_INBOX_REMOTE_HOST: 'localhost' },
    { BUILDER_INBOX_REMOTE: '1', BUILDER_INBOX_REMOTE_HOST: '0.0.0.0/0' },
    { BUILDER_INBOX_REMOTE: '1', BUILDER_INBOX_REMOTE_HOST: '127.0.0.1', BUILDER_INBOX_REMOTE_PORT: '0' },
    { BUILDER_INBOX_REMOTE: '1', BUILDER_INBOX_REMOTE_HOST: '127.0.0.1', BUILDER_INBOX_REMOTE_PORT: '8766/SENSITIVE' },
    { BUILDER_INBOX_REMOTE: '1', BUILDER_INBOX_REMOTE_HOST: '127.0.0.1', BUILDER_INBOX_REMOTE_ALLOW: '127.0.0.1,example.invalid' },
    { BUILDER_INBOX_REMOTE: '1', BUILDER_INBOX_REMOTE_HOST: '127.0.0.1', BUILDER_INBOX_REMOTE_IDLE_SECONDS: '10' },
    { BUILDER_INBOX_REMOTE: '1', BUILDER_INBOX_REMOTE_HOST: '127.0.0.1', BUILDER_INBOX_REMOTE_IDLE_SECONDS: '120/SENSITIVE' },
  ]) {
    const result = run(overrides);
    assert.equal(result.status, 1, JSON.stringify(overrides));
    assert.match(result.stderr, /Invalid Builder Inbox configuration/);
    assert.doesNotMatch(result.stderr, new RegExp(dotToken));
    assert.equal(existsSync(data), false, JSON.stringify(overrides));
  }
});

test('a proof made for one role cannot be presented as another', async t => {
  const f = await harness(t);
  const roleBytes = Buffer.from('builder', 'latin1');
  const base = Buffer.from(hkdfSync('sha256', Buffer.from(f.dotToken, 'base64url'), Buffer.alloc(0),
    Buffer.from('builder-inbox sealed hello v1'), 32));
  const ephemeral = randomBytes(32);
  const mac = createHmac('sha256', base).update(Buffer.concat([
    Buffer.from('builder-inbox sealed client v1'), Buffer.from([roleBytes.length]), roleBytes, ephemeral,
  ])).digest();
  const outcome = await probe(f.port, Buffer.concat([
    Buffer.from('BIBX', 'latin1'), Buffer.from([1, 3]), Buffer.from('dot', 'latin1'), ephemeral, mac,
  ]), 1200);
  assert.equal(outcome.bytes.length, 0);
  assert.equal(outcome.closed, true);
});

test('a client refuses a recorded server hello', async t => {
  const f = await harness(t);
  const captured = await probe(f.port, hello('dot', f.dotToken), 400);
  assert.equal(captured.bytes.length, 69);
  const fake = netServer(socket => socket.once('data', () => socket.write(captured.bytes)));
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => fake.close(resolve)));
  await assert.rejects(
    connectSealed({ host: '127.0.0.1', port: fake.address().port, role: 'dot', key: f.dotToken }),
    error => error.code === 'auth');
});

test('a frame whose plaintext is not a JSON object is rejected', async t => {
  const f = await harness(t);
  for (const payload of [[], null, 'text']) {
    const connection = await connectSealed({ host: '127.0.0.1', port: f.port, role: 'dot', key: f.dotToken });
    const closed = new Promise(resolve => connection.onclose = () => resolve(true));
    connection.listen();
    connection.send(payload);
    const dropped = await Promise.race([closed, new Promise(resolve => setTimeout(() => resolve(false), 1000))]);
    assert.equal(dropped, true, JSON.stringify(payload));
    connection.close();
  }
});

async function until(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('timed out');
}

test('a reply larger than 60 KiB arrives intact over the sealed channel', async t => {
  const teamMembers = [
    { id: 'planner', token: token(), capabilities: ['messages:send', 'messages:read'] },
    { id: 'worker', token: token(), capabilities: ['messages:read', 'tasks:read'] },
  ];
  const f = await harness(t, { teamMembers });
  const planner = await start(await f.open('planner', teamMembers[0].token));
  const worker = await start(await f.open('worker', teamMembers[1].token));
  const body = 'مرحبا بالعالم '.repeat(200).slice(0, 2000);
  for (let index = 0; index < 25; index += 1) {
    await planner.tool('send_team_message', { requestId: randomUUID(), recipient: 'worker', body });
  }
  const page = await worker.tool('list_team_messages', { limit: 25 });
  const messages = page.structuredContent.items;
  assert.equal(messages.length, 25, 'a full page of 2,000-character bodies arrives');
  assert.equal(messages[0].body, body);
  assert.equal(Buffer.byteLength(JSON.stringify(messages), 'utf8') > 65536, true, 'the reply is past the request cap');
});

test('a client cannot write a frame larger than the request cap', async t => {
  const f = await harness(t);
  const connection = await connectSealed({ host: '127.0.0.1', port: f.port, role: 'dot', key: f.dotToken });
  const dot = await start(connection);
  assert.throws(() => connection.send({ jsonrpc: '2.0', method: 'x', params: { pad: 'x'.repeat(70000) } }),
    error => error.code === 'size');
  assert.equal((await dot.call('tools/list', {})).error, undefined, 'the connection still works after the refusal');
});

test('a reply above the reply cap is refused locally instead of killing the peer', async t => {
  const dotToken = token();
  const received = [];
  let refused;
  const listener = await openSealedListener({
    host: '127.0.0.1', port: 0,
    lookupKey: role => (role === 'dot' ? Buffer.from(dotToken, 'base64url') : undefined),
    onConnection: async connection => {
      connection.onmessage = message => received.push(message);
      try {
        connection.send({ pad: 'x'.repeat(2 * 1024 * 1024) });
      } catch (error) {
        refused = error.code;
      }
      connection.send({ ok: true });
    },
  });
  t.after(() => listener.close());
  const client = await connectSealed({ host: '127.0.0.1', port: listener.port, role: 'dot', key: dotToken });
  const messages = [];
  client.onmessage = message => messages.push(message);
  client.listen();
  await until(() => messages.length > 0);
  assert.equal(refused, 'size');
  assert.deepEqual(messages[0], { ok: true });
  assert.equal(client.closed, false);
  client.close();
});

test('an authenticated connection that sends nothing is closed at the idle timeout', async t => {
  const dotToken = token();
  const listener = await openSealedListener({
    host: '127.0.0.1', port: 0, idleTimeoutMs: 300,
    lookupKey: role => (role === 'dot' ? Buffer.from(dotToken, 'base64url') : undefined),
    onConnection: async () => {},
  });
  t.after(() => listener.close());
  const client = await connectSealed({
    host: '127.0.0.1', port: listener.port, role: 'dot', key: dotToken, keepaliveMs: 0, idleTimeoutMs: 5000,
  });
  const closed = new Promise(resolve => client.onclose = () => resolve(true));
  client.listen();
  assert.equal(await Promise.race([closed, new Promise(resolve => setTimeout(() => resolve(false), 2000))]), true);
});

test('keepalives hold an idle connection open past the idle timeout', async t => {
  const dotToken = token();
  const listener = await openSealedListener({
    host: '127.0.0.1', port: 0, idleTimeoutMs: 400,
    lookupKey: role => (role === 'dot' ? Buffer.from(dotToken, 'base64url') : undefined),
    onConnection: async connection => {
      connection.onmessage = message => connection.send({ echo: message.echo });
    },
  });
  t.after(() => listener.close());
  const client = await connectSealed({
    host: '127.0.0.1', port: listener.port, role: 'dot', key: dotToken,
    keepaliveMs: 120, idleTimeoutMs: 5000,
  });
  const messages = [];
  client.onmessage = message => messages.push(message);
  client.listen();
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(client.closed, false, 'the session outlived three idle windows');
  client.send({ echo: 'still here' });
  await until(() => messages.some(message => message.echo === 'still here'), 2000);
  client.close();
});

test('a per-address cap drops the excess and recovers when one closes', async t => {
  const f = await harness(t, { remote: { maxPerAddress: 2, maxConnections: 8 } });
  const first = await f.open('dot', f.dotToken);
  const second = await f.open('dot', f.dotToken);
  await assert.rejects(connectSealed({ host: '127.0.0.1', port: f.port, role: 'dot', key: f.dotToken }));
  first.close();
  await new Promise(resolve => setTimeout(resolve, 200));
  const third = await start(await f.open('dot', f.dotToken));
  assert.equal((await third.call('tools/list', {})).error, undefined);
  second.close();
});

test('a budget for unauthenticated sockets keeps the listener serving', async t => {
  const f = await harness(t, { remote: { maxPending: 2, handshakeTimeoutMs: 4000 } });
  const idle = [];
  for (let index = 0; index < 2; index += 1) {
    const socket = netConnect({ host: '127.0.0.1', port: f.port });
    socket.on('error', () => {});
    idle.push(socket);
  }
  await new Promise(resolve => setTimeout(resolve, 150));
  await assert.rejects(connectSealed({ host: '127.0.0.1', port: f.port, role: 'dot', key: f.dotToken }),
    'the pending budget is full');
  idle[0].destroy();
  await new Promise(resolve => setTimeout(resolve, 200));
  const dot = await start(await f.open('dot', f.dotToken));
  assert.equal((await dot.call('tools/list', {})).error, undefined, 'a freed slot serves a real client');
  idle[1].destroy();
});

test('a client that closes and immediately reconnects is served', async t => {
  const f = await harness(t, { remote: { maxPerAddress: 2, maxConnections: 8 } });
  for (let round = 0; round < 5; round += 1) {
    const first = await f.open('dot', f.dotToken);
    const second = await f.open('dot', f.dotToken);
    first.close();
    second.close();
    // No delay at all: a slot must be free as soon as the peer has gone.
    const connection = await f.open('dot', f.dotToken);
    const next = await start(connection);
    assert.equal((await next.call('tools/list', {})).error, undefined, 'round ' + round);
    connection.close();
  }
});

test('a capacity drop is logged with the address and nothing about the peer', async t => {
  const dotToken = token();
  const drops = [];
  const listener = await openSealedListener({
    host: '127.0.0.1', port: 0, maxPerAddress: 1,
    lookupKey: role => (role === 'dot' ? Buffer.from(dotToken, 'base64url') : undefined),
    onConnection: async () => {},
    onCapacityDrop: (reason, address) => drops.push([reason, address]),
  });
  t.after(() => listener.close());
  const first = await connectSealed({ host: '127.0.0.1', port: listener.port, role: 'dot', key: dotToken });
  await assert.rejects(connectSealed({ host: '127.0.0.1', port: listener.port, role: 'dot', key: dotToken }));
  assert.equal(drops.length, 1);
  assert.deepEqual(drops[0], ['limit for this address', '127.0.0.1']);
  const text = JSON.stringify(drops);
  assert.equal(text.includes(dotToken), false, 'no key material in the drop report');
  assert.equal(text.includes('dot'), false, 'the role never reaches the drop report');
  first.close();
});

test('the CLI logs a capacity drop with the address and no key material', { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'builder-remote-capacity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dotToken = token();
  const builderToken = token();
  const port = await new Promise((resolve, reject) => {
    const probeServer = netServer();
    probeServer.once('error', reject);
    probeServer.listen(0, '127.0.0.1', () => {
      const bound = probeServer.address().port;
      probeServer.close(() => resolve(bound));
    });
  });
  const child = spawn(process.execPath, [main], {
    env: {
      SystemRoot: process.env.SystemRoot,
      BUILDER_INBOX_DOT_TOKEN: dotToken, BUILDER_INBOX_BUILDER_TOKEN: builderToken,
      BUILDER_INBOX_REPO: repo, BUILDER_INBOX_PORT: '0',
      BUILDER_INBOX_DATA_DIR: join(root, 'data'),
      BUILDER_INBOX_REMOTE: '1', BUILDER_INBOX_REMOTE_HOST: '127.0.0.1',
      BUILDER_INBOX_REMOTE_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let errs = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { errs += chunk; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
  });
  const deadline = Date.now() + 5000;
  while (!out.includes('bib://127.0.0.1:' + port) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const idle = [];
  for (let index = 0; index < 6; index += 1) {
    const socket = netConnect({ host: '127.0.0.1', port });
    socket.on('error', () => {});
    idle.push(socket);
  }
  const until = Date.now() + 3000;
  while (!/dropped a connection for capacity/.test(errs) && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  for (const socket of idle) socket.destroy();
  assert.match(errs, /dropped a connection for capacity \(unauthenticated limit for this address\) from 127\.0\.0\.1\./);
  assert.equal(errs.includes(dotToken), false);
  assert.equal(errs.includes(builderToken), false);
});
