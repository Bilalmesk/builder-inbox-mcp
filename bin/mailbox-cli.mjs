#!/usr/bin/env node
import { DEFAULT_RELAY_URL, describe, settings } from '../src/mailbox-config.mjs';
import { Mailbox } from '../src/mailbox.mjs';
import { mailboxKeyBytes } from '../src/mailbox-seal.mjs';
import { Relay } from '../src/mailbox-relay.mjs';

const USAGE = [
  'Usage: node bin/mailbox-cli.mjs send <text>',
  '       node bin/mailbox-cli.mjs read [--wait SECONDS] [--limit N] [--json]',
  '       node bin/mailbox-cli.mjs check',
  '       node bin/mailbox-cli.mjs conformance',
  '',
  'A plain command-line client for the mailbox, for trying a relay or a key',
  'without an MCP client. `send` publishes one message. `read` prints every',
  'message the relay still holds on the inbound topic, with its plaintext, and',
  'keeps no record, so running it twice shows the same messages twice. It waits',
  'up to six seconds for the first message and three seconds more, because a',
  'relay can take a moment to show what was just published; --no-wait asks once',
  'and returns. `check`',
  'prints the derived topics and publishes nothing. `conformance` runs the',
  'contract checks in this process against a local relay: no key, no network and',
  'no other side needed, one line per check, and a non-zero exit on any failure.',
  '',
  'Environment:',
  '  BUILDER_INBOX_MAILBOX_ROLE      dot or builder (required)',
  '  BUILDER_INBOX_MAILBOX_KEY       43-character base64url mailbox key',
  '  BUILDER_INBOX_MAILBOX_KEY_FILE  file holding that key instead',
  '  BUILDER_INBOX_MAILBOX_URL       relay base URL (default ' + DEFAULT_RELAY_URL + ')',
].join('\n');

function fail(message) {
  process.stderr.write(message + '\n');
  process.exit(1);
}

const argv = process.argv.slice(2);
if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(USAGE + '\n');
  process.exit(argv.length === 0 ? 1 : 0);
}

const command = argv[0];
if (!['send', 'read', 'check', 'conformance'].includes(command)) {
  fail('Unknown command "' + command + '". Run with --help.');
}

if (command === 'conformance') {
  const { runConformance } = await import('./mailbox-conformance.mjs');
  const result = await runConformance();
  process.exit(result.failures.length === 0 ? 0 : 1);
}

const config = settings(process.env, fail);
const relay = new Relay({ baseUrl: config.url });
// read keeps nothing, so a second run shows the same messages rather than an
// empty page. send needs a state file only to remember what it has seen.
const mailbox = new Mailbox({
  role: config.role, key: mailboxKeyBytes(config.key), relay,
  statePath: command === 'send' ? config.statePath : undefined,
});

function printTopics() {
  process.stdout.write('role: ' + config.role + '\n');
  process.stdout.write('relay: ' + relay.baseUrl + '\n');
  process.stdout.write('sends to: ' + mailbox.topics.outbound + '\n');
  process.stdout.write('reads from: ' + mailbox.topics.inbound + '\n');
}

try {
  if (command === 'check') {
    printTopics();
  } else if (command === 'send') {
    const text = argv.slice(1).join(' ');
    if (text === '') fail('Give the message to send.');
    const sent = await mailbox.send(text);
    printTopics();
    process.stdout.write('sent: message ' + sent.messageId + ', parts ' + sent.parts
      + ', sequence ' + sent.sequence + '\n');
    process.stdout.write('relay ids: ' + sent.relayIds.join(', ') + '\n');
  } else {
    const json = argv.includes('--json');
    const limitAt = argv.indexOf('--limit');
    const limit = limitAt === -1 ? 50 : Number(argv[limitAt + 1]);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) fail('--limit takes a number from 1 to 500.');
    const waitAt = argv.indexOf('--wait');
    const wait = argv.includes('--no-wait') ? 0 : (waitAt === -1 ? 6 : Number(argv[waitAt + 1]));
    if (!Number.isFinite(wait) || wait < 0 || wait > 120) fail('--wait takes a number of seconds from 0 to 120.');
    // A relay can trail a publish by a second or two, so an immediate poll is a
    // false negative, and a poll that returns an older message can miss the one
    // that just arrived behind it. Wait for the first message, then poll once
    // more a second later; the seen set keeps the second poll to the new ones.
    const deadline = Date.now() + wait * 1000;
    const shown = [];
    let page;
    let pollsAfterFirst = 0;
    for (;;) {
      page = await mailbox.list({ since: 'all', limit });
      shown.push(...page.items);
      if (shown.length > 0) {
        pollsAfterFirst += 1;
        if (pollsAfterFirst >= 3) break;
      }
      if (Date.now() >= deadline) break;
      // The relay can take about two seconds to show a publish, so the polls
      // after the first message are spaced to outlast that.
      await new Promise(resolve => setTimeout(resolve, shown.length > 0 ? 1500 : 1000));
    }
    page = { ...page, items: shown };
    if (json) {
      process.stdout.write(JSON.stringify({ items: page.items, skipped: page.skipped, gaps: page.gaps, topics: page.topics }, null, 2) + '\n');
    } else {
      printTopics();
      for (const item of page.items) {
        process.stdout.write('\n--- message ' + item.messageId + ' | sequence ' + item.sequence
          + ' | parts ' + item.parts + ' | sent ' + item.sentAt + '\n');
        process.stdout.write(item.body + '\n');
      }
      process.stdout.write('\n' + page.items.length + ' message(s), ' + page.skipped
        + ' not for this role, ' + page.gaps.length + ' gap(s)\n');
      if (page.items.length === 0) {
        process.stdout.write('Nothing is waiting in ' + page.topics.inbound + '.\n');
      }
    }
  }
} catch (error) {
  fail(describe(error));
}
