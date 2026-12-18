import { randomUUID } from 'node:crypto';
import { InboxError } from './errors.mjs';

const iso = value => value === null ? null : new Date(value).toISOString();

export class TeamInbox {
  #db;
  #now;

  constructor(db, now) {
    this.#db = db;
    this.#now = now;
    this.#write(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS team_schema (
          id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL
        ) STRICT;
        INSERT INTO team_schema VALUES (1, 1) ON CONFLICT (id) DO NOTHING;
      `);
      const { version } = db.prepare('SELECT version FROM team_schema WHERE id = 1').get();
      if (version !== 1 && version !== 2) {
        throw new InboxError('unsupported_team_schema');
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS team_messages (
          id TEXT PRIMARY KEY,
          sender TEXT NOT NULL,
          request TEXT NOT NULL,
          recipient TEXT NOT NULL,
          body TEXT NOT NULL,
          sent INTEGER NOT NULL,
          UNIQUE (sender, request)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS team_tasks (
          id TEXT PRIMARY KEY,
          creator TEXT NOT NULL,
          request TEXT NOT NULL,
          assignee TEXT NOT NULL,
          title TEXT NOT NULL,
          details TEXT,
          not_before INTEGER,
          due INTEGER,
          created INTEGER NOT NULL,
          lease TEXT,
          expires INTEGER,
          completion_lease TEXT,
          completed INTEGER,
          outcome TEXT CHECK (outcome IN ('done', 'failed')),
          completion_note TEXT,
          UNIQUE (creator, request)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS team_sequence (
          actor TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('message', 'task')),
          seq INTEGER NOT NULL,
          PRIMARY KEY (actor, kind)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS team_feed (
          actor TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('message', 'task')),
          target TEXT NOT NULL,
          seq INTEGER NOT NULL,
          PRIMARY KEY (actor, kind, target),
          UNIQUE (actor, kind, seq)
        ) STRICT;
      `);
      if (version === 1) {
        db.exec('ALTER TABLE team_tasks ADD COLUMN claim_request TEXT');
        db.exec('UPDATE team_schema SET version = 2 WHERE id = 1');
      }
    });
  }

  #write(change) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = change();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #publish(kind, target, ...parties) {
    const sequence = this.#db.prepare(`
      INSERT INTO team_sequence (actor, kind, seq) VALUES (?, ?, 1)
      ON CONFLICT (actor, kind) DO UPDATE SET seq = seq + 1 RETURNING seq
    `);
    const feed = this.#db.prepare(`
      INSERT INTO team_feed (actor, kind, target, seq) VALUES (?, ?, ?, ?)
      ON CONFLICT (actor, kind, target) DO UPDATE SET seq = excluded.seq
    `);
    for (const actor of new Set(parties)) {
      feed.run(actor, kind, target, sequence.get(actor, kind).seq);
    }
  }

  #page(rows, { afterId, limit }, view) {
    const page = rows.slice(0, limit);
    return { items: page.map(view), afterId: page.at(-1)?.seq ?? afterId, hasMore: rows.length > limit };
  }

  sendMessage(sender, { requestId, recipient, body }) {
    return this.#write(() => {
      const match = this.#db.prepare('SELECT * FROM team_messages WHERE sender = ? AND request = ?').get(sender, requestId);
      if (match) {
        if (match.recipient !== recipient || match.body !== body) throw new InboxError('conflict');
        return { messageId: match.id, sentAt: iso(match.sent), created: false };
      }
      const messageId = randomUUID();
      const sent = this.#now();
      this.#db.prepare('INSERT INTO team_messages VALUES (?, ?, ?, ?, ?, ?)')
        .run(messageId, sender, requestId, recipient, body, sent);
      this.#publish('message', messageId, sender, recipient);
      return { messageId, sentAt: iso(sent), created: true };
    });
  }

  listMessages(actor, page) {
    const rows = this.#db.prepare(`
      SELECT f.seq, m.* FROM team_feed f JOIN team_messages m ON m.id = f.target
      WHERE f.actor = ? AND f.kind = 'message' AND f.seq > ?
        AND (m.sender = ? OR m.recipient = ?)
      ORDER BY f.seq LIMIT ?
    `).all(actor, page.afterId, actor, actor, page.limit + 1);
    return this.#page(rows, page, ({ id, sender, recipient, body, sent }) => ({
      messageId: id, sender, recipient, body, sentAt: iso(sent),
    }));
  }

  createTask(creator, { requestId, assignee, title, details = null, notBeforeMs = null, dueMs = null }) {
    if (notBeforeMs !== null && dueMs !== null && dueMs < notBeforeMs) throw new InboxError('invalid_task_dates');
    return this.#write(() => {
      const previous = this.#db.prepare('SELECT * FROM team_tasks WHERE creator = ? AND request = ?').get(creator, requestId);
      if (previous) {
        if (previous.assignee !== assignee || previous.title !== title || previous.details !== details
            || previous.not_before !== notBeforeMs || previous.due !== dueMs) throw new InboxError('conflict');
        return { taskId: previous.id, createdAt: iso(previous.created), created: false };
      }
      const taskId = randomUUID();
      const created = this.#now();
      this.#db.prepare(`
        INSERT INTO team_tasks (id, creator, request, assignee, title, details, not_before, due, created)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(taskId, creator, requestId, assignee, title, details, notBeforeMs, dueMs, created);
      this.#publish('task', taskId, creator, assignee);
      return { taskId, createdAt: iso(created), created: true };
    });
  }

  listTasks(actor, page) {
    const now = this.#now();
    const rows = this.#db.prepare(`
      SELECT f.seq, t.* FROM team_feed f JOIN team_tasks t ON t.id = f.target
      WHERE f.actor = ? AND f.kind = 'task' AND f.seq > ?
        AND (t.creator = ? OR t.assignee = ?)
        AND (NOT ? OR (t.assignee = ? AND t.completed IS NULL
          AND (t.not_before IS NULL OR t.not_before <= ?) AND (t.expires IS NULL OR t.expires <= ?)))
      ORDER BY f.seq LIMIT ?
    `).all(actor, page.afterId, actor, actor, page.eligibleOnly ? 1 : 0, actor, now, now, page.limit + 1);
    return this.#page(rows, page, row => {
      const claimExpiresAt = row.completed === null && row.expires !== null && row.expires > now
        ? iso(row.expires) : null;
      return {
        taskId: row.id, creator: row.creator, assignee: row.assignee, title: row.title, details: row.details,
        notBeforeAt: iso(row.not_before), dueAt: iso(row.due), createdAt: iso(row.created),
        status: row.completed !== null ? 'completed' : claimExpiresAt ? 'claimed' : 'queued',
        claimExpiresAt,
        completion: row.completed === null ? null : {
          assignee: row.assignee, outcome: row.outcome, note: row.completion_note, completedAt: iso(row.completed),
        },
      };
    });
  }

  #assigned(actor, taskId) {
    const row = this.#db.prepare('SELECT * FROM team_tasks WHERE id = ? AND (creator = ? OR assignee = ?)')
      .get(taskId, actor, actor);
    if (!row) throw new InboxError('not_found');
    if (row.assignee !== actor) throw new InboxError('not_assignee');
    return row;
  }

  claimTask(actor, { taskId, requestId, ttlSeconds }) {
    return this.#write(() => {
      const row = this.#assigned(actor, taskId);
      const now = this.#now();
      if (row.completed !== null) throw new InboxError('task_completed');
      if (row.not_before !== null && row.not_before > now) throw new InboxError('not_yet_eligible');
      if (row.expires !== null && row.expires > now) {
        if (row.claim_request !== requestId) throw new InboxError('already_claimed');
        return { taskId, leaseId: row.lease, expiresAt: iso(row.expires) };
      }
      const leaseId = randomUUID();
      const expires = now + ttlSeconds * 1000;
      this.#db.prepare('UPDATE team_tasks SET lease = ?, expires = ?, claim_request = ? WHERE id = ?')
        .run(leaseId, expires, requestId, taskId);
      this.#publish('task', taskId, row.creator, actor);
      return { taskId, leaseId, expiresAt: iso(expires) };
    });
  }

  releaseTask(actor, { taskId, leaseId }) {
    return this.#write(() => {
      const row = this.#assigned(actor, taskId);
      if (row.completed !== null) throw new InboxError('task_completed');
      if (row.expires === null || row.expires <= this.#now()) return { released: false };
      if (row.lease !== leaseId) throw new InboxError('lease_not_active');
      this.#db.prepare('UPDATE team_tasks SET lease = NULL, expires = NULL, claim_request = NULL WHERE id = ?').run(taskId);
      this.#publish('task', taskId, row.creator, actor);
      return { released: true };
    });
  }

  completeTask(actor, { taskId, leaseId, outcome, note = null }) {
    return this.#write(() => {
      const row = this.#assigned(actor, taskId);
      if (row.completed !== null) {
        if (row.completion_lease !== leaseId) throw new InboxError('lease_not_active');
        if (row.outcome !== outcome || row.completion_note !== note) throw new InboxError('conflict');
        return { taskId, completedAt: iso(row.completed) };
      }
      const now = this.#now();
      if (row.lease !== leaseId || row.expires === null || row.expires <= now) {
        throw new InboxError('lease_not_active');
      }
      this.#db.prepare(`
        UPDATE team_tasks SET completed = ?, outcome = ?, completion_note = ?, completion_lease = ?,
          lease = NULL, expires = NULL, claim_request = NULL WHERE id = ?
      `).run(now, outcome, note, leaseId, taskId);
      this.#publish('task', taskId, row.creator, actor);
      return { taskId, completedAt: iso(now) };
    });
  }
}
