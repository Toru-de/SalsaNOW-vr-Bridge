'use strict';

const Holesail = require('holesail');

function parseArgs(argv) {
  const values = {};
  for (const arg of argv) {
    const match = /^--([^=]+)=(.*)$/.exec(arg);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const secret = process.env.CVR_HOLESAIL_SECRET;
  const mode = args.mode;
  const port = Number(args.port);
  const host = args.host || '127.0.0.1';

  delete process.env.CVR_HOLESAIL_SECRET;

  if (!secret || (mode !== 'server' && mode !== 'client') || !Number.isInteger(port)) {
    process.exit(2);
    return;
  }

  const options = mode === 'server'
    ? { server: true, port, host, secure: true, key: secret, log: false }
    : { client: true, port, host, key: `hs://s000${secret}`, log: false };

  const connection = new Holesail(options);
  await connection.ready();

  if (process.send) process.send({ type: 'ready' });

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    try { await connection.close(); } catch {}
    process.exit(0);
  };

  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  process.on('disconnect', close);
}

main().catch(() => process.exit(1));
