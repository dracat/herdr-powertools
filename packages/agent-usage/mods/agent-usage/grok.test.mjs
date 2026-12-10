import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepare, rangeView, burning } from './reduce.js';
import { widgetForecast } from './limits.js';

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

  return { dir, home, state, projA, projB, env };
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

test('collectGrok reads sessions via grok usage, splits uncached input, and feeds reduce.js', () => {
  const fx = makeFixture();
  try {
    const doc = runCollector(fx.home, ['--no-state', '--no-devcontainers'], fx.env);
    const grokRows = doc.rows.filter((r) => r.agent === 'grok');
    assert.ok(grokRows.length >= 4);

    // Check uncached input calculation: inputTokens 1000 - cr 600 - cw 100 = 300
    const fastNow = grokRows.find((r) => r.model === 'grok-code-fast-1' && r.n === 2);
    assert.ok(fastNow);
    assert.deepEqual([fastNow.in, fastNow.out, fastNow.cr, fastNow.cw], [300, 200, 600, 100]);
    assert.equal(fastNow.cost, 1.5);
    assert.notEqual(fastNow.est, true);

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

    // reduce.js keeps Grok in its own group and out of Other models
    const data = prepare([{ machine: null, doc }], NOW);
    const rv = rangeView(data, 'all', null, NOW, []);
    assert.equal(rv.other.length, 0);
    assert.ok(rv.grok && rv.grok.length === 2);
    assert.equal(rv.ggroup.cost, 5);
    assert.equal(rv.ggroup.T, 5450);

    const b = burning(data.recent, 3, ['claude', 'codex', 'grok']);
    assert.equal(b.grok.rows.length, 1);
    assert.equal(b.grok.rows[0].tok60, 1800);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('--grok-today counts only turns from the local calendar day', () => {
  const fx = makeFixture();
  try {
    const out = runCollector(fx.home, ['--grok-today'], fx.env);
    assert.equal(out.at, NOW);
    // Today has sToday ($1.50 + $0.50 = $2.00, 1800 tok, 3 calls) + sSpan today's turn ($0.30, 750 tok, 1 call)
    assert.equal(out.cost, 2.3);
    assert.equal(out.tok, 2550);
    assert.equal(out.n, 4);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('--no-grok hides Grok rows from the answer while preserving saved history', () => {
  const fx = makeFixture();
  try {
    const withGrok = runCollector(fx.home, ['--state', fx.state, '--no-devcontainers'], fx.env);
    assert.ok(withGrok.rows.some((r) => r.agent === 'grok'));

    const withoutGrok = runCollector(fx.home, ['--state', fx.state, '--no-devcontainers', '--no-grok'], fx.env);
    assert.equal(withoutGrok.rows.filter((r) => r.agent === 'grok').length, 0);
    assert.equal(withoutGrok.sessions.filter((s) => s.agent === 'grok').length, 0);
    assert.deepEqual(withoutGrok.off, ['grok']);

    // Turning Grok back on restores settled history too
    const restored = runCollector(fx.home, ['--state', fx.state, '--no-devcontainers'], fx.env);
    assert.ok(restored.rows.some((r) => r.agent === 'grok' && r.cost === 2.5));
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('widgetForecast ignores spend-only rows for joint quota summary and previews them on hover', () => {
  const claude = { agent: 'claude', label: 'Claude', level: 'ok', old: false, rate: null, order: 0, words: 'heading for 40%' };
  const codex = { agent: 'codex', label: 'Codex', level: 'ok', old: false, rate: null, order: 1, words: 'heading for 50%' };
  const copilot = { agent: 'copilot', label: 'Copilot', level: 'ok', old: false, rate: null, order: 2, words: 'heading for 30%' };
  const grok = { agent: 'grok', label: 'Grok', spend: true, cost: 2.3, tok: 2550, level: 'ok', old: false, rate: null, words: '$2.30 today' };

  assert.equal(widgetForecast([claude, codex, grok], null).words, 'both will last');
  assert.equal(widgetForecast([claude, codex, copilot, grok], null).words, 'all will last');
  assert.equal(widgetForecast([claude, codex, grok], 'grok').words, '$2.30 today');
  assert.equal(widgetForecast([grok], null).words, '$2.30 today');
  assert.equal(widgetForecast([claude, grok], null).agent, 'claude');
});
