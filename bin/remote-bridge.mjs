#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { connectSealed, sealedUrl } from '../src/sealed.mjs';

const MAX_LINE = 1048576;
const USAGE = [
  'Usage: node bin/remote-bridge.mjs [--check]',
  '',
  'Runs the remote Builder Inbox as a stdio MCP server for a local client.',
  '',
  'Environment:',
  '  BUILDER_INBOX_REMOTE_HOST      IP address of the inbox host (required)',
  '  BUILDER_INBOX_REMOTE_PORT      sealed port (default 8766)',
  '  BUILDER_INBOX_REMOTE_ROLE      role this client acts as (default dot)',
  '  BUILDER_INBOX_REMOTE_KEY       43-character base64url role key',
  '  BUILDER_INBOX_REMOTE_KEY_FILE  file holding that key instead',
  '',
  '--check connects once, prints the tools this role can see, and exits.',
].join('\n');

function fail(message) {
  process.stderr.write(message + '\n');
  process.exit(1);
}

function settings(env) {
  const host = env.BUILDER_INBOX_REMOTE_HOST;
  const rawPort = env.BUILDER_INBOX_REMOTE_PORT ?? '8766';
  const role = env.BUILDER_INBOX_REMOTE_ROLE ?? 'dot';
  const port = Number(rawPort);
  if (typeof host !== 'string' || host === '') fail('Set BUILDER_INBOX_REMOTE_HOST to the inbox host address.');
  if (!/^\d{1,5}$/.test(rawPort) || port < 1 || port > 65535) fail('Set BUILDER_INBOX_REMOTE_PORT to a port number.');
  let key = env.BUILDER_INBOX_REMOTE_KEY;
  const file = env.BUILDER_INBOX_REMOTE_KEY_FILE;
  if (file !== undefined && file !== '') {
    try {
      key = readFileSync(file, 'utf8').trim();
    } catch {
      fail('Could not read BUILDER_INBOX_REMOTE_KEY_FILE.');
    }
  }
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key)) {
    fail('Set BUILDER_INBOX_REMOTE_KEY to the 43-character role key.');
  }
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(role)) fail('Set BUILDER_INBOX_REMOTE_ROLE to a role name.');
  return { host, port, role, key };
}

function describe(error) {
  if (error?.code === 'ECONNREFUSED') return 'Nothing is listening at that address.';
  if (error?.code === 'hello') return 'The address answered, but not as a Builder Inbox.';
  // A refused key is deliberately silent, so the client cannot tell it apart
  // from a dropped connection.
  return 'The inbox did not accept this connection. Check the role and its key.';
}

async function check(config) {
  const connection = await connectSealed(config);
  const pending = new Map();
  let next = 0;
  connection.onmessage = message => {
    const settle = pending.get(message.id);
    if (settle) {
      pending.delete(message.id);
      settle(message);
    }
  };
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('timeout'));
    }, 15000);
    pending.set(id, message => {
      clearTimeout(timer);
      resolve(message);
    });
    connection.send({ jsonrpc: '2.0', id, method, params });
  });
  connection.listen();
  const initialized = await call('initialize', {
    protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'builder-inbox-bridge-check', version: '0.1.0' },
  });
  if (initialized.error || !initialized.result) throw new Error('initialize');
  connection.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const listed = await call('tools/list', {});
  if (listed.error || !Array.isArray(listed.result?.tools)) throw new Error('tools');
  connection.close();
  return listed.result.tools.map(tool => tool.name);
}

async function bridge(config) {
  const connection = await connectSealed(config);
  let stopping = false;
  connection.onmessage = message => {
    process.stdout.write(JSON.stringify(message) + '\n');
  };
  connection.onclose = () => {
    if (stopping) return;
    process.stderr.write('The inbox connection closed. Restart this MCP server to reconnect.\n');
    process.exit(1);
  };
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line !== '') {
        if (line.length > MAX_LINE) fail('A client message was too large.');
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          fail('A client message was not valid JSON.');
        }
        try {
          connection.send(message);
        } catch (error) {
          if (error?.code !== 'size') fail('The inbox connection closed.');
          // A request this bridge refuses locally still gets an answer, so one
          // oversized call does not end the session.
          if (message && typeof message === 'object' && message.id !== undefined) {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'Request too large.' },
            }) + '\n');
          }
        }
      }
      index = buffer.indexOf('\n');
    }
    if (buffer.length > MAX_LINE) fail('A client message was too large.');
  });
  process.stdin.on('end', () => {
    stopping = true;
    connection.close();
    process.exit(0);
  });
  connection.listen();
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(USAGE + '\n');
  process.exit(0);
}
const config = settings(process.env);
const address = sealedUrl(config.host, config.port);
try {
  if (argv.includes('--check')) {
    const tools = await check(config);
    process.stdout.write('Connected to ' + address + ' as ' + config.role + '.\n');
    process.stdout.write('Tools: ' + (tools.length === 0 ? 'none' : tools.join(', ')) + '\n');
    process.exit(0);
  }
  if (argv.length > 0) fail(USAGE);
  await bridge(config);
} catch (error) {
  fail(describe(error));
}
