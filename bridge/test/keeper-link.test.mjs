import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KeeperLink } from '../keeper-link.mjs';
import { alive } from '../keeper-process.mjs';

const keeperJs = fileURLToPath(new URL('../keeper.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Echoes each line; {"flood":n} first writes n lines; {"stubborn":1} makes it ignore SIGTERM.
const ECHO = `require('readline').createInterface({input:process.stdin}).on('line',(l)=>{const m=JSON.parse(l);
if(m.stubborn){process.on('SIGTERM',()=>{});setInterval(()=>{},1000);}
for(let i=0;i<(m.flood||0);i++)process.stdout.write(JSON.stringify({n:i,pad:'é'.repeat(100)})+'\\n');
process.stdout.write(l+'\\n');});`;

// What keeper.mjs was before the socket: files and a pipe, announcing nothing.
const OLD_KEEPER = `const{spawn}=require('child_process'),fs=require('fs'),net=require('net');const[dir,cwd,cmd,...args]=process.argv.slice(2);
const out=fs.createWriteStream(dir+'/out',{flags:'a'});const c=spawn(cmd,args,{cwd,detached:true,stdio:['pipe','pipe','ignore']});
fs.writeFileSync(dir+'/keeper.json',JSON.stringify({pid:process.pid,claudePid:c.pid,startedAt:Date.now(),protocol:'print'}));
new net.Socket({fd:fs.openSync(dir+'/in',fs.constants.O_RDWR|fs.constants.O_NONBLOCK),readable:true,writable:false}).pipe(c.stdin);c.stdout.pipe(out,{end:false});
c.on('close',(code,signal)=>out.end(()=>{fs.writeFileSync(dir+'/exit.json',JSON.stringify({code,signal}));process.exit()}));process.on('SIGTERM',()=>{try{process.kill(-c.pid,'SIGTERM')}catch{}});`;

function start(t, { old = false, deep = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-link-'));
  const dir = path.join(tmp, deep ? 'long-state-folder-name-'.repeat(5) : 'k');
  fs.mkdirSync(dir);
  execFileSync('mkfifo', [path.join(dir, 'in')]);
  let script = keeperJs;
  if (old) { script = path.join(tmp, 'keeper.mjs.cjs'); fs.writeFileSync(script, OLD_KEEPER); }
  spawn(process.execPath, [script, dir, tmp, process.execPath, '-e', ECHO], { detached: true, stdio: 'ignore' }).unref();
  const links = [];
  const open = (options = {}) => {
    const lines = [];
    const waiting = new Map();
    const link = new KeeperLink(dir, {
      onLine: (l) => { const m = JSON.parse(l); lines.push(m); waiting.get(m.id)?.(); },
      onExit: (code, signal) => { link.exit = { code, signal, at: Date.now() }; },
      ...options,
    });
    const call = (m) => new Promise((resolve) => {
      const from = performance.now();
      waiting.set(m.id, () => resolve(performance.now() - from));
      link.write(JSON.stringify(m));
    });
    links.push(link);
    return { link, lines, call };
  };
  t.after(async () => {
    for (const l of links) if (!l.closed) l.hardKill();
    await sleep(150);
    for (const l of links) if (!l.closed) l.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { dir, open };
}
const median = (a) => a.sort((x, y) => x - y)[a.length >> 1];

test('keeper socket: fast both ways, in order, without watching files, even in a deep folder', async (t) => {
  const { dir, open } = start(t, { deep: true });
  const { link, lines, call } = open();
  link.write('{"id":"early-1"}');
  link.write('{"id":"early-2"}');
  await call({ id: 'ready' });
  assert.equal(link.transport, 'socket');
  assert.equal(link.watcher, null);
  assert.deepEqual(lines.map((l) => l.id), ['early-1', 'early-2', 'ready']);
  const times = [];
  for (let i = 0; i < 60; i++) times.push(await call({ id: i }));
  const mid = median(times);
  t.diagnostic(`round trip: median ${mid.toFixed(2)} ms, max ${times.at(-1).toFixed(2)} ms`);
  assert.ok(mid < 50, `median ${mid} ms`);
  await sleep(150);
  assert.equal(Number(fs.readFileSync(path.join(dir, 'read'), 'utf8')), fs.statSync(path.join(dir, 'out')).size);
});

test('keeper socket: other work gets a turn during a flood of output, and nothing is lost', async (t) => {
  const { open } = start(t);
  const { lines, call } = open();
  await call({ id: 'ready' });
  let turns = 0;
  const timer = setInterval(() => { turns++; }, 1);
  await call({ id: 'end', flood: 20_000 });
  clearInterval(timer);
  assert.equal(lines.filter((l) => l.n !== undefined).length, 20_000);
  assert.ok(lines.filter((l) => l.n !== undefined).every((l, i) => l.n === i && l.pad.length === 100));
  assert.ok(turns > 3, `only ${turns} turns`);
});

test('a bridge that restarts carries on where the last one stopped', async (t) => {
  const { open } = start(t);
  const first = open();
  await first.call({ id: 'a' });
  first.link.write('{"id":"b","flood":500}');
  first.link.close();
  await sleep(200);
  const second = open({ reattached: true });
  await second.call({ id: 'c' });
  assert.equal(second.lines.filter((l) => l.id === 'a').length, 0);
  assert.deepEqual([...first.lines, ...second.lines].filter((l) => l.id).map((l) => l.id), ['a', 'b', 'c']);
  assert.equal([...first.lines, ...second.lines].filter((l) => l.n !== undefined).length, 500);
});

test('a keeper from before the socket still works, and quickly even when watching misses changes', async (t) => {
  const { open } = start(t, { old: true });
  const first = open();
  await first.call({ id: 'a' });
  assert.equal(first.link.transport, 'pipe');
  first.link.close();
  const { link, call } = open({ reattached: true });
  link.watcher.close();
  const times = [];
  for (let i = 0; i < 8; i++) times.push(await call({ id: i }));
  t.diagnostic(`round trip with polling only: median ${median(times).toFixed(0)} ms`);
  assert.ok(times.at(-1) < 600, `${times.at(-1)} ms`);
  link.kill();
  for (let i = 0; i < 60 && !link.exit; i++) await sleep(50);
  assert.ok(link.exit);
});

test('hardKill ends an agent that ignores SIGTERM at once, through either kind of keeper', async (t) => {
  for (const old of [false, true]) {
    const { dir, open } = start(t, { old });
    const { link, call } = open();
    await call({ id: 'a', stubborn: 1 });
    const { pid, claudePid } = link.info;
    const from = Date.now();
    link.hardKill();
    while (!link.exit && Date.now() - from < 3000) await sleep(5);
    t.diagnostic(`${old ? 'old' : 'new'} keeper: gone after ${link.exit?.at - from} ms`);
    assert.ok(link.exit && link.exit.at - from < 1500);
    assert.equal(link.exit.signal, 'SIGKILL');
    await sleep(100);
    assert.deepEqual([alive(pid), alive(claudePid), fs.existsSync(dir)], [false, false, false]);
  }
});
