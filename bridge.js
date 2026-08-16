'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const APP_NAME = 'CloudVR Link';
const UI_PORT = Number(process.env.CVR_UI_PORT || 32145);
const LOOPBACK = '127.0.0.1';
const MAX_FRAME = 8 * 1024 * 1024;
const TYPE_OPEN = 1;
const TYPE_DATA = 2;
const TYPE_CLOSE = 3;
const TYPE_END = 4;
const TYPE_PING = 5;
const TYPE_PONG = 6;

const CHANNELS = [
  { name: 'ALVR 9943', streamPort: 9943, tunnelPort: 45943 },
  { name: 'ALVR 9944', streamPort: 9944, tunnelPort: 45944 },
];

const state = {
  role: null,
  keyPresent: false,
  keyReady: false,
  keyFingerprint: null,
  setupRequired: false,
  setupMessage: null,
  bridgeStarted: false,
  bridgeReady: false,
  questIp: null,
  questStatus: 'idle',
  uiUrl: null,
  startedAt: Date.now(),
  holesail: {},
  mux: {},
  messages: [],
};

let config = {};
let configFile = null;
let uiServer = null;
let shuttingDown = false;
let bridgeGeneration = 0;
let bridgeResources = [];
let childProcesses = [];
let questTimer = null;
let questScanBusy = false;
let questConnectionFailures = 0;

function log(message) {
  const ts = new Date().toLocaleTimeString();
  const line = `[${ts}] ${message}`;
  console.log(line);
  state.messages.push(line);
  if (state.messages.length > 80) state.messages.shift();
}

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (arg.startsWith('--role=')) out.role = arg.slice(7).toLowerCase();
  }
  return out;
}

function detectRole(requested) {
  if (requested === 'laptop' || requested === 'gfn') return requested;
  const haystack = `${process.execPath}|${process.cwd()}|${__dirname}`.toLowerCase();
  if (haystack.includes('salsanow') || /^[i-z]:\\/i.test(process.execPath)) return 'gfn';
  return 'laptop';
}

function getConfigDir() {
  const base = state.role === 'gfn'
    ? (process.env.TEMP || os.tmpdir())
    : (process.env.APPDATA || process.env.LOCALAPPDATA || os.homedir());
  return path.join(base, 'CloudVRLink');
}

function loadConfig(role) {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true });
  configFile = path.join(dir, role === 'gfn' ? 'gfn.json' : 'laptop.json');
  try {
    return JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch {
    return {};
  }
}

function saveConfig() {
  if (!configFile) return;
  try {
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2), 'utf8');
  } catch (err) {
    log(`Config save warning: ${err.message}`);
  }
}

const KEY_MAGIC = 'CLOUDVR-LINK-KEY-V1';
const KEY_FILE_NAME = 'key.txt';

function getAppDir() {
  return process.env.CVR_APP_DIR
    ? path.resolve(process.env.CVR_APP_DIR)
    : __dirname;
}

function getKeyFilePath() {
  return path.join(getAppDir(), KEY_FILE_NAME);
}

function normalizeMasterSecret(input) {
  if (!input) return null;
  const value = String(input).trim().toUpperCase();
  return /^[0-9A-F]{64}$/.test(value) ? value : null;
}

function generateMasterSecret() {
  return crypto.randomBytes(32).toString('hex').toUpperCase();
}

function writeKeyFile(secret) {
  const normalized = normalizeMasterSecret(secret);
  if (!normalized) throw new Error('Invalid master secret');

  const file = getKeyFilePath();
  const body = `${KEY_MAGIC}\r\nSECRET=${normalized}\r\n`;

  fs.writeFileSync(file, body, {
    encoding: 'utf8',
    flag: 'wx',
  });

  try {
    fs.chmodSync(file, 0o600);
  } catch {}

  return file;
}

function readKeyFile() {
  const file = getKeyFilePath();

  if (!fs.existsSync(file)) {
    return { exists: false, valid: false, file, secret: null, error: null };
  }

  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/).map(v => v.trim()).filter(Boolean);

    if (lines[0] !== KEY_MAGIC) {
      return {
        exists: true,
        valid: false,
        file,
        secret: null,
        error: `Invalid ${KEY_FILE_NAME} header`,
      };
    }

    const secretLine = lines.find(v => /^SECRET=/i.test(v));
    const secret = normalizeMasterSecret(
      secretLine ? secretLine.slice(secretLine.indexOf('=') + 1) : ''
    );

    if (!secret) {
      return {
        exists: true,
        valid: false,
        file,
        secret: null,
        error: `Invalid ${KEY_FILE_NAME} secret`,
      };
    }

    return { exists: true, valid: true, file, secret, error: null };
  } catch (err) {
    return {
      exists: true,
      valid: false,
      file,
      secret: null,
      error: err.message,
    };
  }
}

function keyFingerprint(secret) {
  const normalized = normalizeMasterSecret(secret);
  if (!normalized) return null;

  return crypto
    .createHash('sha256')
    .update(Buffer.from(normalized, 'hex'))
    .digest('hex')
    .slice(0, 12)
    .toUpperCase()
    .match(/.{1,4}/g)
    .join('-');
}

function deriveHolesailKeys(secret) {
  const normalized = normalizeMasterSecret(secret);
  if (!normalized) throw new Error('Invalid connection key');

  const master = Buffer.from(normalized, 'hex');

  const make = (label) => crypto
    .createHmac('sha256', master)
    .update(`CloudVRLink|Holesail|${label}`, 'utf8')
    .digest('hex')
    .slice(0, 40);

  return {
    9943: `alvr9943-${make('9943')}`,
    9944: `alvr9944-${make('9944')}`,
  };
}

function printFirstRunInstructions(file) {
  console.log('');
  console.log('============================================================');
  console.log('  CONNECTION KEY CREATED');
  console.log('============================================================');
  console.log('');
  console.log(`Created: ${file}`);
  console.log('');
  console.log('Bridge was NOT started on this first run.');
  console.log('');
  console.log('1. Copy key.txt to the CloudVR Link folder on GFN.');
  console.log('2. Keep key.txt next to CloudVRLink.exe on both PCs.');
  console.log('3. Close this CloudVR Link window.');
  console.log('4. Start CloudVR Link again on the main PC and on GFN.');
  console.log('5. From then on, both sides connect automatically.');
  console.log('');
  console.log('Do not share key.txt with other people.');
  console.log('');
}

function printMissingKeyInstructions() {
  console.log('');
  console.log('============================================================');
  console.log('  CONNECTION KEY NOT FOUND');
  console.log('============================================================');
  console.log('');
  console.log('GFN needs the key.txt created on your main PC.');
  console.log('');
  console.log('1. Run CloudVR Link on the main PC first.');
  console.log('2. It will create key.txt on the first run.');
  console.log('3. Copy that key.txt next to CloudVRLink.exe on GFN.');
  console.log('4. Run CloudVR Link again on both sides.');
  console.log('');
}

function setupConnectionKey() {
  const current = readKeyFile();

  state.keyPresent = current.exists;
  state.keyReady = current.valid;
  state.keyFingerprint = current.valid ? keyFingerprint(current.secret) : null;
  state.setupRequired = false;
  state.setupMessage = null;

  if (state.role === 'laptop') {
    if (!current.exists) {
      const secret = generateMasterSecret();

      try {
        const file = writeKeyFile(secret);

        state.keyPresent = true;
        state.keyReady = true;
        state.keyFingerprint = keyFingerprint(secret);
        state.setupRequired = true;
        state.setupMessage =
          'key.txt was created. Copy it to the GFN folder, then restart CloudVR Link on both sides.';

        log('Created a new local key.txt. Bridge intentionally not started on first run.');
        printFirstRunInstructions(file);
        return;
      } catch (err) {
        state.setupRequired = true;
        state.setupMessage = `Could not create key.txt: ${err.message}`;
        log(state.setupMessage);
        return;
      }
    }

    if (!current.valid) {
      state.setupRequired = true;
      state.setupMessage =
        `key.txt exists but is invalid. Delete it and start CloudVR Link again to generate a new one.`;
      log(`${state.setupMessage} ${current.error || ''}`.trim());
      return;
    }

    log(`Connection key loaded. ID: ${state.keyFingerprint}`);
    startBridge(current.secret);
    return;
  }

  // GFN never generates its own key. It must receive the same key.txt from the main PC.
  if (!current.exists) {
    state.setupRequired = true;
    state.setupMessage =
      'key.txt was not found. Run CloudVR Link on the main PC first and copy key.txt to this folder.';
    log(state.setupMessage);
    printMissingKeyInstructions();
    return;
  }

  if (!current.valid) {
    state.setupRequired = true;
    state.setupMessage =
      'key.txt exists but is invalid. Replace it with the key.txt created on the main PC.';
    log(`${state.setupMessage} ${current.error || ''}`.trim());
    return;
  }

  log(`Connection key loaded. ID: ${state.keyFingerprint}`);
  startBridge(current.secret);
}

function findHolesailPackage() {
  const packageDirs = [
    path.join(__dirname, 'node_modules', 'holesail'),
    path.join(process.cwd(), 'node_modules', 'holesail'),
    path.join(path.dirname(process.execPath), 'node_modules', 'holesail'),
  ];

  for (const packageDir of packageDirs) {
    const packageJsonPath = path.join(packageDir, 'package.json');
    if (!fs.existsSync(packageJsonPath)) continue;

    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
      const main = path.resolve(packageDir, pkg.main || 'src/index.js');
      if (fs.existsSync(main)) return packageDir;
    } catch {}
  }

  return null;
}

function refreshBridgeReady() {
  const values = Object.values(state.holesail);
  const side = state.role === 'gfn' ? 'gfn' : 'laptop';
  const transportsReady = CHANNELS.every(
    channel => state.mux[`${side}-${channel.streamPort}`] === 'tunnel connected'
  );
  const questReady = state.role !== 'laptop' || state.questStatus === 'connected';
  state.bridgeReady = Boolean(
    state.bridgeStarted &&
    values.length === CHANNELS.length &&
    values.every(value => value === 'running') &&
    transportsReady &&
    questReady
  );
}

function spawnHolesail(label, connection, options = {}) {
  const generation = options.generation ?? bridgeGeneration;
  const initialDelayMs = Math.max(0, Number(options.initialDelayMs || 0));
  const baseRetryMs = Math.max(1000, Number(options.baseRetryMs || 2500));
  const maxRetryMs = Math.max(baseRetryMs, Number(options.maxRetryMs || 15000));

  let retryCount = 0;
  let timer = null;
  let currentChild = null;
  let stopped = false;

  function removeChild(child) {
    const i = childProcesses.indexOf(child);
    if (i !== -1) childProcesses.splice(i, 1);
  }

  function schedule(delayMs) {
    if (stopped || shuttingDown || !state.bridgeStarted || generation !== bridgeGeneration) return;

    if (delayMs > 0) {
      state.holesail[label] = `retrying in ${(delayMs / 1000).toFixed(1)}s`;
      log(`${label}: retrying in ${(delayMs / 1000).toFixed(1)}s`);
    }

    timer = setTimeout(run, delayMs);
  }

  function run() {
    timer = null;

    if (stopped || shuttingDown || !state.bridgeStarted || generation !== bridgeGeneration) return;

    const holesailPackage = findHolesailPackage();
    const worker = path.join(__dirname, 'holesail-worker.js');
    if (!holesailPackage || !fs.existsSync(worker)) {
      state.holesail[label] = 'runtime unavailable';
      refreshBridgeReady();
      log(`${label}: embedded networking runtime is unavailable`);
      const delay = Math.min(maxRetryMs, baseRetryMs * Math.pow(2, Math.min(retryCount++, 3)));
      schedule(delay);
      return;
    }

    log(`${label}: starting Holesail`);

    const nodeDir = path.dirname(process.execPath);
    const envPath = process.env.PATH || process.env.Path || '';
    const env = {
      ...process.env,
      PATH: `${nodeDir};${envPath}`,
      Path: `${nodeDir};${envPath}`,
      CVR_HOLESAIL_SECRET: connection.secret,
    };

    const child = spawn(process.execPath, [
      worker,
      `--mode=${connection.mode}`,
      `--host=${connection.host}`,
      `--port=${connection.port}`,
    ], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      shell: false,
      windowsHide: true,
      env,
    });

    currentChild = child;
    childProcesses.push(child);
    state.holesail[label] = 'starting';
    refreshBridgeReady();

    child.on('spawn', () => {
      state.holesail[label] = 'starting';
      refreshBridgeReady();
    });

    child.on('message', (message) => {
      if (!message || message.type !== 'ready') return;
      retryCount = 0;
      state.holesail[label] = 'running';
      refreshBridgeReady();
    });

    child.on('exit', (code) => {
      removeChild(child);
      if (currentChild === child) currentChild = null;

      if (stopped || shuttingDown || !state.bridgeStarted || generation !== bridgeGeneration) {
        state.holesail[label] = `stopped (${code ?? 'unknown'})`;
        refreshBridgeReady();
        return;
      }

      state.holesail[label] = `stopped (${code ?? 'unknown'})`;
      refreshBridgeReady();
      log(`${label}: Holesail exited with code ${code}; automatic retry enabled`);

      const delay = Math.min(
        maxRetryMs,
        baseRetryMs * Math.pow(2, Math.min(retryCount++, 3))
      );
      schedule(delay);
    });

    child.on('error', (err) => {
      state.holesail[label] = `error: ${err.message}`;
      refreshBridgeReady();
      log(`${label}: ${err.message}`);
    });
  }

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (currentChild) {
      killChild(currentChild);
      currentChild = null;
    }
  };

  bridgeResources.push(stop);
  schedule(initialDelayMs);
  return stop;
}

function killChild(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {}
}

class FrameParser {
  constructor(onFrame, onError) {
    this.buffer = Buffer.alloc(0);
    this.onFrame = onFrame;
    this.onError = onError;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    while (this.buffer.length >= 9) {
      const type = this.buffer.readUInt8(0);
      const id = this.buffer.readUInt32BE(1);
      const len = this.buffer.readUInt32BE(5);
      if (len > MAX_FRAME) {
        this.onError(new Error(`Frame too large: ${len}`));
        this.buffer = Buffer.alloc(0);
        return;
      }
      if (this.buffer.length < 9 + len) return;
      const payload = len ? this.buffer.subarray(9, 9 + len) : Buffer.alloc(0);
      this.buffer = this.buffer.subarray(9 + len);
      this.onFrame(type, id, payload);
    }
  }
}

function sendFrame(socket, type, id, payload = Buffer.alloc(0)) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.allocUnsafe(9);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(id >>> 0, 1);
  header.writeUInt32BE(body.length >>> 0, 5);
  socket.write(header);
  if (body.length) socket.write(body);
  return true;
}

function createLaptopMux(channel) {
  const connections = new Set();
  const verifiedConnections = new Set();
  const server = net.createServer((tunnel) => {
    connections.add(tunnel);
    state.mux[`laptop-${channel.streamPort}`] = 'verifying GFN';

    const questSockets = new Map();

    const closeQuest = (id, notify = false) => {
      const qs = questSockets.get(id);
      if (!qs) return;
      questSockets.delete(id);
      try { qs.destroy(); } catch {}
      if (notify) sendFrame(tunnel, TYPE_CLOSE, id);
    };

    const parser = new FrameParser((type, id, payload) => {
      if (type === TYPE_PING) {
        sendFrame(tunnel, TYPE_PONG, id, payload);
        if (!verifiedConnections.has(tunnel)) {
          verifiedConnections.add(tunnel);
          state.mux[`laptop-${channel.streamPort}`] = 'tunnel connected';
          log(`${channel.name}: end-to-end tunnel verified`);
        }
      } else if (type === TYPE_OPEN) {
        closeQuest(id, false);
        if (!state.questIp) {
          sendFrame(tunnel, TYPE_CLOSE, id);
          return;
        }

        const qs = net.connect({ host: state.questIp, port: channel.questPort || channel.streamPort, allowHalfOpen: true });
        questSockets.set(id, qs);
        qs.setNoDelay(true);
        qs.on('connect', () => {
          if (channel.streamPort === 9943) {
            questConnectionFailures = 0;
            state.questStatus = 'connected';
          }
        });
        qs.on('data', (data) => sendFrame(tunnel, TYPE_DATA, id, data));
        qs.on('end', () => sendFrame(tunnel, TYPE_END, id));
        qs.on('error', () => {
          if (channel.streamPort !== 9943 || !state.questIp) return;
          questConnectionFailures++;
          if (questConnectionFailures < 3) return;
          const failedIp = state.questIp;
          questConnectionFailures = 0;
          state.questIp = null;
          state.questStatus = 'searching';
          log(`Quest ${failedIp} could not be reached by ALVR; rescanning...`);
          discoverQuest();
        });
        qs.on('close', () => {
          if (questSockets.get(id) === qs) {
            questSockets.delete(id);
            sendFrame(tunnel, TYPE_CLOSE, id);
          }
        });
      } else if (type === TYPE_DATA) {
        const qs = questSockets.get(id);
        if (qs && !qs.destroyed) qs.write(payload);
        else sendFrame(tunnel, TYPE_CLOSE, id);
      } else if (type === TYPE_END) {
        const qs = questSockets.get(id);
        if (qs && !qs.destroyed) qs.end();
      } else if (type === TYPE_CLOSE) {
        closeQuest(id, false);
      }
    }, (err) => {
      log(`${channel.name}: frame parser error: ${err.message}`);
      tunnel.destroy();
    });

    tunnel.setNoDelay(true);
    tunnel.on('data', (chunk) => parser.push(chunk));
    tunnel.on('error', () => {});
    tunnel.on('close', () => {
      connections.delete(tunnel);
      const wasVerified = verifiedConnections.delete(tunnel);
      for (const qs of questSockets.values()) {
        try { qs.destroy(); } catch {}
      }
      questSockets.clear();
      if (!verifiedConnections.size) {
        state.mux[`laptop-${channel.streamPort}`] = 'waiting for GFN';
      }
      if (wasVerified) log(`${channel.name}: persistent tunnel disconnected`);
    });
  });

  server.on('error', (err) => {
    state.mux[`laptop-${channel.streamPort}`] = `error: ${err.message}`;
    log(`${channel.name}: local transport error: ${err.message}`);
  });

  server.listen(channel.tunnelPort, LOOPBACK, () => {
    state.mux[`laptop-${channel.streamPort}`] = 'waiting for GFN';
    log(`${channel.name}: mux listening on ${LOOPBACK}:${channel.tunnelPort}`);
  });

  const close = () => {
    for (const s of connections) {
      try { s.destroy(); } catch {}
    }
    try { server.close(); } catch {}
  };
  bridgeResources.push(close);
}

function createGfnMux(channel) {
  let tunnel = null;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let transportVerified = false;
  let nextId = 1;
  const clients = new Map();

  function closeAllClients() {
    for (const sock of clients.values()) {
      try { sock.destroy(); } catch {}
    }
    clients.clear();
  }

  function connectTransport() {
    if (shuttingDown || !state.bridgeStarted) return;
    if (tunnel && !tunnel.destroyed) return;

    const s = net.connect({ host: LOOPBACK, port: channel.tunnelPort });
    tunnel = s;
    transportVerified = false;
    s.setNoDelay(true);
    const connectedAt = Date.now();
    let lastPongAt = 0;

    const parser = new FrameParser((type, id, payload) => {
      const client = clients.get(id);
      if (type === TYPE_PONG) {
        lastPongAt = Date.now();
        if (!transportVerified && tunnel === s) {
          transportVerified = true;
          state.mux[`gfn-${channel.streamPort}`] = 'tunnel connected';
          log(`${channel.name}: end-to-end tunnel verified`);
        }
      } else if (type === TYPE_DATA) {
        if (client && !client.destroyed) client.write(payload);
      } else if (type === TYPE_END) {
        if (client && !client.destroyed) client.end();
      } else if (type === TYPE_CLOSE) {
        if (client) {
          clients.delete(id);
          try { client.destroy(); } catch {}
        }
      }
    }, (err) => {
      log(`${channel.name}: frame parser error: ${err.message}`);
      s.destroy();
    });

    s.on('connect', () => {
      state.mux[`gfn-${channel.streamPort}`] = 'verifying remote side';
      sendFrame(s, TYPE_PING, 0);
      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (tunnel !== s || s.destroyed) return;
        const now = Date.now();
        if ((!transportVerified && now - connectedAt > 90000) ||
            (transportVerified && now - lastPongAt > 8000)) {
          s.destroy();
          return;
        }
        sendFrame(s, TYPE_PING, 0);
      }, 2000);
    });
    s.on('data', (chunk) => parser.push(chunk));
    s.on('error', () => {});
    s.on('close', () => {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      if (tunnel === s) {
        tunnel = null;
        transportVerified = false;
      }
      closeAllClients();
      state.mux[`gfn-${channel.streamPort}`] = 'waiting for remote side';
      if (!shuttingDown && state.bridgeStarted) {
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(connectTransport, 1000);
      }
    });
  }

  const localServer = net.createServer({ allowHalfOpen: true }, (client) => {
    if (!transportVerified || !tunnel || tunnel.destroyed || !tunnel.writable) {
      client.destroy();
      return;
    }

    let id = nextId++ >>> 0;
    if (id === 0) id = nextId++ >>> 0;
    while (clients.has(id)) id = nextId++ >>> 0;

    clients.set(id, client);
    client.setNoDelay(true);
    sendFrame(tunnel, TYPE_OPEN, id);

    client.on('data', (data) => sendFrame(tunnel, TYPE_DATA, id, data));
    client.on('end', () => sendFrame(tunnel, TYPE_END, id));
    client.on('error', () => {});
    client.on('close', () => {
      if (clients.get(id) === client) {
        clients.delete(id);
        sendFrame(tunnel, TYPE_CLOSE, id);
      }
    });
  });

  localServer.on('error', (err) => {
    state.mux[`gfn-${channel.streamPort}`] = `error: ${err.message}`;
    log(`${channel.name}: ALVR localhost error: ${err.message}`);
  });

  localServer.listen(channel.streamPort, LOOPBACK, () => {
    log(`${channel.name}: exposed to ALVR at ${LOOPBACK}:${channel.streamPort}`);
    state.mux[`gfn-${channel.streamPort}`] = 'waiting for remote side';
    connectTransport();
  });

  const close = () => {
    clearTimeout(reconnectTimer);
    clearInterval(heartbeatTimer);
    if (tunnel) {
      try { tunnel.destroy(); } catch {}
    }
    closeAllClients();
    try { localServer.close(); } catch {}
  };
  bridgeResources.push(close);
}

function probePort(host, port, timeoutMs = 180) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch {}
      resolve(ok);
    };
    s.setTimeout(timeoutMs);
    s.once('connect', () => finish(true));
    s.once('timeout', () => finish(false));
    s.once('error', () => finish(false));
    s.connect(port, host);
  });
}

function hotspotPrefixes() {
  const prefixes = new Set();
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      const parts = item.address.split('.');
      if (parts.length === 4 && item.address.startsWith('192.168.137.')) {
        prefixes.add(parts.slice(0, 3).join('.'));
      }
    }
  }
  if (!prefixes.size) prefixes.add('192.168.137');
  return [...prefixes];
}

async function scanPrefix(prefix) {
  const ips = [];
  for (let i = 2; i <= 254; i++) ips.push(`${prefix}.${i}`);
  const concurrency = 48;
  let index = 0;
  let found = null;

  async function worker() {
    while (!found) {
      const i = index++;
      if (i >= ips.length) return;
      const ip = ips[i];
      if (await probePort(ip, 9943, 180)) {
        found = ip;
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return found;
}

async function discoverQuest() {
  if (state.role !== 'laptop' || questScanBusy || shuttingDown) return;
  questScanBusy = true;
  try {
    state.questStatus = 'searching';

    if (config.questIp && await probePort(config.questIp, 9943, 250)) {
      if (state.questIp !== config.questIp) log(`Quest found at ${config.questIp}`);
      state.questIp = config.questIp;
      state.questStatus = 'connected';
      questConnectionFailures = 0;
      return;
    }

    for (const prefix of hotspotPrefixes()) {
      const found = await scanPrefix(prefix);
      if (found) {
        state.questIp = found;
        state.questStatus = 'connected';
        questConnectionFailures = 0;
        config.questIp = found;
        saveConfig();
        log(`Quest auto-detected at ${found}`);
        return;
      }
    }

    state.questIp = null;
    state.questStatus = 'not found - open ALVR on Quest';
  } finally {
    questScanBusy = false;
  }
}

function startQuestWatcher() {
  discoverQuest();
  questTimer = setInterval(() => {
    if (!state.questIp) discoverQuest();
  }, 5000);
}

function stopBridge() {
  bridgeGeneration++;
  state.bridgeStarted = false;
  state.bridgeReady = false;
  if (questTimer) {
    clearInterval(questTimer);
    questTimer = null;
  }
  for (const close of bridgeResources.splice(0)) {
    try { close(); } catch {}
  }
  for (const child of childProcesses.splice(0)) killChild(child);
  state.holesail = {};
  state.mux = {};
}

function startBridge(masterSecret) {
  const secret = normalizeMasterSecret(masterSecret);
  if (!secret) throw new Error('Invalid connection key');

  stopBridge();

  state.keyPresent = true;
  state.keyReady = true;
  state.keyFingerprint = keyFingerprint(secret);
  state.setupRequired = false;
  state.setupMessage = null;
  state.bridgeStarted = true;
  state.bridgeReady = false;

  const keys = deriveHolesailKeys(secret);
  const generation = bridgeGeneration;

  if (state.role === 'laptop') {
    for (const channel of CHANNELS) createLaptopMux(channel);
    startQuestWatcher();

    CHANNELS.forEach((channel, index) => {
      spawnHolesail(`server-${channel.streamPort}`, {
        mode: 'server',
        port: channel.tunnelPort,
        host: LOOPBACK,
        secret: keys[channel.streamPort],
      }, {
        generation,
        initialDelayMs: index * 2500,
        baseRetryMs: 2500,
        maxRetryMs: 15000,
      });
    });

    log('Main PC bridge started. Waiting for the GFN side.');
  } else {
    CHANNELS.forEach((channel, index) => {
      spawnHolesail(`client-${channel.streamPort}`, {
        mode: 'client',
        port: channel.tunnelPort,
        host: LOOPBACK,
        secret: keys[channel.streamPort],
      }, {
        generation,
        initialDelayMs: index * 2500,
        baseRetryMs: 2500,
        maxRetryMs: 15000,
      });
    });

    for (const channel of CHANNELS) createGfnMux(channel);
    log('GFN bridge started. ALVR endpoints are 127.0.0.1:9943 and :9944.');
  }
}

function statusForApi() {
  refreshBridgeReady();
  return {
    app: APP_NAME,
    role: state.role,
    keyPresent: state.keyPresent,
    keyReady: state.keyReady,
    keyFingerprint: state.keyFingerprint,
    keyFileName: KEY_FILE_NAME,
    setupRequired: state.setupRequired,
    setupMessage: state.setupMessage,
    questIp: state.questIp,
    questStatus: state.questStatus,
    bridgeStarted: state.bridgeStarted,
    bridgeReady: state.bridgeReady,
    holesail: state.holesail,
    mux: state.mux,
    uptimeSeconds: Math.floor((Date.now() - state.startedAt) / 1000),
    messages: state.messages.slice(-20),
  };
}

function htmlPage() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${APP_NAME}</title>
<style>
:root{color-scheme:dark}
body{margin:0;background:#0c0f14;color:#edf2f7;font:14px system-ui,Segoe UI,Arial,sans-serif}
.wrap{max-width:860px;margin:40px auto;padding:0 18px}
.card{background:#151a22;border:1px solid #28303d;border-radius:16px;padding:20px;margin:14px 0;box-shadow:0 10px 30px #0005}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:#3ddc84;margin-right:7px}
.muted{color:#9aa7b7}
.code{font:600 18px ui-monospace,SFMono-Regular,Consolas,monospace;background:#0d1117;border:1px solid #303846;border-radius:10px;padding:13px;word-break:break-all}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
@media(max-width:650px){.grid{grid-template-columns:1fr}}
pre{white-space:pre-wrap;background:#0d1117;border-radius:10px;padding:12px;max-height:260px;overflow:auto}
.good{color:#61e294}.warn{color:#ffd166}.bad{color:#ff7b72}
.title{font-size:24px;font-weight:700}
.steps{line-height:1.75}
</style></head>
<body><div class="wrap">
<div class="top"><div><div class="title">CloudVR Link</div><div class="muted">ALVR bridge for Quest and cloud PC</div></div><div id="role"></div></div>

<div class="card" id="keyCard"></div>

<div class="grid">
  <div class="card"><b>Bridge</b><div id="bridge"></div></div>
  <div class="card"><b>Quest / ALVR</b><div id="quest"></div></div>
</div>

</div>

<script>
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}

async function refresh(){
 const s=await fetch('/api/status').then(r=>r.json());

 document.getElementById('role').innerHTML='<span class="dot"></span>'+esc(s.role.toUpperCase());

 const kc=document.getElementById('keyCard');

 if(s.setupRequired && s.role==='laptop' && s.keyPresent){
   kc.innerHTML=
     '<b>Connection key created</b>'+
     '<p class="warn">The bridge was intentionally not started on this first run.</p>'+
     '<div class="steps">'+
       '1. Copy <b>key.txt</b> from this folder to the CloudVR Link folder on GFN.<br>'+
       '2. Keep the same <b>key.txt</b> beside the app on both sides.<br>'+
       '3. Close CloudVR Link here.<br>'+
       '4. Start CloudVR Link again on the main PC and on GFN.<br>'+
       '5. After that, both sides connect automatically.'+
     '</div>'+
     '<p class="muted">Key ID: '+esc(s.keyFingerprint||'—')+'. Do not share key.txt.</p>';
 }else if(s.setupRequired && s.role==='gfn'){
   kc.innerHTML=
     '<b>Connection key required</b>'+
     '<p class="warn">'+esc(s.setupMessage||'key.txt was not found.')+'</p>'+
     '<div class="steps">'+
       '1. Run CloudVR Link on the main PC first.<br>'+
       '2. Copy the generated <b>key.txt</b> to this GFN folder.<br>'+
       '3. Run CloudVR Link again on both sides.'+
     '</div>';
 }else if(s.setupRequired){
   kc.innerHTML='<b>Connection key problem</b><p class="bad">'+esc(s.setupMessage||'Check key.txt.')+'</p>';
 }else{
   kc.innerHTML=
     '<b>Connection key</b>'+
     '<p class="good">key.txt loaded.</p>'+
     '<div class="code">Key ID: '+esc(s.keyFingerprint||'—')+'</div>'+
     '<p class="muted">The secret itself is never shown in the UI or logs.</p>';
 }

 document.getElementById('bridge').innerHTML=
   '<p>'+(s.bridgeReady?'<span class="good">Ready</span>':s.bridgeStarted?'<span class="warn">Connecting automatically...</span>':'<span class="warn">Waiting</span>')+'</p>'+
   '<div class="muted">Keep CloudVR Link open on both computers.</div>';

 document.getElementById('quest').innerHTML=
   s.role==='laptop'
   ? '<p>'+esc(s.questStatus)+'</p><div class="code">'+esc(s.questIp||'searching...')+'</div>'
   : '<p>ALVR device IP</p><div class="code">127.0.0.1</div><p class="muted">Stream protocol: TCP</p>';

}

setInterval(refresh,1000);
refresh();
</script></body></html>`;
}

function sendJson(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(body);
}

function startUi() {
  uiServer = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${LOOPBACK}:${UI_PORT}`);

    if (req.method === 'GET' && url.pathname === '/api/status') {
      sendJson(res, statusForApi());
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/shutdown') {
      sendJson(res, { ok: true });
      setTimeout(shutdown, 20);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  uiServer.listen(UI_PORT, LOOPBACK, () => {
    state.uiUrl = `http://${LOOPBACK}:${UI_PORT}`;
    log('Native status service started.');
  });

  uiServer.on('error', (err) => log(`UI error: ${err.message}`));
}


function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('Stopping...');
  stopBridge();
  if (uiServer) {
    try { uiServer.close(); } catch {}
  }
  setTimeout(() => process.exit(0), 150).unref();
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  state.role = detectRole(args.role || 'auto');
  config = loadConfig(state.role);

  console.log('============================================================');
  console.log(`  ${APP_NAME}`);
  console.log(`  ROLE: ${state.role.toUpperCase()}`);
  console.log('============================================================');
  console.log('');

  const holesail = findHolesailPackage();
  if (!holesail) {
    console.error('[ERROR] The embedded networking runtime is unavailable.');
    process.exitCode = 1;
    return;
  }

  log('Embedded networking runtime loaded.');
  startUi();
  setupConnectionKey();

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('uncaughtException', (err) => log(`Uncaught error: ${err.stack || err.message}`));
  process.on('unhandledRejection', (err) => log(`Unhandled rejection: ${err && (err.stack || err.message) || err}`));
}

if (require.main === module) main();

module.exports = {
  normalizeMasterSecret,
  generateMasterSecret,
  deriveHolesailKeys,
  keyFingerprint,
  readKeyFile,
  writeKeyFile,
  FrameParser,
  sendFrame,
  createLaptopMux,
  createGfnMux,
  stopBridge,
  _state: state,
};
