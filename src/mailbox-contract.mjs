import { z } from 'zod';

// A mailbox message is published as a series of small relay messages. The
// relay inlines a body of about 4 KB and silently turns anything larger into
// a short-lived attachment, so every sealed envelope stays well below that.

export const MAILBOX_PROTOCOL = 1;
export const DIRECTIONS = ['dot-to-builder', 'builder-to-dot'];
export const INLINE_MESSAGE_BYTES = 4096;
export const ENVELOPE_BUDGET_BYTES = 3800;
export const CHUNK_BYTES = 2500;
export const MAX_PAYLOAD_BYTES = 131072;
export const MAX_PARTS = 64;
export const RETENTION_MS = 12 * 60 * 60 * 1000;
export const REPLAY_WINDOW_MS = 13 * 60 * 60 * 1000;
export const FUTURE_SKEW_MS = 5 * 60 * 1000;
export const INCOMPLETE_TIMEOUT_MS = 15 * 60 * 1000;
export const ROLES = ['dot', 'builder'];

const opposite = { dot: 'builder', builder: 'dot' };

export function directionFor(role, side) {
  if (!ROLES.includes(role)) throw new TypeError('Unknown mailbox role.');
  return side === 'out' ? role + '-to-' + opposite[role] : opposite[role] + '-to-' + role;
}

export function peerRole(role) {
  if (!ROLES.includes(role)) throw new TypeError('Unknown mailbox role.');
  return opposite[role];
}

const text = max => z.string().min(1).max(max).refine(
  value => value.isWellFormed() && value.trim().length > 0
    && !/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\u200c\u200d]/g, '')),
  'Use printable non-empty text or line breaks.',
);

const cursor = z.string().max(64).regex(/^(all|[A-Za-z0-9_-]{1,64})$/);

export const mailboxSchema = {
  send: z.strictObject({ body: text(65536) }),
  list: z.strictObject({ since: cursor.optional(), limit: z.int().min(1).max(25).default(10) }),
};
