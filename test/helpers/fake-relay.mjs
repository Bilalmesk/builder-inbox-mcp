import { createServer } from 'node:http';

// A local stand-in for an ntfy-compatible relay: publish one text message to a
// topic, poll a topic for everything after a cursor. It also records what it
// was asked to store, so a test can replay or drop individual messages.
export async function fakeRelay({ messageLimit = 4096 } = {}) {
  const topics = new Map();
  const state = {
    published: 0,
    requests: 0,
    rateLimit: null,
  };
  let counter = 0;

  const server = createServer(async (req, res) => {
    state.requests += 1;
    const url = new URL(req.url, 'http://relay.invalid');
    const parts = url.pathname.split('/').filter(Boolean);
    const topic = decodeURIComponent(parts[0] ?? '');
    if (state.rateLimit && state.rateLimit.times > 0) {
      state.rateLimit.times -= 1;
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'retry-after': String(state.rateLimit.retryAfter ?? 0),
        ratelimit: state.rateLimit.limit === 'messages' ? '"messages";r=0;t=86400' : '"requests";r=0;t=1',
      });
      res.end(JSON.stringify({ code: 42901, error: 'limit reached' }));
      return;
    }
    if (req.method === 'POST' && parts.length === 1) {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (Buffer.byteLength(body) > messageLimit) {
        // What the real relay does with an oversized body: it stores it as an
        // attachment and replaces the body with a notice.
        const id = 'att' + String(++counter).padStart(9, '0');
        const entry = { id, time: Math.floor(Date.now() / 1000), message: 'You received a file: attachment.txt', attachment: { name: 'attachment.txt' } };
        topics.set(topic, [...(topics.get(topic) ?? []), entry]);
        state.published += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...entry, event: 'message', topic }));
        return;
      }
      const id = 'msg' + String(++counter).padStart(9, '0');
      const entry = { id, time: Math.floor(Date.now() / 1000), message: body };
      topics.set(topic, [...(topics.get(topic) ?? []), entry]);
      state.published += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...entry, event: 'message', topic }));
      return;
    }
    if (req.method === 'GET' && parts[1] === 'json') {
      const since = url.searchParams.get('since') ?? 'all';
      const list = topics.get(topic) ?? [];
      let slice;
      if (since === 'all') {
        slice = list;
      } else {
        const index = list.findIndex(entry => entry.id === since);
        slice = index === -1 ? [] : list.slice(index + 1);
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
      res.end(slice.map(entry => JSON.stringify({ ...entry, event: 'message', topic }) + '\n').join(''));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  return {
    baseUrl,
    state,
    messages: topic => (topics.get(topic) ?? []).map(entry => ({ ...entry })),
    inject(topic, entry) {
      const id = entry.id ?? 'inj' + String(++counter).padStart(9, '0');
      const stored = { id, time: entry.time ?? Math.floor(Date.now() / 1000), message: entry.message };
      topics.set(topic, [...(topics.get(topic) ?? []), stored]);
      return stored;
    },
    remove(topic, id) {
      topics.set(topic, (topics.get(topic) ?? []).filter(entry => entry.id !== id));
    },
    clear(topic) { topics.delete(topic); },
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}
