import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRINT_MODE_SLASH_RE,
  formatCliSubcommandReply,
  formatMcpListOutput,
  parseCliSubcommandSlash,
  splitCliArgs,
} from '../slash-commands.mjs';

test('splitCliArgs parses quotes, spaces, and escapes accurately', () => {
  assert.deepEqual(
    splitCliArgs('add --header "Authorization: Bearer TOKEN" api https://example.com/mcp'),
    ['add', '--header', 'Authorization: Bearer TOKEN', 'api', 'https://example.com/mcp'],
  );
  assert.deepEqual(
    splitCliArgs("add --env 'FOO=bar baz' my-srv -- npx -y @pkg/server"),
    ['add', '--env', 'FOO=bar baz', 'my-srv', '--', 'npx', '-y', '@pkg/server'],
  );
  assert.throws(() => splitCliArgs('add "unclosed'), /Unclosed quote/);
});

test('parseCliSubcommandSlash maps /mcp and /plugin variants to agy CLI args', () => {
  assert.deepEqual(parseCliSubcommandSlash('/mcp'), {
    command: 'mcp',
    subcommand: 'list',
    args: ['mcp', 'list'],
    mutating: false,
    bare: true,
  });
  assert.deepEqual(parseCliSubcommandSlash('/mcp help'), {
    command: 'mcp',
    subcommand: 'help',
    args: ['mcp', '--help'],
    mutating: false,
    bare: false,
  });
  assert.deepEqual(parseCliSubcommandSlash('/mcp help add'), {
    command: 'mcp',
    subcommand: 'help',
    args: ['mcp', 'add', '--help'],
    mutating: false,
    bare: false,
  });
  assert.deepEqual(
    parseCliSubcommandSlash('/mcp add --header "Authorization: Bearer tok" docs https://example.com/mcp'),
    {
      command: 'mcp',
      subcommand: 'add',
      args: ['mcp', 'add', '--header', 'Authorization: Bearer tok', 'docs', 'https://example.com/mcp'],
      mutating: true,
      bare: false,
    },
  );
  assert.deepEqual(parseCliSubcommandSlash('/plugins'), {
    command: 'plugin',
    subcommand: 'list',
    args: ['plugin', 'list'],
    mutating: false,
    bare: true,
  });
  assert.deepEqual(parseCliSubcommandSlash('/plugin install demo@hub'), {
    command: 'plugin',
    subcommand: 'install',
    args: ['plugin', 'install', 'demo@hub'],
    mutating: true,
    bare: false,
  });
  assert.equal(parseCliSubcommandSlash('/usage'), null);
});

test('formatMcpListOutput converts columnar agy mcp list output into a GFM Markdown table', () => {
  const sample = [
    'NAME       TYPE   STATUS   COMMAND/URL',
    'colab-mcp  stdio  enabled  /home/user/.local/bin/colab-mcp',
    'docs       http   disabled https://example.com/mcp',
  ].join('\n');
  const md = formatMcpListOutput(sample);
  assert.match(md, /\| Name \| Type \| Status \| Command \/ URL \|/);
  assert.match(md, /\| `colab-mcp` \| stdio \| enabled \| `\/home\/user\/\.local\/bin\/colab-mcp` \|/);
  assert.match(md, /\| `docs` \| http \| disabled \| `https:\/\/example\.com\/mcp` \|/);

  const bareReply = formatCliSubcommandReply(parseCliSubcommandSlash('/mcp'), sample, '', false);
  assert.match(bareReply, /\/mcp add <name>/);

  const mutatingReply = formatCliSubcommandReply(
    parseCliSubcommandSlash('/mcp enable docs'),
    'Enabled MCP server "docs".',
    '',
    false,
  );
  assert.match(mutatingReply, /Enabled MCP server "docs"\./);
  assert.match(mutatingReply, /reload updated MCP servers on the next turn/);
});

test('PRINT_MODE_SLASH_RE matches newly supported /hooks, /settings, and /agent commands', () => {
  for (const cmd of ['/hooks', '/settings', '/config', '/agent', '/agents', '/usage', '/help']) {
    assert.ok(PRINT_MODE_SLASH_RE.test(cmd), `expected ${cmd} to match`);
  }
  assert.ok(!PRINT_MODE_SLASH_RE.test('/mcp'));
  assert.ok(!PRINT_MODE_SLASH_RE.test('/plugin'));
});
