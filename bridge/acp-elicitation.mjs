/**
 * Translates ACP `elicitation/create` form requests (`ask_question`) to and from
 * AGY Mobile's `control_request` (`can_use_tool` / `ask_question`) question format.
 */

function extractSchemaOptions(schema) {
  const isArray = schema?.type === 'array';
  const rawList = isArray
    ? (schema?.items?.anyOf ?? schema?.items?.oneOf ?? (Array.isArray(schema?.items?.enum) ? schema.items.enum.map((v) => ({ const: String(v), title: String(v) })) : []))
    : (schema?.oneOf ?? schema?.anyOf ?? (Array.isArray(schema?.enum) ? schema.enum.map((v) => ({ const: String(v), title: String(v) })) : []));

  if (!Array.isArray(rawList)) return [];
  return rawList.map((item) => {
    if (typeof item === 'string' || typeof item === 'number') {
      return { id: String(item), label: String(item), description: '' };
    }
    const id = String(item?.const ?? item?.value ?? item?.title ?? item?.label ?? '');
    const label = String(item?.title ?? item?.label ?? item?.const ?? item?.value ?? '');
    const description = String(item?.description ?? '');
    return { id, label, description };
  }).filter((o) => o.label.length > 0);
}

/**
 * Parses ACP `elicitation/create` params into:
 * - `questions`: array matching AGY Mobile's `Protocol.kt` `questionsIn()` schema
 * - `fields`: internal field descriptors mapping each question back to ACP `content` keys & option IDs
 */
export function elicitationParamsToQuestions(params) {
  const props = params?.requestedSchema?.properties;
  if (!props || typeof props !== 'object') {
    return { questions: [], fields: [] };
  }

  const keys = Object.keys(props);
  const consumedOtherKeys = new Set();
  for (const k of keys) {
    if (!k.endsWith('_other') && Object.prototype.hasOwnProperty.call(props, `${k}_other`)) {
      consumedOtherKeys.add(`${k}_other`);
    }
  }

  const questions = [];
  const fields = [];

  for (const key of keys) {
    if (consumedOtherKeys.has(key)) continue;
    const schema = props[key];
    if (!schema || typeof schema !== 'object') continue;
    const otherKey = Object.prototype.hasOwnProperty.call(props, `${key}_other`) ? `${key}_other` : null;
    const multiSelect = schema.type === 'array';
    const options = extractSchemaOptions(schema);
    const question = String(schema.title || schema.description || params?.message || key).trim();
    const header = String(schema.header || '').trim();

    questions.push({
      question,
      header,
      multiSelect,
      is_multi_select: multiSelect,
      options: options.map(({ label, description }) => ({ label, description })),
    });

    fields.push({
      key,
      otherKey,
      question,
      multiSelect,
      options,
    });
  }

  return { questions, fields };
}

function matchSingleOption(options, text) {
  const clean = text.trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  return options.find((o) => o.label === clean)
    ?? options.find((o) => o.label.trim().toLowerCase() === lower)
    ?? options.find((o) => o.id === clean)
    ?? null;
}

/**
 * Extracts selected option IDs and optional free-form "other" text from a multi-select answer string.
 * Matches known option labels greedily so labels containing commas still round-trip accurately.
 */
function parseMultiSelectAnswer(options, rawAnswer) {
  let rem = String(rawAnswer ?? '').trim();
  if (!rem) return { selectedIds: [], otherText: '' };

  const selectedIds = [];
  const remainingOpts = [...options];

  // 1. Greedy prefix walk in option order (matches QuestionCard's joinToString(", ") order).
  for (let i = 0; i < remainingOpts.length && rem; i++) {
    const opt = remainingOpts[i];
    if (rem === opt.label) {
      selectedIds.push(opt.id);
      remainingOpts.splice(i, 1);
      i--;
      rem = '';
      break;
    }
    if (rem.startsWith(`${opt.label}, `)) {
      selectedIds.push(opt.id);
      rem = rem.slice(opt.label.length + 2).trim();
      remainingOpts.splice(i, 1);
      i--;
    } else if (rem.startsWith(`${opt.label},`)) {
      selectedIds.push(opt.id);
      rem = rem.slice(opt.label.length + 1).trim();
      remainingOpts.splice(i, 1);
      i--;
    }
  }

  // 2. If user/client sent options out of order or case-differently, match remaining tokens.
  if (rem && remainingOpts.length) {
    const sortedByLen = [...remainingOpts].sort((a, b) => b.label.length - a.label.length);
    const pieces = rem.split(/\s*,\s*/).filter(Boolean);
    const unmatchedPieces = [];
    for (const piece of pieces) {
      const hit = matchSingleOption(sortedByLen, piece);
      if (hit && !selectedIds.includes(hit.id)) {
        selectedIds.push(hit.id);
      } else {
        unmatchedPieces.push(piece);
      }
    }
    rem = unmatchedPieces.join(', ').trim();
  }

  return { selectedIds, otherText: rem };
}

/**
 * Converts AGY Mobile's `permission` answer (`decision`, `answers`) into an ACP
 * `elicitation/create` JSON-RPC result (`{ action: 'accept', content }` or `{ action: 'decline' }`).
 */
export function buildElicitationResult(parsed, decision, answers) {
  if (decision !== 'allow' || !answers || typeof answers !== 'object' || Object.keys(answers).length === 0) {
    return { action: 'decline' };
  }

  const content = {};
  const fields = Array.isArray(parsed?.fields) ? parsed.fields : [];

  for (const field of fields) {
    const rawVal = answers[field.question] ?? answers[field.key];
    if (typeof rawVal !== 'string' || !rawVal.trim()) continue;

    if (field.multiSelect) {
      const { selectedIds, otherText } = parseMultiSelectAnswer(field.options, rawVal);
      if (selectedIds.length > 0) content[field.key] = selectedIds;
      if (otherText) content[field.otherKey ?? field.key] = field.otherKey ? otherText : (content[field.key] ?? [otherText]);
    } else {
      const hit = matchSingleOption(field.options, rawVal);
      if (hit) {
        content[field.key] = hit.id;
      } else {
        content[field.otherKey ?? field.key] = rawVal.trim();
      }
    }
  }

  if (Object.keys(content).length === 0) {
    return { action: 'decline' };
  }
  return { action: 'accept', content };
}
