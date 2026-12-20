import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ROLES } from './mailbox-contract.mjs';
import { MailboxError, validMailboxKey } from './mailbox-seal.mjs';
import { RelayError } from './mailbox-relay.mjs';

export const DEFAULT_RELAY_URL = 'https://ntfy.sh';

// The three settings both entry points share, read the same way so a rig set up
// for one works for the other.
export function settings(env, fail) {
  const role = env.BUILDER_INBOX_MAILBOX_ROLE;
  if (!ROLES.includes(role)) fail('Set BUILDER_INBOX_MAILBOX_ROLE to dot or builder.');
  let key = env.BUILDER_INBOX_MAILBOX_KEY;
  const file = env.BUILDER_INBOX_MAILBOX_KEY_FILE;
  if (file !== undefined && file !== '') {
    try {
      key = readFileSync(file, 'utf8').trim();
    } catch {
      fail('Could not read BUILDER_INBOX_MAILBOX_KEY_FILE.');
    }
  }
  if (!validMailboxKey(key)) fail('Set BUILDER_INBOX_MAILBOX_KEY to a 43-character base64url key.');
  return {
    role,
    key,
    url: env.BUILDER_INBOX_MAILBOX_URL ?? DEFAULT_RELAY_URL,
    statePath: env.BUILDER_INBOX_MAILBOX_STATE ?? join(homedir(), '.builder-inbox', 'mailbox-seen.json'),
  };
}

export function describe(error) {
  if (error instanceof RelayError) {
    if (error.code === 'unreachable') return 'The relay could not be reached.';
    if (error.code === 'rate_limited') {
      return error.limit === 'messages'
        ? 'The relay daily message allowance is used up. Try again after it resets.'
        : 'The relay asked us to slow down. Try again shortly.';
    }
    if (error.code === 'body_too_large') return 'The relay refused the message size.';
    return 'The relay refused the request.';
  }
  if (error instanceof MailboxError) {
    if (error.code === 'too_large') return 'The message is too large for the mailbox.';
    return 'The message could not be sealed.';
  }
  return 'The mailbox is unavailable.';
}
