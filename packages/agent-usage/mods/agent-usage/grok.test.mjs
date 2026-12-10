import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepare, rangeView, weekView, burning } from './reduce.js';
import { widgetRows, widgetForecast } from './limits.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'collect.mjs');
const MIN = 60_000;
const H = 3_600_000;
const DAY = 86_400_000;
const NOW = new Date(2026, 10, 12, 15, 30, 0).getTime();

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-grok-'));
  const home = path.join(dir, 'home');
  const state = path.join(dir, 'state');
  const projA = path.join(home, 'work', 'alpha');
  const projB = path.join(home, 'work', 'beta');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  const sToday = 'sess-today-1';
  const sOld = 'sess-old-2';
  const sSpan = 'sess-span-3';
  const sessionsDir = path.join(home, '.grok', 'sessions');
  const encA = encodeURIComponent(projA);
  const encB = encodeURIComponent(projB);

  const fToday = path.join(sessionsDir, encA, sToday, 'summary.json');
  const fOld = path.join(sessionsDir, encB, sOld, 'summary.json');
  const fSpan = path.join(sessionsDir, encA, sSpan, 'summary.json');

  writeJson(fToday, {
    id: sToday,
    generated_title: 'Fix parser edge case',
    current_model_id: 'grok-code-fast-1',
    updated_at: new Date(NOW - 5 * MIN).toISOString(),
  });
  writeJson(fOld, {
    id: sOld,
    generated_title: 'Older refactor',
    current_model_id: 'grok-4-0709',
    updated_at: new Date(NOW - 10 * DAY).toISOString(),
  });
  const oldSec = (NOW - 10 * DAY) / 1000;
  fs.utimesSync(fOld, oldSec, oldSec);
  writeJson(fSpan, {
    id: sSpan,
    generated_title: 'Multi-day task',
    current_model_id: 'grok-code-fast-1',
    updated_at: new Date(NOW - 2 * H).toISOString(),
  });

  const usageBySession = {
    [sToday]: {
      turns: [
        {
          endedAt: new Date(NOW - 10 * MIN).toISOString(),
          primaryModelId: 'grok-code-fast-1',
          modelUsage: {
            'grok-code-fast-1': {
              inputTokens: 1000,
              outputTokens: 200,
              cachedReadTokens: 600,
              cacheCreationTokens: 100,
              modelCalls: 2,
              costUsdTicks: 15_000_000_000, // $1.50
            },
            'grok-4-0709': {
              inputTokens: 500,
              outputTokens: 100,
              cachedReadTokens: 100,
              cacheCreationTokens: 0,
              modelCalls: 1,
              costUsdTicks: 5_000_000_000, // $0.50
            },
          },
        },
      ],
    },
    [sOld]: {
      turns: [
        {
          endedAt: new Date(NOW - 10 * DAY).toISOString(),
          primaryModelId: 'grok-4-0709',
          modelUsage: {
            'grok-4-0709': {
              inputTokens: 2000,
              outputTokens: 400,
              cachedReadTokens: 500,
              cacheCreationTokens: 0,
              modelCalls: 3,
              costUsdTicks: 25_000_000_000, // $2.50
            },
          },
        },
      ],
    },
    [sSpan]: {
      turns: [
        {
          endedAt: new Date(NOW - 2 * DAY).toISOString(),
          primaryModelId: 'grok-code-fast-1',
          modelUsage: {
            'grok-code-fast-1': {
              inputTokens: 400,
              outputTokens: 100,
              cachedReadTokens: 0,
              cacheCreationTokens: 0,
              modelCalls: 1,
              costUsdTicks: 2_000_000_000, // $0.20 (2 days ago)
            },
          },
        },
        {
          endedAt: new Date(NOW - 2 * H).toISOString(),
          primaryModelId: 'grok-code-fast-1',
          modelUsage: {
            'grok-code-fast-1': {
              inputTokens: 600,
              outputTokens: 150,
              cachedReadTokens: 200,
              cacheCreationTokens: 0,
              modelCalls: 1,
              costUsdTicks: 3_000_000_000, // $0.30 (today)
            },
          },
        },
      ],
    },
  };

  // Write ~/.grok/logs/unified.jsonl with an earlier week and the current weekly period
  const prevEnd = NOW - 5 * DAY;
  const prevStart = prevEnd - 7 * DAY;
  const curStart = prevEnd;
  const curEnd = curStart + 7 * DAY;
  const billingLine = (ts, pct, start, end, tier = 'SuperGrok') => JSON.stringify({
    ts: new Date(ts).toISOString(),
    src: 'shell',
    lvl: 'info',
    msg: 'billing: fetched credits config',
    ctx: {
      config: {
        ...(pct !== undefined ? { creditUsagePercent: pct } : {}),
        currentPeriod: {
          type: 'USAGE_PERIOD_TYPE_WEEKLY',
          start: new Date(start).toISOString(),
          end: new Date(end).toISOString(),
        },
      },
      subscriptionTier: tier,
    },
  });
  const logLines = [
    billingLine(prevEnd - 2 * DAY, 64, prevStart, prevEnd, 'SuperGrok'),
    billingLine(NOW - 3 * H, 45, curStart, curEnd, 'SuperGrok'),
    billingLine(NOW - 30 * MIN, 78, curStart, curEnd, 'SuperGrok'),
  ];
  const logFile = path.join(home, '.grok', 'logs', 'unified.jsonl');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, logLines.join('\n') + '\n');

  const fakeGrok = path.join(dir, 'fake-grok.mjs');
  fs.writeFileSync(
    fakeGrok,
    `const data = ${JSON.stringify(usageBySession)};\n` +
      `const args = process.argv.slice(2);\n` +
      `if (args[0] !== 'usage' || !data[args[1]]) process.exit(1);\n` +
      `process.stdout.write(JSON.stringify(data[args[1]]) + '\\n');\n`,
  );

  const env = {
    HERDR_USAGE_DOCKER: JSON.stringify([process.execPath, '-e', 'process.exit(1)']),
    HERDR_USAGE_GROK: JSON.stringify([process.execPath, fakeGrok]),
  };

  return { dir, home, state, projA, projB, logFile, curStart, curEnd, prevEnd, env };
}

function runCollector(home, extra = [], env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, '--home', home, '--now', String(NOW), ...extra], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

test('collectGrok reads sessions via grok usage, weekly limits from unified.jsonl, and feeds reduce.js', () => {
  const fx = makeFixture();
  try {
    const doc = runCollector(fx.home, ['--no-state', '--no-devcontainers'], fx.env);
    const grokRows = doc.rows.filter((r) => r.agent === 'grok');
    assert.ok(grokRows.length >= 4);

    // Uncached input: 1000 - 600 - 100 = 300
    const fastNow = grokRows.find((r) => r.model === 'grok-code-fast-1' && r.n === 2);
    assert.ok(fastNow);
    assert.deepEqual([fastNow.in, fastNow.out, fastNow.cr, fastNow.cw], [300, 200, 600, 100]);
    assert.equal(fastNow.cost, 1.5);
    assert.notEqual(fastNow.est, true);

    // Weekly limits parsed from unified.jsonl
    assert.ok(doc.limits.grok);
    assert.equal(doc.limits.grok.plan, 'SuperGrok');
    assert.equal(doc.limits.grok.week.pct, 78);
    assert.equal(doc.limits.grok.week.resets, fx.curEnd);
    assert.equal(doc.limits.grok.weeks.length, 1);
    assert.equal(doc.limits.grok.weeks[0].peak, 64);

    // Took reports grok source
    assert.ok(doc.took.sources.some((s) => s.agent === 'grok' && s.files === 3 && s.via === 'grok usage'));

    // Recent captures the turn 10 min ago
    const rec = doc.recent.filter((x) => x.agent === 'grok');
    assert.equal(rec.length, 2);
    assert.equal(rec.reduce((a, x) => a + x.cost60, 0), 2);

    // Top sessions carry title and models breakdown
    const topToday = doc.top.find((s) => s.agent === 'grok' && s.title === 'Fix parser edge case');
    assert.ok(topToday);
    assert.equal(topToday.cost, 2);
    assert.equal(topToday.tok, 1800);
    assert.ok(topToday.models['grok-code-fast-1']);
    assert.ok(topToday.models['grok-4-0709']);

    // reduce.js: own Models group, weekView, burning
    const data = prepare([{ machine: null, doc }], NOW);
    const rv = rangeView(data, 'all', null, NOW, []);
    assert.equal(rv.other.length, 0);
    assert.ok(rv.grok && rv.grok.length === 2);
    assert.equal(rv.ggroup.cost, 5);
    assert.equal(rv.ggroup.T, 5450);

    const wv = weekView(data, NOW, 'grok');
    assert.equal(wv.none, false);
    assert.equal(wv.pct, 78);
    assert.equal(wv.end, fx.curEnd);
    assert.equal(wv.earlier.length, 1);
    assert.equal(wv.earlier[0].peak, 64);

    const b = burning(data.recent, 3, ['claude', 'codex', 'grok']);
    assert.equal(b.grok.rows.length, 1);
    assert.equal(b.grok.rows[0].tok60, 1800);

    // widgetRows and widgetForecast render Grok as a full weekly quota row
    const rows = widgetRows(null, null, NOW, null, null, doc.limits.grok);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agent, 'grok');
    assert.equal(rows[0].weekly, true);
    assert.equal(rows[0].pct, 78);
    assert.equal(widgetForecast(rows, null).agent, 'grok');
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('402 balance exhausted marks Grok week at 100% and preserves SuperGrok plan across --limits', () => {
  const fx = makeFixture();
  try {
    // Append 402 exhausted error followed by a trailing billing config omitting creditUsagePercent
    const extra = [
      JSON.stringify({
        ts: new Date(NOW - 5 * MIN).toISOString(),
        src: 'shell',
        lvl: 'error',
        msg: 'shell.turn.inference_failed',
        ctx: { status_code: 402, message: 'API error (status 402 Payment Required): Grok Build usage balance exhausted' },
      }),
      JSON.stringify({
        ts: new Date(NOW - 4 * MIN).toISOString(),
        src: 'shell',
        lvl: 'info',
        msg: 'billing: fetched credits config',
        ctx: {
          config: {
            currentPeriod: {
              type: 'USAGE_PERIOD_TYPE_WEEKLY',
              start: new Date(fx.curStart).toISOString(),
              end: new Date(fx.curEnd).toISOString(),
            },
          },
          subscriptionTier: 'Free',
        },
      }),
    ];
    fs.appendFileSync(fx.logFile, extra.join('\n') + '\n');

    // --limits works locally without invoking grok binary at all
    const limDoc = runCollector(fx.home, ['--limits', '--state', fx.state], {
      HERDR_USAGE_GROK: JSON.stringify([process.execPath, '-e', 'process.exit(99)']),
    });
    assert.ok(limDoc.limits.grok);
    assert.equal(limDoc.limits.grok.pct, undefined);
    assert.equal(limDoc.limits.grok.plan, 'SuperGrok');
    assert.equal(limDoc.limits.grok.week.pct, 100);
    assert.equal(limDoc.limits.grok.week.resets, fx.curEnd);

    const rows = widgetRows(null, null, NOW, null, null, limDoc.limits.grok);
    assert.equal(rows[0].pct, 100);
    assert.equal(rows[0].level, 'out');
    assert.match(rows[0].words, /^dry until /);

    // --limits --no-grok omits limits.grok
    const offDoc = runCollector(fx.home, ['--limits', '--no-grok', '--state', fx.state]);
    assert.equal(offDoc.limits.grok, undefined);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('--no-grok hides Grok rows and limits while preserving saved history', () => {
  const fx = makeFixture();
  try {
    const withGrok = runCollector(fx.home, ['--state', fx.state, '--no-devcontainers'], fx.env);
    assert.ok(withGrok.rows.some((r) => r.agent === 'grok'));
    assert.ok(withGrok.limits.grok);

    const withoutGrok = runCollector(fx.home, ['--state', fx.state, '--no-devcontainers', '--no-grok'], fx.env);
    assert.equal(withoutGrok.rows.filter((r) => r.agent === 'grok').length, 0);
    assert.equal(withoutGrok.sessions.filter((s) => s.agent === 'grok').length, 0);
    assert.equal(withoutGrok.limits.grok, undefined);
    assert.deepEqual(withoutGrok.off, ['grok']);

    // Turning Grok back on restores settled history too
    const restored = runCollector(fx.home, ['--state', fx.state, '--no-devcontainers'], fx.env);
    assert.ok(restored.rows.some((r) => r.agent === 'grok' && r.cost === 2.5));
    assert.ok(restored.limits.grok);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});
