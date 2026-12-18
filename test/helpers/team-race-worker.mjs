import { parentPort, workerData } from 'node:worker_threads';
import { Inbox } from '../../src/store.mjs';

const { path, repo, gate, worker, taskId, requestId } = workerData;
const inbox = new Inbox(path, { repo, teamEnabled: true });
const barrier = new Int32Array(gate);
parentPort.postMessage('ready');
while (Atomics.load(barrier, 0) < 2) {
  if (Atomics.wait(barrier, 0, Atomics.load(barrier, 0), 2000) === 'timed-out'
      && Atomics.load(barrier, 0) < 2) throw new Error('race barrier did not open');
}
try {
  parentPort.postMessage(inbox.team.claimTask(worker, { taskId, requestId, ttlSeconds: 10 }));
} catch (error) {
  if (error.code !== 'already_claimed') throw error;
  parentPort.postMessage({ code: error.code });
} finally {
  inbox.close();
}
