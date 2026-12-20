import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../bin/mailbox-cli.mjs', import.meta.url));

function run(args, env) {
  const child = spawn(process.execPath, [entry, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let errs = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { errs += chunk; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  return { exited, output: () => out, errors: () => errs };
}

test('conformance passes every check with no key and no network', async () => {
  // Only PATH is passed: no key, no relay URL, no state file. A peer must be
  // able to prove it conforms before it has anything configured.
  const result = run(['conformance'], { PATH: process.env.PATH });
  assert.equal(await result.exited, 0, result.errors() + result.output());
  const lines = result.output().split('\n').filter(Boolean);
  const checks = lines.filter(line => line.startsWith('ok '));
  assert.equal(checks.length, 13, result.output());
  assert.equal(lines.some(line => line.startsWith('not ok')), false);
  assert.match(result.output(), /13 checks, 13 passed, 0 failed/);
  assert.match(result.output(), /no network, no key needed/);
});

test('conformance names the contract clauses it covers', async () => {
  const result = run(['conformance'], { PATH: process.env.PATH });
  assert.equal(await result.exited, 0, result.errors());
  for (const clause of [
    'topics are derived from the key',
    'differ by direction',
    'opens with the same plaintext',
    'reassembles in order',
    'refused by the other',
    'refused',
    'duplicate message is delivered once',
    'missing sequence is reported as a gap',
    'older than the replay window',
    'replay window is longer than the relay retention',
    'above the size limit',
    'fits the relay inline limit',
    'failed publish spends its sequence number',
  ]) {
    assert.match(result.output(), new RegExp(clause.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'missing check: ' + clause);
  }
});
