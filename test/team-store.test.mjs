import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import { Inbox } from '../src/store.mjs';

const repo = 'example-org/example-repo';
const participants = ['planner', 'worker', 'observer'];
const [planner, worker, observer] = participants;
const task = overrides => ({
  requestId: randomUUID(), assignee: worker, title: 'Review synthetic notes',
  details: 'No external action', notBeforeMs: 200, dueMs: 300, ...overrides,
});
const page = { afterId: 0, limit: 20, eligibleOnly: false };

function setup(t) {
  let clock = 100;
  const inbox = new Inbox(':memory:', { repo, teamEnabled: true, now: () => clock });
  t.after(() => inbox.close());
  assert.ok(inbox.team, 'a team store is available only when enabled');
  return { s: inbox.team, at: value => { clock = value; } };
}

test('direct messages are visible to both parties only and client retry IDs are author-scoped', t => {
  const { s } = setup(t);
  const input = { requestId: randomUUID(), recipient: worker, body: 'hello from planner' };
  const receipt = s.sendMessage(planner, input);
  assert.equal(receipt.created, true);
  assert.deepEqual(s.sendMessage(planner, { ...input }), { ...receipt, created: false });
  assert.throws(() => s.sendMessage(planner, { ...input, body: 'different' }), { code: 'conflict' });
  s.sendMessage(observer, { ...input, body: 'new sender' });
  const a = s.listMessages(planner, page);
  const b = s.listMessages(worker, { ...page, limit: 1 });
  const c = s.listMessages(observer, page);
  assert.equal(a.items.length, 1);
  assert.equal(a.items[0].sender, planner);
  assert.equal(a.items[0].body, input.body);
  assert.equal(c.items.length, 1);
  assert.equal(c.items[0].sender, observer);
  assert.equal(c.afterId, 1, 'cursor does not reveal unseen messages from others');
  assert.equal(b.hasMore, true);
  assert.equal(b.afterId, 1);
  const second = s.listMessages(worker, { ...page, afterId: b.afterId });
  assert.equal(second.items[0].sender, observer);
  assert.equal(second.hasMore, false);
  assert.equal(second.afterId, 2);
});

test('only the assignee can claim a visible, due-eligible task; due time does not force or block work', t => {
  const { s, at } = setup(t);
  const input = task();
  const result = s.createTask(planner, input);
  assert.deepEqual(s.createTask(planner, input), { ...result, created: false });
  assert.throws(() => s.createTask(planner, { ...input, title: 'changed' }), { code: 'conflict' });
  const { taskId } = result;
  assert.deepEqual(s.listTasks(observer, page).items, []);
  assert.deepEqual(s.listTasks(worker, { ...page, eligibleOnly: true }).items, []);
  assert.throws(() => s.claimTask(planner, { taskId, requestId: randomUUID(), ttlSeconds: 1 }), { code: 'not_assignee' });
  assert.throws(() => s.claimTask(observer, { taskId, requestId: randomUUID(), ttlSeconds: 1 }), { code: 'not_found' });
  assert.throws(() => s.claimTask(worker, { taskId, requestId: randomUUID(), ttlSeconds: 1 }), { code: 'not_yet_eligible' });
  at(350);
  const offered = s.listTasks(worker, { ...page, eligibleOnly: true });
  assert.equal(offered.items[0].creator, planner);
  assert.equal(offered.items[0].assignee, worker);
  assert.equal(offered.items[0].notBeforeAt, new Date(200).toISOString());
  assert.equal(offered.items[0].dueAt, new Date(300).toISOString());
  const requestId = randomUUID();
  const leased = s.claimTask(worker, { taskId, requestId, ttlSeconds: 1 });
  assert.equal(leased.expiresAt, new Date(1350).toISOString());
  assert.deepEqual(s.claimTask(worker, { taskId, requestId, ttlSeconds: 1 }), leased);
  assert.deepEqual(s.listTasks(worker, { ...page, eligibleOnly: true }).items, []);
  const changed = s.listTasks(planner, { ...page, afterId: 1 });
  assert.equal(changed.items[0].status, 'claimed');
  assert.equal('leaseId' in changed.items[0], false);
});

test('stale leases cannot release or complete a successor; completion is immutable and retryable', t => {
  const { s, at } = setup(t);
  const { taskId } = s.createTask(planner, task({ notBeforeMs: null }));
  const initial = s.claimTask(worker, { taskId, requestId: randomUUID(), ttlSeconds: 1 });
  at(1100);
  const replacement = s.claimTask(worker, { taskId, requestId: randomUUID(), ttlSeconds: 2 });
  assert.notEqual(initial.leaseId, replacement.leaseId);
  assert.throws(() => s.releaseTask(worker, initial), { code: 'lease_not_active' });
  const done = { taskId, leaseId: replacement.leaseId, outcome: 'done', note: 'Reviewed locally.' };
  assert.throws(() => s.completeTask(worker, { ...done, leaseId: initial.leaseId }), { code: 'lease_not_active' });
  assert.throws(() => s.completeTask(planner, done), { code: 'not_assignee' });
  const completed = s.completeTask(worker, done);
  at(9999);
  assert.deepEqual(s.completeTask(worker, done), completed);
  assert.throws(() => s.completeTask(worker, { ...done, note: 'changed' }), { code: 'conflict' });
  assert.throws(() => s.completeTask(worker, { ...done, leaseId: initial.leaseId }), { code: 'lease_not_active' });
  assert.throws(() => s.claimTask(worker, { taskId, requestId: randomUUID(), ttlSeconds: 1 }), { code: 'task_completed' });
  const item = s.listTasks(planner, page).items[0];
  assert.equal(item.status, 'completed');
  assert.deepEqual(item.completion, {
    completedAt: completed.completedAt, assignee: worker, outcome: 'done', note: 'Reviewed locally.',
  });
  assert.equal(JSON.stringify(item).includes(replacement.leaseId), false);
  const releaseTarget = s.createTask(planner, task({ notBeforeMs: null, dueMs: null }));
  const active = s.claimTask(worker, { taskId: releaseTarget.taskId, requestId: randomUUID(), ttlSeconds: 1 });
  assert.deepEqual(s.releaseTask(worker, active), { released: true });
  assert.deepEqual(s.releaseTask(worker, active), { released: false });
});

test('an existing v1 SQLite inbox including receipts/claims survives additive startup and restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'team-v1-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, 'inbox.db');
  const old = new Inbox(path, { repo, now: () => 100 });
  const key = { pr: 5, headSha: 'a'.repeat(40) };
  old.send({ ...key, baseSha: 'b'.repeat(40), testedTreeSha: 'c'.repeat(40),
    ciUrl: 'https://github.com/' + repo + '/actions/runs/77', checks: [{ name: 'unit', status: 'passed' }] });
  old.ack(key);
  old.review({ ...key, verdict: 'ready', note: 'synthetic prior record' });
  const oldLease = old.claim('dot', { ...key, ttlSeconds: 100 });
  const baseline = old.list({ limit: 10 });
  old.close();
  const db = new DatabaseSync(path);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name GLOB 'team_*'").get().n, 0);
  db.close();
  const migrated = new Inbox(path, { repo, teamEnabled: true, now: () => 100 });
  assert.ok(migrated.team, 'old database gained a team inbox');
  assert.deepEqual(migrated.list({ limit: 10 }), baseline);
  assert.deepEqual(migrated.claim('dot', { ...key, ttlSeconds: 1 }), oldLease);
  const input = task();
  const created = migrated.team.createTask(planner, input);
  migrated.team.sendMessage(worker, { requestId: randomUUID(), recipient: planner, body: 'synthetic persistent message' });
  migrated.close();
  const reopened = new Inbox(path, { repo, teamEnabled: true, now: () => 100 });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.list({ limit: 10 }), baseline);
  assert.deepEqual(reopened.team.createTask(planner, input), { ...created, created: false });
  assert.equal(reopened.team.listMessages(planner, page).items[0].body, 'synthetic persistent message');
  assert.equal(reopened.team.listTasks(worker, page).afterId, 1);
});

test('independent runs racing for one task get one winner and cannot read its lease', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'team-race-'));
  const path = join(dir, 'inbox.db');
  const inbox = new Inbox(path, { repo, teamEnabled: true });
  const handles = [];
  try {
    assert.ok(inbox.team, 'team schema is initialized');
    const { taskId } = inbox.team.createTask(planner, task({ notBeforeMs: null, dueMs: null }));
    const gate = new SharedArrayBuffer(4);
    const replies = Array.from({ length: 2 }, () => new Promise((resolve, reject) => {
      const thread = new Worker(new URL('./helpers/team-race-worker.mjs', import.meta.url), {
        workerData: { path, repo, gate, worker, taskId, requestId: randomUUID() },
      });
      handles.push(thread);
      thread.once('error', reject);
      thread.once('message', ready => {
        assert.equal(ready, 'ready');
        thread.once('message', resolve);
        const signal = new Int32Array(gate);
        if (Atomics.add(signal, 0, 1) === 1) Atomics.notify(signal, 0);
      });
    }));
    const outcomes = await Promise.all(replies);
    assert.deepEqual(outcomes.map(outcome => outcome.code ?? 'winner').sort(), ['already_claimed', 'winner']);
    assert.ok(outcomes.find(outcome => !outcome.code).leaseId);
    assert.equal(inbox.team.listTasks(worker, page).afterId, 2, 'one claim event');
  } finally {
    await Promise.all(handles.map(handle => handle.terminate()));
    inbox.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upgrading the team schema preserves an old lease without disclosing it to a new claim', t => {
  const dir = mkdtempSync(join(tmpdir(), 'team-old-lease-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'inbox.db');
  const first = new Inbox(path, { repo, teamEnabled: true, now: () => 100 });
  const { taskId } = first.team.createTask(planner, task({ notBeforeMs: null, dueMs: null }));
  const current = first.team.claimTask(worker, { taskId, requestId: randomUUID(), ttlSeconds: 30 });
  first.close();
  const db = new DatabaseSync(path);
  db.exec('ALTER TABLE team_tasks DROP COLUMN claim_request; UPDATE team_schema SET version = 1 WHERE id = 1');
  db.close();

  const migrated = new Inbox(path, { repo, teamEnabled: true, now: () => 100 });
  t.after(() => migrated.close());
  const input = { taskId, requestId: randomUUID(), ttlSeconds: 30 };
  assert.equal(migrated.team.listTasks(worker, page).items[0].status, 'claimed');
  assert.throws(() => migrated.team.claimTask(worker, input), { code: 'already_claimed' });
  assert.deepEqual(migrated.team.releaseTask(worker, current), { released: true });
  const replacement = migrated.team.claimTask(worker, input);
  assert.notEqual(replacement.leaseId, current.leaseId);
  assert.deepEqual(migrated.team.claimTask(worker, input), replacement);
});
