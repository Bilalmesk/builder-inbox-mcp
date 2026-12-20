import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual,
} from 'node:crypto';
import { connect, createServer } from 'node:net';

// A sealed channel carries JSON-RPC messages between two hosts without TLS.
// The first flight proves the client holds its role key before the server
// writes a single byte; both sides then derive forward-secret session keys
// from fresh X25519 ephemerals mixed with that key.

const MAGIC = Buffer.from('BIBX', 'latin1');
const VERSION = 1;
const ROLE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ROLE_BYTES = 32;
const KEY_BYTES = 32;
const MAC_BYTES = 32;
const TAG_BYTES = 16;
const NONCE_BYTES = 12;
const SERVER_HELLO_BYTES = 4 + 1 + KEY_BYTES + MAC_BYTES;
// One authoritative pair of caps. A sender may not write more than its peer
// will buffer, and the receiver's buffer is sized from the cap it enforces.
export const MAX_REQUEST_BYTES = 65536;
export const MAX_REPLY_BYTES = 1048576;
export const DEFAULT_IDLE_TIMEOUT_MS = 120000;
export const DEFAULT_KEEPALIVE_MS = 20000;
export const DEFAULT_FRAME_TIMEOUT_MS = 60000;
const MAX_BUFFERED_BYTES = 8 * MAX_REPLY_BYTES;
const HELLO_LABEL = 'builder-inbox sealed hello v1';
const CLIENT_LABEL = 'builder-inbox sealed client v1';
const SERVER_LABEL = 'builder-inbox sealed server v1';
const CLIENT_TO_SERVER = 'builder-inbox sealed client-to-server v1';
const SERVER_TO_CLIENT = 'builder-inbox sealed server-to-client v1';
const KEEPALIVE = 'keepalive';

class SealedError extends Error {
  constructor(code) {
    super(code);
    this.name = 'SealedError';
    this.code = code;
  }
}

const bufferLimit = maxReceive => 4 + maxReceive + TAG_BYTES;

const hkdf = (ikm, salt, info, length = 32) => Buffer.from(hkdfSync('sha256', ikm, salt, info, length));

function helloKey(key) {
  return hkdf(key, Buffer.alloc(0), Buffer.from(HELLO_LABEL, 'latin1'));
}

function helloMac(key, label, role, clientPublic, serverPublic) {
  const parts = [
    Buffer.from(label, 'latin1'), Buffer.from([Buffer.byteLength(role, 'latin1')]),
    Buffer.from(role, 'latin1'), clientPublic,
  ];
  if (serverPublic) parts.push(serverPublic);
  return createHmac('sha256', key).update(Buffer.concat(parts)).digest();
}

function transcript(role, clientPublic, serverPublic) {
  return createHash('sha256').update(Buffer.concat([
    MAGIC, Buffer.from([VERSION]), Buffer.from([Buffer.byteLength(role, 'latin1')]),
    Buffer.from(role, 'latin1'), clientPublic, serverPublic,
  ])).digest();
}

function sessionKeys(key, shared, binding) {
  const info = label => Buffer.concat([Buffer.from(label, 'latin1'), binding]);
  return {
    clientToServer: hkdf(shared, key, info(CLIENT_TO_SERVER)),
    serverToClient: hkdf(shared, key, info(SERVER_TO_CLIENT)),
  };
}

function ephemeral() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return { publicKey: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url'), privateKey };
}

function peerKey(raw) {
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw.toString('base64url') }, format: 'jwk' });
}

function sharedSecret(privateKey, raw) {
  const shared = diffieHellman({ privateKey, publicKey: peerKey(raw) });
  // A low-order peer point yields an all-zero secret that every peer would share.
  if (!shared.some(byte => byte !== 0)) throw new SealedError('auth');
  return shared;
}

function nonce(counter) {
  const value = Buffer.alloc(NONCE_BYTES);
  value.writeBigUInt64BE(counter, NONCE_BYTES - 8);
  return value;
}

function additionalData(header, direction, counter) {
  const value = Buffer.alloc(9);
  value.writeBigUInt64BE(counter, 1);
  value[0] = direction;
  return Buffer.concat([header, value]);
}

const isControl = message => !Array.isArray(message) && typeof message === 'object'
  && message !== null && Object.keys(message).length === 1 && message.control === KEEPALIVE;

export function normalizeAddress(value) {
  if (typeof value !== 'string') return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  return (mapped ? mapped[1] : value).toLowerCase();
}

export function sealedUrl(host, port) {
  return 'bib://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
}

class Reader {
  #buffer = Buffer.alloc(0);
  #limit;
  #closed = false;
  #wake = null;

  constructor(socket, limit) {
    this.#limit = limit;
    socket.on('data', chunk => {
      if (this.#closed) return;
      this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
      if (this.#buffer.length > this.#limit) return this.close();
      this.#wake?.();
    });
    const stop = () => this.close();
    socket.on('end', stop);
    socket.on('close', stop);
    socket.on('error', stop);
  }

  close() {
    this.#closed = true;
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  async read(size, timeoutMs) {
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
    while (this.#buffer.length < size) {
      if (this.#closed) throw new SealedError('closed');
      let wait = 0;
      if (deadline) {
        wait = deadline - Date.now();
        if (wait <= 0) throw new SealedError('timeout');
      }
      await new Promise((resolve, reject) => {
        const timer = wait ? setTimeout(() => {
          this.#wake = null;
          reject(new SealedError('timeout'));
        }, wait) : null;
        this.#wake = () => {
          if (timer) clearTimeout(timer);
          this.#wake = null;
          resolve();
        };
      });
    }
    const value = this.#buffer.subarray(0, size);
    this.#buffer = this.#buffer.subarray(size);
    return value;
  }
}

class Connection {
  #socket;
  #reader;
  #sendKey;
  #receiveKey;
  #sendDirection;
  #receiveDirection;
  #frameTimeoutMs;
  #idleTimeoutMs;
  #maxSend;
  #maxReceive;
  #keepaliveMs;
  #timer;
  #closed = false;
  #sent = 0n;
  #received = 0n;
  onmessage;
  oncontrol;
  onclose;

  constructor(socket, reader, {
    sendKey, receiveKey, sendDirection, receiveDirection,
    frameTimeoutMs, idleTimeoutMs, maxSend, maxReceive, keepaliveMs,
  }) {
    this.#socket = socket;
    this.#reader = reader;
    this.#sendKey = sendKey;
    this.#receiveKey = receiveKey;
    this.#sendDirection = sendDirection;
    this.#receiveDirection = receiveDirection;
    this.#frameTimeoutMs = frameTimeoutMs;
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#maxSend = maxSend;
    this.#maxReceive = maxReceive;
    this.#keepaliveMs = keepaliveMs;
  }

  get closed() { return this.#closed; }

  send(message) {
    if (this.#closed) throw new SealedError('closed');
    const plaintext = Buffer.from(JSON.stringify(message), 'utf8');
    // Refuse locally: a frame the peer would have to drop must never be written.
    if (plaintext.length < 1 || plaintext.length > this.#maxSend) throw new SealedError('size');
    const header = Buffer.alloc(4);
    header.writeUInt32BE(plaintext.length, 0);
    const counter = this.#sent++;
    const cipher = createCipheriv('aes-256-gcm', this.#sendKey, nonce(counter), { authTagLength: TAG_BYTES });
    cipher.setAAD(additionalData(header, this.#sendDirection, counter), { plaintextLength: plaintext.length });
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    // A peer that stops reading must not grow this process without bound.
    if (this.#socket.writableLength > MAX_BUFFERED_BYTES) {
      this.close();
      throw new SealedError('size');
    }
    this.#socket.write(Buffer.concat([header, ciphertext, cipher.getAuthTag()]));
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#reader.close();
    this.#socket.destroy();
    this.onclose?.();
  }

  listen() {
    if (this.#keepaliveMs > 0) {
      this.#timer = setInterval(() => {
        try {
          this.send({ control: KEEPALIVE });
        } catch {
          // The socket is gone; close() clears the timer.
        }
      }, this.#keepaliveMs);
      this.#timer.unref?.();
    }
    this.#pump().catch(() => {});
  }

  async #pump() {
    try {
      for (;;) {
        const header = await this.#reader.read(4, this.#idleTimeoutMs);
        const length = header.readUInt32BE(0);
        if (length < 1 || length > this.#maxReceive) throw new SealedError('size');
        const body = await this.#reader.read(length + TAG_BYTES, this.#frameTimeoutMs);
        const counter = this.#received++;
        const decipher = createDecipheriv('aes-256-gcm', this.#receiveKey, nonce(counter),
          { authTagLength: TAG_BYTES });
        decipher.setAAD(additionalData(header, this.#receiveDirection, counter), { plaintextLength: length });
        decipher.setAuthTag(body.subarray(length));
        let plaintext;
        try {
          plaintext = Buffer.concat([decipher.update(body.subarray(0, length)), decipher.final()]);
        } catch {
          throw new SealedError('auth');
        }
        let message;
        try {
          message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
        } catch {
          throw new SealedError('json');
        }
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new SealedError('json');
        if (isControl(message)) {
          this.oncontrol?.();
          continue;
        }
        this.onmessage?.(message);
      }
    } catch {
      this.close();
    }
  }
}

/**
 * Connects to a sealed listener. Rejects with a SealedError when the peer
 * cannot prove it holds the same key. Wire `onmessage` and then call
 * `listen()` to start reading; nothing is read before that.
 */
export async function connectSealed({
  host, port, role, key,
  handshakeTimeoutMs = 10000, frameTimeoutMs = DEFAULT_FRAME_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, keepaliveMs = DEFAULT_KEEPALIVE_MS,
}) {
  const secret = typeof key === 'string' ? Buffer.from(key, 'base64url') : key;
  if (typeof host !== 'string' || !Number.isInteger(port) || port < 1 || port > 65535
    || typeof role !== 'string' || !ROLE.test(role)
    || !Buffer.isBuffer(secret) || secret.length !== KEY_BYTES) {
    throw new TypeError('Invalid sealed connection settings.');
  }
  const socket = connect({ host, port });
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 30000);
  const reader = new Reader(socket, bufferLimit(MAX_REPLY_BYTES));
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const client = ephemeral();
    const base = helloKey(secret);
    const roleBytes = Buffer.from(role, 'latin1');
    socket.write(Buffer.concat([
      MAGIC, Buffer.from([VERSION]), Buffer.from([roleBytes.length]), roleBytes, client.publicKey,
      helloMac(base, CLIENT_LABEL, role, client.publicKey),
    ]));
    const reply = await reader.read(SERVER_HELLO_BYTES, handshakeTimeoutMs);
    if (!reply.subarray(0, 4).equals(MAGIC) || reply[4] !== VERSION) throw new SealedError('hello');
    const serverPublic = reply.subarray(5, 5 + KEY_BYTES);
    const serverMac = reply.subarray(5 + KEY_BYTES);
    const expected = helloMac(base, SERVER_LABEL, role, client.publicKey, serverPublic);
    if (!timingSafeEqual(expected, serverMac)) throw new SealedError('auth');
    const shared = sharedSecret(client.privateKey, serverPublic);
    const keys = sessionKeys(secret, shared, transcript(role, client.publicKey, serverPublic));
    return new Connection(socket, reader, {
      sendKey: keys.clientToServer, receiveKey: keys.serverToClient,
      sendDirection: 0, receiveDirection: 1,
      frameTimeoutMs, idleTimeoutMs, keepaliveMs,
      maxSend: MAX_REQUEST_BYTES, maxReceive: MAX_REPLY_BYTES,
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/**
 * Opens a sealed listener. `lookupKey(role)` returns that role's 32-byte key
 * or undefined; `onConnection(connection, role)` runs after authentication.
 * Anything that fails authentication is dropped without a single byte in reply.
 */
export async function openSealedListener({
  host, port = 0, allow, lookupKey, onConnection, onCapacityDrop,
  handshakeTimeoutMs = 5000, frameTimeoutMs = DEFAULT_FRAME_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxConnections = 64, maxPending = 16, maxPerAddress = 8, maxPendingPerAddress = 4,
}) {
  if (typeof host !== 'string' || typeof lookupKey !== 'function' || typeof onConnection !== 'function') {
    throw new TypeError('Invalid sealed listener settings.');
  }
  const allowed = allow ? new Set(allow.map(normalizeAddress)) : null;
  let live = 0;
  let pending = 0;
  // Sockets are tracked by object, not by a counter, so a slot is free as soon
  // as the peer is gone even if its close event has not been delivered yet.
  const tracked = new Map();
  const sockets = new Set();
  const reported = new Map();

  function track(address, socket) {
    let set = tracked.get(address);
    if (!set) {
      set = new Set();
      tracked.set(address, set);
    }
    set.add(socket);
  }

  function untrack(address, socket) {
    const set = tracked.get(address);
    if (!set) return;
    set.delete(socket);
    if (set.size === 0) tracked.delete(address);
  }

  function count(address, state) {
    const set = tracked.get(address);
    if (!set) return 0;
    let value = 0;
    for (const socket of [...set]) {
      if (socket.destroyed || socket.readableEnded) {
        set.delete(socket);
        continue;
      }
      if (socket.sealedState === state) value += 1;
    }
    if (set.size === 0) tracked.delete(address);
    return value;
  }

  // A capacity drop is silent on the wire, so the operator gets one static line
  // naming the reason and the peer address, throttled per reason and address.
  function drop(reason, address) {
    const key = reason + '|' + address;
    const now = Date.now();
    const last = reported.get(key);
    if (last !== undefined && now - last < 60000) return;
    if (reported.size > 1024) reported.clear();
    reported.set(key, now);
    onCapacityDrop?.(reason, address);
  }

  async function accept(socket, address) {
    const reader = new Reader(socket, bufferLimit(MAX_REQUEST_BYTES));
    let authenticated = false;
    try {
      const head = await reader.read(6, handshakeTimeoutMs);
      if (!head.subarray(0, 4).equals(MAGIC) || head[4] !== VERSION) throw new SealedError('hello');
      const roleLength = head[5];
      if (roleLength < 1 || roleLength > ROLE_BYTES) throw new SealedError('hello');
      const role = (await reader.read(roleLength, handshakeTimeoutMs)).toString('latin1');
      if (!ROLE.test(role)) throw new SealedError('hello');
      const clientPublic = Buffer.from(await reader.read(KEY_BYTES, handshakeTimeoutMs));
      const clientMac = await reader.read(MAC_BYTES, handshakeTimeoutMs);
      const secret = lookupKey(role);
      const known = Buffer.isBuffer(secret) && secret.length === KEY_BYTES;
      // An unknown role costs the same work as a wrong key, so the reply timing
      // says nothing about which role names exist.
      const base = helloKey(known ? secret : randomBytes(KEY_BYTES));
      const proof = timingSafeEqual(helloMac(base, CLIENT_LABEL, role, clientPublic), clientMac);
      if (!known || !proof) throw new SealedError('auth');
      // Checked after the peer's first flight, so a connection that closed a
      // moment ago has been reaped and a restart is not refused. It happens
      // before the server hello, so a capacity drop looks like silence.
      if (count(address, 'authenticated') >= maxPerAddress) {
        drop('limit for this address', address);
        throw new SealedError('capacity');
      }
      const server = ephemeral();
      // Derive before replying, so a peer that sent an unusable key point gets silence.
      const shared = sharedSecret(server.privateKey, clientPublic);
      const keys = sessionKeys(secret, shared, transcript(role, clientPublic, server.publicKey));
      socket.write(Buffer.concat([
        MAGIC, Buffer.from([VERSION]), server.publicKey,
        helloMac(base, SERVER_LABEL, role, clientPublic, server.publicKey),
      ]));
      socket.sealedState = 'authenticated';
      authenticated = true;
      pending -= 1;
      const connection = new Connection(socket, reader, {
        sendKey: keys.serverToClient, receiveKey: keys.clientToServer,
        sendDirection: 1, receiveDirection: 0,
        frameTimeoutMs, idleTimeoutMs, keepaliveMs: 0,
        maxSend: MAX_REPLY_BYTES, maxReceive: MAX_REQUEST_BYTES,
      });
      // A keepalive from the peer is answered so an idle session stays alive.
      connection.oncontrol = () => connection.send({ control: KEEPALIVE });
      await onConnection(connection, role);
      connection.listen();
    } finally {
      if (!authenticated) pending -= 1;
    }
  }

  const server = createServer({ allowHalfOpen: false }, socket => {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);
    const address = normalizeAddress(socket.remoteAddress) ?? '';
    if (allowed && !allowed.has(address)) {
      socket.destroy();
      return;
    }
    if (live >= maxConnections) {
      drop('connection limit', address);
      socket.destroy();
      return;
    }
    if (pending >= maxPending) {
      drop('unauthenticated limit', address);
      socket.destroy();
      return;
    }
    if (count(address, 'pending') >= maxPendingPerAddress) {
      drop('unauthenticated limit for this address', address);
      socket.destroy();
      return;
    }
    live += 1;
    pending += 1;
    socket.sealedState = 'pending';
    track(address, socket);
    sockets.add(socket);
    socket.once('close', () => {
      live -= 1;
      untrack(address, socket);
      sockets.delete(socket);
    });
    accept(socket, address).catch(() => socket.destroy());
  });
  server.maxConnections = maxConnections + maxPending + 8;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    server.close();
    throw error;
  }
  const bound = server.address().port;
  return {
    url: sealedUrl(host, bound),
    port: bound,
    close: () => new Promise(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
