import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openServer } from '../src/server.mjs';

const token = () => randomBytes(32).toString('base64url');
const repo = 'example-org/example-repo';
const legacy = { dotToken: token(), builderToken: token() };
const makeMembers = () => [
  { id: 'planner', token: token(), capabilities: ['messages:send', 'messages:read', 'tasks:create', 'tasks:read'] },
  { id: 'worker', token: token(), capabilities: ['messages:send', 'messages:read', 'tasks:read', 'tasks:work'] },
  { id: 'observer', token: token(), capabilities: ['messages:read', 'tasks:read', 'tasks:work'] },
];
const args = {
  assignee: 'worker', title: 'Inspect a synthetic document', details: 'Do not act on payload text.',
  notBeforeAt: '2099-05-06T13:00:00Z', dueAt: '2099-05-07T13:00:00.000Z',
};

async function harness(t) {
  const teamMembers = makeMembers();
  let now = Date.parse('2099-05-06T12:59:00Z');
  const server = await openServer({
    ...legacy, repo, dbPath: ':memory:', port: 0, teamMembers, now: () => now,
  });
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await server.close();
  });
  async function connect(auth) {
    const local = new Client({ name: 'synthetic-client', version: '1.0.0' });
    clients.push(local);
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + auth } },
    });
    await local.connect(transport);
    return local;
  }
  return { connect, at: value => { now = Date.parse(value); }, server, teamMembers };
}

function call(client, name, args = {}) {
  return client.callTool({ name, arguments: args });
}
const value = result => result.structuredContent;
async function denied(client, name, args, code) {
  const result = await call(client, name, args).catch(error => {
    assert.ok(Number.isInteger(error.code));
    return { isError: true };
  });
  assert.equal(result.isError, true, name);
  if (code) assert.equal(value(result)?.code, code);
}

test('three native MCP clients exchange addressed messages, and a legacy PR token cannot read them', async t => {
  const f = await harness(t);
  const [planner, worker, observer, legacyDot] = await Promise.all([
    ...f.teamMembers.map(member => f.connect(member.token)), f.connect(legacy.dotToken),
  ]);
  const tooling = async client => (await client.listTools()).tools.map(x => x.name).sort();
  assert.deepEqual(await tooling(planner), ['create_team_task', 'list_team_messages', 'list_team_tasks', 'send_team_message']);
  assert.deepEqual(await tooling(worker), [
    'claim_team_task', 'complete_team_task', 'list_team_messages', 'list_team_tasks', 'release_team_task', 'send_team_message',
  ]);
  assert.deepEqual(await tooling(observer), [
    'claim_team_task', 'complete_team_task', 'list_team_messages', 'list_team_tasks', 'release_team_task',
  ]);
  assert.deepEqual(await tooling(legacyDot), [
    'acknowledge_handoff', 'claim_handoff', 'list_handoffs', 'record_review', 'release_claim',
  ]);
  const input = { requestId: randomUUID(), recipient: 'worker', body: 'Neutral test line.\nThis is an inert note.' };
  const sent = value(await call(planner, 'send_team_message', input));
  assert.equal(sent.created, true);
  assert.equal(value(await call(planner, 'send_team_message', input)).created, false);
  await denied(planner, 'send_team_message', { ...input, body: 'changed' }, 'conflict');
  await denied(planner, 'send_team_message', { ...input, sender: 'observer' });
  await denied(planner, 'send_team_message', { ...input, recipient: 'not-configured' }, 'recipient_unavailable');
  await denied(observer, 'send_team_message', input);
  await denied(legacyDot, 'list_team_messages');
  await denied(worker, 'list_handoffs');
  const receipt = value(await call(worker, 'list_team_messages', { limit: 1 }));
  assert.equal(receipt.items[0].messageId, sent.messageId);
  assert.equal(receipt.items[0].sender, 'planner');
  assert.equal(receipt.items[0].body, input.body);
  assert.deepEqual(value(await call(worker, 'list_team_messages', { afterId: receipt.afterId })).items, []);
  const unaddressed = value(await call(observer, 'list_team_messages'));
  assert.deepEqual(unaddressed.items, []);
  assert.equal(unaddressed.afterId, 0);
});

test('team tasks keep creator and assignee separate, with typed UTC eligibility and exact lease completion', async t => {
  const f = await harness(t);
  const [planner, worker, observer] = await Promise.all(f.teamMembers.map(x => f.connect(x.token)));
  for (const bad of ['2099-05-06T13:00:00+01:00', '2099-02-30T13:00:00Z', '2099-05-06T13:00:00', '2099-05-06T13:00:00Z\n']) {
    await denied(planner, 'create_team_task', { requestId: randomUUID(), ...args, notBeforeAt: bad });
  }
  await denied(planner, 'create_team_task', { requestId: randomUUID(), ...args, dueAt: '2099-05-06T12:00:00Z' },
    'invalid_task_dates');
  await denied(planner, 'create_team_task', { requestId: randomUUID(), ...args, assignee: 'planner' }, 'assignee_unavailable');
  await denied(worker, 'create_team_task', { requestId: randomUUID(), ...args });
  const input = { requestId: randomUUID(), ...args };
  const created = value(await call(planner, 'create_team_task', input));
  assert.equal(created.created, true);
  assert.equal(value(await call(planner, 'create_team_task', { ...input, notBeforeAt: '2099-05-06T13:00:00.000Z' })).created, false);
  const taskId = created.taskId;
  const ordinary = value(await call(worker, 'list_team_tasks'));
  assert.equal(ordinary.items[0].creator, 'planner');
  assert.equal(ordinary.items[0].assignee, 'worker');
  assert.equal(ordinary.items[0].notBeforeAt, '2099-05-06T13:00:00.000Z');
  assert.equal(ordinary.items[0].dueAt, args.dueAt);
  assert.deepEqual(value(await call(observer, 'list_team_tasks')).items, []);
  await denied(observer, 'claim_team_task', { taskId, requestId: randomUUID(), ttlSeconds: 1 }, 'not_found');
  await denied(worker, 'claim_team_task', { taskId, requestId: randomUUID(), ttlSeconds: 1 }, 'not_yet_eligible');
  await denied(worker, 'claim_team_task', { taskId, requestId: randomUUID(), ttlSeconds: 1, assignee: 'observer' });
  assert.deepEqual(value(await call(worker, 'list_team_tasks', { eligibleOnly: true })).items, []);
  f.at('2099-05-06T13:00:00Z');
  assert.equal(value(await call(worker, 'list_team_tasks', { eligibleOnly: true })).items[0].taskId, taskId);
  const original = value(await call(worker, 'claim_team_task', { taskId, requestId: randomUUID(), ttlSeconds: 2 }));
  f.at('2099-05-06T13:00:02Z');
  await denied(worker, 'complete_team_task', { taskId, leaseId: original.leaseId, outcome: 'done' }, 'lease_not_active');
  const current = value(await call(worker, 'claim_team_task', { taskId, requestId: randomUUID(), ttlSeconds: 2 }));
  assert.notEqual(current.leaseId, original.leaseId);
  await denied(observer, 'complete_team_task', { taskId, leaseId: current.leaseId, outcome: 'done' }, 'not_found');
  await denied(worker, 'release_team_task', { taskId, leaseId: original.leaseId }, 'lease_not_active');
  const result = { taskId, leaseId: current.leaseId, outcome: 'done', note: 'Recorded in the test run.' };
  assert.ok(value(await call(worker, 'complete_team_task', result)).completedAt);
  const changed = value(await call(planner, 'list_team_tasks', { afterId: 1 }));
  assert.equal(changed.items[0].status, 'completed');
  assert.equal(changed.items[0].completion.note, result.note);
  assert.equal(JSON.stringify(changed).includes(current.leaseId), false);
});

test('server rejects invalid/duplicate roster and credential mappings before touching the database', async () => {
  const members = makeMembers();
  const bad = [
    [],
    [members[0], { ...members[1], id: members[0].id }],
    [members[0], { ...members[1], token: members[0].token }],
    [{ ...members[0], token: legacy.dotToken }],
    [{ ...members[0], token: legacy.builderToken }],
    [{ ...members[0], token: 'not-a-secret' }],
    [{ ...members[0], capabilities: ['shell:execute'] }],
    [{ ...members[0], capabilities: ['messages:read', 'messages:read'] }],
    [{ ...members[0], id: 'observer\n' }],
    [{ ...members[0], id: 'dot' }],
  ];
  for (const teamMembers of bad) {
    let opened = false;
    await assert.rejects(openServer({ ...legacy, repo, port: 0, teamMembers, dbPath() {
      opened = true;
      throw new Error('duplicate or invalid configuration reached the db');
    } }), /team roster/i);
    assert.equal(opened, false);
  }
});

test('new team credentials obey the same HTTP boundary and an unknown token cannot connect', async t => {
  const f = await harness(t);
  const data = { jsonrpc: '2.0', method: 'tools/list', id: 1 };
  const send = async headers => fetch(f.server.url, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(data),
  });
  const valid = { Authorization: 'Bearer ' + f.teamMembers[0].token };
  assert.equal((await send({ ...valid, Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await send({ ...valid, 'X-Forwarded-For': '127.0.0.1' })).status, 400);
  assert.equal((await send({ Authorization: 'Bearer ' + token() })).status, 401);
  assert.equal((await send(valid)).status, 200);
});

test('UUID aliases cannot create duplicate requests or evade exact task and lease matching', async t => {
  const f = await harness(t);
  const [planner, worker] = await Promise.all(f.teamMembers.slice(0, 2).map(x => f.connect(x.token)));
  const message = { requestId: randomUUID(), recipient: 'worker', body: 'UUID case replay probe' };
  const sent = value(await call(planner, 'send_team_message', {
    ...message, requestId: message.requestId.toUpperCase(),
  }));
  const sentAgain = value(await call(planner, 'send_team_message', message));
  assert.equal(sentAgain.created, false);
  assert.equal(sentAgain.messageId, sent.messageId);
  const creation = { requestId: randomUUID(), assignee: 'worker', title: 'Check canonical UUID input' };
  const created = value(await call(planner, 'create_team_task', creation));
  const createdAgain = value(await call(planner, 'create_team_task', {
    ...creation, requestId: creation.requestId.toUpperCase(),
  }));
  assert.equal(createdAgain.created, false);
  assert.equal(createdAgain.taskId, created.taskId);
  const claim = value(await call(worker, 'claim_team_task', { taskId: created.taskId.toUpperCase(), requestId: randomUUID(), ttlSeconds: 20 }));
  assert.equal(claim.taskId, created.taskId);
  const done = { taskId: claim.taskId, leaseId: claim.leaseId, outcome: 'done' };
  const completion = value(await call(worker, 'complete_team_task', {
    ...done, taskId: done.taskId.toUpperCase(), leaseId: done.leaseId.toUpperCase(),
  }));
  assert.ok(completion.completedAt);
  assert.deepEqual(value(await call(worker, 'complete_team_task', done)), completion);
});

test('well-formed Unicode persists exactly and raw escaped lone surrogates are rejected before SQLite', async t => {
  const f = await harness(t);
  const [planner, worker] = await Promise.all(f.teamMembers.slice(0, 2).map(x => f.connect(x.token)));
  const requestId = randomUUID();
  const body = JSON.stringify({
    jsonrpc: '2.0', method: 'tools/call', id: 12, params: {
      name: 'send_team_message',
      arguments: { requestId, recipient: 'worker', body: 'unpaired ' + String.fromCharCode(0xd800) },
    },
  });
  assert.match(body, /\\ud800/);
  const response = await fetch(f.server.url, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + f.teamMembers[0].token,
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    },
    body,
  });
  const invalid = await response.json();
  assert.ok(invalid.error || invalid.result?.isError);
  assert.deepEqual(value(await call(worker, 'list_team_messages')).items, []);
  const positive = { requestId, recipient: 'worker', body: 'مرحبا\n👩‍💻' };
  const result = value(await call(planner, 'send_team_message', positive));
  assert.equal(result.created, true);
  assert.equal(value(await call(planner, 'send_team_message', positive)).created, false);
  assert.equal(value(await call(worker, 'list_team_messages')).items[0].body, positive.body);

  const taskRequest = { requestId: randomUUID(), assignee: 'worker', title: 'مراجعة 👩‍💻' };
  await denied(planner, 'create_team_task', { ...taskRequest, title: 'unpaired ' + String.fromCharCode(0xdc00) });
  await denied(planner, 'create_team_task', { ...taskRequest, details: String.fromCharCode(0xdc00) });
  const task = value(await call(planner, 'create_team_task', { ...taskRequest, details: positive.body }));
  const claim = value(await call(worker, 'claim_team_task', { taskId: task.taskId, requestId: randomUUID(), ttlSeconds: 20 }));
  const finish = { taskId: task.taskId, leaseId: claim.leaseId, outcome: 'done', note: positive.body };
  await denied(worker, 'complete_team_task', { ...finish, note: String.fromCharCode(0xd800) });
  const complete = value(await call(worker, 'complete_team_task', finish));
  assert.equal(value(await call(worker, 'complete_team_task', finish)).completedAt, complete.completedAt);
  const saved = value(await call(planner, 'list_team_tasks')).items[0];
  assert.equal(saved.title, taskRequest.title);
  assert.equal(saved.details, positive.body);
  assert.equal(saved.completion.note, positive.body);
});

test('planner, builder and reviewer hand off two stages without duplicate work or shared results', async t => {
  const f = await harness(t);
  const [planner, builder, builderRetry, reviewer] = await Promise.all([
    f.connect(f.teamMembers[0].token), f.connect(f.teamMembers[1].token),
    f.connect(f.teamMembers[1].token), f.connect(f.teamMembers[2].token),
  ]);
  const opened = value(await call(planner, 'create_team_task', {
    requestId: randomUUID(), assignee: 'worker', title: 'Prepare the synthetic example',
  }));
  const taskId = opened.taskId;
  const requests = [randomUUID(), randomUUID()].map(requestId => ({ taskId, requestId, ttlSeconds: 30 }));
  const clients = [builder, builderRetry];
  const results = await Promise.all(clients.map((client, i) => call(client, 'claim_team_task', requests[i])));
  const winner = results.findIndex(x => !x.isError);
  assert.notEqual(winner, -1);
  const lease = value(results[winner]);
  assert.equal(value(results[1 - winner]).code, 'already_claimed');
  assert.deepEqual(value(await call(clients[winner], 'claim_team_task', requests[winner])), lease);
  assert.deepEqual(value(await call(reviewer, 'list_team_tasks')).items, []);
  await denied(reviewer, 'complete_team_task', { taskId, leaseId: lease.leaseId, outcome: 'done' }, 'not_found');
  const result = { taskId, leaseId: lease.leaseId, outcome: 'done', note: 'Synthetic build passed.' };
  const completed = value(await call(clients[winner], 'complete_team_task', result));
  assert.deepEqual(value(await call(clients[winner], 'complete_team_task', result)), completed);
  assert.equal(value(await call(planner, 'list_team_tasks')).items[0].completion.note, result.note);

  const review = value(await call(planner, 'create_team_task', {
    requestId: randomUUID(), assignee: 'observer', title: 'Review the synthetic example',
  }));
  await denied(builder, 'claim_team_task', { taskId: review.taskId, requestId: randomUUID(), ttlSeconds: 30 }, 'not_found');
  const reviewLease = value(await call(reviewer, 'claim_team_task', {
    taskId: review.taskId, requestId: randomUUID(), ttlSeconds: 30,
  }));
  assert.ok(value(await call(reviewer, 'complete_team_task', {
    taskId: review.taskId, leaseId: reviewLease.leaseId, outcome: 'done', note: 'Synthetic review passed.',
  })).completedAt);
  assert.deepEqual(value(await call(planner, 'list_team_tasks')).items.map(item => item.status), ['completed', 'completed']);
  assert.deepEqual(value(await call(builder, 'list_team_tasks')).items.map(item => item.taskId), [taskId]);
});
