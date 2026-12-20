import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CHUNK_BYTES, ENVELOPE_BUDGET_BYTES, INLINE_MESSAGE_BYTES, MAX_PAYLOAD_BYTES,
  REPLAY_WINDOW_MS, RETENTION_MS, directionFor,
} from '../src/mailbox-contract.mjs';
import { Mailbox } from '../src/mailbox.mjs';
import { MailboxError, mailboxKeyBytes, openPart, sealMessage, topicFor } from '../src/mailbox-seal.mjs';

// A relay in the same process, with the semantics the contract depends on:
// publish one message to a topic, poll a topic for everything after a cursor.
// The conformance run must not need the network or the other side.
class LocalRelay {
  #topics = new Map();
  #counter = 0;
  failOnPost = 0;
  posts = 0;

  async publish(topic, body) {
    this.posts += 1;
    if (this.failOnPost !== 0 && this.posts === this.failOnPost) {
      throw new Error('relay unavailable');
    }
    const id = 'msg' + String(++this.#counter).padStart(9, '0');
    const entry = { id, time: Math.floor(Date.now() / 1000), message: body };
    this.#topics.set(topic, [...(this.#topics.get(topic) ?? []), entry]);
    return { id, time: entry.time };
  }

  async poll(topic, since = 'all') {
    const list = this.#topics.get(topic) ?? [];
    if (since === 'all') return list.map(entry => ({ ...entry }));
    const index = list.findIndex(entry => entry.id === since);
    return index === -1 ? [] : list.slice(index + 1).map(entry => ({ ...entry }));
  }

  inject(topic, entry) {
    this.#topics.set(topic, [...(this.#topics.get(topic) ?? []), entry]);
  }
}

const freshKey = () => mailboxKeyBytes(randomBytes(32).toString('base64url'));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function conformanceChecks() {
  const key = freshKey();
  const other = freshKey();

  return [
    ['topics are derived from the key and differ by direction', () => {
      const out = topicFor(key, 'dot-to-builder');
      const back = topicFor(key, 'builder-to-dot');
      assert(out.startsWith('bib-') && out.length === 36, 'a topic is bib- followed by 32 characters');
      assert(/^[A-Za-z0-9_-]{32}$/.test(out.slice(4)), 'the topic body is base64url');
      assert(out !== back, 'the two directions have different topics');
      assert(topicFor(key, 'dot-to-builder') === out, 'the same key and direction give the same topic');
      assert(topicFor(other, 'dot-to-builder') !== out, 'another key gives another topic');
    }],

    ['a sealed message opens with the same plaintext', () => {
      const sealed = sealMessage({
        key, direction: 'dot-to-builder', payload: Buffer.from('hello channel', 'utf8'),
        sequence: 1, session: 'sessionaaaa',
      });
      assert(sealed.parts === 1, 'a short message is one part');
      const opened = openPart(key, 'dot-to-builder', sealed.envelopes[0]);
      assert(opened.plaintext.toString('utf8') === 'hello channel', 'the plaintext comes back');
      assert(opened.id === sealed.id, 'the message id comes back');
    }],

    ['a multi-part message reassembles in order', async () => {
      const relay = new LocalRelay();
      const sender = new Mailbox({ role: 'dot', key, relay });
      const reader = new Mailbox({ role: 'builder', key, relay });
      const body = 'line ' + 'x'.repeat(6000) + ' end';
      const sent = await sender.send(body);
      assert(sent.parts === Math.ceil(Buffer.byteLength(body) / CHUNK_BYTES), 'the part count follows the chunk size');
      const page = await reader.list({ since: 'all' });
      assert(page.items.length === 1, 'the reader assembles one message');
      assert(page.items[0].body === body, 'the bytes come back in order');
    }],

    ['a message sealed for one direction is refused by the other', () => {
      const sealed = sealMessage({
        key, direction: 'dot-to-builder', payload: Buffer.from('one way', 'utf8'),
        sequence: 1, session: 'sessionaaaa',
      });
      try {
        openPart(key, 'builder-to-dot', sealed.envelopes[0]);
        throw new Error('the other direction accepted it');
      } catch (error) {
        assert(error instanceof MailboxError && error.code === 'wrong_direction', 'refused as wrong_direction');
      }
    }],

    ['a message sealed with another key is refused', () => {
      const sealed = sealMessage({
        key: other, direction: 'dot-to-builder', payload: Buffer.from('not yours', 'utf8'),
        sequence: 1, session: 'sessionaaaa',
      });
      try {
        openPart(key, 'dot-to-builder', sealed.envelopes[0]);
        throw new Error('the wrong key opened it');
      } catch (error) {
        assert(error instanceof MailboxError && error.code === 'unauthenticated', 'refused as unauthenticated');
      }
    }],

    ['a duplicate message is delivered once, including across a restart', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'mailbox-conformance-'));
      try {
        const statePath = join(directory, 'seen.json');
        const relay = new LocalRelay();
        const sender = new Mailbox({ role: 'dot', key, relay });
        const sent = await sender.send('only once');
        const reader = new Mailbox({ role: 'builder', key, relay, statePath });
        const first = await reader.list({ since: 'all' });
        assert(first.items.length === 1, 'the first read delivers it');
        const envelope = (await relay.poll(sender.topics.outbound, 'all'))[0];
        relay.inject(reader.topics.inbound, { id: 'msgdup00001', time: envelope.time, message: envelope.message });
        const again = await new Mailbox({ role: 'builder', key, relay, statePath }).list({ since: 'all' });
        assert(again.items.length === 0, 'the same message id is not delivered twice, even after a restart');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }],

    ['a missing sequence is reported as a gap', async () => {
      const relay = new LocalRelay();
      const reader = new Mailbox({ role: 'builder', key, relay });
      for (const sequence of [1, 3]) {
        const sealed = sealMessage({
          key, direction: directionFor('builder', 'in'), payload: Buffer.from('sequence ' + sequence, 'utf8'),
          sequence, session: 'sessiongap1',
        });
        relay.inject(reader.topics.inbound, {
          id: 'msgseq' + String(sequence).padStart(5, '0'), time: Math.floor(Date.now() / 1000),
          message: JSON.stringify(sealed.envelopes[0]),
        });
      }
      const page = await reader.list({ since: 'all' });
      assert(page.items.length === 2, 'both delivered messages arrive');
      const missing = page.gaps.map(gap => gap.sequence);
      assert(missing.includes(2), 'the missing sequence is named, got ' + JSON.stringify(missing));
    }],

    ['a message older than the replay window is refused', async () => {
      const relay = new LocalRelay();
      const reader = new Mailbox({ role: 'builder', key, relay });
      const stale = Date.now() - REPLAY_WINDOW_MS - 60 * 1000;
      const sealed = sealMessage({
        key, direction: directionFor('builder', 'in'), payload: Buffer.from('too old', 'utf8'),
        sequence: 1, session: 'sessionold1', now: stale,
      });
      relay.inject(reader.topics.inbound, {
        id: 'msgold000001', time: Math.floor(Date.now() / 1000), message: JSON.stringify(sealed.envelopes[0]),
      });
      const page = await reader.list({ since: 'all' });
      assert(page.items.length === 0, 'nothing is delivered');
      assert(page.skipped === 1, 'it is counted as skipped');
    }],

    ['the replay window is longer than the relay retention', () => {
      assert(REPLAY_WINDOW_MS > RETENTION_MS,
        'window ' + REPLAY_WINDOW_MS + ' ms must exceed retention ' + RETENTION_MS + ' ms');
    }],

    ['a message above the size limit is refused before anything is published', async () => {
      const relay = new LocalRelay();
      const sender = new Mailbox({ role: 'dot', key, relay });
      try {
        await sender.send('x'.repeat(MAX_PAYLOAD_BYTES + 1));
        throw new Error('the oversized message was accepted');
      } catch (error) {
        assert(error instanceof MailboxError && error.code === 'too_large', 'refused as too_large');
      }
      assert(relay.posts === 0, 'nothing reached the relay');
    }],

    ['every sealed envelope fits the relay inline limit', () => {
      const sealed = sealMessage({
        key, direction: 'dot-to-builder', payload: Buffer.alloc(MAX_PAYLOAD_BYTES, 0x61),
        sequence: 1, session: 'sessionbig1',
      });
      for (const envelope of sealed.envelopes) {
        const size = Buffer.byteLength(JSON.stringify(envelope));
        assert(size <= ENVELOPE_BUDGET_BYTES, 'an envelope is ' + size + ' bytes, over the budget of ' + ENVELOPE_BUDGET_BYTES);
        assert(size <= INLINE_MESSAGE_BYTES, 'an envelope must stay under the relay inline limit of ' + INLINE_MESSAGE_BYTES);
      }
    }],

    ['a failed publish spends its sequence number', async () => {
      const relay = new LocalRelay();
      relay.failOnPost = 2;
      const sender = new Mailbox({ role: 'dot', key, relay });
      let failed = false;
      try {
        await sender.send('y'.repeat(6000));
      } catch {
        failed = true;
      }
      assert(failed, 'the message stops when a part cannot be published');
      const next = await sender.send('after the failure');
      assert(next.sequence === 2, 'the next message takes a new number, got ' + next.sequence);
    }],

    ['the direction names are the two the contract fixes', () => {
      assert(directionFor('dot', 'out') === 'dot-to-builder', 'dot publishes to dot-to-builder');
      assert(directionFor('builder', 'out') === 'builder-to-dot', 'builder publishes to builder-to-dot');
      assert(directionFor('dot', 'in') === 'builder-to-dot', 'dot reads builder-to-dot');
      assert(directionFor('builder', 'in') === 'dot-to-builder', 'builder reads dot-to-builder');
    }],
  ];
}

export async function runConformance({ log = line => process.stdout.write(line + '\n') } = {}) {
  const checks = conformanceChecks();
  let passed = 0;
  const failures = [];
  log('builder-inbox mailbox v1 conformance, in-process relay, no network, no key needed');
  for (const [index, [name, check]] of checks.entries()) {
    const position = index + 1;
    try {
      await check();
      passed += 1;
      log('ok ' + position + ' - ' + name);
    } catch (error) {
      failures.push({ name, message: error?.message ?? String(error) });
      log('not ok ' + position + ' - ' + name);
      log('  ' + (error?.message ?? String(error)));
    }
  }
  log(checks.length + ' checks, ' + passed + ' passed, ' + failures.length + ' failed');
  return { total: checks.length, passed, failures };
}
