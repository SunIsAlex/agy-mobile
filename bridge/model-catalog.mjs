/**
 * Dynamic model & reasoning effort discovery and resolution for agy CLI and ACP.
 * Zero hardcoded model allowlists or closed effort enums.
 */

export const EFFORT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

const CANONICAL_EFFORT_RANK = {
  none: 0,
  off: 0,
  minimal: 1,
  min: 1,
  low: 2,
  medium: 3,
  med: 3,
  high: 4,
  xhigh: 5,
  'very-high': 5,
  'extra-high': 5,
  max: 6,
};

const KNOWN_SPLIT_SUFFIXES = ['low', 'medium', 'high', 'xhigh', 'max', 'minimal'];

export function isValidEffortId(value) {
  return typeof value === 'string' && EFFORT_SLUG_RE.test(value.trim());
}

export function normalizeEffortId(value) {
  if (!isValidEffortId(value)) return null;
  return value.trim().toLowerCase();
}

export function effortRank(id, discoveryIndex = 0) {
  const key = String(id ?? '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(CANONICAL_EFFORT_RANK, key)) {
    return CANONICAL_EFFORT_RANK[key];
  }
  return 100 + discoveryIndex;
}

export function humanizeEffortLabel(id) {
  const clean = String(id ?? '').trim();
  if (!clean) return 'Default';
  const lower = clean.toLowerCase();
  if (lower === 'xhigh') return 'XHigh';
  return lower
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function titleCaseToken(token) {
  const lower = token.toLowerCase();
  if (lower === 'gpt' || lower === 'oss' || lower === 'ai' || lower === 'api') return lower.toUpperCase();
  if (/^\d+[a-z]+$/i.test(token)) {
    return token.replace(/^(\d+)([a-z]+)$/i, (_, n, unit) => `${n}${unit.toUpperCase()}`);
  }
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/** Generically produces a human-readable display label from a raw model ID when none was supplied. */
export function humanizeModelId(id) {
  const clean = String(id ?? '').trim();
  if (!clean) return '';
  const orchMatch = clean.match(/^.+?-orchestrator(?:-(.+))?$/i);
  if (orchMatch) {
    const variant = orchMatch[1]
      ? orchMatch[1].split('-').filter(Boolean).map(titleCaseToken).join(' ')
      : '';
    return variant ? `Orchestrator (${variant})` : 'Orchestrator';
  }
  if (clean.toLowerCase().startsWith('claude-')) {
    const parts = clean.slice('claude-'.length).split('-').filter((p) => !(/^\d{8}$/.test(p)));
    const family = parts[0] && !/^\d+$/.test(parts[0]) ? titleCaseToken(parts[0]) : null;
    if (family) {
      const nums = [];
      for (let i = 1; i < parts.length; i++) {
        if (/^\d+$/.test(parts[i])) nums.push(parts[i]);
        else break;
      }
      const ver = nums.join('.');
      return `Claude ${family}${ver ? ` ${ver}` : ''}`;
    }
  }
  if (!clean.includes('-')) return clean;
  return clean.split('-').filter(Boolean).map(titleCaseToken).join(' ');
}

/** Generically produces a concise chip/button label from a model's full display label. */
export function deriveShortModelLabel(label, id = '') {
  const text = String(label ?? '').trim() || humanizeModelId(id) || String(id ?? '').trim();
  if (!text) return '';
  if (text.startsWith('Gemini ') && text.length > 'Gemini '.length) {
    return text.slice('Gemini '.length);
  }
  if (text.startsWith('Claude ') && text.length > 'Claude '.length) {
    return text.slice('Claude '.length);
  }
  if (text.startsWith('Orchestrator ')) {
    return 'Orch ' + text.slice('Orchestrator '.length);
  }
  return text;
}

/** Strips ANSI CSI/OSC sequences and splits spinner carriage-returns before matching CLI model rows. */
export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');
}

/**
 * Parses `agy models` stdout/stderr into grouped models + discovered effort levels.
 * Line format: `<id><2+ spaces or tabs><Display Label>`.
 */
export function parseAgyModelsOutput(rawText) {
  const cleaned = stripAnsi(rawText);
  const rawEntries = [];
  for (const rawLine of cleaned.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:\s{2,}|\t+)(.+)$/);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!id || !label) continue;
    rawEntries.push({ id, label });
  }
  return groupModelEntries(rawEntries);
}

/**
 * Parses ACP `models.availableModels` (`Array<{ modelId, name } | string>`) into grouped models + efforts.
 */
export function parseAcpModelsList(availableModels) {
  if (!Array.isArray(availableModels)) return { models: [], efforts: [] };
  const rawEntries = [];
  for (const item of availableModels) {
    const id = typeof item === 'string'
      ? item.trim()
      : String(item?.modelId ?? item?.id ?? '').trim();
    if (!id) continue;
    const supplied = typeof item === 'object' && item ? String(item.name ?? item.label ?? '').trim() : '';
    rawEntries.push({ id, label: supplied || id });
  }
  return groupModelEntries(rawEntries);
}

/**
 * Groups flat raw CLI/ACP model entries by base model + effort variants without hardcoding model names.
 */
export function groupModelEntries(rawEntries) {
  const deduped = [];
  const seenIds = new Set();
  for (const entry of rawEntries ?? []) {
    const id = String(entry?.id ?? '').trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    deduped.push({ id, label: String(entry?.label ?? '').trim() || id });
  }

  const rawIdSet = new Set(deduped.map((e) => e.id.toLowerCase()));
  const candidates = deduped.map((entry) => {
    const labelled = entry.label.match(/^(.+?)\s*\(([^()]+)\)$/);
    if (labelled) {
      const candLabel = labelled[1].trim();
      const effortLabel = labelled[2].trim();
      const effortId = effortLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      if (effortId && isValidEffortId(effortId)) {
        const suffix = '-' + effortId;
        if (entry.id.toLowerCase().endsWith(suffix) && entry.id.length > suffix.length) {
          const candBaseId = entry.id.slice(0, -suffix.length);
          if (!rawIdSet.has(candBaseId.toLowerCase())) {
            return {
              entry,
              candBaseId,
              candBaseKey: candBaseId.toLowerCase(),
              candLabel,
              effortId,
              effortLabel,
            };
          }
        }
      }
      return { entry, candBaseId: null, candBaseKey: null, candLabel: entry.label, effortId: null, effortLabel: null };
    }

    if (entry.label === entry.id) {
      const unlabelled = entry.id.match(/^(.+-.+)-([a-z][a-z0-9]*)$/i);
      if (unlabelled) {
        const candBaseId = unlabelled[1];
        const effortId = unlabelled[2].toLowerCase();
        if (!rawIdSet.has(candBaseId.toLowerCase()) && isValidEffortId(effortId)) {
          return {
            entry,
            candBaseId,
            candBaseKey: candBaseId.toLowerCase(),
            candLabel: humanizeModelId(candBaseId),
            effortId,
            effortLabel: humanizeEffortLabel(effortId),
          };
        }
      }
    }

    return { entry, candBaseId: null, candBaseKey: null, candLabel: entry.label, effortId: null, effortLabel: null };
  });

  // Group counts per candidate base ID to confirm genuine multi-effort model families.
  const baseVariants = new Map();
  for (const c of candidates) {
    if (!c.candBaseKey) continue;
    let set = baseVariants.get(c.candBaseKey);
    if (!set) {
      set = new Set();
      baseVariants.set(c.candBaseKey, set);
    }
    set.add(c.effortId);
  }

  const confirmedEffortIds = new Set();
  for (const [, effortsSet] of baseVariants) {
    if (effortsSet.size >= 2) {
      for (const eff of effortsSet) confirmedEffortIds.add(eff);
    }
  }

  const models = [];
  const modelsByKey = new Map();

  for (const c of candidates) {
    const canFold = Boolean(
      c.candBaseKey && (
        (baseVariants.get(c.candBaseKey)?.size ?? 0) >= 2 ||
        confirmedEffortIds.has(c.effortId)
      ),
    );
    if (canFold) {
      let group = modelsByKey.get(c.candBaseKey);
      if (!group) {
        const displayLabel = c.candLabel;
        group = {
          id: c.candBaseId,
          label: displayLabel,
          shortLabel: deriveShortModelLabel(displayLabel, c.candBaseId),
          efforts: [],
          defaultEffort: null,
          rawIds: [],
          _firstEffortId: c.effortId,
        };
        modelsByKey.set(c.candBaseKey, group);
        models.push(group);
      }
      if (!group.efforts.some((e) => e.id === c.effortId)) {
        group.efforts.push({
          id: c.effortId,
          label: c.effortLabel,
          variantId: c.entry.id,
          _idx: group.efforts.length,
        });
      }
      if (!group.rawIds.includes(c.entry.id)) {
        group.rawIds.push(c.entry.id);
      }
    } else {
      const displayLabel = c.entry.label === c.entry.id ? humanizeModelId(c.entry.id) : c.entry.label;
      const standalone = {
        id: c.entry.id,
        label: displayLabel,
        shortLabel: deriveShortModelLabel(displayLabel, c.entry.id),
        efforts: [],
        defaultEffort: null,
        rawIds: [c.entry.id],
      };
      modelsByKey.set(c.entry.id.toLowerCase(), standalone);
      models.push(standalone);
    }
  }

  const globalEfforts = [];
  const seenGlobalEfforts = new Map();

  for (const m of models) {
    if (m.efforts.length > 0) {
      m.efforts.sort((a, b) => effortRank(a.id, a._idx) - effortRank(b.id, b._idx));
      m.defaultEffort = m.efforts.some((e) => e.id === 'high') ? 'high' : m._firstEffortId || m.efforts[0].id;
      for (const eff of m.efforts) {
        if (!seenGlobalEfforts.has(eff.id)) {
          const item = { id: eff.id, label: eff.label, _idx: globalEfforts.length };
          seenGlobalEfforts.set(eff.id, item);
          globalEfforts.push(item);
        }
        delete eff._idx;
      }
    }
    delete m._firstEffortId;
  }

  globalEfforts.sort((a, b) => effortRank(a.id, a._idx) - effortRank(b.id, b._idx));
  const efforts = globalEfforts.map(({ id, label }) => ({ id, label }));

  return { models, efforts };
}

function geminiGenerationAlias(text) {
  const clean = String(text ?? '').trim();
  if (/^gemini-4-/i.test(clean)) return clean.replace(/^gemini-4-/i, 'gemini-');
  if (/^gemini-(?!\d)/i.test(clean)) return clean.replace(/^gemini-/i, 'gemini-4-');
  return null;
}

function findCatalogModelExact(list, text) {
  const lower = text.toLowerCase();

  for (const entry of list) {
    if (String(entry.id).toLowerCase() === lower) {
      return { entry, suffixEffort: null };
    }
    const rawMatch = (entry.rawIds ?? []).find((r) => String(r).toLowerCase() === lower);
    if (rawMatch) {
      const eff = (entry.efforts ?? []).find((e) => String(e.variantId ?? '').toLowerCase() === lower)
        ?? (entry.efforts ?? []).find((e) => lower.endsWith('-' + e.id));
      return { entry, suffixEffort: eff?.id ?? null };
    }
    const varMatch = (entry.efforts ?? []).find((e) => String(e.variantId ?? '').toLowerCase() === lower);
    if (varMatch) {
      return { entry, suffixEffort: varMatch.id };
    }
  }

  for (const entry of list) {
    for (const eff of entry.efforts ?? []) {
      const baseWithEff = `${String(entry.id).toLowerCase()}-${eff.id}`;
      if (lower === baseWithEff) {
        return { entry, suffixEffort: eff.id };
      }
    }
  }

  return null;
}

/**
 * Finds a model entry in [catalog] by base ID, variant ID, or base+effort suffix.
 * Also handles optional Gemini generation aliases (e.g. `gemini-4-helium` <-> `gemini-helium`).
 * Returns `{ entry, suffixEffort }` or `null`.
 */
export function findCatalogModel(catalog, rawModel) {
  const text = String(rawModel ?? '').trim();
  if (!text) return null;
  const list = Array.isArray(catalog?.models) ? catalog.models : [];
  const direct = findCatalogModelExact(list, text);
  if (direct) return direct;
  const alias = geminiGenerationAlias(text);
  return alias ? findCatalogModelExact(list, alias) : null;
}

function normalizeQuerySlug(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * Resolves a `/model <query>` argument dynamically against the discovered catalog.
 * Returns `null` for `default`/`auto`, the matched model ID, or the raw query untouched.
 */
export function resolveCatalogModelQuery(catalog, query) {
  const raw = String(query ?? '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === 'default' || lower === 'auto') return null;

  const list = Array.isArray(catalog?.models) ? catalog.models : [];
  if (list.length === 0) return raw;

  const exact = findCatalogModel(catalog, raw);
  if (exact) {
    if (!exact.suffixEffort) return exact.entry.id;
    const matchedVar = (exact.entry.efforts ?? []).find((e) => e.id === exact.suffixEffort)?.variantId;
    return matchedVar || `${exact.entry.id}-${exact.suffixEffort}`;
  }

  const byLabel = list.find(
    (m) => String(m.label ?? '').toLowerCase() === lower || String(m.shortLabel ?? '').toLowerCase() === lower,
  );
  if (byLabel) return byLabel.id;

  const slug = normalizeQuerySlug(raw);
  const aliasSlug = geminiGenerationAlias(slug);
  const bySlug = list.find((m) => (
    normalizeQuerySlug(m.id) === slug ||
    normalizeQuerySlug(m.label) === slug ||
    normalizeQuerySlug(m.shortLabel) === slug ||
    (aliasSlug && (
      normalizeQuerySlug(m.id) === aliasSlug ||
      normalizeQuerySlug(m.label) === aliasSlug
    ))
  ));
  if (bySlug) return bySlug.id;

  // Substring/keyword search (e.g. "/model neon" -> gemini-4-neon, "/model gemini 4 helium" -> gemini-helium).
  const wantsOrch = lower.includes('orch');
  const pools = wantsOrch
    ? [list]
    : [list.filter((m) => !String(m.id).toLowerCase().includes('orchestrator') && !String(m.label).toLowerCase().includes('orchestrator')), list];

  for (const pool of pools) {
    const hit = pool.find((m) => {
      const idLow = String(m.id ?? '').toLowerCase();
      const lblLow = String(m.label ?? '').toLowerCase();
      const shortLow = String(m.shortLabel ?? '').toLowerCase();
      const idSlug = normalizeQuerySlug(m.id);
      const lblSlug = normalizeQuerySlug(m.label);
      return idLow.includes(lower) || lblLow.includes(lower) || shortLow.includes(lower)
        || (slug && (idSlug.includes(slug) || lblSlug.includes(slug)))
        || (aliasSlug && (idSlug.includes(aliasSlug) || lblSlug.includes(aliasSlug)));
    });
    if (hit) return hit.id;
  }

  return raw;
}

/**
 * Validates a user-supplied reasoning effort against the discovered catalog (or valid slug when uncataloged).
 */
export function isSupportedEffortInCatalog(catalog, effort) {
  const norm = normalizeEffortId(effort);
  if (!norm) return false;
  const list = Array.isArray(catalog?.efforts) ? catalog.efforts : [];
  if (list.length === 0) return true;
  if (list.some((e) => String(e.id).toLowerCase() === norm)) return true;
  if (norm === 'max' && list.some((e) => ['high', 'xhigh', 'very-high', 'extra-high'].includes(String(e.id).toLowerCase()))) {
    return true;
  }
  return false;
}

/**
 * Resolves `(rawModel, rawEffort, billing)` into concrete CLI `--model` + `--effort` flags
 * driven by the discovered model catalog without hardcoded model lists.
 */
export function resolveDynamicModelEffort(catalog, rawModel, rawEffort, billing = 'sub') {
  const reqEffort = normalizeEffortId(rawEffort);
  const hit = findCatalogModel(catalog, rawModel);

  if (hit) {
    const { entry, suffixEffort } = hit;
    if (!Array.isArray(entry.efforts) || entry.efforts.length === 0) {
      return { model: entry.id, effort: null };
    }
    const allSupported = entry.efforts.map((e) => String(e.id).toLowerCase());
    // During Hybrid API spillover, avoid requesting subscription-only xhigh when high is available.
    const effective = (billing === 'api' && catalog?.provider !== 'gemini' && allSupported.includes('xhigh') && allSupported.includes('high'))
      ? allSupported.filter((e) => e !== 'xhigh')
      : allSupported;

    const pickClosest = (targetId) => {
      if (!targetId) return null;
      if (effective.includes(targetId)) return targetId;
      if (targetId === 'max') return effective[effective.length - 1];
      const rank = effortRank(targetId, 999);
      let best = null;
      for (const eff of effective) {
        if (effortRank(eff, 0) <= rank) best = eff;
      }
      return best ?? effective[effective.length - 1] ?? effective[0];
    };

    const chosen = pickClosest(reqEffort)
      ?? (suffixEffort ? pickClosest(suffixEffort) : null)
      ?? (entry.defaultEffort ? pickClosest(String(entry.defaultEffort).toLowerCase()) : null)
      ?? effective[0];

    return { model: entry.id, effort: chosen };
  }

  // Fallback when rawModel is not yet in catalog (startup race, custom override, or uncataloged CLI).
  const dynamicSuffixes = Array.isArray(catalog?.efforts) && catalog.efforts.length > 0
    ? [...new Set([...catalog.efforts.map((e) => String(e.id).toLowerCase()), ...KNOWN_SPLIT_SUFFIXES])]
    : KNOWN_SPLIT_SUFFIXES;
  const escaped = dynamicSuffixes.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length);
  const suffixRe = escaped.length > 0 ? new RegExp(`^(.*)-(${escaped.join('|')})$`, 'i') : null;

  const modelStr = rawModel ? String(rawModel).trim() : null;
  const suffixMatch = modelStr && suffixRe ? modelStr.match(suffixRe) : null;
  const baseModel = suffixMatch ? suffixMatch[1] : modelStr;
  const suffixEffort = suffixMatch ? suffixMatch[2].toLowerCase() : null;

  if (!baseModel) {
    return { model: null, effort: reqEffort };
  }

  if (!Array.isArray(catalog?.models) || catalog.models.length === 0) {
    if (baseModel.startsWith('gpt-oss') || baseModel.includes('orchestrator')) {
      return { model: baseModel, effort: null };
    }
  }

  const chosen = reqEffort === 'max'
    ? (billing === 'sub' ? 'high' : 'high')
    : (reqEffort ?? suffixEffort ?? 'high');
  return { model: baseModel, effort: chosen };
}
