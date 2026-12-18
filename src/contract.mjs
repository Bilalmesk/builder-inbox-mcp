import { z } from 'zod';
import { InboxError } from './store.mjs';

const positiveInt = z.int().min(1);
const sha = z.string().length(40).regex(/^[0-9a-f]{40}$/);
const cleanText = max => z.string().max(max).refine(value => !/[\p{Cc}\p{Cf}]/u.test(value), 'Use plain printable text.');
const key = { pr: positiveInt, headSha: sha };
const shaKey = z.strictObject(key);
export const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;
export const validRepo = value => typeof value === 'string' && REPO.exec(value)?.[0] === value
  && !['.', '..'].includes(value.split('/')[1]);
export const schema = {
  handoff: z.strictObject({
    ...key, baseSha: sha, testedTreeSha: sha,
    ciUrl: z.string().max(270),
    checks: z.array(z.strictObject({
      name: z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9 /._:-]*$/),
      status: z.enum(['passed', 'failed', 'skipped']),
    })).min(1).max(24),
    knownRisk: cleanText(500).optional(),
  }),
  list: z.strictObject({
    pr: positiveInt.optional(),
    headSha: sha.optional(),
    beforeId: positiveInt.optional(),
    limit: positiveInt.max(25).default(10),
  }),
  key: shaKey,
  review: z.strictObject({
    ...key, verdict: z.enum(['ready', 'changes_requested', 'blocked']),
    note: cleanText(500).optional(),
  }),
  claim: z.strictObject({ ...key, ttlSeconds: positiveInt.max(900) }),
  release: z.strictObject({ ...key, leaseId: z.uuidv4() }),
};

export function validateHandoff(report, repo) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/([1-9][0-9]{0,19})$/.exec(report.ciUrl);
  // A full literal match also rejects terminal line breaks accepted by JS's $ anchor.
  if (!match || match[0] !== report.ciUrl || match[1].toLowerCase() !== repo) {
    throw new InboxError('invalid_ci_url');
  }
  if (new Set(report.checks.map(check => check.name)).size !== report.checks.length) {
    throw new InboxError('duplicate_check');
  }
  return { ...report, ciUrl: 'https://github.com/' + repo + '/actions/runs/' + match[2] };
}
