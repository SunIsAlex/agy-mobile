import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HYBRID_SPILLOVER_MODEL } from './config.mjs';
import { applyProxyEnv } from './proxy.mjs';
import { resolveDynamicModelEffort } from '../model-catalog.mjs';

export function isolateAgyApiKeyFiles(stateDir, agyDataDir) {
  const stateKeyFile = path.join(stateDir, 'gemini-api-key');
  const agyKeyFile = path.join(agyDataDir, 'gemini-api-key');
  const settingsFile = path.join(agyDataDir, 'settings.json');
  const providerFile = path.join(stateDir, 'auth-provider');

  let migratedKey = null;
  if (!fs.existsSync(stateKeyFile)) {
    if (fs.existsSync(agyKeyFile)) {
      try {
        const k = fs.readFileSync(agyKeyFile, 'utf8').trim();
        if (k) migratedKey = k;
      } catch {}
    }
    if (!migratedKey && fs.existsSync(settingsFile)) {
      try {
        const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        if (typeof s?.geminiApiKey === 'string' && s.geminiApiKey.trim()) {
          migratedKey = s.geminiApiKey.trim();
        }
      } catch {}
    }
    if (migratedKey) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(stateKeyFile, migratedKey + '\n', { mode: 0o600 });
      } catch {}
    }
  }

  if (fs.existsSync(agyKeyFile)) {
    try { fs.rmSync(agyKeyFile, { force: true }); } catch {}
  }

  if (fs.existsSync(settingsFile)) {
    try {
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      if (s && typeof s === 'object') {
        if (!fs.existsSync(providerFile) && s.modelProvider === 'gemini') {
          try {
            fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(providerFile, 'gemini\n', { mode: 0o600 });
          } catch {}
        }
        if ('geminiApiKey' in s || 'modelProvider' in s) {
          delete s.geminiApiKey;
          delete s.modelProvider;
          fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
        }
      }
    } catch {}
  }
}

export function getGeminiApiKey(stateDir, agyDataDir) {
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
    return process.env.GEMINI_API_KEY.trim();
  }
  const candidates = [
    path.join(stateDir, 'gemini-api-key'),
    path.join(agyDataDir, 'gemini-api-key'),
  ];
  for (const f of candidates) {
    if (fs.existsSync(f)) {
      try {
        const k = fs.readFileSync(f, 'utf8').trim();
        if (k) return k;
      } catch {}
    }
  }
  const settingsFile = path.join(agyDataDir, 'settings.json');
  if (fs.existsSync(settingsFile)) {
    try {
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      if (s.geminiApiKey && typeof s.geminiApiKey === 'string') return s.geminiApiKey.trim();
    } catch {}
  }
  return null;
}

export function maskGeminiKey(key) {
  if (!key) return null;
  return key.length > 8 ? `${key.slice(0, 4)}...${key.slice(-4)}` : 'Key configured';
}

export function readGoogleOAuthInfo(agyDataDir) {
  const tokenPath = path.join(agyDataDir, 'antigravity-oauth-token');
  if (!fs.existsSync(tokenPath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    const tok = data?.token && typeof data.token === 'object' ? data.token : data;
    const loggedIn = Boolean(tok?.access_token || tok?.refresh_token);
    const hasRefreshToken = Boolean(tok?.refresh_token);
    const rawExpiry = tok?.expiry ?? tok?.expiry_date ?? data?.expiry ?? data?.expiry_date ?? null;
    let expiryMs = null;
    if (typeof rawExpiry === 'number' && Number.isFinite(rawExpiry) && rawExpiry > 0) {
      expiryMs = rawExpiry > 1e12 ? rawExpiry : rawExpiry * 1000;
    } else if (typeof rawExpiry === 'string' && rawExpiry.trim()) {
      const parsed = Date.parse(rawExpiry.trim());
      if (Number.isFinite(parsed) && parsed > 0) expiryMs = parsed;
    }
    let email = typeof data?.id_token_email === 'string' && data.id_token_email.trim()
      ? data.id_token_email.trim()
      : (typeof data?.email === 'string' && data.email.trim() ? data.email.trim() : null);
    let orgName = null;
    const rawIdToken = typeof data?.id_token === 'string' ? data.id_token : (typeof tok?.id_token === 'string' ? tok.id_token : null);
    if (rawIdToken) {
      const parts = rawIdToken.split('.');
      if (parts.length >= 2) {
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        email = email ?? claims.email ?? null;
        orgName = claims.hd ?? claims.name ?? null;
      }
    }
    return {
      loggedIn,
      hasRefreshToken,
      authMethod: data?.auth_method || 'google-oauth',
      email,
      orgName,
      expiresAt: expiryMs ?? 0,
    };
  } catch {
    return null;
  }
}

export function isAutoRenewEnabled(stateDir) {
  if (process.env.CCM_AUTO_RENEW === '0') return false;
  const f = path.join(stateDir, 'auto-renew');
  if (fs.existsSync(f)) {
    try {
      const v = fs.readFileSync(f, 'utf8').trim().toLowerCase();
      if (v === '0' || v === 'false' || v === 'off') return false;
      if (v === '1' || v === 'true' || v === 'on') return true;
    } catch {}
  }
  return true;
}

export function setAutoRenewEnabled(stateDir, on) {
  const f = path.join(stateDir, 'auto-renew');
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, (on ? '1' : '0') + '\n', { mode: 0o600 });
  } catch {}
}

export function hasGoogleOAuthToken(agyDataDir) {
  return Boolean(readGoogleOAuthInfo(agyDataDir)?.loggedIn);
}

export function getConfiguredProvider(stateDir, agyDataDir) {
  const providerFile = path.join(stateDir, 'auth-provider');
  if (fs.existsSync(providerFile)) {
    try {
      const p = fs.readFileSync(providerFile, 'utf8').trim();
      if (p === 'google' || p === 'hybrid' || p === 'gemini') return p;
    } catch {}
  }
  const settingsFile = path.join(agyDataDir, 'settings.json');
  if (fs.existsSync(settingsFile)) {
    try {
      const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      if (s.modelProvider === 'gemini') return 'gemini';
      if (s.modelProvider && s.modelProvider !== 'gemini') return 'google';
    } catch {}
  }
  return !hasGoogleOAuthToken(agyDataDir) && Boolean(getGeminiApiKey(stateDir, agyDataDir)) ? 'gemini' : 'google';
}

export function isGeminiApiActive(stateDir, agyDataDir) {
  return getConfiguredProvider(stateDir, agyDataDir) === 'gemini' && Boolean(getGeminiApiKey(stateDir, agyDataDir));
}

export function getDailyApiLimitUsd(stateDir) {
  const f = path.join(stateDir, 'daily-api-limit');
  if (!fs.existsSync(f)) return 0;
  try {
    const n = Number(fs.readFileSync(f, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
  } catch {
    return 0;
  }
}

export function setDailyApiLimitUsd(stateDir, usd) {
  const f = path.join(stateDir, 'daily-api-limit');
  try {
    const n = Number(usd);
    if (!Number.isFinite(n) || n <= 0) {
      fs.rmSync(f, { force: true });
    } else {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(f, (Math.round(n * 100) / 100).toFixed(2) + '\n', { mode: 0o600 });
    }
  } catch {}
}

export function adcConfigured() {
  if (process.env.AGY_ADC_AUTH === '1') return true;
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return true;
  const gcloudDir = process.env.CLOUDSDK_CONFIG || path.join(os.homedir(), '.config', 'gcloud');
  try { return fs.existsSync(path.join(gcloudDir, 'application_default_credentials.json')); } catch { return false; }
}

export function saveGeminiApiKey(stateDir, agyDataDir, apiKey) {
  const key = String(apiKey ?? '').trim();
  if (!key) return;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stateDir, 'gemini-api-key'), key + '\n', { mode: 0o600 });
  } catch {}
  isolateAgyApiKeyFiles(stateDir, agyDataDir);
}

export function setAgyModelProvider(stateDir, agyDataDir, provider) {
  const normalized = provider === 'gemini' ? 'gemini' : (provider === 'hybrid' ? 'hybrid' : 'google');
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stateDir, 'auth-provider'), normalized + '\n', { mode: 0o600 });
  } catch {}
  isolateAgyApiKeyFiles(stateDir, agyDataDir);
}

export async function getAuthStatus({ stateDir, agyDataDir, claudeBin, todayApiUsd = 0 }) {
  const geminiKey = getGeminiApiKey(stateDir, agyDataDir);
  const maskedGeminiKey = maskGeminiKey(geminiKey);
  const provider = getConfiguredProvider(stateDir, agyDataDir);
  const dailyApiLimitUsd = getDailyApiLimitUsd(stateDir);
  const oauth = readGoogleOAuthInfo(agyDataDir);
  const autoRenew = isAutoRenewEnabled(stateDir);
  const tokenExpiresAt = oauth?.expiresAt ?? 0;

  if (provider === 'gemini' && geminiKey) {
    return {
      loggedIn: true,
      authMethod: 'gemini-api-key',
      email: null,
      subscriptionType: 'Gemini API',
      orgName: maskedGeminiKey,
      provider: 'gemini',
      hasGeminiKey: true,
      maskedGeminiKey,
      dailyApiLimitUsd,
      todayApiUsd,
      autoRenew,
      tokenExpiresAt,
    };
  }
  if (provider === 'hybrid') {
    return {
      loggedIn: Boolean(oauth?.loggedIn || geminiKey),
      authMethod: oauth?.loggedIn ? 'hybrid' : (geminiKey ? 'gemini-api-key' : null),
      email: oauth?.email ?? null,
      subscriptionType: 'Hybrid (Sub + API)',
      orgName: oauth?.orgName ?? maskedGeminiKey,
      provider: 'hybrid',
      hasGeminiKey: Boolean(geminiKey),
      maskedGeminiKey,
      dailyApiLimitUsd,
      todayApiUsd,
      autoRenew,
      tokenExpiresAt,
    };
  }
  if (oauth) {
    return {
      loggedIn: oauth.loggedIn,
      authMethod: oauth.authMethod,
      email: oauth.email,
      subscriptionType: 'Antigravity',
      orgName: oauth.orgName,
      provider: 'google',
      hasGeminiKey: Boolean(geminiKey),
      maskedGeminiKey,
      dailyApiLimitUsd,
      todayApiUsd,
      autoRenew,
      tokenExpiresAt,
    };
  }
  if (geminiKey) {
    return {
      loggedIn: false,
      authMethod: null,
      email: null,
      subscriptionType: null,
      orgName: null,
      provider: 'google',
      hasGeminiKey: true,
      maskedGeminiKey,
      dailyApiLimitUsd,
      todayApiUsd,
      autoRenew,
      tokenExpiresAt,
    };
  }
  return new Promise((resolve) => {
    const env = applyProxyEnv(stateDir, {
      ...process.env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: agyDataDir } : {}),
    });
    execFile(claudeBin, ['auth', 'status', '--json'], { timeout: 10_000, env }, (_err, stdout) => {
      try {
        const res = JSON.parse(stdout);
        resolve({ ...res, provider: 'google', hasGeminiKey: false, maskedGeminiKey: null, dailyApiLimitUsd, todayApiUsd });
      } catch {
        resolve({ loggedIn: false, authMethod: null, email: null, subscriptionType: null, orgName: null, provider: 'google', hasGeminiKey: false, maskedGeminiKey: null, dailyApiLimitUsd, todayApiUsd });
      }
    });
  });
}

export function quotaBucketForModel(model) {
  const m = (model || '').toLowerCase();
  if (m.startsWith('claude-') || m.startsWith('gpt-')) return '3p';
  if (m.includes('argon')) return 'gemini-argon';
  if (m.includes('carbon')) return 'gemini-carbon';
  if (m.includes('neon')) return 'gemini-neon';
  if (m.includes('helium')) return 'gemini-helium';
  return 'gemini';
}

export function windowForModel(model, windows) {
  if (!Array.isArray(windows) || !windows.length) return null;
  const m = (model || '').toLowerCase();
  let matching;
  if (m.startsWith('claude-') || m.startsWith('gpt-')) {
    matching = windows.filter((w) => w.id.startsWith('3p-') || w.id === 'five_hour' || w.id.startsWith('seven_day'));
  } else if (m.includes('carbon')) {
    matching = windows.filter((w) => w.id.includes('carbon'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('argon') && !w.id.includes('neon') && !w.id.includes('helium'));
  } else if (m.includes('argon')) {
    matching = windows.filter((w) => w.id.includes('argon'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('carbon') && !w.id.includes('neon') && !w.id.includes('helium'));
  } else if (m.includes('neon')) {
    matching = windows.filter((w) => w.id.includes('neon'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('argon') && !w.id.includes('carbon') && !w.id.includes('helium'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-'));
  } else if (m.includes('helium')) {
    matching = windows.filter((w) => w.id.includes('helium'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('argon') && !w.id.includes('carbon') && !w.id.includes('neon'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-'));
  } else if (m.startsWith('gemini-')) {
    matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('argon') && !w.id.includes('carbon') && !w.id.includes('neon') && !w.id.includes('helium'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-'));
  } else {
    matching = windows.filter((w) => w.id.startsWith('gemini-') && !w.id.includes('argon') && !w.id.includes('carbon') && !w.id.includes('neon') && !w.id.includes('helium'));
    if (!matching.length) matching = windows.filter((w) => w.id.startsWith('gemini-'));
    if (!matching.length) matching = windows.filter((w) => !w.id.startsWith('3p-'));
  }
  const pool = matching.length ? matching : windows;
  const active = pool.filter((w) => !w.disabled);
  const candidates = active.length ? active : pool;
  return candidates.reduce((max, w) => (!max || (w.utilization ?? 0) > (max.utilization ?? 0) ? w : max), null);
}

export function isModelQuotaExhausted(model, limitsObj) {
  if (!limitsObj?.windows) return false;
  const win = windowForModel(model, limitsObj.windows);
  if (!win || win.disabled) return false;
  if (win.resetsAt > 0 && win.resetsAt <= Date.now()) return false;
  return (win.utilization ?? 0) >= 1;
}

export function probeModelForBucket(bucket, sessionModel) {
  if (sessionModel && quotaBucketForModel(sessionModel) === bucket) return sessionModel;
  if (bucket === '3p') return 'claude-opus-5-5';
  if (bucket === 'gemini-argon') return 'gemini-4-argon';
  if (bucket === 'gemini-carbon') return 'gemini-4-carbon';
  if (bucket === 'gemini-neon') return 'gemini-4-neon';
  if (bucket === 'gemini-helium') return 'gemini-helium';
  return HYBRID_SPILLOVER_MODEL;
}

export function effectiveBucketForModel(model, windows) {
  const logical = quotaBucketForModel(model);
  const win = windowForModel(model, windows);
  if (!win?.id) return logical;
  const id = String(win.id).toLowerCase();
  if (id.startsWith('3p-') || id === 'five_hour' || id.startsWith('seven_day')) return '3p';
  if (id.includes('carbon')) return 'gemini-carbon';
  if (id.includes('argon')) return 'gemini-argon';
  if (id.includes('neon')) return 'gemini-neon';
  if (id.includes('helium')) return 'gemini-helium';
  if (id.startsWith('gemini-')) return 'gemini';
  return logical;
}

export function estimateApiCostUsd(model, inputTokens, outputTokens, cacheReadTokens = 0) {
  const m = String(model ?? '').toLowerCase();
  let inPerM = 0.30;
  let cachePerM = 0.03;
  let outPerM = 2.50;
  if (m.includes('carbon')) {
    inPerM = 2.00;
    cachePerM = 0.20;
    outPerM = 12.00;
  } else if (m.includes('argon') || m.includes('pro')) {
    inPerM = 1.25;
    cachePerM = 0.125;
    outPerM = 10.00;
  }
  const uncachedIn = Math.max(0, Number(inputTokens) || 0);
  const cachedIn = Math.max(0, Number(cacheReadTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  return (uncachedIn * inPerM + cachedIn * cachePerM + out * outPerM) / 1_000_000;
}

export function resolveAgyModelEffort(rawModel, rawEffort, billing = 'sub', catalog = null) {
  return resolveDynamicModelEffort(catalog, rawModel, rawEffort, billing);
}

export function resolveSessionRouting({
  model,
  effectiveModel = null,
  effort,
  hydrogenSubUnsupported = false,
  isBucketExhausted,
  limits,
  stateDir,
  agyDataDir,
  todayApiCostUsd,
}) {
  const provider = getConfiguredProvider(stateDir, agyDataDir);
  const apiKey = getGeminiApiKey(stateDir, agyDataDir);
  const hasOAuth = hasGoogleOAuthToken(agyDataDir);
  const baseModel = model ? String(model).replace(/-(low|medium|high|xhigh)$/, '') : null;
  const isHydrogen = baseModel === 'gemini-4-hydrogen';
  const isSubOnlyModel = Boolean(baseModel && (baseModel.startsWith('claude-') || baseModel.startsWith('gpt-') || baseModel.includes('orchestrator')));

  if (provider === 'gemini' && apiKey) {
    const apiModel = isSubOnlyModel ? HYBRID_SPILLOVER_MODEL : model;
    return { billing: 'api', model: apiModel, effort, reason: 'gemini_provider' };
  }

  if (provider === 'hybrid') {
    if (!hasOAuth) {
      if (!apiKey) return { billing: 'sub', model, effort, reason: 'subscription' };
      const apiModel = isSubOnlyModel ? HYBRID_SPILLOVER_MODEL : (model || HYBRID_SPILLOVER_MODEL);
      return { billing: 'api', model: apiModel, effort: effort ?? 'medium', reason: 'no_oauth' };
    }
    if (isHydrogen && hydrogenSubUnsupported && apiKey) {
      const cap = getDailyApiLimitUsd(stateDir);
      const spent = cap > 0 ? todayApiCostUsd() : 0;
      if (!(cap > 0 && spent >= cap)) {
        return { billing: 'api', model, effort, reason: 'hydrogen_sub_unsupported' };
      }
      return { billing: 'sub', model: null, effort, reason: 'api_cap_fallback_sub' };
    }
    const targetSubModel = model || effectiveModel || 'agy';
    const targetBucket = effectiveBucketForModel(targetSubModel, limits?.windows);
    if (isBucketExhausted?.(targetSubModel)) {
      const canTryHydrogenSub = !isHydrogen && targetBucket !== 'gemini' && !hydrogenSubUnsupported;
      if (canTryHydrogenSub && !isBucketExhausted?.(HYBRID_SPILLOVER_MODEL)) {
        return { billing: 'sub', model: HYBRID_SPILLOVER_MODEL, effort, reason: 'hybrid_sub_fallback' };
      }
      if (apiKey) {
        const cap = getDailyApiLimitUsd(stateDir);
        const spent = cap > 0 ? todayApiCostUsd() : 0;
        if (!(cap > 0 && spent >= cap)) {
          const spilloverModel = baseModel === 'gemini-4-carbon' ? model : HYBRID_SPILLOVER_MODEL;
          const spilloverEffort = effort ?? 'medium';
          return { billing: 'api', model: spilloverModel, effort: spilloverEffort, reason: 'hybrid_spillover' };
        }
        return { billing: 'sub', model, effort, reason: 'api_cap_reached' };
      }
    }
  }

  return { billing: 'sub', model, effort, reason: 'subscription' };
}

export class QuotaTracker {
  constructor({ stateDir, agyDataDir, claudeBin, onLimitsUpdate }) {
    this.stateDir = stateDir;
    this.agyDataDir = agyDataDir;
    this.claudeBin = claudeBin;
    this.onLimitsUpdate = onLimitsUpdate ?? (() => {});
    this.limitsFile = path.join(stateDir, 'limits.json');
    this.limits = null;
    try { this.limits = JSON.parse(fs.readFileSync(this.limitsFile, 'utf8')); } catch {}
    this.refreshPromise = null;
    this.lastRefresh = 0;
  }

  parseAgyLimitsOutput(parsed) {
    const groups = parsed?.command?.data?.groups ?? parsed?.groups;
    if (!Array.isArray(groups)) return false;
    const windows = [];
    let anyExhausted = false;
    for (const g of groups) {
      for (const b of g?.buckets ?? []) {
        const rem = typeof b?.remaining_fraction === 'number'
          ? b.remaining_fraction
          : (typeof b?.remainingFraction === 'number' ? b.remainingFraction : null);
        if (rem === null) continue;
        const utilization = Math.max(0, Math.min(1, 1 - rem));
        if (rem <= 0) anyExhausted = true;
        const resetStr = b.reset_time ?? b.resetTime;
        const resetsAt = resetStr ? (Date.parse(resetStr) || 0) : 0;
        const id = b.id || b.bucketId || b.label || b.displayName || 'quota';
        const disabled = Boolean(b.disabled);
        const description = typeof b.description === 'string' && b.description ? b.description : undefined;
        windows.push({
          id,
          utilization,
          resetsAt,
          ...(disabled ? { disabled: true } : {}),
          ...(description ? { description } : {}),
        });
      }
    }
    if (!windows.length) return false;
    this.limits = { status: anyExhausted ? 'rejected' : 'allowed', windows, updatedAt: Date.now() };
    try { fs.writeFileSync(this.limitsFile, JSON.stringify(this.limits)); } catch {}
    this.onLimitsUpdate(this.limits);
    return true;
  }

  async fetchDirectAgyQuota() {
    if (isGeminiApiActive(this.stateDir, this.agyDataDir)) return false;
    if (process.env.FAKE_AGY_USAGE === '1' && !process.env.CCM_QUOTA_URL) return false;
    const tokenPath = path.join(this.agyDataDir, 'antigravity-oauth-token');
    if (!fs.existsSync(tokenPath)) return false;
    let accessToken = null;
    try {
      const data = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      accessToken = data?.token?.access_token ?? data?.access_token;
    } catch { return false; }
    if (!accessToken || typeof accessToken !== 'string') return false;
    if (!process.env.CCM_QUOTA_URL && (accessToken === 'ya29.test' || accessToken.startsWith('ya29.fake'))) return false;
    let project = 'default-cli-project';
    try {
      const p = fs.readFileSync(path.join(this.agyDataDir, 'cache', 'default_project_id.txt'), 'utf8').trim();
      if (p) project = p;
    } catch {}
    const url = process.env.CCM_QUOTA_URL || 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'User-Agent': `antigravity/cli/1.5.6 (aidev_client; os_type=${process.platform}; arch=${process.arch}; auth_method=consumer)`,
        },
        body: JSON.stringify({ project }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return false;
      const json = await res.json();
      return this.parseAgyLimitsOutput(json);
    } catch {
      return false;
    }
  }

  refresh(force = false) {
    if (this.refreshPromise) return this.refreshPromise;
    if (!force && Date.now() - this.lastRefresh < 4_000) return Promise.resolve(this.limits);
    this.lastRefresh = Date.now();
    this.refreshPromise = (async () => {
      try {
        if (await this.fetchDirectAgyQuota()) return this.limits;
        const geminiApiKey = isGeminiApiActive(this.stateDir, this.agyDataDir)
          ? getGeminiApiKey(this.stateDir, this.agyDataDir)
          : null;
        const env = applyProxyEnv(this.stateDir, {
          ...process.env,
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
          ...(process.env.CCM_AGY_DIR ? { ANTIGRAVITY_APP_DATA_DIR: this.agyDataDir } : {}),
        });
        delete env.AGY_ADC_AUTH;
        if (geminiApiKey) env.GEMINI_API_KEY = geminiApiKey;
        else {
          delete env.GEMINI_API_KEY;
          delete env.AGY_LLM_GATEWAY_URL;
          delete env.GOOGLE_GEMINI_BASE_URL;
        }
        await new Promise((resolve) => {
          execFile(this.claudeBin, ['-p', '/usage', '--output-format', 'json'], { timeout: 15_000, env }, (err, stdout) => {
            if (!err && stdout) {
              try { this.parseAgyLimitsOutput(JSON.parse(stdout)); } catch {}
            }
            resolve();
          });
        });
      } finally {
        this.refreshPromise = null;
      }
      return this.limits;
    })();
    return this.refreshPromise;
  }
}
