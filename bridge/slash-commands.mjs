/**
 * Shared helpers for AGY CLI slash commands that require CLI subcommands
 * (e.g. `/mcp ...` -> `agy mcp ...`, `/plugin ...` -> `agy plugin ...`) or
 * one-shot print-mode execution (`/usage`, `/hooks`, `/settings`, `/help`, etc.).
 */

export const PRINT_MODE_SLASH_RE = /^\/(usage|quota|credits|agents|agent|skills|permissions|effort|help|config|settings|changelog|hooks)(\s|$)/i;

export const EXTRA_HELP_FOOTER = [
  '',
  'AGY Mobile commands:',
  '- `/mcp [list|add|remove|enable|disable|help]` — Manage MCP servers',
  '- `/plugin [list|install|uninstall|enable|disable|help]` — Manage plugins',
  '- `/models`, `/model <name>`, `/effort <level>` — Inspect or switch model & reasoning effort',
  '- `/plan [prompt]`, `/fast [on|off]`, `/yolo [on|off]` — Switch execution mode',
  '- `/skill [name|auto]`, `/swarm [on|off|prompt]` — Pin a skill or run swarm mode',
  '- `/compact`, `/goal`, `/schedule`, `/browser`, `/grill-me`, `/teamwork`, `/learn`, `/boost` — AGY agent slash commands',
].join('\n');

/**
 * Shell-like argument splitter supporting single quotes, double quotes, and backslash escapes.
 * Throws an Error on unclosed quotes so the caller can return a clear error to the user.
 */
export function splitCliArgs(input) {
  const s = String(input ?? '').trim();
  if (!s) return [];
  const args = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === '\\' && i + 1 < s.length && ['"', '\\', '$', '`'].includes(s[i + 1])) {
        cur += s[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      cur += s[++i];
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    throw new Error('Unclosed quote in command arguments.');
  }
  if (hasToken) args.push(cur);
  return args;
}

/**
 * Parses slash commands backed by `agy` CLI subcommands (interactive-only in print mode):
 *   - `/mcp [list|add|remove|enable|disable|help] ...` -> `agy mcp ...`
 *   - `/plugin [list|install|uninstall|enable|disable|import|validate|link|help] ...` -> `agy plugin ...`
 *   - `/plugins ...` -> alias for `/plugin ...`
 *
 * Returns null if [trimmed] is not one of these commands.
 */
export function parseCliSubcommandSlash(trimmed) {
  const m = String(trimmed ?? '').trim().match(/^\/(mcp|plugins?)(?:\s+([\s\S]*))?$/i);
  if (!m) return null;
  const rawCmd = m[1].toLowerCase();
  const command = rawCmd === 'plugins' ? 'plugin' : rawCmd;
  const rest = (m[2] ?? '').trim();

  if (!rest) {
    return {
      command,
      subcommand: 'list',
      args: [command, 'list'],
      mutating: false,
      bare: true,
    };
  }

  const tokens = splitCliArgs(rest);
  if (!tokens.length) {
    return {
      command,
      subcommand: 'list',
      args: [command, 'list'],
      mutating: false,
      bare: true,
    };
  }

  const first = tokens[0].toLowerCase();
  if (command === 'mcp' && (first === 'help' || first === '-h' || first === '--help')) {
    const args = tokens.length > 1 ? ['mcp', tokens[1], '--help'] : ['mcp', '--help'];
    return { command, subcommand: 'help', args, mutating: false, bare: false };
  }
  if (command === 'plugin' && (first === 'help' || first === '-h' || first === '--help')) {
    const args = tokens.length > 1 ? ['plugin', tokens[1], '--help'] : ['plugin', '--help'];
    return { command, subcommand: 'help', args, mutating: false, bare: false };
  }

  const mutatingMcp = new Set(['add', 'remove', 'enable', 'disable']);
  const mutatingPlugin = new Set(['install', 'uninstall', 'enable', 'disable', 'import', 'link']);
  const mutating = command === 'mcp' ? mutatingMcp.has(first) : mutatingPlugin.has(first);

  return {
    command,
    subcommand: first,
    args: [command, ...tokens],
    mutating,
    bare: false,
  };
}

/**
 * Converts `agy mcp list` tabular text (`NAME  TYPE  STATUS  COMMAND/URL`) into a GFM Markdown table
 * so AGY Mobile renders it cleanly. Falls back to raw text if the format doesn't match.
 */
export function formatMcpListOutput(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return 'No MCP servers configured.';
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return text;
  const header = lines[0].trim();
  if (!/^NAME\s+TYPE\s+STATUS\s+COMMAND\/URL$/i.test(header)) return text;

  const esc = (v) => String(v ?? '').replace(/\|/g, '\\|');
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const m = lines[i].trim().match(/^(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (!m) return text;
    const [, name, type, status, target] = m;
    rows.push(`| \`${esc(name)}\` | ${esc(type)} | ${esc(status)} | \`${esc(target.trim())}\` |`);
  }
  if (!rows.length) return text;
  return [
    '### MCP Servers',
    '',
    '| Name | Type | Status | Command / URL |',
    '| :--- | :--- | :--- | :--- |',
    ...rows,
  ].join('\n');
}

/** Formats stdout/stderr from an `agy mcp ...` or `agy plugin ...` invocation for chat display. */
export function formatCliSubcommandReply(parsed, stdout, stderr, isError) {
  const out = String(stdout ?? '').trim();
  const err = String(stderr ?? '').trim();
  if (isError) {
    return err || out || `/${parsed.command} failed.`;
  }

  let body = out || err || `/${parsed.command} ${parsed.subcommand} completed.`;
  if (parsed.command === 'mcp' && parsed.subcommand === 'list') {
    body = formatMcpListOutput(out);
    if (parsed.bare) {
      body += '\n\nCommands: `/mcp add <name> <cmd|url> [args...]`, `/mcp enable <name>`, `/mcp disable <name>`, `/mcp remove <name>`, `/mcp help`';
    }
  } else if (parsed.command === 'plugin' && parsed.subcommand === 'list') {
    if (parsed.bare) {
      body += '\n\nCommands: `/plugin install <target>`, `/plugin uninstall <name>`, `/plugin enable <name>`, `/plugin disable <name>`, `/plugin help`';
    }
  }

  if (parsed.mutating) {
    body += `\n\n_Session will reload updated ${parsed.command === 'mcp' ? 'MCP servers' : 'plugins'} on the next turn._`;
  }
  return body;
}
