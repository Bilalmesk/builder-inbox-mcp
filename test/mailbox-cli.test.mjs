import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fakeRelay } from './helpers/fake-relay.mjs';

const entry = fileURLToPath(new URL('../bin/mailbox-cli.mjs', import.meta.url));

async function harness(t) {
  const relay = await fakeRelay();
  const directory = mkdtempSync(join(tmpdir(), 'mailbox-cli-'));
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

function run(env, args) {
  const child = spawn(process.execPath, [entry, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let errs = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { errs += chunk; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  return { exited, output: () => out, errors: () => errs };
}

test('the command line sends a message and reads it back with its plaintext', async t => {
  const f = await harness(t);
  const sent = run(f.env('builder'), ['send', 'hello from the command line']);
  assert.equal(await sent.exited, 0, sent.errors());
  assert.match(sent.output(), /sent: message [A-Za-z0-9_-]{22}, parts 1, sequence 1/);

  const read = run(f.env('dot'), ['read']);
  assert.equal(await read.exited, 0, read.errors());
  assert.match(read.output(), /hello from the command line/);
  assert.match(read.output(), /1 message\(s\), 0 not for this role, 0 gap\(s\)/);
});

test('read keeps nothing, so a second run shows the same messages again', async t => {
  const f = await harness(t);
  const sent = run(f.env('builder'), ['send', 'still here']);
  assert.equal(await sent.exited, 0, sent.errors());
  const first = run(f.env('dot'), ['read']);
  assert.equal(await first.exited, 0, first.errors());
  const second = run(f.env('dot'), ['read']);
  assert.equal(await second.exited, 0, second.errors());
  assert.match(second.output(), /still here/);
  assert.equal(f.relay.state.published, 1, 'reading publishes nothing');
});

test('the command line prints the derived topics and the role it will use', async t => {
  const f = await harness(t);
  const check = run(f.env('dot'), ['check']);
  assert.equal(await check.exited, 0, check.errors());
  assert.match(check.output(), /role: dot/);
  assert.match(check.output(), /sends to: bib-[A-Za-z0-9_-]{32}/);
  assert.match(check.output(), /reads from: bib-[A-Za-z0-9_-]{32}/);
  assert.equal(f.relay.state.published, 0);
});

test('a bad key is refused without printing it', async t => {
  const f = await harness(t);
  const env = { ...f.env('dot'), BUILDER_INBOX_MAILBOX_KEY: 'not-a-key' };
  const run1 = run(env, ['read']);
  assert.equal(await run1.exited, 1);
  assert.match(run1.errors(), /43-character base64url key/);
  assert.equal(run1.output(), '');
});

test('--json prints the messages as data', async t => {
  const f = await harness(t);
  const sent = run(f.env('builder'), ['send', 'json please']);
  assert.equal(await sent.exited, 0, sent.errors());
  const read = run(f.env('dot'), ['read', '--json']);
  assert.equal(await read.exited, 0, read.errors());
  const page = JSON.parse(read.output());
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].body, 'json please');
});
