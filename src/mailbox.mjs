import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  FUTURE_SKEW_MS, INCOMPLETE_TIMEOUT_MS, MAX_PAYLOAD_BYTES, REPLAY_WINDOW_MS,
  RETENTION_MS, directionFor,
} from './mailbox-contract.mjs';
import { Assembler, MailboxError, SeenStore, openPart, sealMessage, topicFor } from './mailbox-seal.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function loadSeen(path) {
  if (!path) return new SeenStore(undefined);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return new SeenStore(path);
    throw error;
  }
  try {
    return SeenStore.fromJSON(path, JSON.parse(text));
  } catch {
    return new SeenStore(path);
  }
}

export function saveSeen(store, path) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomBytes(4).toString('hex') + '.tmp';
  writeFileSync(temporary, JSON.stringify(store.toJSON()), { mode: 0o600 });
  renameSync(temporary, path);
}

export class Mailbox {
  #key;
  #role;
  #relay;
  #seen;
  #statePath;
  #now;
  #assembler = new Assembler();
  #session;
  #sequence = 0;

  constructor({ role, key, relay, statePath, now = Date.now, session }) {
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new TypeError('Invalid mailbox key.');
    if (typeof relay?.publish !== 'function' || typeof relay?.poll !== 'function') {
      throw new TypeError('A relay client is required.');
    }
    this.#key = key;
    this.#role = role;
    this.#relay = relay;
    this.#statePath = statePath;
    this.#now = now;
    this.#session = session ?? randomBytes(8).toString('base64url');
    this.#seen = loadSeen(statePath);
    directionFor(role, 'out');
  }

  get role() { return this.#role; }

  get topics() {
    return {
      outbound: topicFor(this.#key, directionFor(this.#role, 'out')),
      inbound: topicFor(this.#key, directionFor(this.#role, 'in')),
    };
  }

  get session() { return this.#session; }

  async #publish(topic, text) {
    let attempt = 0;
    for (;;) {
      try {
        return await this.#relay.publish(topic, text);
      } catch (error) {
        const retryable = error.code === 'rate_limited' && error.limit !== 'messages'
          && error.retryAfterMs <= 60000 && attempt < 3;
        if (!retryable) throw error;
        attempt += 1;
        await sleep(Math.min(error.retryAfterMs, 30000));
      }
    }
  }

  async send(body) {
    const payload = Buffer.from(body, 'utf8');
    if (payload.length > MAX_PAYLOAD_BYTES) throw new MailboxError('too_large');
    const sequence = this.#sequence + 1;
    const sealed = sealMessage({
      key: this.#key, direction: directionFor(this.#role, 'out'),
      payload, sequence, session: this.#session, now: this.#now(),
    });
    const topic = this.topics.outbound;
    // The number is spent before the first part goes out. A message that fails
    // partway keeps it, so the next message can never be sealed with the same
    // one and two messages can always be told apart by their sequence.
    this.#sequence = sequence;
    const relayIds = [];
    for (const envelope of sealed.envelopes) {
      const published = await this.#publish(topic, JSON.stringify(envelope));
      relayIds.push(published.id);
    }
    return {
      messageId: sealed.id, parts: sealed.parts, sequence, session: this.#session,
      relayIds, sentAt: new Date(this.#now()).toISOString(),
    };
  }

  async list({ since = 'all', limit = 10 } = {}) {
    const direction = directionFor(this.#role, 'in');
    const messages = await this.#relay.poll(this.topics.inbound, since);
    const items = [];
    const gaps = [];
    const starts = new Map();
    const stalled = new Map();
    let cursor = since;
    let hasMore = false;
    let skipped = 0;
    let dropped = 0;
    const now = this.#now();
    for (const message of messages) {
      const previous = cursor;
      let envelope;
      try {
        envelope = JSON.parse(message.message);
      } catch {
        envelope = null;
      }
      if (!envelope || envelope.v !== 1 || envelope.d !== direction) {
        // Not a mailbox envelope for this direction: a relay notice, a message
        // for the other side, or something that is not ours at all.
        skipped += 1;
        cursor = message.id;
        continue;
      }
      if (typeof envelope.m === 'string' && !starts.has(envelope.m)) starts.set(envelope.m, previous);
      let opened;
      try {
        opened = openPart(this.#key, direction, envelope);
      } catch {
        skipped += 1;
        cursor = message.id;
        continue;
      }
      if (this.#seen.has(opened.id)) {
        // A repeated relay message is accepted once, never twice.
        cursor = message.id;
        continue;
      }
      const age = now - opened.time * 1000;
      if (age > REPLAY_WINDOW_MS || age < -FUTURE_SKEW_MS) {
        skipped += 1;
        cursor = message.id;
        continue;
      }
      const assembled = this.#assembler.accept(opened, now);
      if (!assembled.complete) {
        stalled.set(opened.id, { start: starts.get(opened.id) ?? previous, time: opened.time });
        cursor = message.id;
        continue;
      }
      stalled.delete(opened.id);
      starts.delete(opened.id);
      const sequence = assembled.message.sequence;
      const session = assembled.message.session;
      for (let missing = this.#seen.sequenceFor(session) + 1; missing < sequence && gaps.length < 50; missing += 1) {
        gaps.push({ session, sequence: missing });
      }
      this.#seen.noteSequence(session, sequence);
      this.#seen.add(assembled.message.id, assembled.message.time, now);
      items.push({
        messageId: assembled.message.id,
        sequence,
        session,
        sentAt: new Date(assembled.message.time * 1000).toISOString(),
        parts: assembled.message.parts,
        body: assembled.message.payload.toString('utf8'),
      });
      cursor = message.id;
      if (items.length >= limit) {
        hasMore = true;
        break;
      }
    }
    // A message whose parts have not all arrived holds the cursor, so the next
    // poll fetches it again. One that is too old to finish is abandoned.
    let held;
    for (const [id, entry] of stalled) {
      if (now - entry.time * 1000 < INCOMPLETE_TIMEOUT_MS) {
        if (held === undefined) held = entry.start;
      } else {
        dropped += 1;
        starts.delete(id);
        stalled.delete(id);
      }
    }
    if (held !== undefined) {
      cursor = held;
      hasMore = true;
    }
    if (items.length > 0 || skipped > 0 || dropped > 0) saveSeen(this.#seen, this.#statePath);
    return {
      items,
      nextSince: cursor,
      hasMore,
      incomplete: this.#assembler.pending,
      skipped,
      dropped,
      gaps,
      topics: this.topics,
      role: this.#role,
    };
  }
}

function groupBySession(items) {
  const map = new Map();
  for (const item of items) {
    if (!map.has(item.session)) map.set(item.session, []);
    map.get(item.session).push(item.sequence);
  }
  return map;
}

export { RETENTION_MS };
