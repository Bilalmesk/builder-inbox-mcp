import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';
import { normalizeAddress } from './sealed.mjs';
import { openServer } from './server.mjs';
import { readTeamRoster } from './team-contract.mjs';

function checkPrivate(path, kind, uid) {
  const stat = lstatSync(path);
  const directory = kind === 'directory';
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)) {
    throw new Error('Unexpected local data path.');
  }
  if (stat.uid !== uid || (stat.mode & 0o077) !== 0) throw new Error('The local data path must be private.');
}

function checkAncestor(path, uid) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.uid !== uid && stat.uid !== 0)
    || ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)) {
    throw new Error('The local data ancestors must not be replaceable by other users.');
  }
}

function localDatabase(dir) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    throw new Error('The local CLI requires POSIX file ownership and permissions.');
  }
  if (!isAbsolute(dir)) throw new Error('Use an absolute local data path.');
  const uid = process.getuid();
  const clean = resolve(dir);
  const root = parse(clean).root;
  process.umask(0o077);
  let current = root;
  checkAncestor(current, uid);
  for (const part of clean.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    try { checkAncestor(current, uid); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (mkdirError) { if (mkdirError.code !== 'EEXIST') throw mkdirError; }
      checkAncestor(current, uid);
    }
  }
  if (realpathSync(clean) !== clean) throw new Error('Use the canonical directory path.');
  checkPrivate(clean, 'directory', uid);
  const dbPath = join(clean, 'inbox.sqlite');
  for (const path of [dbPath, dbPath + '-wal', dbPath + '-shm', dbPath + '-journal']) {
    try { checkPrivate(path, 'file', uid); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return dbPath;
}

function readRemote(env) {
  const flag = env.BUILDER_INBOX_REMOTE;
  if (flag === undefined || flag === '' || flag === '0' || flag === 'false') return undefined;
  if (flag !== '1' && flag !== 'true') throw new TypeError('Invalid remote mode flag.');
  const host = env.BUILDER_INBOX_REMOTE_HOST;
  if (typeof host !== 'string' || host.trim() !== host || isIP(host) === 0) {
    throw new TypeError('Set an IP address for the remote listener.');
  }
  const rawPort = env.BUILDER_INBOX_REMOTE_PORT ?? '8766';
  const port = Number(rawPort);
  if (!/^\d{1,5}$/.test(rawPort) || rawPort.trim() !== rawPort || port < 1 || port > 65535) {
    throw new TypeError('Invalid remote port.');
  }
  const rawIdle = env.BUILDER_INBOX_REMOTE_IDLE_SECONDS ?? '120';
  const idle = Number(rawIdle);
  if (!/^\d{1,4}$/.test(rawIdle) || idle < 30 || idle > 3600) {
    throw new TypeError('Invalid remote idle timeout.');
  }
  const rawAllow = env.BUILDER_INBOX_REMOTE_ALLOW;
  let allow;
  if (rawAllow !== undefined && rawAllow !== '') {
    const entries = rawAllow.split(',').map(entry => entry.trim());
    if (entries.some(entry => isIP(entry) === 0)) throw new TypeError('Invalid remote allow list.');
    allow = [...new Set(entries.map(normalizeAddress))];
  }
  return { host, port, allow, idleTimeoutMs: idle * 1000 };
}

try {
  const rawPort = process.env.BUILDER_INBOX_PORT ?? '8765';
  if (!/^\d{1,5}$/.test(rawPort) || rawPort.trim() !== rawPort || Number(rawPort) > 65535) {
    throw new TypeError('Invalid port.');
  }
  const dir = process.env.BUILDER_INBOX_DATA_DIR ?? join(homedir(), '.builder-inbox');
  const server = await openServer({
    repo: process.env.BUILDER_INBOX_REPO,
    dotToken: process.env.BUILDER_INBOX_DOT_TOKEN,
    builderToken: process.env.BUILDER_INBOX_BUILDER_TOKEN,
    port: Number(rawPort),
    teamMembers: readTeamRoster(process.env.BUILDER_INBOX_TEAM_ROSTER, process.env),
    dbPath: () => localDatabase(dir),
    remote: readRemote(process.env),
  });
  const stop = () => server.close().catch(() => {
    console.error('Builder Inbox stopped with an error.');
    process.exitCode = 1;
  });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  console.log('Builder Inbox listening at ' + server.url);
  if (server.remoteUrl) console.log('Builder Inbox sealed listener at ' + server.remoteUrl);
} catch {
  console.error('Invalid Builder Inbox configuration or local startup failed.');
  process.exitCode = 1;
}
