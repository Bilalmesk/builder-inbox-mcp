import { z } from 'zod';

const actorId = z.string().min(1).max(32).regex(/^[a-z0-9][a-z0-9-]*$/)
  .refine(id => id !== 'dot' && id !== 'builder');
const capability = z.enum(['messages:read', 'messages:send', 'tasks:read', 'tasks:create', 'tasks:work']);
const capabilities = z.array(capability).min(1).max(5).refine(items =>
  new Set(items).size === items.length && (!items.includes('tasks:work') || items.includes('tasks:read')));
const actor = { id: actorId, capabilities };
const tokenEnv = z.string().min(26).max(64).regex(/^BUILDER_INBOX_TEAM_TOKEN_[A-Z0-9_]+$/);
const tokenMap = z.array(z.strictObject({ ...actor, tokenEnv })).min(1).max(32);
export const teamMembersSchema = z.array(z.strictObject({ ...actor, token: z.string().length(43) })).min(1).max(32);

export function readTeamRoster(raw, env) {
  if (raw === undefined) return undefined;
  try {
    if (raw.length > 12000) throw new Error();
    const entries = tokenMap.parse(JSON.parse(raw));
    if (new Set(entries.map(member => member.tokenEnv)).size !== entries.length) throw new Error();
    return entries.map(({ id, tokenEnv: key, capabilities: caps }) => ({ id, capabilities: caps, token: env[key] }));
  } catch {
    throw new TypeError('Invalid team roster configuration.');
  }
}

const text = max => z.string().min(1).max(max).refine(
  value => value.isWellFormed() && value.trim().length > 0
    && !/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\u200c\u200d]/g, '')),
  'Use printable non-empty text or line breaks.',
);
const utc = z.string().max(24).regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/)
  .refine(value => {
    const epoch = Date.parse(value);
    if (!Number.isFinite(epoch)) return false;
    return new Date(epoch).toISOString() === (value.length === 20 ? value.slice(0, -1) + '.000Z' : value);
  }, 'Use a valid calendar time in UTC ending in Z.')
  .transform(Date.parse);
const uuid = z.uuidv4().transform(value => value.toLowerCase());
const createKey = { requestId: uuid };
const taskKey = { taskId: uuid };
const lease = { ...taskKey, leaseId: uuid };
const page = { afterId: z.int().min(0).default(0), limit: z.int().min(1).max(25).default(10) };

export const teamSchema = {
  sendMessage: z.strictObject({ ...createKey, recipient: actorId, body: text(2000) }),
  listMessages: z.strictObject(page),
  createTask: z.strictObject({
    ...createKey, assignee: actorId, title: text(120), details: text(2000).optional(),
    notBeforeAt: utc.optional(), dueAt: utc.optional(),
  }),
  listTasks: z.strictObject({ ...page, eligibleOnly: z.boolean().default(false) }),
  claim: z.strictObject({ ...taskKey, ...createKey, ttlSeconds: z.int().min(1).max(900) }),
  release: z.strictObject(lease),
  complete: z.strictObject({ ...lease, outcome: z.enum(['done', 'failed']), note: text(1200).optional() }),
};
