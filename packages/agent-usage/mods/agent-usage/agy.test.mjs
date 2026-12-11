// node --test agy.test.mjs
// Antigravity CLI (agy) collection, limits, reducer and widget tests (POSIX & Windows-safe).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepare, weekView, rangeView, burning } from './reduce.js';
import { widgetRows, widgetForecast, HOUR_MS } from './limits.js';
import { WEEK_MS } from './pace.js';

const SCRIPT = fileURLToPath(new URL('./collect.mjs', import.meta.url));
const NOW = Date.parse('2026-11-24T10:30:00Z');
const H = 3_600_000;

function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
const jl = (...items) => items.map((x) => JSON.stringify(x)).join('\n') + '\n';

function run(home, extra = [], envExtra = {}) {
  const out = execFileSync(process.execPath, [SCRIPT, '--home', home, '--now', String(NOW), ...extra], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'Europe/Rome', ...envExtra },
  });
  return JSON.parse(out);
}

function makeFakeAgy(dir, payload) {
  const file = path.join(dir, 'fake-agy.mjs');
  put(file, `
import fs from 'node:fs';
if (process.env.HERDR_USAGE_AGY_MARKER) fs.writeFileSync(process.env.HERDR_USAGE_AGY_MARKER, 'called');
if (process.argv[2] !== 'usage' || !process.argv.includes('--json')) process.exit(1);
process.stdout.write(${JSON.stringify(JSON.stringify(payload))});
`);
  return JSON.stringify([process.execPath, file]);
}

test('Agy: brain transcripts, sqlite metadata, history fallback, subagents and Windows URIs', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-agy-'));
  const agyDir = path.join(home, '.gemini', 'antigravity-cli');
  const mainId = '11111111-1111-1111-1111-111111111111';
  const subId = '22222222-2222-2222-2222-222222222222';
  const histId = '33333333-3333-3333-3333-333333333333';
  const winId = '44444444-4444-4444-4444-444444444444';
  fs.mkdirSync(agyDir, { recursive: true });

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)');
  const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
  ins.run(mainId, 'An agy session', JSON.stringify(['file:///work/agy-app']), '', 0);
  ins.run(subId, 'Subagent task', JSON.stringify(['file:///work/agy-app']), mainId, 1);
  ins.run(winId, 'Windows task', JSON.stringify(['file:///C:/Users/demo/win-app']), '', 0);
  db.close();

  put(path.join(agyDir, 'history.jsonl'), jl(
    { conversationId: histId, workspace: '/work/from-history', timestamp: NOW - H },
  ));

  put(path.join(agyDir, 'brain', mainId, '.system_generated', 'logs', 'transcript.jsonl'), jl(
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-24T10:00:00Z', content: 'hi' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-24T10:00:05Z', model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 250 },
    // Duplicate step_index overwrites rather than double-counting.
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-24T10:00:06Z', model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 250 },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-24T10:05:00Z', model: 'gemini-4-neon-high', input_tokens: 500, cache_read_tokens: 5000, output_tokens: 150 },
  ));
  // transcript_full.jsonl beside transcript.jsonl must not be double-counted.
  put(path.join(agyDir, 'brain', mainId, '.system_generated', 'logs', 'transcript_full.jsonl'), jl(
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-24T10:00:05Z', model: 'gemini-4-neon-high', input_tokens: 999999, cache_read_tokens: 0, output_tokens: 1 },
  ));
  put(path.join(agyDir, 'brain', subId, '.system_generated', 'logs', 'transcript.jsonl'), jl(
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-24T10:10:00Z', model: 'gemini-3.8-flash-high', input_tokens: 200, cache_read_tokens: 300, output_tokens: 50 },
  ));
  put(path.join(agyDir, 'brain', histId, '.system_generated', 'logs', 'transcript.jsonl'), jl(
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-24T09:00:00Z', input_tokens: 100, cache_read_tokens: 0, output_tokens: 20 },
  ));
  put(path.join(agyDir, 'brain', winId, '.system_generated', 'logs', 'transcript.jsonl'), jl(
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-24T08:00:00Z', model: 'gemini-4-hydrogen-high', input_tokens: 300, cache_read_tokens: 100, output_tokens: 40 },
  ));

  const fakeAgy = makeFakeAgy(home, {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.875, reset_time: '2026-12-01T10:00:00Z' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.6, reset_time: '2026-11-24T15:00:00Z' },
          ] },
          { name: 'Claude and GPT models', buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
          ] },
        ],
      },
    },
  });

  const marker = path.join(home, 'agy-called');
  const env = { HERDR_USAGE_AGY: fakeAgy, HERDR_USAGE_AGY_MARKER: marker };
  const localOnly = run(home, ['--no-devcontainers'], env);
  assert.ok(localOnly.rows.some((r) => r.agent === 'agy'));
  assert.equal(localOnly.limits.agy, undefined);
  assert.equal(fs.existsSync(marker), false);

  const doc = run(home, ['--no-devcontainers', '--agy-quota-network'], env);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'called');
  const mainRow = doc.rows.find((r) => r.agent === 'agy' && r.project === '/work/agy-app' && !r.sub);
  assert.ok(mainRow);
  assert.equal(mainRow.model, 'gemini-4-neon-high');
  assert.deepEqual([mainRow.in, mainRow.out, mainRow.cr, mainRow.cw, mainRow.n, mainRow.cost], [1500, 400, 9000, 0, 2, null]);
  assert.equal(mainRow.d, '2026-11-24');
  assert.equal(mainRow.h, 11);

  const subRow = doc.rows.find((r) => r.agent === 'agy' && r.sub);
  assert.ok(subRow);
  assert.equal(subRow.model, 'gemini-3.8-flash-high');
  assert.equal(subRow.in + subRow.out + subRow.cr, 550);

  const histRow = doc.rows.find((r) => r.agent === 'agy' && r.project === '/work/from-history');
  assert.ok(histRow);
  assert.equal(histRow.model, 'unknown');

  const winRow = doc.rows.find((r) => r.agent === 'agy' && r.project === 'C:/Users/demo/win-app');
  assert.ok(winRow);

  const topMain = doc.top.find((t) => t.sessionId === mainId);
  assert.equal(topMain.title, 'An agy session');
  assert.equal(topMain.tok, 10900);
  assert.deepEqual(topMain.models['gemini-4-neon-high'], [10900, null, 1500, 400, 0, 9000]);

  const recentMain = doc.recent.find((r) => r.agent === 'agy' && r.model === 'gemini-4-neon-high');
  assert.equal(recentMain.tok60, 10900);

  assert.equal(doc.limits.agy.week.pct, 12.5);
  assert.equal(doc.limits.agy.week.resets, Date.parse('2026-12-01T10:00:00Z'));
  assert.equal(doc.limits.agy.fiveHour.pct, 40);
  assert.equal(doc.limits.agy.fiveHour.resets, Date.parse('2026-11-24T15:00:00Z'));

  // --agy-limits updates limits.json samples without scanning transcripts.
  fs.rmSync(marker);
  const noNetworkPoll = run(home, ['--agy-limits'], env);
  assert.equal(noNetworkPoll.limits.agy, null);
  assert.equal(fs.existsSync(marker), false);

  const limOnly = run(home, ['--agy-limits', '--agy-quota-network', '--now', String(NOW + 60_000)], env);
  assert.equal(limOnly.limits.agy.week.pct, 12.5);
  assert.equal(limOnly.limits.agy.week.samples.length, 2);

  // --no-agy hides agy from the answer without losing anything.
  fs.rmSync(marker);
  const offDoc = run(home, ['--no-devcontainers', '--no-agy', '--agy-quota-network'], env);
  assert.equal(offDoc.rows.filter((r) => r.agent === 'agy').length, 0);
  assert.equal(offDoc.limits.agy, undefined);
  assert.deepEqual(offDoc.off, ['agy']);
  assert.equal(fs.existsSync(marker), false);
});

test('Agy timeout escalates termination and still returns transcript-only results', {
  skip: process.platform === 'win32',
  timeout: 20_000,
}, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-agy-timeout-'));
  const stuck = path.join(home, 'stuck-agy.mjs');
  const id = 'timeout-session';
  const agyDir = path.join(home, '.gemini', 'antigravity-cli');
  put(path.join(agyDir, 'history.jsonl'), jl({ conversationId: id, workspace: '/work/timeout-project', timestamp: NOW }));
  put(path.join(agyDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), jl({
    step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-24T10:00:00Z',
    model: 'gemini-4-neon-high', input_tokens: 10, output_tokens: 5,
  }));
  put(stuck, `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`);
  const started = Date.now();
  const doc = run(home, ['--no-devcontainers', '--agy-quota-network'], {
    HERDR_USAGE_AGY: JSON.stringify([process.execPath, stuck]),
  });
  assert.ok(Date.now() - started < 18_000);
  assert.ok(doc.rows.some((r) => r.agent === 'agy' && r.project === '/work/timeout-project'));
  assert.equal(doc.limits.agy, undefined);
});

test('Windows: an agy.cmd path with spaces is launched through the command processor', {
  skip: process.platform !== 'win32',
}, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-agy-cmd-'));
  const command = path.join(home, 'Agy CLI', 'agy.cmd');
  const marker = path.join(home, 'agy-called');
  put(command, [
    '@echo off',
    'if not "%1"=="usage" exit /b 31',
    'if not "%2"=="--json" exit /b 32',
    'echo called>"%HERDR_USAGE_AGY_MARKER%"',
    'echo {"command":{"data":{"groups":[]}}}',
  ].join('\r\n'));
  const doc = run(home, ['--agy-limits', '--agy-quota-network'], {
    HERDR_USAGE_AGY: JSON.stringify([command]),
    HERDR_USAGE_AGY_MARKER: marker,
  });
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'called');
  assert.equal(doc.limits.agy, null);
});

test('Agy in reduce.js and limits.js: models, weekly view, burning and widget rows', () => {
  const resets = Date.parse('2026-12-01T10:00:00Z');
  const doc = {
    limits: {
      agy: {
        at: NOW - 60_000,
        fiveHour: { pct: 92, resets: NOW + 2 * H },
        week: { pct: 18, resets, samples: [], trail: [] },
        weeks: [{ resets: resets - 7 * 86_400_000, peak: 64 }],
      },
    },
    rows: [
      { d: '2026-11-24', h: 10, agent: 'agy', where: 'host', box: null, project: '/fixtures/u/ag', model: 'gemini-4-neon-high', sub: false, n: 3, in: 100, out: 50, cr: 200, cw: 0, cost: null },
    ],
    sessions: [{ d: '2026-11-24', agent: 'agy', where: 'host', box: null, project: '/fixtures/u/ag', n: 1 }],
    top: [{ agent: 'agy', project: '/fixtures/u/ag', title: 'Agy run', last: NOW, tok: 350, cost: null, est: false, sub: 0, models: { 'gemini-4-neon-high': [350, null, 100, 50, 0, 200] } }],
    recent: [{ agent: 'agy', project: '/fixtures/u/ag', model: 'gemini-4-neon-high', n60: 3, tok60: 350, cost60: 0, n15: 1, last: NOW }],
  };
  const data = prepare([{ machine: null, doc }], NOW);
  assert.equal(data.rows[0].a, 'agy');
  assert.equal(data.agy.week.pct, 18);
  const wv = weekView(data, NOW, 'agy');
  assert.equal(wv.none, false);
  assert.equal(wv.pct, 18);
  assert.equal(wv.fiveHour.pct, 92);
  assert.equal(wv.earlier[0].peak, 64);

  const rv = rangeView(data, 'all', null, NOW, []);
  assert.equal(rv.agroup.T, 350);
  assert.equal(rv.agy[0].name, 'Gemini 4 Neon High');
  assert.equal(rv.other.length, 0);
  assert.equal(burning(data.recent, 3, ['claude', 'codex', 'agy']).agy.rows.length, 1);

  const week = (pct) => ({ pct, resets, at: NOW });
  const rows = widgetRows(null, null, NOW, null, { ...week(18), fiveHour: { pct: 92, resets: NOW + 2 * H } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent, 'agy');
  assert.equal(rows[0].label, 'Agy 5h');
  assert.equal(rows[0].pct, 92);

  const calm = widgetRows(week(10), { week: week(10) }, NOW, { ...week(10), start: resets - 30 * 86_400_000 }, week(10));
  assert.deepEqual(calm.map((r) => r.agent), ['claude', 'codex', 'copilot', 'agy']);
  assert.equal(widgetForecast(calm, null).words, 'all will last');
});
