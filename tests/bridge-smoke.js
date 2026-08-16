'use strict';

const assert = require('assert');
const crypto = require('crypto');
const net = require('net');
const bridge = require('../bridge');

function waitFor(predicate, timeoutMs, description) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - started >= timeoutMs) {
        return reject(new Error(`Timed out waiting for ${description}`));
      }
      setTimeout(poll, 25);
    };
    poll();
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
}

function roundTrip(port, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const chunks = [];
    let size = 0;
    socket.setTimeout(5000);
    socket.on('connect', () => socket.write(payload));
    socket.on('data', chunk => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= payload.length) {
        socket.destroy();
        resolve(Buffer.concat(chunks, size));
      }
    });
    socket.on('timeout', () => reject(new Error('Round-trip timed out')));
    socket.on('error', reject);
  });
}

async function main() {
  const channel = {
    name: 'MUX smoke channel',
    streamPort: 37943,
    tunnelPort: 47943,
    questPort: 48943,
  };
  const quest = net.createServer(socket => socket.pipe(socket));

  bridge._state.role = 'gfn';
  bridge._state.bridgeStarted = true;
  bridge._state.questIp = '127.0.0.1';
  bridge._state.questStatus = 'connected';

  try {
    await listen(quest, channel.questPort);
    bridge.createLaptopMux(channel);
    bridge.createGfnMux(channel);

    await waitFor(
      () => bridge._state.mux[`laptop-${channel.streamPort}`] === 'tunnel connected' &&
            bridge._state.mux[`gfn-${channel.streamPort}`] === 'tunnel connected',
      5000,
      'end-to-end heartbeat'
    );

    const payload = crypto.randomBytes(256 * 1024);
    const received = await roundTrip(channel.streamPort, payload);
    assert.strictEqual(received.length, payload.length);
    assert.ok(received.equals(payload));
    process.stdout.write('bridge-heartbeat-and-mux: PASS\n');
  } finally {
    bridge.stopBridge();
    await new Promise(resolve => quest.close(resolve));
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
