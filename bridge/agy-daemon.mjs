#!/usr/bin/env node
// agy-daemon: ACP-native v2 backend for AGY Mobile.
// Single daemon managing persistent `agy acp` workers, SQLite WAL event store,
// and unified HTTP + WebSocket (/ws) + backward-compatible TCP NDJSON transport.

import { execFile, execFileSync } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startCarbonGateway } from './carbon-gateway.mjs';
import { AcpPool } from './v2/acp-client.mjs';
import { QuotaTracker, estimateApiCostUsd, getGeminiApiKey, isolateAgyApiKeyFiles } from './v2/auth-quota.mjs';
import {
  PORTS_CHECK_MS,
  RESUME_CHECK_MS,
  acquirePidLock,
  ensurePath,
  loadToken,
  parseArgs,
  resolveRuntimePaths,
  tokenMatches as rawTokenMatches,
} from './v2/config.mjs';
import { EventStore } from './v2/event-store.mjs';
import { TerminalManager, detectRoot, repairChrootRootsAtStartup, slimEvent } from './v2/host-tools.mjs';
import { SessionManager } from './v2/session-manager.mjs';
import { createTransportServer } from './v2/transport.mjs';

dns.setDefaultResultOrder('ipv4first');

export async function runDaemon(argv = process.argv.slice(2)) {
  ensurePath();
  const opts = parseArgs(argv);
  const paths = resolveRuntimePaths(opts);
  const token = loadToken(paths.stateDir);
  const pidFile = await acquirePidLock(paths.stateDir, opts, token);

  isolateAgyApiKeyFiles(paths.stateDir, paths.agyDataDir);

  let rootAvailable = await detectRoot();
  await repairChrootRootsAtStartup(opts, rootAvailable);

  const store = new EventStore(paths.dbPath, {
    estimateApiCostUsd,
    slimEvent: (msg, sid) => slimEvent(paths.imagesDir, msg, sid),
  });

  const gatewayPortFile = path.join(paths.stateDir, 'gateway-port');
  let savedGatewayPort = 0;
  try {
    const n = Number(fs.readFileSync(gatewayPortFile, 'utf8').trim());
    if (Number.isInteger(n) && n > 0 && n < 65536) savedGatewayPort = n;
  } catch {}
  let carbonGatewayUrl = null;
  const carbonGateway = await startCarbonGateway({
    getApiKey: () => getGeminiApiKey(paths.stateDir, paths.agyDataDir),
    port: savedGatewayPort,
    log: (msg) => console.error(msg),
  }).catch((e) => {
    console.error(`carbon gateway failed: ${e.message}`);
    return null;
  });
  if (carbonGateway) {
    carbonGatewayUrl = carbonGateway.url;
    try { fs.writeFileSync(gatewayPortFile, String(carbonGateway.port) + '\n', { mode: 0o600 }); } catch {}
  }

  const clients = new Set();
  const broadcast = (obj) => { for (const c of clients) c.send(obj); };
  const sendToSubscribers = (sid, obj) => { for (const c of clients) if (c.subs.has(sid)) c.send(obj); };

  let sessions = null;
  const quotaTracker = new QuotaTracker({
    stateDir: paths.stateDir,
    agyDataDir: paths.agyDataDir,
    claudeBin: paths.claudeBin,
    onLimitsUpdate: (limits) => {
      sessions?.syncHybridWithLimits();
      broadcast({ ev: 'limits', limits });
    },
  });

  const acpPool = new AcpPool({
    agyBin: paths.claudeBin,
    agyDataDir: paths.agyDataDir,
    stateDir: paths.stateDir,
    getCarbonGatewayUrl: () => carbonGatewayUrl,
    log: (m) => console.error(m),
    onWorkerExit: (worker, code, signal, stderr) => sessions?.onWorkerExit(worker, code, signal, stderr),
  });

  sessions = new SessionManager({
    paths,
    opts,
    store,
    acpPool,
    quotaTracker,
    broadcast,
    sendToSubscribers,
    getRootAvailable: () => rootAvailable,
    hasClients: () => clients.size > 0,
  });
  sessions.init();

  const terminals = new TerminalManager({
    stateDir: paths.stateDir,
    agyDataDir: paths.agyDataDir,
    claudeBin: paths.claudeBin,
    ptyPy: paths.ptyPy,
    onLoginComplete: () => {
      sessions.onAuthOrProxyChanged({ clearCooldowns: false });
      quotaTracker.refresh(true).catch(() => {});
      sessions.refreshModelsCatalog(true).catch(() => {});
    },
  });

  const { netServer } = createTransportServer({
    opts,
    paths,
    store,
    sessions,
    acpPool,
    quotaTracker,
    terminals,
    clients,
    broadcast,
    sendToSubscribers,
    getRootAvailable: () => rootAvailable,
    getCarbonGatewayUrl: () => carbonGatewayUrl,
    tokenMatches: (candidate) => rawTokenMatches(token, candidate),
  });

  const resumeTimer = setInterval(() => sessions.resumeDueAll(), RESUME_CHECK_MS);
  const portsTimer = setInterval(() => sessions.updatePorts(), PORTS_CHECK_MS);
  const swarmTimer = setInterval(() => sessions.syncAllSwarmStates(), 3_000);
  const limitsTimer = setInterval(() => {
    if (clients.size > 0 && [...sessions.sessions.values()].some((s) => s.status === 'working')) {
      quotaTracker.refresh(false).catch(() => {});
    }
  }, 15_000);
  [resumeTimer, portsTimer, swarmTimer, limitsTimer].forEach((t) => t.unref?.());

  await new Promise((resolve, reject) => {
    netServer.on('error', (err) => {
      console.error(`agy-daemon failed to listen on ${opts.host}:${opts.port}: ${err.message}`);
      try { if (Number(fs.readFileSync(pidFile, 'utf8')) === process.pid) fs.rmSync(pidFile); } catch {}
      carbonGateway?.close();
      acpPool.shutdown();
      store.close();
      reject(err);
    });
    netServer.listen(opts.port, opts.host, () => {
      const { address, port } = netServer.address();
      const loopback = address === '127.0.0.1' || address === '::1';
      console.log(`ccm-bridge listening on ${address}:${port} (v2 ACP, ${sessions.sessions.size} saved sessions${rootAvailable ? ', root available' : ''})`);
      if (!loopback) console.log('Warning: listening beyond this device. Traffic is not encrypted; use a private network such as Tailscale or an SSH tunnel.');
      const pairUrl = `agymobile://pair?host=${encodeURIComponent(loopback ? '127.0.0.1' : address)}&port=${port}&token=${encodeURIComponent(token)}`;
      if (opts.showToken) console.log(`Token: ${token}\nPair link: ${pairUrl}`);
      else console.log('Run with --pair to connect the app, or --show-token to print the token.');
      if (opts.pair) {
        execFile('am', ['start', '-a', 'android.intent.action.VIEW', '-d', pairUrl], (err) => {
          if (err) console.log(`Could not open the app (${err.message}). Pair link:\n${pairUrl}`);
        });
      }
      resolve();
    });
  });

  const shutdown = () => {
    clearInterval(resumeTimer);
    clearInterval(portsTimer);
    clearInterval(swarmTimer);
    clearInterval(limitsTimer);
    try { if (Number(fs.readFileSync(pidFile, 'utf8')) === process.pid) fs.rmSync(pidFile); } catch {}
    if (sessions.termuxWakeLockHeld && fs.existsSync('/data/data/com.termux/files/usr/bin/termux-wake-unlock')) {
      try { execFileSync('/data/data/com.termux/files/usr/bin/termux-wake-unlock', [], { timeout: 2_000 }); } catch {}
    }
    acpPool.shutdown();
    carbonGateway?.close();
    netServer.close();
    store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runDaemon().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
