import { parentPort, workerData } from 'node:worker_threads';
import { Inbox } from '../../src/store.mjs';

const { path, role, gate, key, options } = workerData;
const inbox = new Inbox(path, options);
const barrier = new Int32Array(gate);
parentPort.postMessage('ready');
while (Atomics.load(barrier, 0) < 2) {
  if (Atomics.wait(barrier, 0, Atomics.load(barrier, 0), 1000) === 'timed-out'
      && Atomics.load(barrier, 0) < 2) throw new Error('race barrier did not open');
}
try {
  inbox.claim(role, { ...key, ttlSeconds: 15 });
  parentPort.postMessage({ result: 'claimed' });
} catch (error) {
  parentPort.postMessage({ result: error.code });
} finally {
  inbox.close();
}
