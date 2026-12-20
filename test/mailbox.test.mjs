import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_PAYLOAD_BYTES, directionFor } from '../src/mailbox-contract.mjs';
import { Mailbox, loadSeen } from '../src/mailbox.mjs';
import { Relay } from '../src/mailbox-relay.mjs';
import { MailboxError, mailboxKeyBytes, openPart, sealMessage, topicFor } from '../src/mailbox-seal.mjs';
import { fakeRelay } from './helpers/fake-relay.mjs';

const key = () => mailboxKeyBytes(randomBytes(32).toString('base64url'));

async function harness(t, { now } = {}) {
  const relayServer = await fakeRelay();
  t.after(() => relayServer.close());
  const relay = new Relay({ baseUrl: relayServer.baseUrl });
  const shared = key();
  const clock = { value: now ?? Date.now() };
  const dot = new Mailbox({ role: 'dot', key: shared, relay, now: () => clock.value });
  const builder = new Mailbox({ role: 'builder', key: shared, relay, now: () => clock.value });
  return { relayServer, relay, shared, dot, builder, clock };
}

test('a message crosses the mailbox in both directions', async t => {
  const f = await harness(t);
  const sent = await f.builder.send('PR 42 is ready for review');
  assert.equal(sent.parts, 1);
  assert.equal(f.relayServer.state.published, 1);
  const page = await f.dot.list({ since: 'all' });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].body, 'PR 42 is ready for review');
  assert.equal(page.items[0].messageId, sent.messageId);
  assert.equal(page.items[0].sequence, 1);
  const reply = await f.dot.send('Acknowledged, reading now');
  assert.equal(reply.parts, 1);
  const back = await f.builder.list({ since: 'all' });
  assert.equal(back.items.length, 1);
  assert.equal(back.items[0].body, 'Acknowledged, reading now');
  // The two sides agree on the topic pair without either sending it.
  assert.equal(f.dot.topics.outbound, f.builder.topics.inbound);
  assert.equal(f.dot.topics.inbound, f.builder.topics.outbound);
});

test('a 96 KB Arabic message survives chunking byte for byte', async t => {
  const f = await harness(t);
  const unit = 'مرحبا بالعالم، هذا اختبار طويل. ';
  let body = '';
  while (Buffer.byteLength(body, 'utf8') < 96000) body += unit;
  assert.equal(Buffer.byteLength(body, 'utf8') >= 96000, true);
  const sent = await f.builder.send(body);
  assert.equal(sent.parts > 25, true, 'the message is chunked into many relay messages');
  assert.equal(f.relayServer.state.published, sent.parts);
  const stored = f.relayServer.messages(f.builder.topics.outbound);
  for (const entry of stored) {
    assert.equal(Buffer.byteLength(entry.message) <= 4096, true, 'every relay body stays inline');
  }
  const page = await f.dot.list({ since: 'all', limit: 25 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].body, body);
  assert.equal(page.items[0].parts, sent.parts);
});

test('a message sealed for one direction is refused by the other', async t => {
  const f = await harness(t);
  const payload = Buffer.from('direction bound', 'utf8');
  const sealed = sealMessage({
    key: f.shared, direction: 'dot-to-builder', payload, sequence: 1, session: 'sessionaaaa', now: f.clock.value,
  });
  assert.throws(() => openPart(f.shared, 'builder-to-dot', sealed.envelopes[0]),
    error => error instanceof MailboxError && error.code === 'wrong_direction');
  // The same envelope dropped into the other topic is skipped, not delivered.
  f.relayServer.inject(f.dot.topics.inbound, { message: JSON.stringify(sealed.envelopes[0]) });
  const page = await f.dot.list({ since: 'all' });
  assert.deepEqual(page.items, []);
  assert.equal(page.skipped, 1);
});

test('a message sealed with another key is refused', async t => {
  const f = await harness(t);
  const sealed = sealMessage({
    key: key(), direction: 'dot-to-builder', payload: Buffer.from('not yours', 'utf8'),
    sequence: 1, session: 'sessionbbbb', now: f.clock.value,
  });
  assert.throws(() => openPart(f.shared, 'dot-to-builder', sealed.envelopes[0]),
    error => error.code === 'unauthenticated');
  f.relayServer.inject(f.dot.topics.inbound, { message: JSON.stringify(sealed.envelopes[0]) });
  const page = await f.dot.list({ since: 'all' });
  assert.deepEqual(page.items, []);
  assert.equal(page.skipped, 1);
});

test('a replayed message is delivered once, including across a restart', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mailbox-seen-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const statePath = join(directory, 'seen.json');
  const relayServer = await fakeRelay();
  t.after(() => relayServer.close());
  const relay = new Relay({ baseUrl: relayServer.baseUrl });
  const shared = key();
  const sender = new Mailbox({ role: 'builder', key: shared, relay });
  const sent = await sender.send('replay me');
  const first = new Mailbox({ role: 'dot', key: shared, relay, statePath });
  const page = await first.list({ since: 'all' });
  assert.equal(page.items.length, 1);
  assert.equal(readFileSync(statePath, 'utf8').includes(sent.messageId), true);
  // The relay publishes the same sealed envelope again under a new relay id.
  const envelope = relayServer.messages(sender.topics.outbound)[0];
  relayServer.inject(first.topics.inbound, { message: envelope.message });
  const replay = await first.list({ since: 'all' });
  assert.deepEqual(replay.items, [], 'the same message is not delivered twice');
  // A restart keeps the record, because the window has to outlive the relay cache.
  const restarted = new Mailbox({ role: 'dot', key: shared, relay, statePath });
  const after = await restarted.list({ since: 'all' });
  assert.deepEqual(after.items, []);
  assert.equal(loadSeen(statePath).has(sent.messageId), true);
});

test('a message older than the replay window is refused', async t => {
  const f = await harness(t);
  const stale = f.clock.value - 14 * 60 * 60 * 1000;
  const sealed = sealMessage({
    key: f.shared, direction: 'dot-to-builder', payload: Buffer.from('stale', 'utf8'),
    sequence: 1, session: 'sessioncccc', now: stale,
  });
  f.relayServer.inject(f.dot.topics.inbound, { message: JSON.stringify(sealed.envelopes[0]) });
  const page = await f.dot.list({ since: 'all' });
  assert.deepEqual(page.items, []);
  assert.equal(page.skipped, 1);
});

test('a missing message is reported as a gap rather than hidden', async t => {
  const f = await harness(t);
  const one = await f.builder.send('one');
  await f.builder.send('two');
  await f.builder.send('three');
  const [first, , third] = f.relayServer.messages(f.builder.topics.outbound);
  f.relayServer.remove(f.builder.topics.outbound, first.id);
  const page = await f.dot.list({ since: 'all' });
  assert.deepEqual(page.items.map(item => item.body), ['two', 'three']);
  assert.deepEqual(page.gaps, [{ session: page.items[0].session, sequence: 1 }]);
  assert.equal(one.sequence, 1);
  assert.equal(third.time > 0, true);
});

test('a message that is still arriving is held back and re-fetched', async t => {
  const f = await harness(t);
  const body = 'مرحبا '.repeat(2000);
  const sent = await f.builder.send(body);
  assert.equal(sent.parts > 1, true);
  const stored = f.relayServer.messages(f.builder.topics.outbound);
  const kept = stored.slice(0, 1);
  f.relayServer.clear(f.builder.topics.outbound);
  for (const entry of kept) f.relayServer.inject(f.builder.topics.outbound, entry);
  const partial = await f.dot.list({ since: 'all' });
  assert.deepEqual(partial.items, []);
  assert.equal(partial.incomplete, 1);
  assert.equal(partial.hasMore, true);
  assert.equal(partial.nextSince, 'all');
  for (const entry of stored.slice(1)) f.relayServer.inject(f.builder.topics.outbound, entry);
  const complete = await f.dot.list({ since: partial.nextSince });
  assert.equal(complete.items.length, 1);
  assert.equal(complete.items[0].body, body);
});

test('an oversized message is refused before anything is published', async t => {
  const f = await harness(t);
  const body = 'a'.repeat(MAX_PAYLOAD_BYTES + 1);
  await assert.rejects(f.builder.send(body), error => error.code === 'too_large');
  assert.equal(f.relayServer.state.published, 0);
});

test('a relay rate limit is retried when short, and reported when it is the daily allowance', async t => {
  const f = await harness(t);
  f.relayServer.state.rateLimit = { times: 1, retryAfter: 0, limit: 'requests' };
  const sent = await f.builder.send('after one retry');
  assert.equal(sent.parts, 1);
  f.relayServer.state.rateLimit = { times: 1, retryAfter: 0, limit: 'messages' };
  await assert.rejects(f.builder.send('daily'), error => error.code === 'rate_limited' && error.limit === 'messages');
});

test('topics are derived from the key, not sent, and differ per key', async t => {
  const f = await harness(t);
  const other = key();
  assert.equal(topicFor(f.shared, 'dot-to-builder'), f.dot.topics.outbound);
  assert.notEqual(topicFor(other, 'dot-to-builder'), topicFor(f.shared, 'dot-to-builder'));
  assert.equal(topicFor(f.shared, 'dot-to-builder').startsWith('bib-'), true);
  assert.match(topicFor(f.shared, 'dot-to-builder'), /^bib-[A-Za-z0-9_-]{32}$/);
  assert.notEqual(directionFor('dot', 'out'), directionFor('dot', 'in'));
});

test('every sealed envelope fits inside one relay message', async t => {
  const f = await harness(t);
  const payload = Buffer.alloc(2500, 0x61);
  const sealed = sealMessage({
    key: f.shared, direction: 'dot-to-builder', payload, sequence: 9, session: 'sessiondddd', now: f.clock.value,
  });
  for (const envelope of sealed.envelopes) {
    assert.equal(Buffer.byteLength(JSON.stringify(envelope)) <= 3800, true);
    assert.equal(Buffer.byteLength(JSON.stringify(envelope)) < 4096, true);
  }
});
