import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

export const DEFAULT_NO_PROXY = '127.0.0.1,localhost,::1';

export function mergeNoProxy(...values) {
  const seen = new Set();
  const out = [];
  for (const val of values) {
    for (const part of String(val ?? '').split(',')) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.join(',');
}

export function normalizeProxyUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let u;
  try {
    u = new URL(candidate);
  } catch {
    throw new Error('Invalid proxy URL (example: http://127.0.0.1:10808).');
  }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol) || !u.hostname) {
    throw new Error('Proxy URL must use http://, https://, socks5://, or socks5h://.');
  }
  if (u.pathname === '/' && !u.search && !u.hash) return u.toString().replace(/\/$/, '');
  return u.toString();
}

export function getProxyConfig(stateDir) {
  const file = path.join(stateDir, 'proxy.json');
  let mode = 'auto';
  let url = '';
  let noProxy = '';
  if (fs.existsSync(file)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data?.mode === 'auto' || data?.mode === 'http' || data?.mode === 'direct') mode = data.mode;
      if (typeof data?.url === 'string') url = data.url.trim();
      if (typeof data?.noProxy === 'string') noProxy = data.noProxy.trim();
    } catch {}
  }
  const envUrl = (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '').trim();
  const effectiveUrl = mode === 'http' ? url : (mode === 'direct' ? '' : envUrl);
  return { mode, url, noProxy, effectiveUrl };
}

export function saveProxyConfig(stateDir, { mode, url, noProxy }) {
  const nextMode = mode === 'http' || mode === 'direct' ? mode : 'auto';
  const prev = getProxyConfig(stateDir);
  const rawUrl = typeof url === 'string' ? url.trim() : '';
  let nextUrl = prev.url;
  if (rawUrl) {
    nextUrl = normalizeProxyUrl(rawUrl);
  } else if (nextMode === 'http') {
    throw new Error('Enter a proxy URL (for example http://127.0.0.1:10808).');
  }
  const nextNoProxy = typeof noProxy === 'string' && (nextMode === 'http' || noProxy.trim())
    ? noProxy.trim()
    : prev.noProxy;
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, 'proxy.json'), JSON.stringify({
    mode: nextMode,
    url: nextUrl,
    noProxy: nextNoProxy,
  }, null, 2) + '\n', { mode: 0o600 });
  return getProxyConfig(stateDir);
}

export function applyProxyEnv(stateDir, env, { requireLoopbackBypass = false } = {}) {
  const cfg = getProxyConfig(stateDir);
  if (cfg.mode === 'http' && cfg.url) {
    const mergedNoProxy = mergeNoProxy(cfg.noProxy, process.env.NO_PROXY, process.env.no_proxy, DEFAULT_NO_PROXY);
    env.HTTP_PROXY = cfg.url;
    env.HTTPS_PROXY = cfg.url;
    env.http_proxy = cfg.url;
    env.https_proxy = cfg.url;
    env.NO_PROXY = mergedNoProxy;
    env.no_proxy = mergedNoProxy;
    env.AGY_PROXY_MODE = 'http';
    env.AGY_PROXY_URL = cfg.url;
    env.AGY_NO_PROXY = '1';
    if (/^socks5h?:\/\//i.test(cfg.url)) {
      env.ALL_PROXY = cfg.url;
      env.all_proxy = cfg.url;
    } else {
      delete env.ALL_PROXY;
      delete env.all_proxy;
    }
  } else if (cfg.mode === 'direct') {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    delete env.ALL_PROXY;
    delete env.all_proxy;
    delete env.AGY_PROXY_URL;
    delete env.AGY_NO_PROXY;
    env.AGY_PROXY_MODE = 'direct';
    if (requireLoopbackBypass) {
      const merged = mergeNoProxy(env.NO_PROXY, env.no_proxy, DEFAULT_NO_PROXY);
      env.NO_PROXY = merged;
      env.no_proxy = merged;
    }
  } else if (requireLoopbackBypass) {
    const merged = mergeNoProxy(env.NO_PROXY, env.no_proxy, DEFAULT_NO_PROXY);
    env.NO_PROXY = merged;
    env.no_proxy = merged;
  }
  return env;
}

function decodeProxyPart(raw) {
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function sendHeadOverStream(stream, target, onStatus, onError) {
  let buf = '';
  let done = false;
  const reqPath = `${target.pathname || '/'}${target.search || ''}`;
  const writeReq = () => {
    if (done) return;
    stream.write(`HEAD ${reqPath} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`);
  };
  const fail = (err) => {
    if (done) return;
    done = true;
    onError(err);
  };
  stream.on('data', (chunk) => {
    if (done) return;
    buf += chunk.toString('latin1');
    const nl = buf.indexOf('\n');
    if (nl >= 0) {
      const firstLine = buf.slice(0, nl).trim();
      const m = firstLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i);
      done = true;
      if (m) onStatus(Number(m[1]));
      else onError(new Error(`Unexpected HTTP response: ${firstLine.slice(0, 80)}`));
    } else if (buf.length > 4096) {
      fail(new Error('HTTP response header too large'));
    }
  });
  stream.on('end', () => {
    if (done) return;
    const m = buf.trim().match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i);
    done = true;
    if (m) onStatus(Number(m[1]));
    else onError(new Error('Empty HTTP response from target'));
  });
  stream.on('error', fail);
  if (stream instanceof tls.TLSSocket) stream.once('secureConnect', writeReq);
  else writeReq();
}

export async function testProxyConnection(stateDir, { mode, url } = {}) {
  const saved = getProxyConfig(stateDir);
  const effMode = ['auto', 'http', 'direct'].includes(mode) ? mode : saved.mode;
  const rawUrl = effMode === 'direct'
    ? ''
    : (typeof url === 'string' && url.trim()
      ? url.trim()
      : (effMode === 'http' ? saved.url : saved.effectiveUrl));
  if (effMode === 'http' && !rawUrl) {
    return { ok: false, latencyMs: 0, proxyUrl: '', error: 'Enter a proxy URL first.' };
  }
  let proxyUrl = '';
  if (rawUrl) {
    try {
      proxyUrl = normalizeProxyUrl(rawUrl);
    } catch (err) {
      return { ok: false, latencyMs: 0, proxyUrl: rawUrl, error: err?.message || 'Invalid proxy URL.' };
    }
  }

  const testUrl = process.env.CCM_PROXY_TEST_URL || 'https://daily-cloudcode-pa.googleapis.com/';
  const timeoutMs = 6_000;
  const t0 = Date.now();

  if (!proxyUrl || effMode === 'direct') {
    try {
      const res = await fetch(testUrl, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
      try { await res.body?.cancel(); } catch {}
      return { ok: true, latencyMs: Date.now() - t0, statusCode: res.status, proxyUrl: '' };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, proxyUrl: '', error: err?.message || 'Connection failed' };
    }
  }

  const proxy = new URL(proxyUrl);
  const target = new URL(testUrl);

  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let sock = null;
    let tlsSock = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch {}
      try { tlsSock?.destroy(); } catch {}
      try { sock?.destroy(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: `Timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    if (proxy.protocol === 'http:' || proxy.protocol === 'https:') {
      const transport = proxy.protocol === 'https:' ? https : http;
      const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));
      const auth = (proxy.username || proxy.password)
        ? 'Basic ' + Buffer.from(`${decodeProxyPart(proxy.username)}:${decodeProxyPart(proxy.password)}`).toString('base64')
        : null;

      if (target.protocol === 'http:') {
        req = transport.request({
          host: proxy.hostname,
          port: proxyPort,
          method: 'HEAD',
          path: testUrl,
          headers: {
            Host: target.host,
            ...(auth ? { 'Proxy-Authorization': auth } : {}),
          },
        }, (res) => {
          res.resume();
          finish({ ok: true, latencyMs: Date.now() - t0, statusCode: res.statusCode, proxyUrl });
        });
        req.on('error', (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'Proxy connection failed' }));
        req.end();
        return;
      }

      const targetPort = Number(target.port || 443);
      const authority = `${target.hostname}:${targetPort}`;
      req = transport.request({
        host: proxy.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: authority,
        headers: {
          Host: authority,
          ...(auth ? { 'Proxy-Authorization': auth } : {}),
        },
      });
      req.on('connect', (res, socket) => {
        sock = socket;
        socket.on('error', (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'Proxy socket error' }));
        if (res.statusCode !== 200) {
          res.resume?.();
          return finish({
            ok: false,
            latencyMs: Date.now() - t0,
            statusCode: res.statusCode,
            proxyUrl,
            error: `Proxy CONNECT returned HTTP ${res.statusCode}`,
          });
        }
        tlsSock = tls.connect({
          socket,
          servername: target.hostname,
          rejectUnauthorized: process.env.CCM_PROXY_TEST_INSECURE !== '1',
        });
        sendHeadOverStream(
          tlsSock,
          target,
          (statusCode) => finish({ ok: true, latencyMs: Date.now() - t0, statusCode, proxyUrl }),
          (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'TLS connection failed' }),
        );
      });
      req.on('response', (res) => {
        res.resume();
        finish({
          ok: false,
          latencyMs: Date.now() - t0,
          statusCode: res.statusCode,
          proxyUrl,
          error: `Proxy rejected CONNECT (HTTP ${res.statusCode})`,
        });
      });
      req.on('error', (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'Proxy connection failed' }));
      req.end();
      return;
    }

    const proxyPort = Number(proxy.port || 1080);
    const hasAuth = Boolean(proxy.username || proxy.password);
    const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    const socket = net.createConnection({ host: proxy.hostname, port: proxyPort });
    sock = socket;
    let stage = 'greeting';
    let buf = Buffer.alloc(0);

    const sendConnectReq = () => {
      stage = 'connect';
      const hostBuf = Buffer.from(target.hostname, 'utf8');
      if (hostBuf.length > 255) {
        return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'Target host too long for SOCKS5' });
      }
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(targetPort, 0);
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
    };

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0 && !settled) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          const ver = buf[0];
          const method = buf[1];
          buf = buf.subarray(2);
          if (ver !== 0x05) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'Invalid SOCKS5 greeting' });
          if (method === 0xff) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'SOCKS5 auth method rejected' });
          if (method === 0x02) {
            if (!hasAuth) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'SOCKS5 proxy requires credentials' });
            const uBuf = Buffer.from(decodeProxyPart(proxy.username), 'utf8');
            const pBuf = Buffer.from(decodeProxyPart(proxy.password), 'utf8');
            stage = 'auth';
            socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
            continue;
          }
          if (method !== 0x00) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: `Unsupported SOCKS5 auth method ${method}` });
          sendConnectReq();
          continue;
        }
        if (stage === 'auth') {
          if (buf.length < 2) return;
          const ok = buf[1] === 0x00;
          buf = buf.subarray(2);
          if (!ok) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'SOCKS5 authentication failed' });
          sendConnectReq();
          continue;
        }
        if (stage === 'connect') {
          if (buf.length < 4) return;
          if (buf[0] !== 0x05) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'Invalid SOCKS5 reply' });
          if (buf[1] !== 0x00) return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: `SOCKS5 connect failed (code ${buf[1]})` });
          const atyp = buf[3];
          let need = 0;
          if (atyp === 1) need = 4 + 4 + 2;
          else if (atyp === 4) need = 4 + 16 + 2;
          else if (atyp === 3) {
            if (buf.length < 5) return;
            need = 4 + 1 + buf[4] + 2;
          } else {
            return finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: `Unsupported SOCKS5 address type ${atyp}` });
          }
          if (buf.length < need) return;
          buf = buf.subarray(need);
          socket.off('data', onData);
          if (target.protocol === 'https:') {
            tlsSock = tls.connect({
              socket,
              servername: target.hostname,
              rejectUnauthorized: process.env.CCM_PROXY_TEST_INSECURE !== '1',
            });
            sendHeadOverStream(
              tlsSock,
              target,
              (statusCode) => finish({ ok: true, latencyMs: Date.now() - t0, statusCode, proxyUrl }),
              (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'TLS connection failed' }),
            );
          } else {
            sendHeadOverStream(
              socket,
              target,
              (statusCode) => finish({ ok: true, latencyMs: Date.now() - t0, statusCode, proxyUrl }),
              (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'HTTP check failed' }),
            );
          }
          return;
        }
      }
    };

    socket.on('connect', () => {
      socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    });
    socket.on('data', onData);
    socket.on('error', (err) => finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: err?.message || 'SOCKS5 connection failed' }));
    socket.on('close', () => {
      if (!settled) finish({ ok: false, latencyMs: Date.now() - t0, proxyUrl, error: 'SOCKS5 proxy closed connection' });
    });
  });
}
