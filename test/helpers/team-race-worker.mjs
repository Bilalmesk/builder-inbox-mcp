import { parentPort, workerData } from 'node:worker_threads';
import { Inbox } from '../../src/store.mjs';

const { path, repo, gate, worker, taskId } = workerData;
const inbox = new Inbox(path, { repo, teamEnabled: true });
const barrier = new Int32Array(gate);
parentPort.postMessage('ready');
while (Atomics.load(barrier, 0) < 2) {
  if (Atomics.wait(barrier, 0, Atomics.load(barrier, 0), 2000) === 'timed-out'
      && Atomics.load(barrier, 0) < 2) throw new Error('race barrier did not open');
}
try {
  parentPort.postMessage(inbox.team.claimTask(worker, { taskId, ttlSeconds: 10 }));
} finally {
  inbox.close();
}
