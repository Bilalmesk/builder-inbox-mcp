import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { InboxError } from './errors.mjs';
import { TeamInbox } from './team-store.mjs';

export { InboxError };

export class Inbox {
  #db;
  #now;
  constructor(path, { repo, now = Date.now, teamEnabled = false }) {
    this.#now = now;
    this.#db = new DatabaseSync(path, { allowExtension: false, timeout: 3000 });
    try {
      this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;');
      this.#write(() => {
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS configuration (
            id INTEGER PRIMARY KEY CHECK (id = 1), repo TEXT NOT NULL, version INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE IF NOT EXISTS inbox (
            pr INTEGER NOT NULL,
            head TEXT NOT NULL,
            handoff TEXT NOT NULL,
            submitted INTEGER NOT NULL,
            acknowledged INTEGER,
            review TEXT,
            reviewed INTEGER,
            PRIMARY KEY (pr, head)
          ) STRICT;
          CREATE TABLE IF NOT EXISTS claims (
            pr INTEGER PRIMARY KEY,
            head TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('dot', 'builder')),
            lease_id TEXT NOT NULL,
            expires INTEGER NOT NULL,
            FOREIGN KEY (pr, head) REFERENCES inbox (pr, head)
          ) STRICT;
        `);
        const binding = this.#db.prepare('SELECT repo, version FROM configuration WHERE id = 1').get();
        if (binding) {
          if (binding.repo !== repo) throw new InboxError('repo_mismatch');
          if (binding.version !== 1) throw new InboxError('unsupported_schema');
        } else {
          this.#db.prepare('INSERT INTO configuration VALUES (1, ?, 1)').run(repo);
        }
      });
      if (teamEnabled) this.team = new TeamInbox(this.#db, now);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { if (this.#db.isOpen) this.#db.close(); }

  #write(change) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const value = change();
      this.#db.exec('COMMIT');
      return value;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #get({ pr, headSha }) {
    return this.#db.prepare('SELECT * FROM inbox WHERE pr = ? AND head = ?').get(pr, headSha);
  }

  #require(key) {
    const row = this.#get(key);
    if (!row) throw new InboxError('not_found');
    return row;
  }

  send({ pr, headSha, baseSha, testedTreeSha, ciUrl, checks, knownRisk }) {
    const canonicalChecks = checks.map(({ name, status }) => ({ name, status }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const value = JSON.stringify({
      pr, headSha, baseSha, testedTreeSha, ciUrl, checks: canonicalChecks, knownRisk,
    });
    return this.#write(() => {
      const row = this.#get({ pr, headSha });
      if (row) {
        if (row.handoff !== value) throw new InboxError('conflict');
        return { created: false, submittedAt: row.submitted };
      }
      const submittedAt = this.#now();
      this.#db.prepare('INSERT INTO inbox (pr, head, handoff, submitted) VALUES (?, ?, ?, ?)')
        .run(pr, headSha, value, submittedAt);
      return { created: true, submittedAt };
    });
  }

  list({ pr, headSha, limit, beforeId }) {
    const now = this.#now();
    return this.#db.prepare(`
      SELECT i.rowid AS seq, i.*, c.head AS claimed_head, c.role AS claim_role, c.expires
      FROM inbox i LEFT JOIN claims c ON i.pr = c.pr
      WHERE (? IS NULL OR i.pr = ?) AND (? IS NULL OR i.head = ?)
        AND (? IS NULL OR i.rowid < ?)
      ORDER BY i.rowid DESC LIMIT ?
    `).all(pr ?? null, pr ?? null, headSha ?? null, headSha ?? null,
      beforeId ?? null, beforeId ?? null, limit).map(row => ({
      id: row.seq,
      handoff: JSON.parse(row.handoff),
      submittedAt: row.submitted,
      acknowledgedAt: row.acknowledged,
      review: row.review === null ? null : { ...JSON.parse(row.review), reviewedAt: row.reviewed },
      claim: row.expires > now
        ? { headSha: row.claimed_head, role: row.claim_role, expiresAt: row.expires }
        : null,
    }));
  }

  ack(key) {
    return this.#write(() => {
      const row = this.#require(key);
      if (row.acknowledged !== null) return { acknowledgedAt: row.acknowledged };
      const acknowledgedAt = this.#now();
      this.#db.prepare('UPDATE inbox SET acknowledged = ? WHERE pr = ? AND head = ?')
        .run(acknowledgedAt, key.pr, key.headSha);
      return { acknowledgedAt };
    });
  }

  review({ pr, headSha, verdict, note }) {
    const value = JSON.stringify({ verdict, note });
    return this.#write(() => {
      const row = this.#require({ pr, headSha });
      if (row.acknowledged === null) throw new InboxError('not_acknowledged');
      if (row.review !== null) {
        if (row.review !== value) throw new InboxError('conflict');
        return { reviewedAt: row.reviewed };
      }
      const reviewedAt = this.#now();
      this.#db.prepare('UPDATE inbox SET review = ?, reviewed = ? WHERE pr = ? AND head = ?')
        .run(value, reviewedAt, pr, headSha);
      return { reviewedAt };
    });
  }

  #getClaim(pr) {
    return this.#db.prepare('SELECT * FROM claims WHERE pr = ?').get(pr);
  }

  claim(role, { pr, headSha, ttlSeconds }) {
    return this.#write(() => {
      this.#require({ pr, headSha });
      const existing = this.#getClaim(pr);
      const now = this.#now();
      if (existing && existing.expires > now) {
        if (existing.role !== role || existing.head !== headSha) throw new InboxError('already_claimed');
        return { leaseId: existing.lease_id, expiresAt: existing.expires };
      }
      const leaseId = randomUUID();
      const expiresAt = now + ttlSeconds * 1000;
      this.#db.prepare(`
        INSERT INTO claims VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (pr) DO UPDATE SET head=excluded.head, role=excluded.role,
          lease_id=excluded.lease_id, expires=excluded.expires
      `).run(pr, headSha, role, leaseId, expiresAt);
      return { leaseId, expiresAt };
    });
  }

  release(role, { pr, headSha, leaseId }) {
    return this.#write(() => {
      this.#require({ pr, headSha });
      const existing = this.#getClaim(pr);
      if (!existing || !(existing.expires > this.#now())) return { released: false };
      if (existing.role !== role || existing.head !== headSha || existing.lease_id !== leaseId) {
        throw new InboxError('not_claim_owner');
      }
      this.#db.prepare('DELETE FROM claims WHERE pr = ?').run(pr);
      return { released: true };
    });
  }
}
