import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const makeToken = () => randomBytes(32).toString('base64url');
const neutralRepo = 'example-org/example-repo';
const key = { pr: 42, headSha: 'a'.repeat(40) };
const report = {
  ...key, baseSha: 'b'.repeat(40), testedTreeSha: 'c'.repeat(40),
  ciUrl: 'https://github.com/example-org/example-repo/actions/runs/123456',
  checks: [{ name: 'unit', status: 'passed' }], knownRisk: 'synthetic fixture',
};
let openServer;
try { ({ openServer } = await import('../src/server.mjs')); }
catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }
const resultBody = result => result.structuredContent ?? JSON.parse(result.content[0].text);

async function setup(t) {
  assert.equal(typeof openServer, 'function', 'a loopback MCP HTTP server exists');
  const dotToken = makeToken();
  const builderToken = makeToken();
  const server = await openServer({ dotToken, builderToken, port: 0, repo: neutralRepo, dbPath: ':memory:' });
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await server.close();
  });
  async function client(token, name) {
    const url = new URL(server.url);
    assert.equal(url.hostname, '127.0.0.1');
    const c = new Client({ name, version: '1.0.0' });
    clients.push(c);
    await c.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    return c;
  }
  return { ...server, dotToken, builderToken, client };
}

function post(url, { headers = {}, body = '{}', method = 'POST', path } = {}) {
  const endpoint = new URL(url);
  return new Promise((resolve, reject) => {
    const raw = request({
      hostname: endpoint.hostname, port: endpoint.port, method, path: path ?? endpoint.pathname,
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        Accept: 'application/json, text/event-stream', ...headers,
      },
    }, res => {
      let response = '';
      res.on('data', chunk => { response += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, response, headers: res.headers }));
      res.on('error', reject);
    });
    raw.on('error', reject);
    raw.end(body);
  });
}

test('the real MCP client performs a builder handoff, Dot acknowledgment and exact-head verdict', async t => {
  const fixture = await setup(t);
  const builder = await fixture.client(fixture.builderToken, 'fake-builder');
  const dot = await fixture.client(fixture.dotToken, 'fake-dot');
  const btools = new Set((await builder.listTools()).tools.map(x => x.name));
  const dtools = new Set((await dot.listTools()).tools.map(x => x.name));
  assert.deepEqual(btools, new Set(['submit_handoff', 'list_handoffs', 'claim_handoff', 'release_claim']));
  assert.deepEqual(dtools, new Set(['list_handoffs', 'acknowledge_handoff', 'record_review', 'claim_handoff', 'release_claim']));
  const submitted = await builder.callTool({ name: 'submit_handoff', arguments: report });
  assert.equal(resultBody(submitted).created, true);
  const queued = await dot.callTool({ name: 'list_handoffs', arguments: { pr: 42 } });
  assert.deepEqual(resultBody(queued).handoffs[0].handoff, report);
  assert.equal(resultBody(await dot.callTool({ name: 'acknowledge_handoff', arguments: key })).acknowledgedAt > 0, true);
  const review = { ...key, verdict: 'changes_requested', note: 'Synthetic manual review result' };
  assert.equal(resultBody(await dot.callTool({ name: 'record_review', arguments: review })).reviewedAt > 0, true);
  const visible = resultBody(await builder.callTool({ name: 'list_handoffs', arguments: key })).handoffs[0];
  assert.equal(visible.review.verdict, 'changes_requested');
  assert.equal(visible.review.note, review.note);
  assert.deepEqual(resultBody(await builder.callTool({
    name: 'list_handoffs', arguments: { ...key, headSha: '0'.repeat(40) },
  })).handoffs, []);
  const other = { ...report, headSha: 'f'.repeat(40) };
  assert.equal(resultBody(await builder.callTool({ name: 'submit_handoff', arguments: other })).created, true);
  const page1 = resultBody(await builder.callTool({ name: 'list_handoffs', arguments: { limit: 1 } }));
  assert.equal(page1.handoffs[0].handoff.headSha, other.headSha);
  assert.ok(page1.nextBeforeId);
  const page2 = resultBody(await builder.callTool({
    name: 'list_handoffs', arguments: { limit: 1, beforeId: page1.nextBeforeId },
  }));
  assert.equal(page2.handoffs[0].handoff.headSha, key.headSha);
  assert.equal(page2.nextBeforeId, null);
});

test('cross-role tool calls and client-selected identities are rejected', async t => {
  const fixture = await setup(t);
  const builder = await fixture.client(fixture.builderToken, 'fake-builder');
  const dot = await fixture.client(fixture.dotToken, 'fake-dot');
  const denied = async (c, name, args) => {
    try {
      const outcome = await c.callTool({ name, arguments: args });
      assert.equal(outcome.isError, true);
    } catch (error) {
      if (error.code === 'ERR_ASSERTION') throw error;
      assert.ok(Number.isInteger(error.code), 'the SDK denied the tool invocation');
    }
  };
  await denied(builder, 'acknowledge_handoff', key);
  await denied(builder, 'record_review', { ...key, verdict: 'ready' });
  await denied(dot, 'submit_handoff', report);
  await denied(builder, 'submit_handoff', { ...report, role: 'dot' });
  assert.deepEqual(resultBody(await dot.callTool({ name: 'list_handoffs', arguments: {} })).handoffs, []);
});

test('lease ownership is authenticated and old lease IDs cannot release another role’s lease', async t => {
  const fixture = await setup(t);
  const builder = await fixture.client(fixture.builderToken, 'fake-builder');
  const dot = await fixture.client(fixture.dotToken, 'fake-dot');
  await builder.callTool({ name: 'submit_handoff', arguments: report });
  const lease = resultBody(await builder.callTool({ name: 'claim_handoff', arguments: { ...key, ttlSeconds: 15 } }));
  const blocked = await dot.callTool({ name: 'claim_handoff', arguments: { ...key, ttlSeconds: 15 } });
  assert.equal(resultBody(blocked).code, 'already_claimed');
  assert.equal(resultBody(await dot.callTool({ name: 'release_claim', arguments: { ...key, leaseId: lease.leaseId } })).code,
    'not_claim_owner');
  assert.equal(resultBody(await builder.callTool({ name: 'release_claim', arguments: { ...key, leaseId: lease.leaseId } })).released, true);
  const second = resultBody(await dot.callTool({ name: 'claim_handoff', arguments: { ...key, ttlSeconds: 15 } }));
  assert.notEqual(second.leaseId, lease.leaseId);
});

test('CI links remain literal and only canonical same-repository GitHub runs enter the inbox', async t => {
  const fixture = await setup(t);
  const builder = await fixture.client(fixture.builderToken, 'fake-builder');
  const wrong = [
    'https://github.com/example-org/other/actions/runs/1',
    'https://github.com/example-org/example-repo/actions/runs/1?other=1',
    'https://github.com/example-org/example-repo/actions/runs/1#step',
    'https://github.com@example.invalid/example-org/example-repo/actions/runs/1',
    'http://github.com/example-org/example-repo/actions/runs/1',
    'https://github.com./example-org/example-repo/actions/runs/1',
    'https://github.com:443/example-org/example-repo/actions/runs/1',
    'https://github.com/example-org/example-repo/actions/runs/1/jobs/2',
    'https://github.com/example-org/%65xample-repo/actions/runs/1',
    'https://127.0.0.1/example-org/example-repo/actions/runs/1',
  ];
  for (const ciUrl of wrong) {
    const result = await builder.callTool({ name: 'submit_handoff', arguments: { ...report, ciUrl } });
    assert.equal(result.isError, true, ciUrl);
    assert.equal(resultBody(result).code, 'invalid_ci_url', ciUrl);
  }
  assert.deepEqual(resultBody(await builder.callTool({ name: 'list_handoffs', arguments: {} })).handoffs, []);
  assert.equal(resultBody(await builder.callTool({ name: 'submit_handoff', arguments: report })).created, true);
});

test('HTTP rejects credentials, Host, Origin, forwarding, session and oversized bodies at the boundary', async t => {
  const fixture = await setup(t);
  const valid = { Authorization: 'Bearer ' + fixture.builderToken };
  const wrong = { Authorization: 'Bearer ' + makeToken() };
  assert.equal((await post(fixture.url, { body: 'PRIVATE_BAD_BODY' })).status, 401);
  assert.equal((await post(fixture.url, { headers: wrong })).status, 401);
  assert.equal((await post(fixture.url, { headers: { Authorization: [valid.Authorization, valid.Authorization] } })).status, 400);
  assert.equal((await post(fixture.url, { headers: { ...valid, Host: 'example.invalid' } })).status, 421);
  assert.equal((await post(fixture.url, { headers: { ...valid, Host: 'localhost:' + new URL(fixture.url).port } })).status, 421);
  assert.equal((await post(fixture.url, { headers: { ...valid, Origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await post(fixture.url, { headers: { ...valid, Origin: 'null' } })).status, 403);
  assert.equal((await post(fixture.url, { headers: { ...valid, 'X-Forwarded-Host': '127.0.0.1' } })).status, 400);
  assert.equal((await post(fixture.url, { headers: { ...valid, 'Mcp-Session-Id': 'invented' } })).status, 400);
  assert.equal((await post(fixture.url, { headers: { ...valid, 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await post(fixture.url, { headers: valid, body: 'x'.repeat(65537) })).status, 413);
  const bad = await post(fixture.url, { headers: valid, body: 'PRIVATE_BAD_BODY' });
  assert.equal(bad.status, 400);
  assert.doesNotMatch(bad.response, /PRIVATE_BAD_BODY/);
  const ok = await post(fixture.url, {
    headers: { ...valid, Origin: new URL(fixture.url).origin },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 42 }),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['access-control-allow-origin'], undefined);
  assert.equal((await post(fixture.url, { headers: valid, path: '/mcp?ignored=1' })).status, 404);
});

test('loopback server refuses missing, weak, noncanonical or shared token configuration', async () => {
  assert.equal(typeof openServer, 'function', 'a loopback MCP HTTP server exists');
  const token = makeToken();
  const options = { port: 0, repo: neutralRepo, dbPath: ':memory:', dotToken: token };
  for (const builderToken of [undefined, '0123', 'a'.repeat(43), token]) {
    await assert.rejects(openServer({ ...options, builderToken }), /separate randomly generated/);
  }
});

test('malformed exact-head fields and duplicate or non-printable check names are rejected', async t => {
  const fixture = await setup(t);
  const builder = await fixture.client(fixture.builderToken, 'fake-builder');
  for (const input of [
    { ...report, headSha: report.headSha + '\n' },
    { ...report, baseSha: report.baseSha + '\n' },
    { ...report, testedTreeSha: report.testedTreeSha + '\n' },
    { ...report, checks: [{ name: 'unit\n', status: 'passed' }] },
    { ...report, checks: [{ name: 'unit', status: 'pending' }] },
    { ...report, checks: [] },
    { ...report, checks: [report.checks[0], report.checks[0]] },
  ]) {
    const result = await builder.callTool({ name: 'submit_handoff', arguments: input });
    assert.equal(result.isError, true);
  }
  assert.deepEqual(resultBody(await builder.callTool({ name: 'list_handoffs', arguments: {} })).handoffs, []);
});
