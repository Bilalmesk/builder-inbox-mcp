import { connect, createServer } from 'node:net';

// A byte-recording TCP tap for sealed-channel tests. `transform(chunk)` may
// return the bytes to forward: extra entries duplicate, changed entries tamper.
export async function tap({ host, port }, { transform } = {}) {
  const recorded = { clientToServer: [], serverToClient: [] };
  const sockets = new Set();
  const server = createServer(client => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    const upstream = connect({ host, port });
    sockets.add(upstream);
    upstream.on('close', () => sockets.delete(upstream));
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    client.on('data', chunk => {
      recorded.clientToServer.push(Buffer.from(chunk));
      const send = bytes => { if (bytes && bytes.length > 0) upstream.write(bytes); };
      const parts = transform ? transform(chunk, send) : [chunk];
      for (const part of parts) send(part);
    });
    upstream.on('data', chunk => {
      recorded.serverToClient.push(Buffer.from(chunk));
      client.write(chunk);
    });
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('close', close);
    upstream.on('close', close);
    client.on('error', close);
    upstream.on('error', close);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    host: '127.0.0.1',
    port: server.address().port,
    sent: () => Buffer.concat(recorded.clientToServer),
    replies: () => Buffer.concat(recorded.serverToClient),
    close: () => new Promise(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
