import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import {
  CHUNK_BYTES, ENVELOPE_BUDGET_BYTES, MAILBOX_PROTOCOL, MAX_PARTS, REPLAY_WINDOW_MS,
} from './mailbox-contract.mjs';

// One message, one key derivation, one AES-256-GCM tag per relay message.
// There is no session: every relay message stands on its own, because a
// mailbox cannot keep one open.

const INFO = 'builder-inbox mailbox v1';
const TAG_BYTES = 16;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const ID = /^[A-Za-z0-9_-]{22}$/;
const SESSION = /^[A-Za-z0-9_-]{11}$/;
const BASE64 = /^[A-Za-z0-9_-]+$/;

export class MailboxError extends Error {
  constructor(code) {
    super(code);
    this.name = 'MailboxError';
    this.code = code;
  }
}

export const mailboxKeyBytes = value => (typeof value === 'string' ? Buffer.from(value, 'base64url') : value);

export function validMailboxKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  return Buffer.from(value, 'base64url').toString('base64url') === value;
}

const derive = (key, label) => Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), Buffer.from(INFO + ' ' + label, 'latin1'), 32));

export const directionKey = (key, direction) => derive(key, 'key ' + direction);

// The topic is unguessable without the key and reveals nothing about it.
export const topicFor = (key, direction) => 'bib-' + createHmac('sha256', key)
  .update(INFO + ' topic ' + direction, 'latin1').digest('base64url').slice(0, 32);

// The authenticated header. An array keeps the encoding independent of key order.
const headerBytes = ({ v, d, m, i, n, s, sid, t }) => Buffer.from(JSON.stringify([v, d, m, i, n, s, sid, t]), 'utf8');

function sealPart(key, direction, fields, plaintext) {
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  // The direction is part of the authenticated header, so a message sealed for
  // one direction cannot verify in the other even with the same key.
  const aad = headerBytes({ ...fields, d: direction });
  const messageKey = Buffer.from(hkdfSync('sha256', directionKey(key, direction), salt, aad, 32));
  const cipher = createCipheriv('aes-256-gcm', messageKey, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return {
    v: fields.v, d: direction, m: fields.m, i: fields.i, n: fields.n,
    s: fields.s, sid: fields.sid, t: fields.t,
    salt: salt.toString('base64url'), nonce: nonce.toString('base64url'),
    body: body.toString('base64url'),
  };
}

export function openPart(key, direction, envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw new MailboxError('malformed');
  if (envelope.v !== MAILBOX_PROTOCOL) throw new MailboxError('malformed');
  // Direction binding is checked here as well as in the key derivation, so a
  // message sealed for one direction is refused outright by the other.
  if (envelope.d !== direction) throw new MailboxError('wrong_direction');
  if (typeof envelope.m !== 'string' || !ID.test(envelope.m)) throw new MailboxError('malformed');
  if (typeof envelope.sid !== 'string' || !SESSION.test(envelope.sid)) throw new MailboxError('malformed');
  if (!Number.isInteger(envelope.i) || !Number.isInteger(envelope.n)) throw new MailboxError('malformed');
  if (envelope.n < 1 || envelope.n > MAX_PARTS || envelope.i < 0 || envelope.i >= envelope.n) {
    throw new MailboxError('malformed');
  }
  if (!Number.isInteger(envelope.s) || envelope.s < 0) throw new MailboxError('malformed');
  if (!Number.isInteger(envelope.t) || envelope.t < 1) throw new MailboxError('malformed');
  if (typeof envelope.salt !== 'string' || envelope.salt.length !== 22 || !BASE64.test(envelope.salt)) {
    throw new MailboxError('malformed');
  }
  if (typeof envelope.nonce !== 'string' || envelope.nonce.length !== 16 || !BASE64.test(envelope.nonce)) {
    throw new MailboxError('malformed');
  }
  if (typeof envelope.body !== 'string' || !BASE64.test(envelope.body)) throw new MailboxError('malformed');
  const body = Buffer.from(envelope.body, 'base64url');
  if (body.length <= TAG_BYTES || body.length > CHUNK_BYTES + TAG_BYTES) throw new MailboxError('malformed');
  const aad = headerBytes(envelope);
  const messageKey = Buffer.from(hkdfSync('sha256', directionKey(key, direction),
    Buffer.from(envelope.salt, 'base64url'), aad, 32));
  const decipher = createDecipheriv('aes-256-gcm', messageKey, Buffer.from(envelope.nonce, 'base64url'),
    { authTagLength: TAG_BYTES });
  decipher.setAAD(aad, { plaintextLength: body.length - TAG_BYTES });
  decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
  let plaintext;
  try {
    plaintext = Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new MailboxError('unauthenticated');
  }
  return {
    id: envelope.m, part: envelope.i, parts: envelope.n, sequence: envelope.s,
    session: envelope.sid, time: envelope.t, plaintext,
  };
}

export function sealMessage({ key, direction, payload, sequence, session, now = Date.now() }) {
  if (!Buffer.isBuffer(payload) || payload.length === 0) throw new MailboxError('empty');
  const parts = Math.max(1, Math.ceil(payload.length / CHUNK_BYTES));
  if (parts > MAX_PARTS) throw new MailboxError('too_large');
  const id = randomBytes(16).toString('base64url');
  const time = Math.floor(now / 1000);
  const envelopes = [];
  for (let index = 0; index < parts; index += 1) {
    const chunk = payload.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
    const envelope = sealPart(key, direction, {
      v: MAILBOX_PROTOCOL, m: id, i: index, n: parts, s: sequence, sid: session, t: time,
    }, chunk);
    const encoded = Buffer.byteLength(JSON.stringify(envelope));
    if (encoded > ENVELOPE_BUDGET_BYTES) throw new MailboxError('chunk_too_large');
    envelopes.push(envelope);
  }
  return { id, parts, envelopes };
}

export class Assembler {
  #pending = new Map();

  accept(opened, now = Date.now()) {
    const entry = this.#pending.get(opened.id) ?? {
      parts: opened.parts, chunks: new Map(), time: opened.time,
      sequence: opened.sequence, session: opened.session,
    };
    if (entry.parts !== opened.parts) throw new MailboxError('inconsistent');
    entry.chunks.set(opened.part, opened.plaintext);
    this.#pending.set(opened.id, entry);
    for (const [id, value] of this.#pending) {
      if (now - value.time * 1000 > 60 * 60 * 1000) this.#pending.delete(id);
    }
    if (entry.chunks.size < entry.parts) return { complete: false };
    this.#pending.delete(opened.id);
    const payload = Buffer.concat([...entry.chunks.keys()].sort((a, b) => a - b).map(index => entry.chunks.get(index)));
    return {
      complete: true,
      message: {
        id: opened.id, parts: opened.parts, sequence: opened.sequence,
        session: opened.session, time: opened.time, payload,
      },
    };
  }

  get pending() { return this.#pending.size; }
}

export class SeenStore {
  #path;
  #ids;
  #sessions;

  constructor(path, ids = {}, sessions = {}) {
    this.#path = path;
    this.#ids = ids;
    this.#sessions = sessions;
  }

  get size() { return Object.keys(this.#ids).length; }

  has(id) { return Object.hasOwn(this.#ids, id); }

  // The highest sequence seen per sender session, so a missing message can be
  // named even when it was the first of its session or fell between pages.
  sequenceFor(session) { return this.#sessions[session] ?? 0; }

  noteSequence(session, sequence) {
    if (sequence > (this.#sessions[session] ?? 0)) this.#sessions[session] = sequence;
  }

  add(id, time, now = Date.now()) {
    this.#ids[id] = time;
    this.prune(now);
  }

  prune(now = Date.now()) {
    const horizon = now / 1000 - REPLAY_WINDOW_MS / 1000;
    for (const [id, time] of Object.entries(this.#ids)) {
      if (time < horizon) delete this.#ids[id];
    }
  }

  toJSON() { return { ids: this.#ids, sessions: this.#sessions }; }

  static fromJSON(path, value) {
    if (!value || typeof value !== 'object' || typeof value.ids !== 'object' || value.ids === null) {
      return new SeenStore(path);
    }
    const ids = {};
    for (const [id, time] of Object.entries(value.ids)) {
      if (typeof id === 'string' && Number.isInteger(time)) ids[id] = time;
    }
    const sessions = {};
    if (value.sessions && typeof value.sessions === 'object') {
      for (const [session, sequence] of Object.entries(value.sessions)) {
        if (typeof session === 'string' && Number.isInteger(sequence) && sequence >= 0) sessions[session] = sequence;
      }
    }
    return new SeenStore(path, ids, sessions);
  }
}
