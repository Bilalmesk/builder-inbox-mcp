// A thin client for an ntfy-compatible relay. Only two operations matter to a
// mailbox: publish one small text message to a topic, and poll a topic for
// everything published after a cursor.

export class RelayError extends Error {
  constructor(code, { retryAfterMs, limit, status } = {}) {
    super(code);
    this.name = 'RelayError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.limit = limit;
    this.status = status;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class Relay {
  #base;
  #fetch;
  #timeoutMs;

  constructor({ baseUrl, fetch: fetchImpl, timeoutMs = 15000 }) {
    const base = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
    if (!/^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s?#]*)?$/.test(base)) {
      throw new TypeError('Set an http or https relay URL.');
    }
    this.#base = base;
    this.#fetch = fetchImpl ?? globalThis.fetch;
    if (typeof this.#fetch !== 'function') throw new TypeError('No fetch implementation available.');
    this.#timeoutMs = timeoutMs;
  }

  get baseUrl() { return this.#base; }

  async #request(url, init) {
    let response;
    try {
      response = await this.#fetch(url, { ...init, signal: AbortSignal.timeout(this.#timeoutMs) });
    } catch {
      throw new RelayError('unreachable');
    }
    if (response.ok) return response;
    if (response.status === 429) {
      const limits = response.headers.get('ratelimit') ?? '';
      const retryAfter = Number(response.headers.get('retry-after'));
      throw new RelayError('rate_limited', {
        retryAfterMs: Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : 5000,
        limit: /"messages";\s*r=\d+/.test(limits) ? 'messages' : 'requests',
      });
    }
    throw new RelayError('relay_rejected', { status: response.status });
  }

  async publish(topic, body) {
    const response = await this.#request(this.#base + '/' + encodeURIComponent(topic), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body,
    });
    let value;
    try {
      value = await response.json();
    } catch {
      throw new RelayError('relay_rejected');
    }
    // The relay turns an oversized body into an attachment with a shorter
    // lifetime and a replaced body. That must never pass silently.
    if (!value || typeof value.id !== 'string' || value.attachment) throw new RelayError('body_too_large');
    return { id: value.id, time: Number(value.time) || 0 };
  }

  async poll(topic, since = 'all', { retry = true } = {}) {
    const url = this.#base + '/' + encodeURIComponent(topic) + '/json?poll=1&since=' + encodeURIComponent(since);
    let response;
    try {
      response = await this.#request(url);
    } catch (error) {
      if (error.code === 'rate_limited' && retry && error.limit !== 'messages' && error.retryAfterMs <= 30000) {
        await sleep(error.retryAfterMs + 50);
        response = await this.#request(url);
      } else {
        throw error;
      }
    }
    const text = await response.text();
    const messages = [];
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (!value || value.event !== 'message' || typeof value.id !== 'string') continue;
      messages.push({ id: value.id, time: Number(value.time) || 0, message: typeof value.message === 'string' ? value.message : '' });
    }
    return messages;
  }
}
