import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';

const key = { pr: 42, headSha: 'a'.repeat(40) };
const replacement = { ...key, headSha: 'b'.repeat(40) };
const evidence = {
  ...key, baseSha: 'c'.repeat(40), testedTreeSha: 'd'.repeat(40),
  ciUrl: 'https://github.com/example-org/example-repo/actions/runs/123456',
  checks: [{ name: 'unit', status: 'passed' }], knownRisk: 'synthetic',
};
const verdict = { ...key, verdict: 'changes_requested', note: 'Check the old version.' };
let Inbox;
try { ({ Inbox } = await import('../src/store.mjs')); }
catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }

function setup(t, path = ':memory:', now = Date.now) {
  assert.equal(typeof Inbox, 'function', 'the durable exact-head Inbox exists');
  const inbox = new Inbox(path, { repo: 'example-org/example-repo', now });
  t.after(() => inbox.close());
  return inbox;
}

test('handoff freezes exact head evidence and does not alter a different head', t => {
  const inbox = setup(t);
  assert.equal(inbox.send(evidence).created, true);
  assert.equal(inbox.send({ ...evidence }).created, false);
  assert.throws(() => inbox.send({ ...evidence, knownRisk: 'different' }), { code: 'conflict' });
  assert.equal(inbox.send({ ...evidence, ...replacement }).created, true);
  assert.equal(inbox.list({ limit: 50 }).length, 2);
  const entry = inbox.list({ limit: 1, pr: 42, headSha: key.headSha })[0];
  assert.deepEqual(entry.handoff, evidence);
  assert.equal(entry.acknowledgedAt, null);
  assert.equal(entry.review, null);
  assert.equal(entry.claim, null);
  assert.deepEqual(inbox.list({ limit: 1, pr: 99 }), []);
});

test('acknowledgment and review are exact-head and replay-safe', t => {
  let now = 100;
  const inbox = setup(t, ':memory:', () => now);
  assert.throws(() => inbox.ack(key), { code: 'not_found' });
  inbox.send(evidence);
  inbox.send({ ...evidence, ...replacement });
  assert.throws(() => inbox.review(verdict), { code: 'not_acknowledged' });
  assert.equal(inbox.ack(key).acknowledgedAt, 100);
  now += 100;
  assert.equal(inbox.ack(key).acknowledgedAt, 100);
  assert.equal(inbox.review(verdict).reviewedAt, 200);
  now += 100;
  assert.equal(inbox.review(verdict).reviewedAt, 200);
  assert.throws(() => inbox.review({ ...verdict, verdict: 'ready' }), { code: 'conflict' });
  assert.equal(inbox.list({ limit: 10, pr: 42, headSha: replacement.headSha })[0].review, null);
});

test('claim is bounded, expires at the precise deadline, and stale release cannot clear a successor', t => {
  let now = 100;
  const inbox = setup(t, ':memory:', () => now);
  inbox.send(evidence);
  const initial = inbox.claim('builder', { ...key, ttlSeconds: 1 });
  assert.equal(initial.expiresAt, 1100);
  assert.equal(inbox.list({ limit: 1 })[0].claim.role, 'builder');
  assert.equal('leaseId' in inbox.list({ limit: 1 })[0].claim, false);
  now = 1099;
  assert.deepEqual(inbox.claim('builder', { ...key, ttlSeconds: 900 }), initial);
  assert.throws(() => inbox.claim('dot', { ...key, ttlSeconds: 1 }), { code: 'already_claimed' });
  assert.throws(() => inbox.release('dot', { ...key, leaseId: initial.leaseId }), { code: 'not_claim_owner' });
  now = 1100;
  assert.equal(inbox.list({ limit: 1 })[0].claim, null);
  const second = inbox.claim('dot', { ...key, ttlSeconds: 1 });
  assert.notEqual(second.leaseId, initial.leaseId);
  assert.throws(() => inbox.release('builder', { ...key, leaseId: initial.leaseId }), { code: 'not_claim_owner' });
  assert.throws(() => inbox.release('dot', { ...key, leaseId: initial.leaseId }), { code: 'not_claim_owner' });
  assert.deepEqual(inbox.release('dot', { ...key, leaseId: second.leaseId }), { released: true });
  assert.deepEqual(inbox.release('dot', { ...key, leaseId: second.leaseId }), { released: false });
});

test('SQLite retains evidence, review and active lease across close/reopen; repository cannot change', t => {
  assert.equal(typeof Inbox, 'function', 'the durable exact-head Inbox exists');
  const dir = mkdtempSync(join(tmpdir(), 'inbox-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'inbox.sqlite');
  const options = { repo: 'example-org/example-repo', now: () => 100 };
  const first = new Inbox(path, options);
  first.send(evidence);
  first.ack(key);
  first.review(verdict);
  const lease = first.claim('dot', { ...key, ttlSeconds: 20 });
  first.close();
  assert.throws(() => new Inbox(path, { ...options, repo: 'example-org/other' }), { code: 'repo_mismatch' });
  const second = setup(t, path, options.now);
  assert.deepEqual(second.list({ limit: 10 })[0].handoff, evidence);
  assert.equal(second.list({ limit: 10 })[0].review.verdict, 'changes_requested');
  assert.deepEqual(second.claim('dot', { ...key, ttlSeconds: 35 }), lease);
});

test('two independent SQLite connections racing on different heads of one PR get exactly one lease', async t => {
  assert.equal(typeof Inbox, 'function', 'the durable exact-head Inbox exists');
  const dir = mkdtempSync(join(tmpdir(), 'inbox-race-'));
  const path = join(dir, 'inbox.sqlite');
  const options = { repo: 'example-org/example-repo' };
  const inbox = new Inbox(path, options);
  inbox.send(evidence);
  inbox.send({ ...evidence, ...replacement });
  inbox.close();
  const gate = new SharedArrayBuffer(4);
  const active = [];
  try {
    const outcomes = ['dot', 'builder'].map(role => new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./helpers/race-worker.mjs', import.meta.url), {
        workerData: { path, role, gate, key: role === 'dot' ? key : replacement, options },
      });
      active.push(worker);
      worker.once('error', reject);
      worker.once('message', function ready(value) {
        assert.equal(value, 'ready');
        worker.once('message', resolve);
        if (Atomics.add(new Int32Array(gate), 0, 1) === 1) Atomics.notify(new Int32Array(gate), 0);
      });
    }));
    const results = await Promise.all(outcomes);
    assert.deepEqual(results.map(x => x.result).sort(), ['already_claimed', 'claimed']);
  } finally {
    await Promise.all(active.map(worker => worker.terminate()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('one exact lease blocks all other heads of the same PR, through expiry and stale release', t => {
  let now = 100;
  const inbox = setup(t, ':memory:', () => now);
  inbox.send(evidence);
  inbox.send({ ...evidence, ...replacement });
  inbox.send({ ...evidence, pr: 73 });
  const old = inbox.claim('builder', { ...key, ttlSeconds: 1 });
  for (const role of ['dot', 'builder']) {
    assert.throws(() => inbox.claim(role, { ...replacement, ttlSeconds: 1 }), { code: 'already_claimed' });
  }
  assert.ok(inbox.claim('dot', { ...key, pr: 73, ttlSeconds: 1 }).leaseId);
  now = 1100;
  const current = inbox.claim('dot', { ...replacement, ttlSeconds: 5 });
  assert.throws(() => inbox.release('builder', { ...key, leaseId: old.leaseId }), { code: 'not_claim_owner' });
  assert.throws(() => inbox.release('dot', { ...key, leaseId: current.leaseId }), { code: 'not_claim_owner' });
  assert.deepEqual(inbox.claim('dot', { ...replacement, ttlSeconds: 1 }), current);
  assert.deepEqual(inbox.list({ limit: 1, ...key })[0].claim, {
    headSha: replacement.headSha, role: 'dot', expiresAt: current.expiresAt,
  });
  assert.equal(inbox.release('dot', { ...replacement, leaseId: current.leaseId }).released, true);
});
