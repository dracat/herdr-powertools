// collect.mjs: token usage of Claude Code, Codex, GitHub Copilot CLI, Antigravity CLI and Grok CLI
// on this machine, as one JSON document.
//
//   node collect.mjs [flags]
//   node --input-type=module -e "$(cat collect.mjs)" -- [flags]
//
// Flags:
//   --home <dir>    the home folder every source is read from (default: the user's)
//   --state <dir>   where history and caches are kept (default: <home>/.local/state/herdr-usage)
//   --no-state      read and write no history and no cache
//   --no-rg         don't use ripgrep even when it is on PATH
//   --now <ms>      the time to count days from (tests)
//   --no-devcontainers  skip Docker and show only host usage, without removing container history
//   --no-claude, --no-codex, --no-copilot, --no-agy, --no-grok  don't read that agent's files, and leave its
//                   history, limits and models out of the answer (kept on disk)
//   --docker-timeout <ms>  how long docker may take to answer (default 3000; a copy gets 10 times that)
//   --pretty        indent the JSON
//   --limits        only Claude's limits (the statusline's file and limits.json), Copilot's
//                   (its user cache) and Grok's (~/.grok/logs/unified.jsonl): the sidebar widget's
//                   poll, which must cost no more than that
//   --agy-limits    only Agy's limits (`agy usage --json` and limits.json): the sidebar's 5-min poll
//   --grok-today    only Grok's spend for the local day (sessions touched in the last 36 hours)
//
// Environment:
//   COPILOT_HOME        where Copilot CLI keeps its files (default <home>/.copilot), when --home
//                       is not given
//   COPILOT_CACHE_HOME  where Copilot CLI keeps its cache, with copilot-user-cache.json (default the
//                       platform's cache folder: %LOCALAPPDATA%\copilot, ~/Library/Caches/copilot,
//                       $XDG_CACHE_HOME/copilot), when --home is not given; LOCALAPPDATA and
//                       XDG_CACHE_HOME too
//   HERDR_USAGE_DOCKER  the command run in place of `docker`, as a JSON array whose first item is the
//                       program and the rest its first arguments: ["node","/tmp/fake-docker.js"].
//                       For the tests, whose stand-in for docker is a script: Windows starts no
//                       script by its name. Unset or empty: `docker`, from PATH.
//   HERDR_USAGE_AGY     the command run in place of `agy`, as a JSON array of strings (for tests).
//   HERDR_USAGE_GROK    the command run in place of `grok`, as a JSON array of strings (for tests).
//
// Node >= 18, no dependencies. Prints one JSON document on stdout; errors go to
// stderr with exit code 1. Missing sources are empty parts, never errors.
//
// The document (v3):
//   rows      one per local day (and hour, for the last HOURLY_DAYS), agent, place, project, model
//             and subagent flag: replies (n), tokens (in: uncached input, out, cr: cache read, cw:
//             cache write) and cost in USD. Claude's cost is Claude Code's own; Codex's is an
//             estimate from CODEX_PRICES (est: true), worked out when the document is printed, so
//             a new price table re-prices the past. A model with no price has cost null. `where`:
//             host (this machine's transcripts), container (a dev container's, `box` its name) or
//             eval (a `claude plugin eval` run of the project, from its result file: tokens only
//             while its trace was kept, else its cost alone; the judge's cost a row with n 0)
//   sessions  sessions a day, per project (an eval run is one)
//   limits    claude: the statusline's reading as believed (claudeStep), its trail, its restarts
//             (resets of the limit inside the window) and earlier weeks; codex: the newest
//             rate_limits (primary, secondary, plan) and, for its weekly window, the reading, the
//             hourly trail, recent samples and its restarts (week: { pct, resets, trail, samples, restarts },
//             codexTrail) and the earlier weeks' peaks (weeks)
//   top       the TOP_MOST biggest sessions by tokens of the last TOP_DAYS, both agents, no eval run,
//             each with its models' tokens and cost (models: { model: [tok, cost or null, input,
//             output, cache write, cache read] })
//   recent    what each project spent in the last 60 and 15 minutes with each model (replies,
//             tokens, cost)
//   other     the models each agent ran that are not its own vendor's, by this machine's own
//             record (otherModels): { claude: [model], codex: [model] }. Their rows are as any
//             other's, with the cost Claude Code made up for them: the dialog sorts them out
//   older     Claude Code's own daily counts from before the first transcript
//   punch, punchDays, took (evals: { files, runs, traces, ms } when there is an eval result file)
//   off       the agents left out by a --no-<agent> flag
//
// Copilot (copilotLine): its rows carry `pr`, its calls' multipliers (the record's `cost`, not
// dollars), `aiu`, their AI Credits when the record has them, and `byok: true` for a
// call on the person's own key (neither, out of the quota). Its cost is null. limits.copilot is
// the newest premium_interactions snapshot: { at, entitlement, unlimited, tb (billed by tokens,
// if the cache says), month: { pct, resets, trail, samples, restarts } } and the earlier months'
// peaks (months), kept in copilot.json.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

const V = 3; // the document
const STATE_V = 1; // history.json and limits.json
const PATHS_V = 1; // history.json's `paths`: its Windows paths are mapped as a scan maps them now (remapHistory)
const TOP_DAYS = 31; // `top`: sessions whose last reply is this recent
const TOP_MOST = 60;
// Codex's weekly window: readings whose reset is this close to another's are of the same window.
// resets_at jitters by a few seconds between readings, and once was seen 90 minutes off.
const CODEX_JITTER_MS = 3 * 3600000;
const CODEX_WEEK_MIN = 10080;
const CODEX_SAMPLE_MS = 90 * 60000; // Recent weekly readings for pace.js burn().
const PUNCH_DAYS = 28; // `punch`: this many full days before today, and today
const RECENT_MS = 60 * 60000; // `recent`: the projects with a reply this recent
const RECENT_SHORT_MS = 15 * 60000;
const HOURLY_DAYS = 8; // the days (today included) whose rows keep their hour
const SETTLED_DAYS = 2; // a day at least this old is merged into history
const TRAIL_WEEKS = 12; // weekly-limit trails kept
const TRAIL_MONTHS = 13; // Copilot's monthly ones, the current month and 12 earlier
// A weekly reading this many points under the believed one can be a reset of the limit, not
// noise (two servers a tick apart). Claude's (claudeStep) and Codex's (codexTrail) are believed
// once a second reading at least CONFIRM_MS later says it too (Claude's at once when its
// statusline saw the reset).
const CHECK_POINTS = 3;
const CONFIRM_MS = 10 * 60000;
// Codex's token_count events of one file this close in time are a copy of another thread's
// history (a sub-agent's thread starts with its parent's, stamped at its own start): their limits
// are that thread's old readings, and are left out.
const CODEX_BURST_MS = 50;
const HEAD_MOST = 1 << 20; // bytes read from a transcript's start to find its first cwd
const LOCK_WAIT = 15000;
const LOCK_STALE = 60000;

// Codex's files carry no cost: it is estimated from OpenAI's API prices, USD per 1M tokens:
// [input, cached input, output, cache write or null]. Fetched 2026-11-25 from OpenAI's pricing
// page, standard tier, prompts under 272K tokens (the long-context surcharge is ignored). The
// cache-write column is the 30-minute price (the page also lists a 12-hour one). Cache
// writes without a price of their own are priced as input; reasoning tokens are output (Codex
// counts them in output_tokens). A model not listed has no price. To update: edit this table,
// say when it was fetched, and run the tests (collect.test.mjs).
const CODEX_PRICES = {
  'gpt-6.2-sol': [2.00, 0.10, 10.00, 2.50],
  'gpt-6.1-sol': [2.00, 0.10, 10.00, 2.50],
  'gpt-6.2-astra': [8.00, 0.40, 40.00, 10.00],
  'gpt-6-astra': [10.00, 1.00, 50.00, 12.50],
  'gpt-6-luna': [0.10, 0.01, 0.50, 0.125],
  'gpt-5.6-sol': [4.00, 0.40, 20.00, 5.00], // promotional price until 2026-11-30
  'gpt-5.6-terra': [2.00, 0.20, 12.00, 2.50],
  'gpt-5.6-luna': [0.20, 0.02, 1.20, 0.25],
  'gpt-5.5': [5.00, 0.50, 30.00, null],
  'gpt-5.4': [2.50, 0.25, 15.00, null],
  'gpt-5.4-mini': [0.75, 0.075, 4.50, null],
  'gpt-5.3-codex': [1.75, 0.175, 14.00, null],
  'gpt-5.2-codex': [1.75, 0.175, 14.00, null],
  'gpt-5.2': [1.75, 0.175, 14.00, null],
  'gpt-5.1-codex-mini': [0.25, 0.025, 2.00, null],
  // No public price. An assumption, by the owner's choice: priced as gpt-5.6-luna.
  'codex-auto-review': [0.20, 0.02, 1.20, 0.25],
};
// The estimate for tokens { in (uncached), out, cr (cached), cw } of a model, or null.
function codexCost(model, t) {
  const p = Object.prototype.hasOwnProperty.call(CODEX_PRICES, model) ? CODEX_PRICES[model] : null;
  if (!p) return null;
  return ((t.in || 0) * p[0] + (t.cr || 0) * p[1] + (t.out || 0) * p[2] + (t.cw || 0) * (p[3] ?? p[0])) / 1e6;
}
const tokSum = (t) => (t.in || 0) + (t.out || 0) + (t.cr || 0) + (t.cw || 0);

// Other models (issue #38): the models that are not Anthropic's through Claude Code or OpenAI's
// through Codex. They may run on the person's own machine (Ollama, LM Studio) or be another
// vendor's, paid (DeepSeek, GLM, a gateway's): the transcripts don't say which, only that the agent
// has no price for them. Claude Code run against such a model (through ANTHROPIC_BASE_URL) counts
// it at its default model's price and sets `hasUnknownModelCost` on the session's cost-state (read
// in Claude Code 2.1.337's own code: no price found marks the flag and takes the default model's
// price, else a built-in one). The flag is the session's, not a model's, and it stays set: a
// resumed or forked session inherits it, and an older Claude Code sets it for a Claude model
// released after it. So a model is other when it ran in a flagged session and never in one without
// the flag, and its name doesn't say Claude. Codex: a session's `model_provider` other than
// OpenAI's (ollama, lmstudio, the older oss, a provider of the person's config), for a model never
// run on OpenAI's and with no price in CODEX_PRICES. What each machine saw is kept in models.json,
// so a model stays other after its transcripts are gone. Another vendor's model served under a
// Claude name (DeepSeek and Z.ai accept Claude names and answer with their own models), and a
// Claude or OpenAI model served under a name of its own, can't be told from this: the person says
// so in Power Tools Settings, and the dialog applies it, with the prices they give.
// seen: { claude: { flagged: Set, priced: Set }, codex: { ... } } → { claude: [model], codex: [model] }
function otherModels(seen) {
  const out = {};
  for (const agent of ['claude', 'codex']) {
    const s = seen[agent];
    const paid = agent === 'claude' ? (m) => /claude/i.test(m) : (m) => Object.prototype.hasOwnProperty.call(CODEX_PRICES, m);
    out[agent] = [...s.flagged].filter((m) => !s.priced.has(m) && !paid(m)).sort();
  }
  return out;
}
const isOpenAI = (provider) => typeof provider !== 'string' || provider === '' || provider.toLowerCase() === 'openai';

const CLAUDE_NEEDLES = ['"usage":{', '"type":"cost-state"', '"type":"ai-title"'];
const CODEX_NEEDLES = ['"type":"session_meta"', '"type":"turn_context"', '"type":"token_count"'];
const COPILOT_NEEDLES = ['"type":"assistant.message"', '"type":"session.model_change"', '"type":"session.shutdown"', '"type":"session.start"', '"type":"session.resume"', '"type":"session.usage_record"', '"premium_interactions":{'];
const NEEDLES = { claude: CLAUDE_NEEDLES, codex: CODEX_NEEDLES, copilot: COPILOT_NEEDLES };
const AGENTS = Object.keys(NEEDLES);
const ALL_AGENTS = [...AGENTS, 'agy', 'grok'];

// ---------------------------------------------------------------- arguments

function parseArgs(argv) {
  const o = { home: null, state: undefined, rg: true, now: null, pretty: false, help: false, limits: false, agyLimits: false, grokToday: false, devcontainers: true, dockerTimeout: 3000, off: [] };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let inline = null;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
    const val = () => {
      if (inline !== null) return inline;
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--home') o.home = val();
    else if (a === '--state') o.state = val();
    else if (a === '--no-state') o.state = null;
    else if (a === '--no-rg') o.rg = false;
    else if (a === '--now') { o.now = Number(val()); if (!Number.isFinite(o.now)) throw new Error('--now needs a number of ms'); }
    else if (a === '--no-devcontainers') o.devcontainers = false;
    else if (/^--no-/.test(a) && ALL_AGENTS.includes(a.slice(5))) { if (!o.off.includes(a.slice(5))) o.off.push(a.slice(5)); }
    else if (a === '--docker-timeout') { o.dockerTimeout = Number(val()); if (!Number.isFinite(o.dockerTimeout) || o.dockerTimeout <= 0) throw new Error('--docker-timeout needs a number of ms'); }
    else if (a === '--pretty') o.pretty = true;
    else if (a === '--limits') o.limits = true;
    else if (a === '--agy-limits') o.agyLimits = true;
    else if (a === '--grok-today') o.grokToday = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown flag ${argv[i]}`);
  }
  return o;
}

// ---------------------------------------------------------------- time

const pad = (n) => (n < 10 ? '0' : '') + n;
const partsCache = new Map();
function localParts(ms) {
  const k = Math.floor(ms / 60000); // every zone offset is a whole number of minutes
  let p = partsCache.get(k);
  if (!p) {
    const t = new Date(ms);
    p = { d: `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`, h: t.getHours(), dow: (t.getDay() + 6) % 7 };
    partsCache.set(k, p);
  }
  return p;
}
function dayShift(d, k) {
  const [y, m, dd] = d.split('-').map(Number);
  const t = new Date(y, m - 1, dd + k, 12);
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
}

// ---------------------------------------------------------------- files

function exists(p) { try { fs.statSync(p); return true; } catch { return false; } }
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
function readJson(p) {
  let text;
  try { text = fs.readFileSync(p, 'utf8'); } catch { return undefined; }
  try { return JSON.parse(text); } catch { return undefined; }
}

// Every regular *.jsonl under root, symlinks not followed (as ripgrep does).
function walk(root, out) {
  let ents;
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
}

// Calls onLine(start, end) for each whole line of data that holds one of the needles.
function matchLines(data, needles, onLine) {
  const hits = [];
  for (const nd of needles) {
    let i = 0;
    while ((i = data.indexOf(nd, i)) !== -1) {
      const s = i === 0 ? 0 : data.lastIndexOf(10, i - 1) + 1;
      let e = data.indexOf(10, i);
      if (e < 0) e = data.length;
      hits.push(s, e);
      i = e + 1;
    }
  }
  if (needles.length > 1 && hits.length > 2) {
    const pairs = [];
    for (let j = 0; j < hits.length; j += 2) pairs.push([hits[j], hits[j + 1]]);
    pairs.sort((a, b) => a[0] - b[0]);
    let last = -1;
    for (const [s, e] of pairs) if (s !== last) { last = s; onLine(s, e); }
  } else {
    for (let j = 0; j < hits.length; j += 2) onLine(hits[j], hits[j + 1]);
  }
}

// The plain Node prefilter: reads a file in large pieces and decodes only the lines that match.
function scanFile(file, needles, onLine) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  const CH = 1 << 20;
  const buf = Buffer.allocUnsafe(CH);
  let pending = [];
  const emit = (data) => matchLines(data, needles, (s, e) => onLine(data.toString('utf8', s, e)));
  try {
    for (;;) {
      let n;
      try { n = fs.readSync(fd, buf, 0, CH, null); } catch { break; }
      if (n === 0) break;
      const chunk = buf.subarray(0, n);
      const last = chunk.lastIndexOf(10);
      if (last < 0) { pending.push(Buffer.from(chunk)); continue; }
      let data;
      if (pending.length) { pending.push(chunk.subarray(0, last + 1)); data = Buffer.concat(pending); pending = []; }
      else data = chunk.subarray(0, last + 1);
      emit(data);
      if (last + 1 < n) pending.push(Buffer.from(chunk.subarray(last + 1)));
    }
    if (pending.length) emit(Buffer.concat(pending));
  } finally {
    fs.closeSync(fd);
  }
}

function hasRg() {
  try { return spawnSync('rg', ['--version'], { stdio: 'ignore' }).status === 0; } catch { return false; }
}

// ripgrep prefilter: onLine(file, line) for every matching line under roots.
function rgScan(roots, needles, onLine) {
  return new Promise((resolve, reject) => {
    const args = ['--no-config', '-uu', '-a', '-F', '-H', '--null', '-N', '--no-heading', '--color', 'never', '-g', '*.jsonl'];
    for (const n of needles) args.push('-e', n);
    args.push('--', ...roots);
    const rg = spawn('rg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let pending = [];
    let err = '';
    const line = (b, s, e) => {
      const z = b.indexOf(0, s);
      if (z < 0 || z >= e) return;
      onLine(b.toString('utf8', s, z), b.toString('utf8', z + 1, e));
    };
    rg.stdout.on('data', (chunk) => {
      let s = 0;
      let nl = chunk.indexOf(10);
      if (nl < 0) { pending.push(chunk); return; }
      if (pending.length) {
        pending.push(chunk.subarray(0, nl));
        const b = Buffer.concat(pending);
        pending = [];
        line(b, 0, b.length);
        s = nl + 1;
        nl = chunk.indexOf(10, s);
      }
      while (nl >= 0) { line(chunk, s, nl); s = nl + 1; nl = chunk.indexOf(10, s); }
      if (s < chunk.length) pending.push(chunk.subarray(s));
    });
    rg.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
    rg.on('error', reject);
    rg.on('close', (code) => {
      if (pending.length) { const b = Buffer.concat(pending); line(b, 0, b.length); }
      // 1: nothing matched; 2: some file could not be read (the walk skips those too)
      if (code === 0 || code === 1 || code === 2) resolve();
      else reject(new Error(`rg exited with ${code}: ${err.trim()}`));
    });
  });
}

// The first top-level cwd in a transcript.
function firstCwd(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let pending = [];
    let read = 0;
    const look = (s) => {
      try { const o = JSON.parse(s); return o && typeof o.cwd === 'string' && o.cwd ? o.cwd : null; } catch { return null; }
    };
    while (read < HEAD_MOST) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      read += n;
      let s = 0;
      let nl = buf.indexOf(10);
      while (nl >= 0 && nl < n) {
        let text;
        if (pending.length) { pending.push(buf.subarray(0, nl)); text = Buffer.concat(pending).toString('utf8'); pending = []; }
        else text = buf.toString('utf8', s, nl);
        const c = look(text);
        if (c) return c;
        s = nl + 1;
        nl = buf.indexOf(10, s);
      }
      if (s < n) pending.push(Buffer.from(buf.subarray(s, n)));
    }
    if (pending.length) return look(Buffer.concat(pending).toString('utf8'));
    return null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------- sources

// A Windows path: a drive letter, then a slash either way (C:\Users\me\app). Only such a path has
// `\` between its parts and is the same in any case: on macOS and Linux a backslash is a legal
// character in a folder's name. Paths are printed as they were read; reduce.js rewrites them.
const WIN_PATH = /^[a-z]:[\\/]/i;
const baseName = (p) => (WIN_PATH.test(p) ? path.win32 : path.posix).basename(p);

function expandHome(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return path.resolve(p);
}

// copilotHome: Copilot CLI's folder (COPILOT_HOME, else <home>/.copilot). off: agents not read.
function findSources(home, copilotHome = path.join(home, '.copilot'), off = []) {
  const src = [];
  const add = (agent, roots) => {
    const r = off.includes(agent) ? [] : roots.filter(isDir);
    if (r.length) src.push({ id: src.length, agent, where: 'host', box: null, project: null, roots: r, files: [], bytes: 0 });
  };
  add('claude', [path.join(home, '.claude', 'projects')]);
  add('codex', [path.join(home, '.codex', 'sessions'), path.join(home, '.codex', 'archived_sessions')]);
  add('copilot', [path.join(copilotHome, 'session-state')]);
  for (const s of src) {
    for (const r of s.roots) walk(r, s.files);
    s.files.sort();
    for (const f of s.files) { try { s.bytes += fs.statSync(f).size; } catch {} }
  }
  return src;
}

// ---------------------------------------------------------------- dev containers, through docker
//
// Dev containers are found by the label devcontainer.local_folder, running or not. Their transcripts
// are read with `docker cp <id>:<dir> -` (a tar on stdout, which works on an exited container too)
// and kept, slimmed to what the collector uses, in <state>/containers/<id>.json:
//   - an exited container whose FinishedAt is unchanged is not asked again;
//   - a running one is listed with `docker exec find` and only the files whose size or mtime changed
//     are fetched (`docker exec tar`); if exec fails there, the whole folder is copied again;
//   - without state, everything is copied on every run.
// Every docker child has a timeout and is killed after it.

const CACHE_FMT = 2; // bump when what is kept per file changes (2: session_meta keeps model_provider)
const AIC = '/home/vscode/.aic-sessions/tool-homes';

// The program that is docker and its first arguments: HERDR_USAGE_DOCKER (see the header), else `docker`.
function dockerCommand() {
  const v = process.env.HERDR_USAGE_DOCKER;
  if (!v) return ['docker'];
  let a;
  try { a = JSON.parse(v); } catch {}
  if (!Array.isArray(a) || !a.length || !a.every((x) => typeof x === 'string' && x)) throw new Error('HERDR_USAGE_DOCKER is not a JSON array of strings');
  return a;
}

function dockerRun(args, timeout, onData) {
  return new Promise((resolve) => {
    let child;
    try { const [cmd, ...first] = dockerCommand(); child = spawn(cmd, [...first, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) {
      resolve({ code: null, out: Buffer.alloc(0), err: '', fail: e.code === 'ENOENT' ? 'absent' : String(e.message || e) });
      return;
    }
    const out = [];
    let err = '';
    let fail = null;
    let done = false;
    const timer = setTimeout(() => { fail = 'timeout'; try { child.kill('SIGKILL'); } catch {} }, timeout);
    child.stdout.on('data', (d) => {
      if (!onData) { out.push(d); return; }
      try { onData(d); } catch (e) { fail = fail || String(e.message || e); try { child.kill('SIGKILL'); } catch {} }
    });
    child.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
    const end = (code, e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (e) fail = fail || (e.code === 'ENOENT' ? 'absent' : String(e.message || e));
      resolve({ code, out: Buffer.concat(out), err, fail });
    };
    child.on('error', (e) => end(null, e));
    child.on('close', (code) => end(code, null));
  });
}
const firstLine = (s) => String(s || '').trim().split('\n')[0].trim() || 'failed';

// A tar stream: onFile(name, size, mtimeSeconds, content) for each regular file.
class TarReader {
  constructor(onFile) { this.onFile = onFile; this.parts = []; this.have = 0; this.need = 512; this.hdr = null; this.pax = {}; this.longName = null; this.ended = false; }
  take(n) {
    const b = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
    this.parts = b.length > n ? [b.subarray(n)] : [];
    this.have = b.length - n;
    return b.subarray(0, n);
  }
  push(chunk) {
    if (this.ended) return;
    this.parts.push(chunk);
    this.have += chunk.length;
    while (!this.ended && this.have >= this.need) {
      if (!this.hdr) {
        const h = this.take(512);
        if (h.every((x) => x === 0)) { this.ended = true; break; }
        const str = (o, n) => { const s = h.subarray(o, o + n); const z = s.indexOf(0); return s.subarray(0, z < 0 ? n : z).toString('utf8'); };
        const num = (o, n) => {
          if (h[o] & 0x80) { let v = 0; for (let i = o + 1; i < o + n; i++) v = v * 256 + h[i]; return v; }
          const v = parseInt(str(o, n).trim() || '0', 8);
          return Number.isFinite(v) ? v : 0;
        };
        let name = str(0, 100);
        if (str(257, 5) === 'ustar') { const pre = str(345, 155); if (pre) name = pre + '/' + name; }
        const type = String.fromCharCode(h[156] || 48);
        const size = num(124, 12);
        this.hdr = { name, size, mtime: num(136, 12), type };
        this.need = Math.ceil(size / 512) * 512;
        if (this.need === 0) this.entry(Buffer.alloc(0));
      } else {
        const data = this.take(this.need).subarray(0, this.hdr.size);
        this.entry(data);
      }
    }
  }
  entry(data) {
    const h = this.hdr;
    this.hdr = null;
    this.need = 512;
    if (h.type === 'x') {
      const s = data.toString('utf8');
      let i = 0;
      while (i < s.length) {
        const sp = s.indexOf(' ', i);
        if (sp < 0) break;
        const len = parseInt(s.slice(i, sp), 10);
        if (!(len > 0)) break;
        const rec = s.slice(sp + 1, i + len - 1);
        const eq = rec.indexOf('=');
        if (eq > 0) this.pax[rec.slice(0, eq)] = rec.slice(eq + 1);
        i += len;
      }
      return;
    }
    if (h.type === 'L') { this.longName = data.toString('utf8').replace(/\0+$/, ''); return; }
    if (h.type === 'g' || h.type === 'K') return;
    const name = this.pax.path || this.longName || h.name;
    const mtime = this.pax.mtime ? Math.floor(Number(this.pax.mtime)) : h.mtime;
    this.pax = {};
    this.longName = null;
    if (h.type === '0' || h.type === '7' || h.type === '\0') this.onFile(name, data.length, mtime, data);
  }
}

// The first top-level cwd in a transcript held in memory (as firstCwd does on a file).
function firstCwdBuf(buf) {
  const end = Math.min(buf.length, HEAD_MOST);
  let s = 0;
  while (s < end) {
    let nl = buf.indexOf(10, s);
    if (nl < 0 || nl > end) nl = end;
    try { const o = JSON.parse(buf.toString('utf8', s, nl)); if (o && typeof o.cwd === 'string' && o.cwd) return o.cwd; } catch {}
    s = nl + 1;
  }
  return null;
}

// What the collector needs of a matched line, so the cache stays small. '!' stands for a line that
// does not parse (the collector counts it as bad).
function slim(agent, text) {
  let o;
  try { o = JSON.parse(text); } catch { return '!'; }
  if (!o || typeof o !== 'object') return '!';
  const p = o.payload && typeof o.payload === 'object' ? o.payload : null;
  if (agent === 'claude') {
    if (o.type === 'assistant') {
      const m = o.message && typeof o.message === 'object' ? { id: o.message.id, model: o.message.model, usage: o.message.usage } : o.message;
      return JSON.stringify({ type: o.type, timestamp: o.timestamp, cwd: o.cwd, sessionId: o.sessionId, isSidechain: o.isSidechain, requestId: o.requestId, uuid: o.uuid, message: m });
    }
    if (o.type === 'cost-state') return text;
    if (o.type === 'ai-title') return JSON.stringify({ type: o.type, aiTitle: o.aiTitle, sessionId: o.sessionId });
    return JSON.stringify({ type: o.type });
  }
  if (o.type === 'session_meta' && p) {
    const keep = {};
    for (const k of ['id', 'session_id', 'cwd', 'source', 'thread_source', 'forked_from_id', 'model', 'model_provider']) if (k in p) keep[k] = p[k];
    return JSON.stringify({ timestamp: o.timestamp, type: o.type, payload: keep });
  }
  if (o.type === 'turn_context' && p) return JSON.stringify({ timestamp: o.timestamp, type: o.type, payload: { model: p.model } });
  if (o.type === 'event_msg' && p && p.type === 'token_count') return text;
  return JSON.stringify({ type: o.type });
}

function readFileEntry(agent, size, mtime, content) {
  const needles = (agent === 'claude' ? CLAUDE_NEEDLES : CODEX_NEEDLES).map((n) => Buffer.from(n));
  const lines = [];
  matchLines(content, needles, (s, e) => lines.push(slim(agent, content.toString('utf8', s, e))));
  return { size, mtime, cwd: agent === 'claude' ? firstCwdBuf(content) : null, lines };
}

// Copies a folder out of a container. → Map(rel -> entry) or throws.
async function copyFolder(id, dir, agent, timeout, reuse) {
  const files = new Map();
  const tar = new TarReader((name, size, mtime, content) => {
    const rel = name.split('/').slice(1).join('/'); // the copied folder's own name comes first
    if (!rel.endsWith('.jsonl')) return;
    const old = reuse && reuse[rel];
    files.set(rel, old && old.size === size && old.mtime === mtime ? old : readFileEntry(agent, size, mtime, content));
  });
  const r = await dockerRun(['cp', '-L', `${id}:${dir}`, '-'], timeout, (d) => tar.push(d));
  if (r.fail) throw new Error(r.fail);
  if (r.code !== 0) { const e = new Error(firstLine(r.err)); e.missing = /no such|could not find|not found/i.test(r.err); throw e; }
  return files;
}

// Fetches some files of a folder from a running container. → Map(rel -> entry) or throws.
async function fetchFiles(id, dir, rels, agent, timeout) {
  const files = new Map();
  const tar = new TarReader((name, size, mtime, content) => {
    const rel = name.replace(/^\.\//, '');
    if (rels.includes(rel)) files.set(rel, readFileEntry(agent, size, mtime, content));
  });
  const r = await dockerRun(['exec', '-w', '/', id, 'tar', '-cf', '-', '-C', dir, '--', ...rels], timeout, (d) => tar.push(d));
  if (r.fail) throw new Error(r.fail);
  if (r.code !== 0 && r.code !== 1) throw new Error(firstLine(r.err)); // 1: a file changed while read
  return files;
}

// Lists the transcripts under each candidate folder of a running container. → Map(dir -> Map(rel -> {size, mtime})) or null.
async function listFolders(id, dirs, timeout) {
  const r = await dockerRun(['exec', '-w', '/', id, 'find', ...dirs, '-type', 'f', '-name', '*.jsonl', '-printf', '%H\\t%s\\t%T@\\t%P\\n'], timeout);
  if (r.fail || (r.code !== 0 && r.code !== 1)) return null;
  const errs = r.err.split('\n').filter((l) => l.trim() && !/no such file/i.test(l));
  if (errs.length) return null; // no GNU find, or another failure
  const out = new Map();
  for (const line of r.out.toString('utf8').split('\n')) {
    const f = line.split('\t');
    if (f.length !== 4) continue;
    const dir = f[0].replace(/\/+$/, '');
    if (!out.has(dir)) out.set(dir, new Map());
    out.get(dir).set(f[3], { size: Number(f[1]), mtime: Math.floor(Number(f[2])) });
  }
  return out;
}

function candidates(info) {
  const env = {};
  for (const e of (info.Config && info.Config.Env) || []) { const i = e.indexOf('='); if (i > 0) env[e.slice(0, i)] = e.slice(i + 1); }
  const labels = (info.Config && info.Config.Labels) || {};
  let user = null;
  try {
    const meta = JSON.parse(labels['devcontainer.metadata'] || '[]');
    for (const m of Array.isArray(meta) ? meta : []) if (m && typeof m.remoteUser === 'string') user = m.remoteUser;
    if (!user) for (const m of Array.isArray(meta) ? meta : []) if (m && typeof m.containerUser === 'string') user = m.containerUser;
  } catch {}
  if (!user && info.Config && typeof info.Config.User === 'string') user = info.Config.User.split(':')[0];
  let home = env.HOME || null;
  if (!home && user !== null) home = user === '' || user === 'root' ? '/root' : /^[a-z_][a-z0-9_.-]*$/i.test(user) ? `/home/${user}` : null;
  if (!home && user === null) home = '/root';
  const uniq = (xs) => [...new Set(xs.filter(Boolean).map((x) => x.replace(/\/+$/, '')))];
  return {
    claude: uniq([env.CLAUDE_CONFIG_DIR && `${env.CLAUDE_CONFIG_DIR}/projects`, home && `${home}/.claude/projects`, `${AIC}/claude/projects`]),
    codex: uniq([env.CODEX_HOME && `${env.CODEX_HOME}/sessions`, home && `${home}/.codex/sessions`, `${AIC}/codex/sessions`]),
  };
}

async function readContainer(info, stateDir, timeout, agents = ['claude', 'codex']) {
  const id = info.Id;
  const st = info.State || {};
  const running = !!st.Running;
  const finished = String(st.FinishedAt || '');
  const cands = candidates(info);
  const cfile = stateDir ? path.join(stateDir, 'containers', `${id}.json`) : null;
  let cache = cfile ? readJson(cfile) : null;
  if (!cache || cache.fmt !== CACHE_FMT || cache.id !== id) cache = null;
  const longer = timeout * 10;
  const out = { roots: {}, files: {}, via: null };
  // The agents whose files the cache holds, up to date (a cache from before the switches holds
  // both): one read while an agent was off has nothing of it, and an off agent's files stay fresh
  // only while the container has not run since, so neither stands in for it once it is on.
  const held = cache ? (Array.isArray(cache.read) ? cache.read : ['claude', 'codex']) : [];
  const same = cache && !running && !cache.running && cache.finished === finished;
  out.read = [...new Set([...agents, ...held.filter(() => same)])].sort();

  if (cache && !running && cache.finished === finished && !cache.running && agents.every((a) => held.includes(a))) {
    out.roots = cache.roots; out.files = cache.files; out.via = 'cache';
    return { out, cfile, write: false };
  }

  let listed = null;
  if (running && cache) listed = await listFolders(id, agents.flatMap((a) => cands[a]), timeout);
  for (const agent of ['claude', 'codex']) {
    const old = cache && cache.files[agent] ? cache.files[agent] : null;
    // An agent turned off: nothing of the container is read; what the cache holds stays for later.
    if (!agents.includes(agent)) { out.roots[agent] = cache ? cache.roots[agent] ?? null : null; out.files[agent] = old ?? {}; continue; }
    if (listed) {
      const dir = cands[agent].find((d) => listed.has(d)) || null;
      out.roots[agent] = dir;
      if (!dir) { out.files[agent] = {}; continue; }
      const now = listed.get(dir);
      const reuse = old && cache.roots[agent] === dir ? old : {};
      const files = {};
      const changed = [];
      for (const [rel, m] of now) {
        const o = reuse[rel];
        if (o && o.size === m.size && o.mtime === m.mtime) files[rel] = o; else changed.push(rel);
      }
      if (changed.length) {
        let got;
        try { got = await fetchFiles(id, dir, changed, agent, longer); } catch { got = null; }
        if (got) for (const [rel, e] of got) files[rel] = e;
        else { const all = await copyFolder(id, dir, agent, longer, reuse); for (const k of Object.keys(files)) delete files[k]; for (const [rel, e] of all) files[rel] = e; }
      }
      out.files[agent] = files;
      out.via = out.via === 'full' ? 'full' : changed.length ? 'changed' : 'cache';
      continue;
    }
    // Copy the whole folder: the cached root first, then each candidate until one exists.
    const tryDirs = [...new Set([cache && cache.roots[agent], ...cands[agent]].filter(Boolean))];
    out.roots[agent] = null;
    out.files[agent] = {};
    for (const dir of tryDirs) {
      try {
        const files = await copyFolder(id, dir, agent, longer, old && cache.roots[agent] === dir ? old : null);
        out.roots[agent] = dir;
        out.files[agent] = Object.fromEntries(files);
        break;
      } catch (e) {
        if (!e.missing) throw e;
      }
    }
    out.via = 'full';
  }
  return { out, cfile, write: !!cfile, finished, running };
}

// → { status, sources: [...], entries: [...] }
// agents: those whose files are read (the switches); the others' cached files stay unread.
async function readContainers(stateDir, timeout, agents = ['claude', 'codex']) {
  const t0 = Date.now();
  const ps = await dockerRun(['ps', '-a', '--no-trunc', '-q', '--filter', 'label=devcontainer.local_folder'], timeout);
  if (ps.fail) return { status: ps.fail, sources: [], entries: [], ms: Date.now() - t0 };
  if (ps.code !== 0) return { status: firstLine(ps.err), sources: [], entries: [], ms: Date.now() - t0 };
  const ids = ps.out.toString('utf8').split('\n').map((x) => x.trim()).filter(Boolean);
  let infos = [];
  if (ids.length) {
    const ins = await dockerRun(['inspect', ...ids], timeout);
    if (ins.fail) return { status: ins.fail, sources: [], entries: [], ms: Date.now() - t0 };
    try { infos = JSON.parse(ins.out.toString('utf8')); } catch { infos = []; }
    if (!Array.isArray(infos) || (ins.code !== 0 && !infos.length)) return { status: firstLine(ins.err), sources: [], entries: [], ms: Date.now() - t0 };
  }
  infos.sort((a, b) => (String(a.Id) < String(b.Id) ? -1 : 1));
  const results = await Promise.all(infos.map(async (info) => {
    const folder = ((info.Config && info.Config.Labels) || {})['devcontainer.local_folder'];
    const box = folder ? baseName(folder) : String(info.Name || info.Id).replace(/^\//, '');
    try { return { info, folder, box, ...(await readContainer(info, stateDir, timeout, agents)) }; } catch (e) {
      return { info, folder, box, error: firstLine(e.message) };
    }
  }));
  const sources = [];
  const entries = [];
  for (const r of results) {
    if (r.error) { entries.push({ where: 'container', box: r.box, error: r.error }); continue; }
    const id12 = r.info.Id.slice(0, 12);
    for (const agent of agents) {
      const files = r.out.files[agent] || {};
      const rels = Object.keys(files).sort();
      const root = `/docker/${id12}/${agent}`;
      const src = { agent, where: 'container', box: r.box, project: r.folder || null, roots: [root], files: [], bytes: 0, data: new Map(), via: r.out.via };
      for (const rel of rels) { const f = `${root}/${rel}`; src.files.push(f); src.bytes += files[rel].size; src.data.set(f, files[rel]); }
      if (src.files.length) sources.push(src);
    }
    if (r.write) {
      try {
        fs.mkdirSync(path.dirname(r.cfile), { recursive: true });
        writeAtomic(r.cfile, { fmt: CACHE_FMT, id: r.info.Id, finished: r.finished, running: r.running, roots: r.out.roots, files: r.out.files, read: r.out.read });
      } catch (e) { process.stderr.write(`collect: container cache not kept: ${e.message}\n`); }
    }
  }
  // Caches of containers that are gone
  if (stateDir) {
    const dir = path.join(stateDir, 'containers');
    const keep = new Set(infos.map((i) => `${i.Id}.json`));
    let names = [];
    try { names = fs.readdirSync(dir); } catch {}
    for (const n of names) if (n.endsWith('.json') && !keep.has(n)) { try { fs.rmSync(path.join(dir, n), { force: true }); } catch {} }
  }
  return { status: 'ok', sources, entries, ms: Date.now() - t0 };
}

// ---------------------------------------------------------------- plugin evals
//
// `claude plugin eval` gives each run a config folder of its own, so its transcripts never reach
// ~/.claude/projects. What a run spent is in the result file the harness keeps under the plugin's
// project, <project>/<eval dir>/results/.../aggregate-result.json (schemaVersion 1): its cost, the
// judge's included, and its turns. Its tokens are only in its trace, which lives as long as the
// temp folder kept with --keep-temp. <state>/evals.json keeps every result file's runs and what
// each trace gave, so a trace is read once, its tokens outlive it, and an unchanged file (a project
// can hold 2,500 of them) is never parsed again.

const EVALS_V = 1; // evals.json
const EVAL_DEPTH = 4; // folders under results/ a result file can be in (--output-dir: <suite>/<case>/)
const EVAL_DIRS_MOST = 20000; // folders looked at under all results/ together, a collection
const TRACE_TAIL = 256 * 1024; // a trace's last bytes, where its last result line is

// A project's eval folders: `evals`, and the manifest's experimental.evals when it is a relative
// path of plain names.
function evalDirs(p) {
  const out = ['evals'];
  const m = readJson(path.join(p, '.claude-plugin', 'plugin.json'));
  const d = m && m.experimental && typeof m.experimental === 'object' ? m.experimental.evals : null;
  if (typeof d === 'string' && !path.posix.isAbsolute(d) && !path.win32.isAbsolute(d)) {
    const parts = d.split(/[\\/]/);
    if (parts.every((x) => x && x !== '.' && x !== '..')) { const j = path.join(...parts); if (!out.includes(j)) out.push(j); }
  }
  return out;
}

// Every aggregate-result.json under dir, at most EVAL_DEPTH folders down, symlinks not followed.
function findResults(dir, depth, out, budget) {
  if (budget.n-- <= 0) return;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.isFile() && e.name === 'aggregate-result.json') out.push(path.join(dir, e.name));
    else if (e.isDirectory() && depth < EVAL_DEPTH) findResults(path.join(dir, e.name), depth + 1, out, budget);
  }
}

// A plugin eval's result → { model, judge, runs } or null. Claude Code's code-review evals write a
// file of the same name and another shape: only the shape tells them apart.
function evalResult(doc) {
  if (!doc || typeof doc !== 'object' || doc.schemaVersion !== 1 || !doc.suite || typeof doc.suite !== 'object' || !Array.isArray(doc.suite.plugins) || !Array.isArray(doc.cases)) return null;
  const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  const str = (x) => (typeof x === 'string' && x ? x : null);
  const runs = [];
  for (const c of doc.cases) {
    if (!c || typeof c !== 'object' || !c.arms || typeof c.arms !== 'object') continue;
    const name = typeof c.name === 'string' ? c.name : '';
    for (const [arm, list] of Object.entries(c.arms)) {
      if (!Array.isArray(list)) continue;
      list.forEach((r, i) => {
        const start = r && typeof r === 'object' && typeof r.startedAt === 'string' ? Date.parse(r.startedAt) : NaN;
        if (!Number.isFinite(start)) return;
        const cost = Math.max(0, num(r.costUsd)); // the judge's included
        const trace = str(r.tracePath);
        runs.push({
          id: [r.startedAt, name, arm, trace ?? i], ts: start + Math.max(0, num(r.durationSeconds)) * 1000,
          cost, judge: Math.min(cost, Math.max(0, num(r.judgeCostUsd))), n: Math.max(0, Math.round(num(r.turns))), trace, tried: false, use: null,
        });
      });
    }
  }
  return { model: str(doc.suite.modelOverride), judge: str(doc.suite.judgeModel), runs };
}

// A kept trace's tokens and cost by model, { model: [in, out, cr, cw, usd] }, from its last result
// line (each is cumulative), or null.
function traceUsage(file) {
  if (path.basename(file) !== 'trace.jsonl') return null;
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    const last = (from) => {
      const buf = Buffer.allocUnsafe(size - from);
      let got = 0;
      while (got < buf.length) { const n = fs.readSync(fd, buf, got, buf.length - got, from + got); if (!n) break; got += n; }
      const lines = buf.toString('utf8', 0, got).split('\n');
      if (from > 0) lines.shift(); // cut
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"type":"result"')) continue;
        let o;
        try { o = JSON.parse(lines[i]); } catch { continue; }
        if (o && o.type === 'result' && o.modelUsage && typeof o.modelUsage === 'object' && !Array.isArray(o.modelUsage)) return o.modelUsage;
      }
      return null;
    };
    const mu = (size > TRACE_TAIL && last(size - TRACE_TAIL)) || last(0);
    if (!mu) return null;
    const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    const use = {};
    for (const [model, u] of Object.entries(mu)) {
      if (u && typeof u === 'object') use[model] = [num(u.inputTokens), num(u.outputTokens), num(u.cacheReadInputTokens), num(u.cacheCreationInputTokens), num(u.costUSD)];
    }
    return Object.keys(use).length ? use : null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// The runs of every plugin eval result under the folders, and under those evals.json remembers (a
// project whose transcripts are gone), each run once: a run in two files (a copied results folder)
// is the first file's, by path. → { found: [{ dir, model, judge, runs }], took } or null when
// there is no result file.
function readEvals(folders, stateDir) {
  const t0 = Date.now();
  const cfile = stateDir ? path.join(stateDir, 'evals.json') : null;
  let cache = cfile ? readJson(cfile) : null;
  let changed = false;
  // A cache, not a record: one that can't be read is made again (readState would set it aside).
  if (!cache || typeof cache !== 'object' || cache.v !== EVALS_V || !cache.files || typeof cache.files !== 'object') {
    changed = !!cfile && exists(cfile);
    cache = { files: {} };
  }
  const old = cache.files;
  const own = (f) => Object.prototype.hasOwnProperty.call(old, f) && old[f] && typeof old[f] === 'object' ? old[f] : null;
  const dirs = [...new Set([...folders, ...Object.keys(old).map((f) => own(f)?.dir)].filter((d) => typeof d === 'string' && d))].sort();
  const at = new Map(); // result file -> the project it was found in
  const budget = { n: EVAL_DIRS_MOST };
  for (const p of dirs) {
    for (const d of evalDirs(p)) {
      const found = [];
      findResults(path.join(p, d, 'results'), 0, found, budget);
      for (const f of found) if (!at.has(f)) at.set(f, p);
    }
  }
  const paths = [...at.keys()].sort();
  const files = {};
  for (const f of paths) {
    let st;
    try { st = fs.statSync(f); } catch { continue; }
    const o = own(f);
    const dir = at.get(f);
    if (o && o.size === st.size && o.mtime === st.mtimeMs && (o.runs === null || Array.isArray(o.runs))) {
      if (o.dir !== dir) { o.dir = dir; changed = true; }
      files[f] = o;
      continue;
    }
    changed = true;
    const r = evalResult(readJson(f)); // null: another shape, or unreadable; kept so, until the file changes
    const e = { dir, size: st.size, mtime: st.mtimeMs, model: r ? r.model : null, judge: r ? r.judge : null, runs: r ? r.runs : null };
    if (r && o && Array.isArray(o.runs)) { // written again: a run already known keeps what its trace gave
      const known = new Map(o.runs.filter((x) => x && Array.isArray(x.id)).map((x) => [JSON.stringify(x.id), x]));
      for (const x of e.runs) { const k = known.get(JSON.stringify(x.id)); if (k) { x.tried = !!k.tried; x.use = k.use ?? null; } }
    }
    files[f] = e;
  }
  // A file no longer found is forgotten, but not while its project can't be reached (a volume not
  // mounted): its traces may be gone by the time it is back. Kept, it counts for nothing.
  for (const f of Object.keys(old)) {
    if (files[f]) continue;
    const o = own(f);
    if (o && typeof o.dir === 'string' && o.dir && !isDir(o.dir)) files[f] = o; else changed = true;
  }

  const seen = new Set();
  const found = [];
  let n = 0, runs = 0, traces = 0;
  for (const f of paths) {
    const e = files[f];
    if (!e || !Array.isArray(e.runs)) continue;
    n++;
    const mine = [];
    for (const x of e.runs) {
      if (!x || !Array.isArray(x.id)) continue;
      const k = JSON.stringify(x.id);
      if (seen.has(k)) continue;
      seen.add(k);
      // Looked at once, found or not: a deleted trace doesn't come back.
      if (!x.tried && typeof x.trace === 'string') { x.tried = true; x.use = traceUsage(x.trace); changed = true; }
      if (x.use) traces++;
      mine.push(x);
    }
    runs += mine.length;
    if (mine.length) found.push({ dir: e.dir, model: e.model, judge: e.judge, runs: mine });
  }
  if (cfile && changed) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      writeAtomic(cfile, { v: EVALS_V, files });
    } catch (e) { process.stderr.write(`collect: eval results not kept: ${e.message}\n`); }
  }
  return n ? { found, took: { files: n, runs, traces, ms: Date.now() - t0 } } : null;
}

// ---------------------------------------------------------------- collecting

class Collector {
  constructor() {
    this.bad = 0;
    this.lines = 0;
    this.claude = new Map(); // file -> state
    this.codex = new Map();
    this.copilot = new Map();
    this.heads = new Map(); // file -> its first cwd, for files that are not on this disk
  }

  line(src, file, s) {
    this.lines++;
    // A Copilot line with a quota snapshot holds the whole request (about 100 KB): only the
    // snapshot and the line's own time are read from it.
    if (src.agent === 'copilot' && s.length > 32768 && !s.startsWith('{"type":"assistant.message"') && !s.startsWith('{"type":"session.shutdown"') && !s.startsWith('{"type":"session.usage_record"')) { this.copilotQuota(this.copilotFile(src, file), s); return; }
    let o;
    try { o = JSON.parse(s); } catch { this.bad++; return; }
    if (!o || typeof o !== 'object') { this.bad++; return; }
    if (src.agent === 'claude') this.claudeLine(src, file, o);
    else if (src.agent === 'copilot') this.copilotLine(src, file, o);
    else this.codexLine(src, file, o);
  }

  claudeFile(src, file) {
    let st = this.claude.get(file);
    if (!st) {
      const root = src.roots.find((r) => file.startsWith(r + path.sep)) || src.roots[0];
      const rel = path.relative(root, file).split(path.sep);
      // <projdir>/<session>.jsonl, or <projdir>/<session>/subagents/agent-*.jsonl
      const session = rel.length >= 3 ? rel[1] : path.basename(file, '.jsonl');
      st = { src, file, projdir: path.join(root, rel[0]), session, sub: rel.length >= 3, msgs: new Map(), costs: [], cwd: null, title: null, maxTs: -Infinity };
      this.claude.set(file, st);
    }
    return st;
  }

  claudeLine(src, file, o) {
    const st = this.claudeFile(src, file);
    if (o.type === 'ai-title') { if (typeof o.aiTitle === 'string' && o.aiTitle) st.title = o.aiTitle; return; }
    if (o.type === 'cost-state') {
      if (typeof o.totalCostUSD === 'number' && o.modelUsage && typeof o.modelUsage === 'object') st.costs.push(o);
      return;
    }
    if (o.type !== 'assistant') return;
    const m = o.message;
    const u = m && m.usage;
    if (!u || typeof u !== 'object') return;
    const model = typeof m.model === 'string' ? m.model : 'unknown';
    if (model === '<synthetic>') return;
    const ts = Date.parse(o.timestamp);
    if (!Number.isFinite(ts)) { this.bad++; return; }
    const id = m.id || o.requestId || o.uuid;
    if (!id) return;
    const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    const cw = num(u.cache_creation_input_tokens);
    const split = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
    const cw1h = split ? Math.min(cw, num(split.ephemeral_1h_input_tokens)) : 0;
    if (st.cwd === null && typeof o.cwd === 'string' && o.cwd) st.cwd = o.cwd;
    if (ts > st.maxTs) st.maxTs = ts;
    st.msgs.set(id, {
      id, ts, model, sub: st.sub || o.isSidechain === true,
      in: num(u.input_tokens), out: num(u.output_tokens), cr: num(u.cache_read_input_tokens), cw, cw5: cw - cw1h, cw1h,
    });
  }

  codexFile(src, file) {
    let st = this.codex.get(file);
    if (!st) { st = { src, file, meta: null, model: null, prevTotal: undefined, events: [], limits: [] }; this.codex.set(file, st); }
    return st;
  }

  codexLine(src, file, o) {
    const st = this.codexFile(src, file);
    const p = o.payload;
    if (!p || typeof p !== 'object') return;
    if (o.type === 'session_meta') { if (!st.meta) st.meta = p; return; }
    if (o.type === 'turn_context') { if (typeof p.model === 'string' && p.model) st.model = p.model; return; }
    if (o.type !== 'event_msg' || p.type !== 'token_count') return;
    const ts = Date.parse(o.timestamp);
    if (!Number.isFinite(ts)) { this.bad++; return; }
    if (p.rate_limits && typeof p.rate_limits === 'object') {
      st.limits.push({ ts, fp: JSON.stringify(p), rl: p.rate_limits });
    }
    const info = p.info;
    const last = info && info.last_token_usage;
    if (!last || typeof last !== 'object') return;
    const total = info.total_token_usage ? info.total_token_usage.total_tokens : undefined;
    if (total !== undefined && total === st.prevTotal) return; // repeats the previous event
    if (total !== undefined) st.prevTotal = total;
    st.events.push({ ts, fp: JSON.stringify([info.total_token_usage ?? null, last]), model: st.model, u: last });
  }

  copilotFile(src, file) {
    let st = this.copilot.get(file);
    if (!st) { st = { src, file, cwd: null, first: null, recs: [], replies: new Map(), hasUsage: false, model: null, quota: [] }; this.copilot.set(file, st); }
    return st;
  }

  // <session-state>/<session>/events.jsonl, in order: a session.start or session.resume gives the
  // folder the calls after it ran in; a usage record is one model call.
  copilotLine(src, file, o) {
    const st = this.copilotFile(src, file);
    const d = o.data;
    if (!d || typeof d !== 'object') return;
    const q = d.quotaSnapshots && d.quotaSnapshots.premium_interactions;
    if (q) this.copilotPoint(st, Date.parse(o.timestamp), q);
    if (o.type === 'session.start' || o.type === 'session.resume') {
      this.finishCopilotReplies(st);
      const cwd = d.context && d.context.cwd;
      if (typeof cwd === 'string' && cwd) { st.cwd = cwd; if (st.first === null) st.first = cwd; }
      return;
    }
    if (o.type === 'session.model_change') { st.model = d.newModel; return; }
    if (o.type === 'session.shutdown') { this.finishCopilotReplies(st, d.modelMetrics, Date.parse(o.timestamp)); return; }
    if (o.type === 'assistant.message') {
      const id = d.messageId || o.id, ts = Date.parse(o.timestamp);
      if (id && !st.hasUsage && Number.isFinite(ts) && Number.isFinite(d.outputTokens) && d.outputTokens > 0) {
        st.replies.set(id, { id: 'reply:' + id, ts, cwd: st.cwd, model: st.model || 'unknown',
          out: d.outputTokens, in: 0, cr: 0, cw: 0, pr: 0 });
      }
      return;
    }
    const u = d.usage;
    if (o.type !== 'session.usage_record' || !u || typeof u !== 'object') return;
    const ts = Date.parse(o.timestamp);
    if (!Number.isFinite(ts)) { this.bad++; return; }
    const num = (x) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
    const id = (u.accounting && u.accounting.usageId) || o.id;
    if (!id) return;
    st.hasUsage = true;
    st.replies.clear();
    // inputTokens counts the cache's reads and writes; outputTokens the reasoning.
    const cr = num(u.cacheReadTokens), cw = num(u.cacheWriteTokens);
    const byok = u.isByok === true, aiu = !byok && u.copilotUsage?.totalNanoAiu;
    st.recs.push({
      id, ts, cwd: st.cwd, model: typeof u.model === 'string' && u.model ? u.model : 'unknown', sub: false, byok,
      in: Math.max(0, num(u.inputTokens) - cr - cw), out: num(u.outputTokens), cr, cw, pr: byok ? 0 : num(u.cost),
      ...(Number.isFinite(aiu) && { aiu: aiu / 1e9 }),
    });
  }

  // Older CLIs report output on each reply. A one-call shutdown summary also identifies
  // its input and cache usage unambiguously; a multi-call total has no per-reply timestamps.
  finishCopilotReplies(st, metrics, closedAt) {
    if (st.replies.size === 1 && metrics && Object.keys(metrics).length === 1) {
      const [model, m] = Object.entries(metrics)[0];
      const reply = st.replies.values().next().value;
      const u = m?.usage;
      if (m?.requests?.count === 1 && u?.outputTokens === reply.out && (reply.model === 'unknown' || reply.model === model)) {
        // A reply already eligible for saved history must keep its row key on later scans.
        if (Number.isFinite(closedAt) && localParts(reply.ts).d > dayShift(localParts(closedAt).d, -SETTLED_DAYS)) reply.model = model;
        reply.cr = Math.max(0, u.cacheReadTokens || 0);
        reply.cw = Math.max(0, u.cacheWriteTokens || 0);
        reply.in = Math.max(0, (u.inputTokens || 0) - reply.cr - reply.cw);
        reply.pr = Math.max(0, m.requests.cost || 0);
      }
    }
    for (const reply of st.replies.values()) st.recs.push(reply);
    st.replies.clear();
    st.hasUsage = false;
  }

  copilotQuota(st, s) {
    const m = /"premium_interactions":(\{[^{}]*\})/.exec(s);
    const t = s.lastIndexOf('"timestamp":"');
    if (!m || t < 0) return;
    let q;
    try { q = JSON.parse(m[1]); } catch { this.bad++; return; }
    this.copilotPoint(st, Date.parse(s.slice(t + 13, s.indexOf('"', t + 13))), q);
  }

  copilotPoint(st, ts, q) {
    if (!Number.isFinite(ts) || !q || typeof q !== 'object') return;
    const point = premiumReading(ts, Date.parse(q.resetDate), q.remainingPercentage, q.entitlementRequests, q.isUnlimitedEntitlement, q.hasQuota);
    if (point) st.quota.push(point);
  }
}

// ---------------------------------------------------------------- projects

function herdrWorktrees(home) {
  const s = readJson(path.join(home, '.config', 'herdr-app', 'settings.json'));
  const d = s && s.worktrees && typeof s.worktrees.directory === 'string' && s.worktrees.directory;
  return d ? expandHome(d, home) : path.join(home, '.herdr', 'worktrees');
}

const sepOf = (p) => (WIN_PATH.test(p) && p.includes('\\') ? '\\' : '/');
// The parts of p under the folder dir: [] for dir itself, null when p is not inside it.
function partsUnder(p, dir) {
  if (WIN_PATH.test(p) && WIN_PATH.test(dir)) {
    const rel = path.win32.relative(dir, p);
    if (rel === '') return [];
    return rel === '..' || rel.startsWith('..\\') || path.win32.isAbsolute(rel) ? null : rel.split('\\');
  }
  if (p === dir) return [];
  return p.startsWith(dir + '/') ? p.slice(dir.length + 1).split('/') : null;
}

function claudeWorktree(p) {
  const m = p.match(WIN_PATH.test(p) ? /^(.+?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+([\\/].*)?$/ : /^(.+?)\/\.claude\/worktrees\/[^/]+(\/.*)?$/);
  return m && !/^[a-z]:$/i.test(m[1]) ? m[1] + (m[2] || '') : p; // not C:\.claude\worktrees\x, as not /.claude/worktrees/x
}

function decodeProjdir(dir) {
  // Lossy: Claude Code writes every '/', '.' and '_' as '-'. Used only when no transcript says its cwd.
  return path.basename(dir).replace(/-/g, '/') || '/';
}

// Maps raw project paths to the paths rows show.
function projectMapper(raws, wt) {
  const byBase = new Map();
  for (const r of raws) {
    if (r.where !== 'host') continue;
    const p = claudeWorktree(r.path);
    if (partsUnder(p, wt)) continue;
    const win = WIN_PATH.test(p);
    const b = win ? baseName(p).toLowerCase() : baseName(p);
    if (!byBase.has(b)) byBase.set(b, new Map());
    const k = win ? p.replace(/\\/g, '/').toLowerCase() : p; // one folder, however it is written
    if (!byBase.get(b).has(k)) byBase.get(b).set(k, p);
  }
  const unique = (b) => { const s = byBase.get(b); return s && s.size === 1 ? [...s.values()][0] : null; };
  return (p) => {
    p = claudeWorktree(p);
    const rest = partsUnder(p, wt);
    if (rest && rest.length >= 2 && rest[0]) {
      const repo = unique(WIN_PATH.test(p) ? rest[0].toLowerCase() : rest[0]) || wt + sepOf(wt) + rest[0];
      const tail = rest.slice(2).join(sepOf(repo));
      p = repo + (tail ? sepOf(repo) + tail : '');
    }
    return p;
  };
}

// ---------------------------------------------------------------- aggregation

const SEP = '\u0001';
const rowKey = (r, withHour) => [r.d, withHour ? r.h : null, r.agent, r.where, r.box, r.project, r.model, r.sub].join(SEP) + (r.byok ? SEP + 'byok' : '');
const sessKey = (r) => [r.d, r.agent, r.where, r.box, r.project].join(SEP);
const weight = (m) => m.in + 5 * m.out + 0.1 * m.cr + 1.25 * m.cw5 + 2 * m.cw1h;
const round6 = (x) => Math.round(x * 1e6) / 1e6;
// Adds a Copilot row's pr and aiu (AI Credits) to another's.
const charge = (o, r) => { for (const f of ['pr', 'aiu']) if (r[f] != null) o[f] = round6((o[f] ?? 0) + r[f]); };

// A Codex window's readings [ms, pct] (copies and other limits already left out) as its trail.
// Inside a window it only rises, at most one point an hour (a rise inside the hour of the last
// point moves that point). A reading under the last by fewer than CHECK_POINTS is noise; one by
// CHECK_POINTS or more is held, and believed as a reset of the limit once a reading at least
// CONFIRM_MS later is as low, with none in between that denies it: OpenAI's servers have
// disagreed for an hour about the window (0% from one, 9% from another, turn by turn), and in 60
// weeks of readings no reset was found that way. A reset is a restart [the time of the first low
// reading, the reading before it], and two points that a later rise never moves (the first low
// reading and the one that confirmed it), so the trail read again says the same.
// Keep recent readings, including flat ones, for the chart's burst projection. One per minute
// bounds the snapshot even when many sessions report the same account limit.
function codexTrail(points, now = Infinity) {
  const trail = [], restarts = [], samples = [];
  const sample = (ts, pct) => {
    if (ts < now - CODEX_SAMPLE_MS || ts > now) return;
    const last = samples[samples.length - 1];
    if (last && Math.floor(last[0] / 60000) === Math.floor(ts / 60000)) samples.pop();
    samples.push([ts, pct]);
  };
  let fixed = -1, pend = null;
  for (const [ts, pct] of [...points].sort((a, b) => a[0] - b[0])) {
    const last = trail[trail.length - 1];
    if (last && pct <= last[1] - CHECK_POINTS) {
      if (!pend) pend = [ts, pct];
      else if (ts - pend[0] >= CONFIRM_MS) {
        restarts.push([pend[0], last[1]]);
        trail.push([pend[0], pend[1]], [ts, Math.max(pct, pend[1])]);
        samples.length = 0;
        sample(pend[0], pend[1]);
        sample(ts, Math.max(pct, pend[1]));
        fixed = trail.length - 1;
        pend = null;
      }
      continue;
    }
    pend = null;
    if (!last || pct >= last[1]) sample(ts, pct);
    if (last && pct <= last[1]) continue;
    if (last && trail.length - 1 !== fixed && Math.floor(ts / 3600000) === Math.floor(last[0] / 3600000)) { last[0] = ts; last[1] = pct; continue; }
    trail.push([ts, pct]);
  }
  return { trail, restarts, samples, pct: trail.length ? trail[trail.length - 1][1] : null };
}

// Copilot's month: it starts a calendar month before its reset, at the same time of day (UTC, as
// GitHub gives the reset).
function monthBefore(resets) {
  const t = new Date(resets);
  t.setUTCMonth(t.getUTCMonth() - 1);
  return t.getTime();
}

// A Codex reading of a model's own limit (Spark's: a limit_name, a limit_id other than codex),
// not the account's.
const codexOwnLimit = (rl) => (typeof rl.limit_name === 'string' && rl.limit_name !== '') || (typeof rl.limit_id === 'string' && rl.limit_id !== 'codex');

// The earlier weeks of a limit, newest first, from { resets: trail }: the highest reading each reached.
function earlierWeeks(weeks, current) {
  return Object.keys(weeks).sort((a, b) => Number(a) - Number(b)).filter((k) => k !== current && Array.isArray(weeks[k])).reverse().map((k) => ({
    resets: Number(k), peak: weeks[k].reduce((m, x) => (Array.isArray(x) && typeof x[1] === 'number' && x[1] > m ? x[1] : m), 0),
  }));
}

// A later reset can appear briefly while the earlier-reset window is still in use.
// Keep it in the cache in case it resumes. Leave it out of history when its entire
// trail falls between readings of the earlier-reset window.
function earlierCodexWeeks(weeks, current) {
  const spans = Object.keys(weeks).flatMap((key) => {
    const trail = pairs(weeks[key]);
    return trail.length ? [{ key, resets: Number(key), first: trail[0][0], last: trail.at(-1)[0] }] : [];
  });
  const prior = Object.fromEntries(spans
    .filter((w) => !spans.some((other) => other.resets < w.resets && other.first < w.first && other.last > w.last))
    .map(({ key }) => [key, weeks[key]]));
  return earlierWeeks(prior, current);
}

// evals: (the folders host sessions started in) → readEvals()'s answer, or null for none.
// ---------------------------------------------------------------- Copilot's quota cache
//
// Copilot keeps the account's last answer about its plan in copilot-user-cache.json: two `//`
// lines, then { copilotUserCache: { <key>: { retrievedAt, response } } } (a login can have several
// entries), a response with quota_snapshots.premium_interactions (percent_remaining, entitlement,
// unlimited, timestamp_utc) and quota_reset_date_utc. It counts every Copilot client's use up to
// its time. Copilot CLI (from 1.0.81) and VS Code's Copilot write it when one starts and asks
// GitHub again, and on the CLI's /usage: never for a message. The CLI stopped writing the snapshot
// into its session files after 1.0.108 (issue #42): this is the month's reading now, those a
// fallback. No network: only what Copilot wrote.

function copilotCacheFile(home, env) {
  if (env && process.env.COPILOT_CACHE_HOME) return path.join(path.resolve(process.env.COPILOT_CACHE_HOME), 'copilot-user-cache.json');
  const dir = process.platform === 'win32' ? path.join(env && process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA : path.join(home, 'AppData', 'Local'), 'copilot')
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'copilot')
    : path.join(env && process.env.XDG_CACHE_HOME ? process.env.XDG_CACHE_HOME : path.join(home, '.cache'), 'copilot');
  return path.join(dir, 'copilot-user-cache.json');
}

// A zero allowance has no percentage used. Keep its timestamp so it supersedes older readings.
function premiumReading(ts, resets, left, entitlement, unlimited, hasQuota) {
  unlimited = unlimited === true;
  const noQuota = !unlimited && (entitlement === 0 || (hasQuota === false && entitlement == null));
  if (!Number.isFinite(ts) || (!unlimited && !noQuota && (!Number.isFinite(left) || !Number.isFinite(resets)))) return null;
  return { ts, resets: Number.isFinite(resets) ? resets : null, unlimited,
    pct: unlimited || noQuota ? null : Math.round(Math.min(100, Math.max(0, 100 - left)) * 10) / 10,
    entitlement: noQuota ? 0 : typeof entitlement === 'number' && entitlement > 0 ? entitlement : null };
}

// Each login's reading, as copilotPoint() keeps a session file's: { ts, unlimited, resets, pct, entitlement }.
function readCopilotCache(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  let doc;
  try { doc = JSON.parse(text.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')); } catch { return []; }
  const out = [];
  for (const e of Object.values(doc?.copilotUserCache ?? {})) {
    const r = e?.response, snapshots = r?.quota_snapshots;
    if (!snapshots) continue;
    const q = snapshots.premium_interactions;
    const retrieved = Date.parse(e.retrievedAt);
    const resets = Date.parse(r.quota_reset_date_utc);
    let point = q && premiumReading(Date.parse(q.timestamp_utc) || retrieved, resets, q.percent_remaining, q.entitlement, q.unlimited, q.has_quota);
    if (r.access_type_sku === 'free_limited_copilot' && Number.isFinite(resets)) {
      const free = {};
      for (const kind of ['chat', 'completions']) {
        const balance = snapshots[kind];
        // quota_remaining is the exact balance (197.1); remaining is that rounded down.
        const left = Number.isFinite(balance?.quota_remaining) ? balance.quota_remaining : balance?.remaining;
        if (!balance || balance.unlimited || !(balance.entitlement > 0) || !Number.isFinite(left)) continue;
        const at = Date.parse(balance.timestamp_utc) || retrieved;
        if (!Number.isFinite(at)) continue;
        const remaining = Math.min(balance.entitlement, Math.max(0, left));
        free[kind] = { at, resets, start: monthBefore(resets), remaining, entitlement: balance.entitlement,
          pct: 100 * (1 - remaining / balance.entitlement) };
      }
      if (Object.keys(free).length) {
        if (!point) point = { ts: (free.chat ?? free.completions).at, resets, unlimited: false, pct: null, entitlement: null };
        point.free = free;
      }
    }
    const tb = r.token_based_billing ?? q?.token_based_billing;
    if (point) { if (tb != null) point.tb = tb === true; out.push(point); }
  }
  return out;
}

// The widget applies the same trail rules as the dialog, reading copilot.json without writing it.
const latest = (l) => l.reduce((a, b) => (!a || b.ts > a.ts ? b : a), null);
function copilotReading(points, now, stateDir = null) {
  const q = latest(points);
  if (!q) return null;
  if (q.pct !== null && q.resets <= now) return { at: q.ts, resets: q.resets, pct: null, ...(q.free && { free: q.free }) };
  let pct = q.pct;
  if (pct !== null && q.resets !== null) {
    const kept = stateDir ? readJson(path.join(stateDir, 'copilot.json')) : null;
    const same = points.filter((p) => p.resets === q.resets && p.pct !== null).map((p) => [p.ts, p.pct]);
    const win = codexTrail([...pairs(kept?.months?.[String(q.resets)]), ...same], now);
    if (win.pct != null) pct = win.pct;
  }
  return { at: q.ts, unlimited: q.unlimited, resets: q.resets, start: q.resets === null ? null : monthBefore(q.resets), pct, entitlement: q.entitlement, ...(q.free && { free: q.free }) };
}

function finish(col, sources, home, now, evals = null, cpCache = []) {
  const today = localParts(now).d;
  const hourlyFrom = dayShift(today, -(HOURLY_DAYS - 1));
  const wt = herdrWorktrees(home);

  // --- Claude: one copy of each message. A resumed session copies its parent's messages into a
  // new file and goes on from there, so the copy kept is the one in the file that ends first.
  const cfiles = [...col.claude.values()].sort((a, b) => a.maxTs - b.maxTs || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const owner = new Map(); // message id -> file state
  for (const st of cfiles) for (const id of st.msgs.keys()) if (!owner.has(id)) owner.set(id, st);

  // sessions: their files, cost-state and starting folder
  const sessions = new Map(); // src.id:session -> {src, main, files, cs, msgs}
  const byPath = [...col.claude.values()].sort((a, b) => (a.file < b.file ? -1 : 1));
  const sess = (st) => {
    const k = st.src.id + ':' + st.session;
    let s = sessions.get(k);
    if (!s) { s = { key: k, src: st.src, projdir: st.projdir, session: st.session, main: null, subs: [], cs: null, msgs: [], raw: null, project: null }; sessions.set(k, s); }
    return s;
  };
  for (const st of byPath) {
    const s = sess(st);
    if (st.sub) s.subs.push(st); else s.main = st;
    for (const c of st.costs) if (!s.cs || c.totalCostUSD > s.cs.totalCostUSD) s.cs = c;
    for (const m of st.msgs.values()) if (owner.get(m.id) === st) s.msgs.push(m);
  }
  // sessions whose main file has no usage line still need their files known
  for (const src of sources) {
    if (src.agent !== 'claude') continue;
    for (const f of src.files) if (!col.claude.has(f)) col.claudeFile(src, f);
  }
  for (const st of col.claude.values()) { const s = sess(st); if (!st.sub && !s.main) s.main = st; else if (st.sub && !s.subs.includes(st)) s.subs.push(st); }

  // A resumed session's cost-state goes on counting from its parent's (the same startTime): what a
  // session spent itself is its total less the one before it in that chain.
  {
    const chains = new Map();
    for (const s of sessions.values()) {
      if (!s.cs) continue;
      s.own = s.cs.modelUsage;
      const t = s.cs.startTime;
      if (typeof t !== 'number') continue;
      const k = [s.src.id, s.projdir, t].join(SEP);
      if (!chains.has(k)) chains.set(k, []);
      chains.get(k).push(s);
    }
    const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    for (const chain of chains.values()) {
      if (chain.length < 2) continue;
      chain.sort((a, b) => a.cs.totalCostUSD - b.cs.totalCostUSD || (a.key < b.key ? -1 : 1));
      for (let i = chain.length - 1; i > 0; i--) {
        const cur = chain[i].cs.modelUsage;
        const prev = chain[i - 1].cs.modelUsage;
        const own = {};
        for (const [model, mu] of Object.entries(cur)) {
          const pu = prev[model] || {};
          const d = {};
          for (const f of ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'costUSD']) d[f] = Math.max(0, num(mu[f]) - num(pu[f]));
          if (d.costUSD > 0 || d.outputTokens > 0) own[model] = d;
        }
        chain[i].own = own;
      }
    }
  }

  const raws = [];
  for (const s of sessions.values()) {
    const head = (st) => (col.heads.has(st.file) ? col.heads.get(st.file) : firstCwd(st.file));
    let cwd = s.main ? head(s.main) : null;
    if (!cwd) for (const st of s.subs) { cwd = head(st); if (cwd) break; }
    if (!cwd) cwd = (s.main && s.main.cwd) || (s.subs.find((x) => x.cwd) || {}).cwd || decodeProjdir(s.projdir);
    s.raw = cwd;
    s.title = (s.main && s.main.title) || (s.subs.find((x) => x.title) || {}).title || null;
    if (s.src.where === 'host') raws.push({ path: cwd, where: s.src.where });
  }

  // --- Codex: one copy of each event, the earliest (a forked thread replays its parent's)
  const xfiles = [...col.codex.values()].sort((a, b) => (a.file < b.file ? -1 : 1));
  const best = new Map();
  for (const st of xfiles) for (const ev of st.events) {
    const b = best.get(ev.fp);
    if (!b || ev.ts < b.ev.ts) best.set(ev.fp, { ev, st });
  }
  for (const st of xfiles) {
    const cwd = st.meta && typeof st.meta.cwd === 'string' && st.meta.cwd ? st.meta.cwd : null;
    st.raw = cwd || '/';
    if (cwd && st.src.where === 'host') raws.push({ path: cwd, where: st.src.where });
  }

  // --- Copilot: one copy of each call (by its usage id), in the folder its session was in then.
  const pfiles = [...col.copilot.values()].sort((a, b) => (a.file < b.file ? -1 : 1));
  for (const st of pfiles) col.finishCopilotReplies(st);
  for (const st of pfiles) for (const r of st.recs) {
    r.cwd = r.cwd || st.first || '/';
    if (st.src.where === 'host') raws.push({ path: r.cwd, where: st.src.where });
  }

  // --- Which models were priced, and which ran only where nothing knew a price (otherModels).
  const seen = { claude: { flagged: new Set(), priced: new Set() }, codex: { flagged: new Set(), priced: new Set() } };
  for (const st of col.claude.values()) for (const c of st.costs) for (const model of Object.keys(c.modelUsage)) {
    if (model !== '<synthetic>') seen.claude[c.hasUnknownModelCost === true ? 'flagged' : 'priced'].add(model);
  }
  for (const st of xfiles) {
    const kind = isOpenAI(st.meta && st.meta.model_provider) ? 'priced' : 'flagged';
    for (const ev of st.events) { const model = ev.model || (st.meta && st.meta.model); if (model) seen.codex[kind].add(model); }
  }

  const mapProject = projectMapper(raws, wt);
  // Plugin evals are run from their project: look where host sessions started, and in the
  // repository of a worktree.
  let ev = null;
  if (evals) {
    const starts = [...new Set(raws.map((r) => r.path))];
    try { ev = evals([...new Set([...starts, ...starts.map(mapProject)])]); } catch (e) {
      process.stderr.write(`collect: plugin evals left out: ${e.message}\n`);
    }
  }

  // --- Claude cost
  const rate = new Map(); // model -> [usd, weight]
  for (const s of sessions.values()) {
    s.project = s.src.project || mapProject(s.raw);
    s.groups = new Map();
    for (const m of s.msgs) {
      let g = s.groups.get(m.model);
      if (!g) { g = { w: 0, n: 0 }; s.groups.set(m.model, g); }
      g.w += weight(m);
      g.n++;
    }
    if (!s.own) continue;
    for (const [model, mu] of Object.entries(s.own)) {
      const g = s.groups.get(model);
      if (!g || !(g.w > 0) || typeof mu.costUSD !== 'number') continue;
      const r = rate.get(model) || [0, 0];
      r[0] += mu.costUSD;
      r[1] += g.w;
      rate.set(model, r);
    }
  }

  const rows = new Map();
  const sessRows = new Map();
  const punchFrom = dayShift(today, -PUNCH_DAYS);
  const punch = new Map(); // dow*24+h -> {n, cost}
  const recent = new Map(); // agent, where, box, project, model -> what the last 60 and 15 minutes cost
  let firstDay = null;
  // The folders the mapper moved (a worktree), and the day rows and session rows read there, by the
  // keys they would have under the folder itself: remapHistory.
  const readAt = new Map(); // base -> the folder it was read at
  const unmapped = { rows: new Set(), sessions: new Set() };
  const from = (base, raw) => { if (base.where === 'host' && raw !== base.project) readAt.set(base, raw); return base; };
  const add = (base, m, cost, sessionId) => {
    const { d, h, dow } = localParts(m.ts);
    if (m.ts > now - RECENT_MS && m.ts <= now + RECENT_SHORT_MS) {
      const k = JSON.stringify([base.agent, base.where, base.box, base.project, m.model, !!base.byok]);
      let x = recent.get(k);
      if (!x) { x = { agent: base.agent, where: base.where, box: base.box, project: base.project, model: m.model, cost15: 0, cost60: 0, n15: 0, n60: 0, tok60: 0, last: 0, ...(base.agent === 'codex' ? { est: true } : {}), ...(m.pr != null ? { pr15: 0, pr60: 0 } : {}), ...(base.byok ? { byok: true } : {}) }; recent.set(k, x); }
      const n = m.count ?? 1;
      // Codex's rows are priced when the document is printed; its recent cost is priced here.
      const rc = cost ?? (base.agent === 'codex' ? codexCost(m.model, m) : null);
      x.n60 += n; x.tok60 += tokSum(m); if (rc !== null) x.cost60 += rc;
      if (m.pr != null) x.pr60 += m.pr;
      if (m.aiu != null) x.aiu60 = round6((x.aiu60 ?? 0) + m.aiu);
      if (m.ts > now - RECENT_SHORT_MS) { x.n15 += n; if (rc !== null) x.cost15 += rc; if (m.pr != null) x.pr15 += m.pr; }
      if (n > 0 && m.ts > x.last) x.last = m.ts;
    }
    if (firstDay === null || d < firstDay) firstDay = d; // the days before it have no record at all
    if (d >= punchFrom && d <= today) {
      const k = dow * 24 + h;
      let p = punch.get(k);
      if (!p) { p = { dow, h, cost: 0, n: 0 }; punch.set(k, p); }
      p.n += m.count ?? 1;
      if (cost !== null) p.cost += cost;
    }
    const r = { d, h: d >= hourlyFrom ? h : null, ...base, model: m.model, sub: !!m.sub };
    if (readAt.has(base)) {
      const there = { ...r, project: readAt.get(base) };
      unmapped.rows.add(rowKey(there, false));
      if (sessionId !== null) unmapped.sessions.add(sessKey(there));
    }
    const k = rowKey(r, true);
    let row = rows.get(k);
    if (!row) { row = { ...r, n: 0, in: 0, out: 0, cr: 0, cw: 0, cost: null }; rows.set(k, row); }
    row.n += m.count ?? 1;
    row.in += m.in; row.out += m.out; row.cr += m.cr; row.cw += m.cw;
    if (cost !== null) row.cost = (row.cost ?? 0) + cost;
    charge(row, m);
    if (sessionId !== null) {
      const sk = sessKey(r);
      let sr = sessRows.get(sk);
      if (!sr) { sr = { d, agent: r.agent, where: r.where, box: r.box, project: r.project, ids: new Set() }; sessRows.set(sk, sr); }
      sr.ids.add(sessionId);
    }
  };

  const tops = [];
  const sortedSessions = [...sessions.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const s of sortedSessions) {
    const base = from({ agent: 'claude', where: s.src.where, box: s.src.box, project: s.project }, s.raw);
    const cs = s.own || null;
    const t = { cost: 0, tok: 0, subTok: 0, models: new Map(), use: new Map() };
    const spent = (m, cost) => {
      const model = m.model;
      const tok = tokSum(m);
      t.tok += tok;
      if (m.sub) t.subTok += tok;
      used(t.use, m, cost);
      if (cost === null) return;
      t.cost += cost;
      t.models.set(model, (t.models.get(model) || 0) + cost);
    };
    for (const m of s.msgs) {
      const g = s.groups.get(m.model);
      const mu = cs && cs[m.model];
      let cost = null;
      if (mu && typeof mu.costUSD === 'number' && g) cost = g.w > 0 ? (mu.costUSD * weight(m)) / g.w : mu.costUSD / g.n;
      else { const r = rate.get(m.model); if (r && r[1] > 0) cost = (weight(m) * r[0]) / r[1]; }
      add(base, m, cost, s.key);
      spent(m, cost);
    }
    // Cost Claude Code counted for a model with no message in the transcripts (title and summary
    // calls): a row with n 0, so the total matches its own figure.
    if (cs) {
      const lastTs = s.msgs.length ? s.msgs.reduce((a, m) => (m.ts > a ? m.ts : a), -Infinity) : Number(s.cs.startTime);
      if (Number.isFinite(lastTs)) for (const [model, mu] of Object.entries(cs)) {
        if (s.groups.has(model) || typeof mu.costUSD !== 'number' || model === '<synthetic>') continue;
        const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
        const m = {
          ts: lastTs, model, sub: false, count: 0,
          in: num(mu.inputTokens), out: num(mu.outputTokens), cr: num(mu.cacheReadInputTokens), cw: num(mu.cacheCreationInputTokens),
        };
        add(base, m, mu.costUSD, null);
        spent(m, mu.costUSD);
      }
    }
    if (s.msgs.length) {
      let first = Infinity;
      let last = -Infinity;
      for (const m of s.msgs) { if (m.ts < first) first = m.ts; if (m.ts > last) last = m.ts; }
      let model = null;
      let most = -1;
      for (const [k, v] of [...t.models].sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (v > most) { most = v; model = k; }
      if (model === null) model = s.msgs[0].model;
      tops.push({
        agent: 'claude', sessionId: s.session, project: s.project, where: s.src.where, box: s.src.box, title: s.title,
        first, last, n: s.msgs.length, tok: t.tok, cost: round6(t.cost), model, sub: t.tok > 0 ? Math.round((t.subTok / t.tok) * 1e4) / 1e4 : 0,
        models: useOut(t.use),
      });
    }
  }

  // A Codex session is its thread and the sub-agent threads forked from it (one session_id).
  const xtops = new Map();
  for (const st of xfiles) {
    const meta = st.meta || {};
    const src = meta.source;
    const sub = !!(src && typeof src === 'object' && src.subagent) || meta.thread_source === 'subagent';
    const base = from({ agent: 'codex', where: st.src.where, box: st.src.box, project: st.src.project || mapProject(st.raw) }, st.raw);
    const sid = `${st.src.id}:${meta.session_id || meta.id || path.basename(st.file, '.jsonl')}`;
    for (const ev of st.events) {
      const b = best.get(ev.fp);
      if (!b || b.ev !== ev) continue;
      const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
      const u = ev.u;
      const input = num(u.input_tokens);
      const cached = Math.min(input, num(u.cached_input_tokens));
      const m = {
        ts: ev.ts, model: ev.model || meta.model || 'unknown', sub,
        in: input - cached, out: num(u.output_tokens), cr: cached, cw: num(u.cache_write_input_tokens),
      };
      add(base, m, null, sid);
      let x = xtops.get(sid);
      if (!x) {
        x = { agent: 'codex', sessionId: meta.session_id || meta.id || path.basename(st.file, '.jsonl'), project: base.project, where: base.where, box: base.box, title: null,
          first: Infinity, last: -Infinity, n: 0, tok: 0, subTok: 0, cost: null, models: new Map(), use: new Map() };
        xtops.set(sid, x);
      }
      if (!sub) { x.project = base.project; x.where = base.where; x.box = base.box; }
      const tok = tokSum(m);
      const c = codexCost(m.model, m);
      x.n++; x.tok += tok; if (sub) x.subTok += tok;
      if (c !== null) x.cost = (x.cost ?? 0) + c;
      x.models.set(m.model, (x.models.get(m.model) || 0) + tok);
      used(x.use, m, c);
      if (m.ts < x.first) x.first = m.ts;
      if (m.ts > x.last) x.last = m.ts;
    }
  }
  for (const x of [...xtops.keys()].sort().map((k) => xtops.get(k))) {
    let model = null;
    let most = -1;
    for (const [k, v] of [...x.models].sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (v > most) { most = v; model = k; }
    const { models, subTok, use, ...rest } = x;
    tops.push({ ...rest, model, cost: x.cost === null ? null : round6(x.cost), est: true, sub: x.tok > 0 ? Math.round((subTok / x.tok) * 1e4) / 1e4 : 0, models: useOut(use) });
  }

  // A Copilot session is its folder under session-state. A call on the person's own key (BYOK)
  // is a row of its own, marked byok.
  const pseen = new Set();
  for (const st of pfiles) {
    const session = path.basename(path.dirname(st.file));
    const bases = new Map();
    let x = null;
    for (const r of st.recs) {
      if (pseen.has(r.id)) continue;
      pseen.add(r.id);
      const bk = r.cwd + SEP + r.byok;
      if (!bases.has(bk)) bases.set(bk, from({ agent: 'copilot', where: st.src.where, box: st.src.box, project: st.src.project || mapProject(r.cwd), ...(r.byok ? { byok: true } : {}) }, r.cwd));
      const base = bases.get(bk);
      add(base, r, null, `${st.src.id}:${session}`);
      if (!x) x = { agent: 'copilot', sessionId: session, project: base.project, where: base.where, box: base.box, title: null, first: Infinity, last: -Infinity, n: 0, tok: 0, cost: null, pr: 0, byokTok: 0, models: new Map(), use: new Map() };
      const tok = tokSum(r);
      x.n++; x.tok += tok; charge(x, r);
      if (r.byok) x.byokTok += tok;
      x.models.set(r.model, (x.models.get(r.model) || 0) + tok);
      used(x.use, r, null);
      if (r.ts < x.first) x.first = r.ts;
      if (r.ts > x.last) { x.last = r.ts; x.project = base.project; }
    }
    if (!x) continue;
    let model = null, most = -1;
    for (const [k, v] of [...x.models].sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (v > most) { most = v; model = k; }
    // byokTok: its tokens on the person's own key, an other model's (prepare() weighs them).
    const { models, use, byokTok, ...rest } = x;
    tops.push({ ...rest, model, sub: 0, models: useOut(use), ...(byokTok ? { byokTok } : {}) });
  }

  // --- Plugin evals: a run is a session of its project, at its end, marked where 'eval'. With its
  // trace's tokens, a row a model and its turns on the costliest; without, its cost alone, on the
  // suite's model. The judge's cost is a row of its own. Not among the biggest sessions.
  for (const e of ev ? ev.found : []) {
    const base = { agent: 'claude', where: 'eval', box: null, project: mapProject(e.dir) };
    for (const x of e.runs) {
      const sid = 'eval:' + JSON.stringify(x.id);
      const none = { ts: x.ts, sub: false, in: 0, out: 0, cr: 0, cw: 0 };
      const use = x.use && typeof x.use === 'object' ? Object.entries(x.use).filter(([, u]) => Array.isArray(u)).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) : [];
      let model = e.model || 'unknown';
      if (use.length) {
        model = use.reduce((a, b) => (b[1][4] > a[1][4] ? b : a))[0]; // ties: the first by name
        for (const [m, u] of use) {
          add(base, { ts: x.ts, model: m, sub: false, count: m === model ? x.n : 0, in: u[0], out: u[1], cr: u[2], cw: u[3] }, u[4], m === model ? sid : null);
        }
      } else add(base, { ...none, model, count: x.n }, x.cost - x.judge, sid);
      if (x.judge > 0) add(base, { ...none, model: e.judge || model, count: 0 }, x.judge, null);
    }
  }

  // --- Codex limits: the newest event carrying them, replays of other files' events left out, and
  // copies of another thread's history (CODEX_BURST_MS) and a model's own limits too.
  // Every reading of the weekly window, grouped by its reset (codexWindows), is that window's
  // trail (codexTrail): at most one point an hour, only a rise but at a reset of the limit.
  let codexLimits = null;
  const codexWindows = [];
  {
    const firstFile = new Map(); // fingerprint -> [minTs, file]
    for (const st of xfiles) for (const l of st.limits) {
      const f = firstFile.get(l.fp);
      if (!f || l.ts < f[0]) firstFile.set(l.fp, [l.ts, st.file]);
    }
    let newest = null;
    const weekly = [];
    for (const st of xfiles) st.limits.forEach((l, i, a) => {
      const near = (j) => j >= 0 && j < a.length && Math.abs(a[j].ts - l.ts) <= CODEX_BURST_MS;
      l.copy = near(i - 1) || near(i + 1);
    });
    for (const st of xfiles) for (const l of st.limits) {
      if (firstFile.get(l.fp)[1] !== st.file || l.copy || codexOwnLimit(l.rl)) continue;
      if (!newest || l.ts > newest.ts) newest = l;
      const w = [l.rl.primary, l.rl.secondary].find((x) => x && typeof x === 'object' && x.window_minutes === CODEX_WEEK_MIN && typeof x.used_percent === 'number' && typeof x.resets_at === 'number');
      if (w) weekly.push([l.ts, w.used_percent, w.resets_at * 1000]);
    }
    weekly.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [ts, pct, resets] of weekly) {
      let win = codexWindows.find((x) => Math.abs(x.resets - resets) <= CODEX_JITTER_MS);
      if (!win) { win = { resets, points: [] }; codexWindows.push(win); }
      win.points.push([ts, pct]);
    }
    for (const win of codexWindows) Object.assign(win, codexTrail(win.points, now));
    if (newest) {
      const w = (p) => (p && typeof p === 'object' ? {
        pct: typeof p.used_percent === 'number' ? p.used_percent : null,
        windowMinutes: typeof p.window_minutes === 'number' ? p.window_minutes : null,
        resets: typeof p.resets_at === 'number' ? p.resets_at * 1000 : null,
      } : null);
      codexLimits = { at: newest.ts, plan: newest.rl.plan_type ?? null, primary: w(newest.rl.primary), secondary: w(newest.rl.secondary) };
      const wk = [codexLimits.primary, codexLimits.secondary].find((x) => x && x.windowMinutes === CODEX_WEEK_MIN && x.resets !== null && x.pct !== null);
      const win = wk ? codexWindows.find((x) => Math.abs(x.resets - wk.resets) <= CODEX_JITTER_MS) : null;
      if (wk && win) {
        codexLimits.week = { pct: win.pct, resets: wk.resets, trail: win.trail, restarts: win.restarts, samples: win.samples };
        win.current = true;
      }
      codexLimits.weeks = [];
    }
  }

  // --- Copilot's limit: the premium_interactions readings of its user cache and session files, by
  // the month they reset at, each month's trail as Codex's week's (codexTrail). The newest says the
  // plan's entitlement.
  let copilotLimits = null;
  const copilotWindows = [];
  const noQuotaPoints = [];
  {
    const once = new Set();
    let newest = null;
    for (const q of [...cpCache, ...pfiles.flatMap((st) => st.quota)]) {
      if (q.entitlement === 0) noQuotaPoints.push(q);
      const k = q.ts + SEP + q.pct + SEP + q.resets;
      if (once.has(k)) continue;
      once.add(k);
      if (!newest || q.ts > newest.ts) newest = q;
      if (q.pct === null) continue;
      let win = copilotWindows.find((w) => w.resets === q.resets);
      if (!win) { win = { resets: q.resets, points: [] }; copilotWindows.push(win); }
      win.points.push([q.ts, q.pct]);
    }
    copilotWindows.sort((a, b) => a.resets - b.resets);
    for (const win of copilotWindows) Object.assign(win, codexTrail(win.points, now));
    if (newest) {
      const c = latest(cpCache);
      copilotLimits = { at: newest.ts, entitlement: newest.entitlement, unlimited: newest.unlimited, ...(c?.tb != null && { tb: c.tb }), ...(c?.free && { free: c.free }), month: null, months: [] };
      const win = newest.pct === null ? null : copilotWindows.find((w) => w.resets === newest.resets);
      if (win) {
        copilotLimits.month = { pct: win.pct, resets: win.resets, start: monthBefore(win.resets), trail: win.trail, restarts: win.restarts, samples: win.samples };
        win.current = true;
      }
    }
  }

  const outRows = [...rows.values()].map((r) => ({ ...r, cost: r.cost === null ? null : round6(r.cost) }));
  const outSess = [...sessRows.values()].map(({ ids, ...r }) => ({ ...r, n: ids.size }));
  const topFrom = now - TOP_DAYS * 86400000;
  const top = tops.filter((x) => x.last >= topFrom).sort((a, b) => b.tok - a.tok || (a.sessionId < b.sessionId ? -1 : 1)).slice(0, TOP_MOST);
  const punchOut = [...punch.values()].filter((p) => p.n > 0).sort((a, b) => a.dow - b.dow || a.h - b.h).map((p) => ({ ...p, cost: round6(p.cost) }));
  let punchDays = 0;
  if (firstDay !== null) for (let d = firstDay < punchFrom ? punchFrom : firstDay; d <= today; d = dayShift(d, 1)) punchDays++;
  // Only projects with a reply in the last hour, the costliest first; with each of their models,
  // also one with a cost and no reply (Claude Code's title calls).
  const live = new Set([...recent.values()].filter((x) => x.n60 > 0).map((x) => JSON.stringify([x.agent, x.where, x.box, x.project])));
  const recentOut = [...recent.values()].filter((x) => live.has(JSON.stringify([x.agent, x.where, x.box, x.project])))
    .map((x) => ({ ...x, cost15: round6(x.cost15), cost60: round6(x.cost60) }))
    .sort((a, b) => b.tok60 - a.tok60 || b.n60 - a.n60 || (a.project < b.project ? -1 : a.project > b.project ? 1 : a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  return { rows: outRows, sessions: outSess, codexLimits, codexWindows, copilotLimits, copilotWindows, noQuotaPoints, today, hourlyFrom, top, punch: punchOut, punchDays, recent: recentOut, mapProject, unmapped, evals: ev ? ev.took : null, seen };
}

// A session's models: what one reply (or a model's cost-only entry) adds to its model's
// [tokens, cost or null, input, output, cache write, cache read].
function used(use, m, cost) {
  const u = use.get(m.model) || [0, null, 0, 0, 0, 0];
  u[0] += tokSum(m);
  if (cost !== null) u[1] = (u[1] ?? 0) + cost;
  u[2] += m.in || 0; u[3] += m.out || 0; u[4] += m.cw || 0; u[5] += m.cr || 0;
  use.set(m.model, u);
}

// A session's models, by name: { model: [tokens, cost or null, input, output, cache write, cache
// read] }. The dialog prices an other model's part from the kinds.
function useOut(use) {
  const out = {};
  for (const [m, [tok, cost, ...kinds]] of [...use].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) out[m] = [tok, cost === null ? null : round6(cost), ...kinds];
  return out;
}

// models.json: every model each agent ran, flagged (its agent had no price) or priced, on this machine,
// kept so a model's kind outlives its transcripts. → the sets, the kept ones added.
function keepModels(stateDir, seen) {
  fs.mkdirSync(stateDir, { recursive: true });
  return withLock(stateDir, () => {
    const file = path.join(stateDir, 'models.json');
    const kept = readState(file, () => ({ v: STATE_V }));
    let changed = !exists(file);
    const out = {};
    for (const agent of ['claude', 'codex']) {
      out[agent] = {};
      for (const kind of ['flagged', 'priced']) {
        const old = Array.isArray(kept[agent]?.[kind]) ? kept[agent][kind].filter((m) => typeof m === 'string') : [];
        const set = new Set(old);
        for (const m of seen[agent][kind]) set.add(m);
        if (set.size !== old.length) changed = true;
        out[agent][kind] = set;
      }
    }
    if (changed) {
      const value = { v: STATE_V };
      for (const agent of ['claude', 'codex']) value[agent] = { flagged: [...out[agent].flagged].sort(), priced: [...out[agent].priced].sort() };
      writeAtomic(file, value);
    }
    return out;
  });
}

// ---------------------------------------------------------------- limits and history

function claudeLimits(home) {
  const p = path.join(home, '.claude', 'statusline', '.usage-cache.json');
  let st;
  try { st = fs.statSync(p); } catch { return null; }
  const c = readJson(p);
  if (!c || typeof c !== 'object') return null;
  const ms = (x) => { if (x === null || x === undefined) return null; const t = typeof x === 'number' ? x : Date.parse(x); return Number.isFinite(t) ? t : null; };
  const fiveHour = typeof c.fiveHour === 'number' ? { pct: c.fiveHour, resets: ms(c.fiveHourResets) } : null;
  let week = null, obs = null;
  if (typeof c.sevenDay === 'number') {
    const resets = ms(c.sevenDayResets);
    const w = c.week && typeof c.week === 'object' ? c.week : null;
    const same = w && ms(w.resets) === resets;
    // The statusline's own peak and samples of the window. `judged`: it keeps each session's last
    // reading (`week.seen`), so its peak is what it believes, a reset it saw included.
    obs = {
      at: Math.round(st.mtimeMs), pct: c.sevenDay, peak: same && typeof w.peak === 'number' ? w.peak : null, samples: same ? pairs(w.samples) : [],
      judged: Boolean(same && w.seen && typeof w.seen === 'object' && typeof w.peak === 'number'),
    };
    if (obs.judged) obs.seen = seenMap(w.seen);
    // Without a state folder there is nothing to check a lower reading against: the highest.
    const r = claudeStep(null, obs);
    week = { pct: r.pct, resets, samples: r.samples, trail: [], restarts: [] };
  }
  // `obs` is the history step's (claudeWeek) and is taken out before printing.
  return { at: Math.round(st.mtimeMs), fiveHour, week, weeks: [], obs };
}

// The statusline's `week.seen`: { session id: [its last reading, when it moved there] }.
function seenMap(v) {
  const out = {};
  if (v && typeof v === 'object') for (const [id, e] of Object.entries(v)) if (Array.isArray(e) && Number.isFinite(e[0]) && Number.isFinite(e[1])) out[id] = [e[0], e[1]];
  return out;
}

const pairs = (a) => (Array.isArray(a) ? a.filter((x) => Array.isArray(x) && Number.isFinite(x[0]) && Number.isFinite(x[1])).map((x) => [x[0], x[1]]) : []);

// What to believe of the statusline's file, in one weekly window. Every Claude Code session writes
// the file with the reading of its own last reply, so an idle session puts an older, lower one
// back (57% after 59% was seen). A reset of the limit lowers the reading too, inside the same
// window: the reset time stays.
//
// A statusline that keeps each session's last reading (`week.seen`, obs.judged) tells the two
// apart itself: its `peak` only rises, but at a reset, which it sees as a session's own reading
// moving well under the peak (an idle session's reading doesn't move). Then the peak is the
// reading, and a peak CHECK_POINTS or more under the believed reading is a restart at
// once, at the first of the statusline's samples after it (they start again at its reset).
// `sevenDay`, whoever wrote last, is left out: idle sessions all write theirs when a resize
// redraws every statusline.
//
// Without `seen` the file can't tell them apart, so a reading that would undo what is believed is
// held (`pend`) until a second write of the file, CONFIRM_MS later at least, says it too,
// with no reading in between that denies it:
//   - a drop of CHECK_POINTS or more under the believed reading: a reset, once confirmed,
//     kept as a restart [the time of the first lower reading, the reading before it];
//   - after a restart, a rise of as many that goes no higher than the week had been before it: a
//     session with no reply since the reset puts its old reading back (the statusline's peak too,
//     when that session is one it hasn't seen yet); believed once confirmed. Judged, there is no
//     waiting: against the `seen` of the last look (prev.seen), only sessions that were in it
//     and whose reading moved since are believed (a session puts a peak back by being new to
//     the statusline), so the reading rises to the highest of theirs, or stays; without one,
//     it stays, and this look's `seen` is kept for the next.
// Anything else is the old rule: inside a window the reading only rises, and the statusline's own
// peak and samples count; after a restart, without `seen`, its peak only above what the week had
// before it (a stale reading is never higher), and its samples taken after the restart or above.
//
// prev: { trail: [[ms, pct]], restarts: [[ms, pct]], pend: { dir, at, pct, last } | null, seen },
// or null for no state (the highest of the window). obs: { at, pct, peak, samples, judged, seen },
// from the file. → { trail, restarts, pend, pct, samples, seen }, new: prev is left as it was.
function claudeStep(prev, obs) {
  const trail = prev ? prev.trail.map((x) => [x[0], x[1]]) : [];
  const restarts = prev ? prev.restarts.map((x) => [x[0], x[1]]) : [];
  let pend = prev ? prev.pend : null;
  // The last restart, and the highest the week had before it.
  const cutOf = () => restarts[restarts.length - 1] ?? null;
  const ceilOf = (c) => (c ? trail.reduce((m, x) => (x[0] < c[0] && x[1] > m ? x[1] : m), c[1]) : -Infinity);
  const after = (c) => { const top = ceilOf(c); return obs.samples.filter((x) => !c || x[0] >= c[0] || x[1] > top); };
  const cut = cutOf(), ceil = ceilOf(cut);
  const judged = obs.judged === true && obs.peak !== null;
  const samples = after(cut);
  const hi = judged ? obs.peak
    : Math.max(obs.pct, obs.peak !== null && obs.peak > ceil ? obs.peak : -Infinity, ...samples.map((x) => x[1]));
  // The samples given back are those after the last restart, one made by this step too, and none
  // above the reading believed: one on hold (a peak put back) would make a burst that never was.
  const out = (pct) => ({ trail, restarts, pend, pct, samples: (cutOf() === cut ? samples : after(cutOf())).filter((x) => x[1] <= pct), seen: judged ? obs.seen ?? null : null });
  const last = trail[trail.length - 1];
  if (!last) {
    if (prev) trail.push([obs.at, hi]);
    return out(hi);
  }
  const b = last[1];
  if (judged && hi <= b - CHECK_POINTS) {
    const first = obs.samples.find((x) => x[0] > last[0] && x[0] < obs.at && x[1] <= hi);
    const at0 = first ? first[0] : Math.max(obs.at, last[0] + 1);
    restarts.push([at0, b]);
    trail.push([at0, first ? first[1] : hi]);
    if (hi > trail[trail.length - 1][1] && obs.at > at0) trail.push([obs.at, hi]);
    pend = null;
    return out(hi);
  }
  const dir = !judged && obs.pct <= b - CHECK_POINTS ? 'down'
    : cut && hi >= b + CHECK_POINTS && hi <= ceil ? 'up' : null;
  if (dir === 'up' && judged) {
    pend = null;
    // No look to compare with yet: this one's `seen` is kept, and the next look decides.
    if (!prev.seen || !obs.seen) return out(b);
    const moved = Object.entries(obs.seen).filter(([id, e]) => prev.seen[id] && prev.seen[id][0] !== e[0]).map(([, e]) => e[0]);
    const v = Math.min(hi, Math.max(b, ...moved));
    if (v > b && obs.at > last[0]) { trail.push([obs.at, v]); return out(v); }
    return out(b);
  }
  if (!dir) {
    pend = null;
    if (hi > b && obs.at > last[0]) { trail.push([obs.at, hi]); return out(hi); }
    return out(b);
  }
  const seen = dir === 'down' ? obs.pct : hi;
  if (!pend || pend.dir !== dir) { pend = { dir, at: obs.at, pct: seen, last: obs.at }; return out(b); }
  if (obs.at <= pend.last) return out(b); // the same write again
  if (obs.at - pend.at < CONFIRM_MS) { pend = { ...pend, last: obs.at }; return out(b); }
  const at0 = Math.max(pend.at, last[0] + 1);
  if (dir === 'down') restarts.push([at0, b]);
  trail.push([at0, pend.pct]);
  if (seen > pend.pct && obs.at > at0) trail.push([obs.at, seen]);
  pend = null;
  return out(trail[trail.length - 1][1]);
}

// The current window's claudeStep against what limits.json keeps (`l`): its trail in claudeWeeks,
// its restarts, the reading on hold and the statusline's `seen` of the last look in claudeChecks. Sets the reading, its samples, trail and
// restarts, and the earlier weeks on `limits`, and takes its `obs` out. → { key, changed }
function claudeWeek(l, limits) {
  if (!l.claudeWeeks || typeof l.claudeWeeks !== 'object') l.claudeWeeks = {};
  if (!l.claudeChecks || typeof l.claudeChecks !== 'object') l.claudeChecks = {};
  const weeks = l.claudeWeeks, checks = l.claudeChecks;
  let key = null, changed = false;
  if (limits.week && limits.week.resets !== null && limits.obs) {
    key = String(limits.week.resets);
    const ck = checks[key] && typeof checks[key] === 'object' ? checks[key] : {};
    const p = ck.pend;
    const pend = p && typeof p === 'object' && (p.dir === 'down' || p.dir === 'up') && [p.at, p.pct, p.last].every(Number.isFinite) ? p : null;
    const prevSeen = ck.seen && typeof ck.seen === 'object' ? seenMap(ck.seen) : null;
    const r = claudeStep({ trail: pairs(weeks[key]), restarts: pairs(ck.restarts), pend, seen: prevSeen }, limits.obs);
    if (JSON.stringify(r.trail) !== JSON.stringify(weeks[key])) { weeks[key] = r.trail; changed = true; }
    const next = r.restarts.length || r.pend || r.seen ? { restarts: r.restarts, pend: r.pend, ...(r.seen ? { seen: r.seen } : {}) } : undefined;
    if (JSON.stringify(next) !== JSON.stringify(checks[key])) {
      if (next) checks[key] = next; else delete checks[key];
      changed = true;
    }
    Object.assign(limits.week, { pct: r.pct, samples: r.samples, trail: r.trail, restarts: r.restarts });
  }
  delete limits.obs;
  const keys = Object.keys(weeks).sort((a, b) => Number(a) - Number(b));
  while (keys.length > TRAIL_WEEKS) { delete weeks[keys.shift()]; changed = true; }
  for (const k of Object.keys(checks)) if (!(k in weeks)) { delete checks[k]; changed = true; }
  // The earlier windows, newest first: the highest reading each reached.
  limits.weeks = earlierWeeks(weeks, key);
  return { key, changed };
}

function agyWeek(l, limits, now) {
  if (!l.agyWeeks || typeof l.agyWeeks !== 'object') l.agyWeeks = {};
  if (!l.agySamples || typeof l.agySamples !== 'object') l.agySamples = {};
  const weeks = l.agyWeeks, samplesMap = l.agySamples;
  let key = null, changed = false;
  if (limits.week && limits.week.resets !== null && typeof limits.week.pct === 'number') {
    key = Object.keys(weeks).find((x) => Math.abs(Number(x) - limits.week.resets) <= CODEX_JITTER_MS) ?? String(limits.week.resets);
    const oldTrail = pairs(weeks[key]);
    const oldSamples = pairs(samplesMap[key]).filter(([ts]) => ts >= now - CODEX_SAMPLE_MS && ts <= now);
    const merged = codexTrail([...oldTrail, ...oldSamples, [limits.at ?? now, limits.week.pct]], now);
    if (JSON.stringify(merged.trail) !== JSON.stringify(weeks[key])) { weeks[key] = merged.trail; changed = true; }
    if (JSON.stringify(merged.samples) !== JSON.stringify(samplesMap[key])) { samplesMap[key] = merged.samples; changed = true; }
    Object.assign(limits.week, { pct: merged.pct ?? limits.week.pct, trail: merged.trail, restarts: merged.restarts, samples: merged.samples });
  }
  const keys = Object.keys(weeks).sort((a, b) => Number(a) - Number(b));
  while (keys.length > TRAIL_WEEKS) { delete weeks[keys.shift()]; changed = true; }
  for (const k of Object.keys(samplesMap)) if (!(k in weeks)) { delete samplesMap[k]; changed = true; }
  limits.weeks = earlierWeeks(weeks, key);
  return { key, changed };
}

const limitsState = (l) => ({
  v: STATE_V,
  claudeWeeks: l.claudeWeeks ?? {},
  claudeChecks: l.claudeChecks ?? {},
  codexWeeks: l.codexWeeks ?? {},
  ...(l.agyWeeks && Object.keys(l.agyWeeks).length ? { agyWeeks: l.agyWeeks } : {}),
  ...(l.agySamples && Object.keys(l.agySamples).length ? { agySamples: l.agySamples } : {}),
  ...(l.grokWeeks && Object.keys(l.grokWeeks).length ? { grokWeeks: l.grokWeeks } : {}),
});

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function withLock(dir, fn) {
  const lock = path.join(dir, '.lock');
  const start = Date.now();
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE) { fs.rmSync(lock, { recursive: true, force: true }); continue; }
      } catch {}
      if (Date.now() - start > LOCK_WAIT) throw new Error(`the state folder stays locked: ${lock}`);
      sleep(20 + Math.random() * 40);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { recursive: true, force: true }); }
}

function writeAtomic(file, value) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

function readState(file, empty) {
  if (!exists(file)) return empty();
  const v = readJson(file);
  if (v && typeof v === 'object' && v.v === STATE_V) return v;
  // Unreadable: kept aside, never overwritten.
  const aside = `${file}.corrupt-${Date.now()}`;
  try { fs.renameSync(file, aside); } catch {}
  process.stderr.write(`collect: ${file} could not be read; kept as ${aside}\n`);
  return empty();
}

// A history.json without `paths` was written when a worktree on Windows stayed a project of its
// own, and a dev container there was named by its whole folder (their paths have `\` between
// their parts, which nothing looked for). Only Windows paths are looked at, and a project the scan
// prints now for this machine itself is mapped already.
//   - A worktree's row that the scan still reads (the same day, agent, model and the rest, in
//     that folder) is dropped: the scan's row for the repository has it. Any other moves to the
//     project the mapper gives it now, added to what is there: nothing else knows that usage any
//     more, be it of the same day and folder (another agent's or model's transcript, deleted).
//   - A container's row is renamed. Where the new name has a row already, they are the same row
//     under two names, and the bigger stays.
// So a file an older collector wrote in between (it drops `paths`, and puts the old rows back
// for the days it can still read) is put right again and nothing is counted twice.
// → whether anything changed.
function remapHistory(h, res) {
  const made = new Set(res.rows.filter((r) => r.where === 'host').map((r) => r.project)); // a container's project is its label, not mapped
  const to = (r) => (r.where === 'host' && typeof r.project === 'string' && WIN_PATH.test(r.project) && !made.has(r.project) ? res.mapProject(r.project) : r.project);
  const box = (r) => (r.where === 'container' && typeof r.box === 'string' && WIN_PATH.test(r.box) ? baseName(r.box) : r.box);
  const lists = [h.rows, h.sessions].map((l) => (Array.isArray(l) ? l : []));
  if (!lists.some((l) => l.some((r) => to(r) !== r.project || box(r) !== r.box))) return false; // as every other machine's
  const move = (list, key, read, more, add) => {
    const out = new Map();
    for (const r of list) {
      const x = { ...r, project: to(r), box: box(r) };
      if (x.project !== r.project && read.has(key(r))) continue;
      const k = key(x);
      const o = out.get(k);
      if (!o) out.set(k, x);
      else if (x.where === 'container') { if (more(x, o)) out.set(k, x); }
      else add(o, x);
    }
    return [...out.values()];
  };
  h.rows = move(lists[0], (r) => rowKey(r, false), res.unmapped.rows, bigger, (o, r) => {
    for (const f of ['n', 'in', 'out', 'cr', 'cw']) o[f] += r[f];
    if (r.cost !== null) o.cost = round6((o.cost ?? 0) + r.cost);
    charge(o, r);
  });
  h.sessions = move(lists[1], sessKey, res.unmapped.sessions, (a, b) => a.n > b.n, (o, r) => { o.n += r.n; });
  return true;
}

const bigger = (a, b) => a.n > b.n || (a.n === b.n && a.in + a.out + a.cr + a.cw > b.in + b.out + b.cr + b.cw);

// Merges settled days into history and returns rows and sessions to show.
function history(stateDir, res, limits, codex, now, copilot = null, agyLim = null, grokLim = null) {
  const settled = dayShift(res.today, -SETTLED_DAYS);
  const daily = new Map();
  for (const r of res.rows) {
    if (r.d > settled) continue;
    const k = rowKey(r, false);
    let d = daily.get(k);
    if (!d) { d = { ...r, h: null, n: 0, in: 0, out: 0, cr: 0, cw: 0, cost: null, pr: undefined, aiu: undefined }; daily.set(k, d); }
    d.n += r.n; d.in += r.in; d.out += r.out; d.cr += r.cr; d.cw += r.cw;
    if (r.cost !== null) d.cost = round6((d.cost ?? 0) + r.cost);
    charge(d, r);
  }
  const sess = res.sessions.filter((s) => s.d <= settled);

  let rowsOut = null;
  let sessOut = null;
  fs.mkdirSync(stateDir, { recursive: true });
  withLock(stateDir, () => {
    const hfile = path.join(stateDir, 'history.json');
    const h = readState(hfile, () => ({ v: STATE_V, paths: PATHS_V, rows: [], sessions: [] }));
    let changed = !exists(hfile);
    if (h.paths !== PATHS_V && remapHistory(h, res)) changed = true;
    const hr = new Map();
    for (const r of h.rows || []) hr.set(rowKey(r, false), r);
    // A day saved without AI Credits gets them while its files still hold it whole.
    for (const [k, r] of daily) { const s = hr.get(k); if (!s || bigger(r, s) || (r.aiu != null && s.aiu == null && !bigger(s, r))) { hr.set(k, r); changed = true; } }
    const hs = new Map();
    for (const s of h.sessions || []) hs.set(sessKey(s), s);
    for (const s of sess) { const k = sessKey(s); const o = hs.get(k); if (!o || s.n > o.n) { hs.set(k, s); changed = true; } }
    if (changed) writeAtomic(hfile, { v: STATE_V, paths: PATHS_V, rows: [...hr.values()], sessions: [...hs.values()] });

    // Older days come from history (the larger of stored and scanned), recent ones from the scan.
    rowsOut = res.rows.filter((r) => r.d >= res.hourlyFrom);
    for (const r of hr.values()) if (r.d < res.hourlyFrom) rowsOut.push(r);
    sessOut = res.sessions.filter((s) => s.d >= res.hourlyFrom);
    for (const s of hs.values()) if (s.d < res.hourlyFrom) sessOut.push(s);

    const lfile = path.join(stateDir, 'limits.json');
    const l = readState(lfile, () => ({ v: STATE_V, claudeWeeks: {}, codexWeeks: {} }));
    const xweeks = l.codexWeeks && typeof l.codexWeeks === 'object' ? l.codexWeeks : {};
    let lchanged = false;
    // Codex: every window the transcripts still hold joins the one kept under a reset close to
    // its own; the trail, its restarts and the reading are worked out again from both.
    let xkey = null, xnow = null;
    for (const win of res.codexWindows || []) {
      const k = Object.keys(xweeks).find((x) => Math.abs(Number(x) - win.resets) <= CODEX_JITTER_MS) ?? String(win.resets);
      const old = pairs(xweeks[k]);
      const merged = win.current ? codexTrail([...old, ...win.points], now)
        : codexTrail([...old, ...win.trail]);
      if (JSON.stringify(merged.trail) !== JSON.stringify(xweeks[k])) { xweeks[k] = merged.trail; lchanged = true; }
      if (win.current) { xkey = k; xnow = merged; }
    }
    const xkeys = Object.keys(xweeks).sort((a, b) => Number(a) - Number(b));
    while (xkeys.length > TRAIL_WEEKS) { delete xweeks[xkeys.shift()]; lchanged = true; }
    if (codex) {
      if (codex.week && xnow) Object.assign(codex.week, xnow);
      codex.weeks = earlierCodexWeeks(xweeks, xkey);
    }
    let key = null;
    if (limits) {
      const r = claudeWeek(l, limits);
      key = r.key;
      if (r.changed) lchanged = true;
    }
    let akey = null;
    if (agyLim) {
      const r = agyWeek(l, agyLim, now);
      akey = r.key;
      if (r.changed) lchanged = true;
    }
    l.codexWeeks = xweeks;
    let gkey = null;
    if (grokLim && (grokLim.limits || grokLim.windows?.length)) {
      const gweeks = l.grokWeeks && typeof l.grokWeeks === 'object' ? l.grokWeeks : {};
      let gnow = null;
      for (const win of grokLim.windows || []) {
        const k = Object.keys(gweeks).find((x) => Math.abs(Number(x) - win.resets) <= CODEX_JITTER_MS) ?? String(win.resets);
        const old = pairs(gweeks[k]);
        const merged = win.current ? codexTrail([...old, ...win.points], now)
          : codexTrail([...old, ...win.trail]);
        if (JSON.stringify(merged.trail) !== JSON.stringify(gweeks[k])) { gweeks[k] = merged.trail; lchanged = true; }
        if (win.current) { gkey = k; gnow = merged; }
      }
      const gkeys = Object.keys(gweeks).sort((a, b) => Number(a) - Number(b));
      while (gkeys.length > TRAIL_WEEKS) { delete gweeks[gkeys.shift()]; lchanged = true; }
      if (grokLim.limits) {
        if (grokLim.limits.week && gnow) Object.assign(grokLim.limits.week, gnow);
        grokLim.limits.weeks = earlierWeeks(gweeks, gkey);
      }
      l.grokWeeks = gweeks;
    }
    if (lchanged || ((key !== null || xkey !== null || akey !== null || gkey !== null) && !exists(lfile))) writeAtomic(lfile, limitsState(l));

    // Copilot: each month's trail, by its reset, in copilot.json.
    // Read whenever Copilot is on: a month with no finite reading (an unlimited plan) still shows
    // the earlier ones. Written only when there is something to keep.
    if (copilot || (res.copilotWindows && res.copilotWindows.length)) {
      const pfile = path.join(stateDir, 'copilot.json');
      const p = readState(pfile, () => ({ v: STATE_V, months: {} }));
      const months = p.months && typeof p.months === 'object' ? p.months : {};
      let pchanged = !exists(pfile) && res.copilotWindows.length > 0, pkey = null;
      // Older versions saved zero-allowance readings as 100%. Remove only a matching sample.
      for (const q of res.noQuotaPoints) {
        const k = String(q.resets), trail = months[k];
        if (!Array.isArray(trail)) continue;
        const kept = trail.filter(([ts, pct]) => ts !== q.ts || pct !== 100);
        if (kept.length === trail.length) continue;
        if (kept.length) months[k] = kept;
        else delete months[k];
        pchanged = true;
      }
      for (const win of res.copilotWindows) {
        const k = String(win.resets);
        const merged = win.current ? codexTrail([...pairs(months[k]), ...win.points], now) : codexTrail([...pairs(months[k]), ...win.trail]);
        if (JSON.stringify(merged.trail) !== JSON.stringify(months[k])) { months[k] = merged.trail; pchanged = true; }
        if (win.current) { pkey = k; if (copilot?.month) Object.assign(copilot.month, merged); }
      }
      const keys = Object.keys(months).sort((a, b) => Number(a) - Number(b));
      while (keys.length > TRAIL_MONTHS) { delete months[keys.shift()]; pchanged = true; }
      if (copilot) copilot.months = earlierWeeks(months, pkey).filter((w) => w.resets <= now);
      if (pchanged) writeAtomic(pfile, { v: STATE_V, months });
    }
  });
  return { rows: rowsOut, sessions: sessOut };
}

// ---------------------------------------------------------------- Agy (Antigravity CLI)

const AGY_USAGE_MS = 12000;
const AGY_NEEDLES = [Buffer.from('"PLANNER_RESPONSE"')];

function agyCommand(home, customHome) {
  const v = process.env.HERDR_USAGE_AGY;
  if (v) {
    let a;
    try { a = JSON.parse(v); } catch {}
    if (Array.isArray(a) && a.length && a.every((x) => typeof x === 'string' && x)) return a;
    return null;
  }
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of [path.join(home, '.local', 'bin'), path.join(home, '.gemini', 'antigravity-cli', 'bin')]) {
    for (const ext of exts) { const p = path.join(dir, 'agy' + ext); if (exists(p)) return [p]; }
  }
  if (!customHome && isDir(path.join(home, '.gemini', 'antigravity-cli'))) return ['agy'];
  return null;
}

function agyUsage(cmd) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(cmd[0], [...cmd.slice(1), 'usage', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { resolve(null); return; }
    const chunks = [];
    let n = 0;
    const killer = setTimeout(() => { try { child.kill(); } catch {} resolve(null); }, AGY_USAGE_MS);
    child.stdout.on('data', (b) => { n += b.length; if (n < 4 << 20) chunks.push(b); });
    child.on('error', () => { clearTimeout(killer); resolve(null); });
    child.on('close', (code) => {
      clearTimeout(killer);
      if (code !== 0) { resolve(null); return; }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      try { resolve(JSON.parse(text)); }
      catch {
        const lines = text.split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
          try { const o = JSON.parse(lines[i]); if (o && typeof o === 'object') { resolve(o); return; } } catch {}
        }
        resolve(null);
      }
    });
  });
}

function parseAgyLimits(doc, now) {
  const groups = doc?.command?.data && Array.isArray(doc.command.data.groups) ? doc.command.data.groups : null;
  if (!groups) return null;
  let bestWeek = null, bestFive = null;
  for (const g of groups) {
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      if (!b || typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue;
      const resets = b.reset_time ? Date.parse(b.reset_time) : NaN;
      if (!Number.isFinite(resets)) continue;
      const pct = Math.round(Math.max(0, Math.min(1, 1 - b.remaining_fraction)) * 10000) / 100;
      if (b.window === 'weekly') { if (!bestWeek || pct > bestWeek.pct) bestWeek = { pct, resets }; }
      else if (b.window === '5h') { if (!bestFive || pct > bestFive.pct) bestFive = { pct, resets }; }
    }
  }
  if (!bestWeek && !bestFive) return null;
  return {
    at: now,
    fiveHour: bestFive ? { pct: bestFive.pct, resets: bestFive.resets } : null,
    week: bestWeek ? { pct: bestWeek.pct, resets: bestWeek.resets, samples: [], trail: [], restarts: [] } : null,
    weeks: [],
  };
}

async function agyLimits(home, now, customHome) {
  const cmd = agyCommand(home, customHome);
  if (!cmd) return null;
  return parseAgyLimits(await agyUsage(cmd), now);
}

function agyUriToPath(uri) {
  if (typeof uri !== 'string' || !uri) return null;
  if (uri.startsWith('file://')) {
    try { return decodeURIComponent(new URL(uri).pathname).replace(/^\/([A-Za-z]:\/)/, '$1'); }
    catch { return uri.slice(7); }
  }
  return uri;
}

async function readAgyMeta(agyDir) {
  const meta = new Map();
  const dbPath = path.join(agyDir, 'conversation_summaries.db');
  const parseRow = (r, parents) => {
    if (!r || !r.conversation_id) return;
    let project = null;
    if (typeof r.workspace_uris === 'string' && r.workspace_uris) {
      try {
        const uris = JSON.parse(r.workspace_uris);
        if (Array.isArray(uris)) for (const u of uris) { const p = agyUriToPath(u); if (p) { project = p; break; } }
      } catch {}
    }
    const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim().slice(0, 200) : null;
    const sub = Boolean(r.parent_conversation_id) || Number(r.nesting_depth) > 0 || (parents ? parents.has(r.conversation_id) : false);
    meta.set(r.conversation_id, { project, title, sub });
  };
  if (exists(dbPath)) {
    let loaded = false;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db.prepare('SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries').all();
        const parents = new Set();
        try { for (const p of db.prepare('SELECT conversation_id FROM conversation_parents').all()) if (p?.conversation_id) parents.add(p.conversation_id); } catch {}
        for (const r of rows) parseRow(r, parents);
        loaded = true;
      } finally { db.close(); }
    } catch {}
    if (!loaded) {
      try {
        const r = spawnSync('sqlite3', ['-json', '-readonly', dbPath, 'SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries;'], { encoding: 'utf8', timeout: 5000, maxBuffer: 16 << 20 });
        if (r.status === 0 && r.stdout) for (const row of JSON.parse(r.stdout)) parseRow(row, null);
      } catch {}
    }
  }
  const histPath = path.join(agyDir, 'history.jsonl');
  if (exists(histPath)) {
    try {
      for (const line of fs.readFileSync(histPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (!o || typeof o.conversationId !== 'string' || !o.conversationId) continue;
        const cur = meta.get(o.conversationId);
        if (cur?.project) continue;
        if (typeof o.workspace === 'string' && o.workspace) {
          meta.set(o.conversationId, { project: o.workspace, title: cur ? cur.title : null, sub: cur ? cur.sub : false });
        }
      }
    } catch {}
  }
  return meta;
}

async function collectAgy(home, now) {
  const empty = { rows: [], sessions: [], top: [], recent: [], punch: [], punchDays: 0, files: 0, bytes: 0 };
  const agyDir = path.join(home, '.gemini', 'antigravity-cli');
  const brainDir = path.join(agyDir, 'brain');
  if (!isDir(brainDir)) return empty;
  let dirs;
  try { dirs = fs.readdirSync(brainDir, { withFileTypes: true }); } catch { return empty; }
  const transcripts = [];
  let bytes = 0;
  for (const ent of dirs) {
    if (!ent.isDirectory()) continue;
    const f = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    let st;
    try { st = fs.statSync(f); } catch { continue; }
    if (!st.isFile()) continue;
    bytes += st.size;
    transcripts.push({ id: ent.name, file: f });
  }
  if (!transcripts.length) return empty;
  transcripts.sort((a, b) => (a.id < b.id ? -1 : 1));
  const meta = await readAgyMeta(agyDir);
  const wt = herdrWorktrees(home);
  const raws = [];
  for (const t of transcripts) { const m = meta.get(t.id); if (m?.project) raws.push({ path: m.project, where: 'host' }); }
  const mapProject = projectMapper(raws, wt);
  const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  const today = localParts(now).d;
  const hourlyFrom = dayShift(today, -(HOURLY_DAYS - 1));
  const punchFrom = dayShift(today, -PUNCH_DAYS);
  const topFrom = now - TOP_DAYS * 86400000;
  const rows = new Map(), sessIds = new Map(), recent = new Map(), punch = new Map(), tops = [];
  let firstDay = null;

  for (const tr of transcripts) {
    const m = meta.get(tr.id) || { project: null, title: null, sub: false };
    const project = m.project ? mapProject(m.project) : '/';
    const steps = new Map();
    let seq = 0;
    scanFile(tr.file, AGY_NEEDLES, (line) => {
      let o;
      try { o = JSON.parse(line); } catch { return; }
      if (!o || o.type !== 'PLANNER_RESPONSE') return;
      if (typeof o.input_tokens !== 'number' && typeof o.output_tokens !== 'number' && typeof o.cache_read_tokens !== 'number') return;
      const ts = Date.parse(o.created_at);
      if (!Number.isFinite(ts)) return;
      const k = typeof o.step_index === 'number' ? o.step_index : `_${seq++}`;
      steps.set(k, {
        ts, model: typeof o.model === 'string' && o.model ? o.model : 'unknown',
        in: num(o.input_tokens), out: num(o.output_tokens) + num(o.thinking_tokens),
        cr: num(o.cache_read_tokens), cw: num(o.cache_creation_tokens),
      });
    });
    if (!steps.size) continue;
    let first = Infinity, last = -Infinity, tokTotal = 0, replies = 0;
    const use = new Map();
    for (const s of steps.values()) {
      const tok = tokSum(s);
      const { d, h, dow } = localParts(s.ts);
      if (s.ts > now - RECENT_MS && s.ts <= now + RECENT_SHORT_MS) {
        const rk = JSON.stringify([project, s.model]);
        let x = recent.get(rk);
        if (!x) x = recent.set(rk, { agent: 'agy', where: 'host', box: null, project, model: s.model, cost15: 0, cost60: 0, n15: 0, n60: 0, tok60: 0, last: 0 }).get(rk);
        x.n60 += 1; x.tok60 += tok;
        if (s.ts > now - RECENT_SHORT_MS) x.n15 += 1;
        if (s.ts > x.last) x.last = s.ts;
      }
      if (firstDay === null || d < firstDay) firstDay = d;
      if (d >= punchFrom && d <= today) {
        const pk = dow * 24 + h;
        let p = punch.get(pk);
        if (!p) { p = { dow, h, cost: 0, n: 0 }; punch.set(pk, p); }
        p.n += 1;
      }
      const r = { d, h: d >= hourlyFrom ? h : null, agent: 'agy', where: 'host', box: null, project, model: s.model, sub: !!m.sub };
      const k = rowKey(r, true);
      let row = rows.get(k);
      if (!row) { row = { ...r, n: 0, in: 0, out: 0, cr: 0, cw: 0, cost: null }; rows.set(k, row); }
      row.n += 1; row.in += s.in; row.out += s.out; row.cr += s.cr; row.cw += s.cw;
      const sk = sessKey(r);
      let sr = sessIds.get(sk);
      if (!sr) { sr = { d, agent: 'agy', where: 'host', box: null, project, ids: new Set() }; sessIds.set(sk, sr); }
      sr.ids.add(tr.id);
      replies += 1; tokTotal += tok;
      if (s.ts < first) first = s.ts;
      if (s.ts > last) last = s.ts;
      used(use, s, null);
    }
    if (last >= topFrom && last <= now + 60000) {
      let model = null, most = -1;
      for (const [mk, u] of [...use].sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (u[0] > most) { most = u[0]; model = mk; }
      tops.push({
        agent: 'agy', sessionId: tr.id, project, where: 'host', box: null, title: m.title,
        first, last, n: replies, tok: tokTotal, cost: null, est: false, model, sub: m.sub ? 1 : 0, models: useOut(use),
      });
    }
  }
  let punchDays = 0;
  if (firstDay !== null) for (let d = firstDay < punchFrom ? punchFrom : firstDay; d <= today; d = dayShift(d, 1)) punchDays++;
  return {
    rows: [...rows.values()],
    sessions: [...sessIds.values()].map(({ ids, ...r }) => ({ ...r, n: ids.size })),
    top: tops,
    recent: [...recent.values()].filter((x) => x.n60 > 0),
    punch: [...punch.values()].filter((p) => p.n > 0),
    punchDays,
    files: transcripts.length,
    bytes,
  };
}

// ---------------------------------------------------------------- Grok
//
// `grok usage <session-id>` is the supported reading for per-turn tokens and cost (session files
// are not a ledger). costUsdTicks is 1e10 per dollar. Weekly plan usage percentage and period
// reset come locally from `~/.grok/logs/unified.jsonl` (`billing: fetched credits config` and
// `402` balance-exhausted events), with zero network requests. A missing `~/.grok` is an empty
// part, never an error.

const GROK_POOL = 8;
const GROK_TICKS = 1e10;
const GROK_USAGE_MS = 8000;
const GROK_LOG_NEEDLES = [Buffer.from('"billing: fetched credits config"'), Buffer.from('balance exhausted')];

function grokNum(x) { return typeof x === 'number' && Number.isFinite(x) ? x : 0; }

// Weekly credit usage from ~/.grok/logs/unified*.jsonl: `billing: fetched credits config` gives
// creditUsagePercent and currentPeriod.{start,end}, and a 402 "balance exhausted" event inside a
// known period records 100%. → { limits, windows }
function grokLimits(home, now) {
  const empty = { limits: null, windows: [] };
  const logDir = path.join(home, '.grok', 'logs');
  if (!isDir(logDir)) return empty;
  let entries;
  try { entries = fs.readdirSync(logDir, { withFileTypes: true }); } catch { return empty; }
  const files = entries
    .filter((e) => e.isFile() && /^unified.*\.jsonl$/.test(e.name))
    .map((e) => path.join(logDir, e.name))
    .sort((a, b) => (a === path.join(logDir, 'unified.jsonl') ? 1 : b === path.join(logDir, 'unified.jsonl') ? -1 : a < b ? -1 : 1));
  if (!files.length) return empty;

  const windows = [];
  const exhausted = [];
  let plan = null, pricedPlan = null, newestAt = 0;

  const findWin = (resets) => windows.find((w) => Math.abs(w.resets - resets) <= CODEX_JITTER_MS);

  for (const file of files) {
    scanFile(file, GROK_LOG_NEEDLES, (line) => {
      let o;
      try { o = JSON.parse(line); } catch { return; }
      const ts = Date.parse(o?.ts);
      if (!Number.isFinite(ts)) return;
      if (o.msg === 'billing: fetched credits config') {
        const c = o.ctx?.config;
        if (!c || typeof c !== 'object') return;
        const p = c.currentPeriod && typeof c.currentPeriod === 'object' ? c.currentPeriod : null;
        if (p?.type && p.type !== 'USAGE_PERIOD_TYPE_WEEKLY') return;
        const resets = Date.parse(p?.end || c.billingPeriodEnd);
        if (!Number.isFinite(resets)) return;
        const startRaw = Date.parse(p?.start || c.billingPeriodStart);
        const start = Number.isFinite(startRaw) ? startRaw : resets - 7 * 86400000;
        let win = findWin(resets);
        if (!win) { win = { resets, start, points: [], at: 0 }; windows.push(win); }
        else if (start < win.start) win.start = start;
        const tier = typeof o.ctx?.subscriptionTier === 'string' && o.ctx.subscriptionTier ? o.ctx.subscriptionTier : null;
        if (tier) plan = tier;
        const pct = typeof c.creditUsagePercent === 'number' && Number.isFinite(c.creditUsagePercent)
          ? Math.max(0, Math.min(100, c.creditUsagePercent)) : null;
        if (pct !== null) {
          win.points.push([ts, pct]);
          if (ts > win.at) win.at = ts;
          if (ts > newestAt) newestAt = ts;
          if (tier) pricedPlan = tier;
        }
      } else if (o.ctx?.status_code === 402 || /balance exhausted/i.test(String(o.ctx?.message ?? o.ctx?.error ?? ''))) {
        exhausted.push(ts);
      }
    });
  }

  for (const ts of exhausted) {
    const win = windows.find((w) => ts >= w.start - CODEX_JITTER_MS && ts <= w.resets);
    if (!win) continue;
    win.points.push([ts, 100]);
    if (ts > win.at) win.at = ts;
    if (ts > newestAt) newestAt = ts;
  }

  const active = windows.filter((w) => w.points.length > 0);
  if (!active.length) return empty;
  for (const win of active) {
    win.points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    Object.assign(win, codexTrail(win.points, now));
  }
  active.sort((a, b) => a.resets - b.resets);
  const current = active.filter((w) => w.resets > now).at(-1) ?? active.at(-1);
  current.current = true;
  const at = current.at || newestAt || now;
  const limits = {
    at,
    plan: pricedPlan ?? plan ?? null,
    week: { pct: current.pct, resets: current.resets, trail: current.trail, restarts: current.restarts, samples: current.samples },
    weeks: earlierWeeks(Object.fromEntries(active.slice(-TRAIL_WEEKS).map((w) => [String(w.resets), w.trail])), String(current.resets)),
  };
  return { limits, windows: active };
}

// Read-only Grok limit reading for `--limits` (merges saved grokWeeks in limits.json, never writes).
function grokReading(home, now, stateDir) {
  const { limits, windows } = grokLimits(home, now);
  if (!limits) return null;
  if (stateDir) {
    const lfile = path.join(stateDir, 'limits.json');
    const l = exists(lfile) ? readJson(lfile) : null;
    const gweeks = l?.v === STATE_V && l.grokWeeks && typeof l.grokWeeks === 'object' ? { ...l.grokWeeks } : null;
    if (gweeks) {
      const current = windows.find((w) => w.current);
      if (current) {
        const k = Object.keys(gweeks).find((x) => Math.abs(Number(x) - current.resets) <= CODEX_JITTER_MS) ?? String(current.resets);
        const merged = codexTrail([...pairs(gweeks[k]), ...current.points], now);
        Object.assign(limits.week, merged);
        gweeks[k] = merged.trail;
        limits.weeks = earlierWeeks(gweeks, k);
      }
    }
  }
  return limits;
}

function grokCommand(home) {
  const v = process.env.HERDR_USAGE_GROK;
  if (v) {
    let a;
    try { a = JSON.parse(v); } catch {}
    if (Array.isArray(a) && a.length && a.every((x) => typeof x === 'string' && x)) return a;
    return null;
  }
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const ext of exts) {
    const p = path.join(home, '.grok', 'bin', 'grok' + ext);
    if (exists(p)) return [p];
  }
  return null;
}

function grokUsage(cmd, id) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(cmd[0], [...cmd.slice(1), 'usage', id], { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { resolve(null); return; }
    const chunks = [];
    let n = 0;
    const killer = setTimeout(() => { try { child.kill(); } catch {} resolve(null); }, GROK_USAGE_MS);
    child.stdout.on('data', (b) => { n += b.length; if (n < 8 << 20) chunks.push(b); });
    child.on('error', () => { clearTimeout(killer); resolve(null); });
    child.on('close', (code) => {
      clearTimeout(killer);
      if (code !== 0) { resolve(null); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { resolve(null); }
    });
  });
}

// One turn, split by model when the CLI gives a breakdown. `in` is uncached input.
function grokParts(turn, fallbackModel) {
  const models = turn.modelUsage && typeof turn.modelUsage === 'object' ? Object.entries(turn.modelUsage) : [];
  const parts = models.length ? models : [[turn.primaryModelId || fallbackModel || 'grok', turn]];
  const out = [];
  for (const [model, u] of parts) {
    if (!u || typeof u !== 'object') continue;
    const input = grokNum(u.inputTokens);
    const cr = grokNum(u.cachedReadTokens);
    const cw = grokNum(u.cacheCreationTokens);
    const outTok = grokNum(u.outputTokens);
    const uncached = Math.max(0, input - cr - cw);
    const tok = uncached + outTok + cr + cw;
    out.push({
      model: typeof model === 'string' && model ? model : 'grok',
      in: uncached, out: outTok, cr, cw,
      n: grokNum(u.modelCalls) || (tok > 0 ? 1 : 0),
      cost: typeof u.costUsdTicks === 'number' && Number.isFinite(u.costUsdTicks) ? u.costUsdTicks / GROK_TICKS : null,
    });
  }
  return out;
}

async function collectGrok(home, now, opt = {}) {
  const empty = { rows: [], sessions: [], top: [], recent: [], punch: [], punchDays: 0, files: 0, today: { cost: 0, tok: 0, n: 0 } };
  const root = path.join(home, '.grok', 'sessions');
  const cmd = grokCommand(home);
  if (!isDir(root) || !cmd) return empty;
  const since = opt.since ?? null;
  const metas = [];
  let projects;
  try { projects = fs.readdirSync(root, { withFileTypes: true }); } catch { return empty; }
  for (const ent of projects) {
    if (!ent.isDirectory()) continue;
    let project = ent.name;
    try { project = decodeURIComponent(ent.name); } catch {}
    const pdir = path.join(root, ent.name);
    let ids;
    try { ids = fs.readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
    for (const id of ids) {
      if (!id.isDirectory() || !/^[A-Za-z0-9._-]+$/.test(id.name) || id.name.startsWith('-')) continue;
      const summary = path.join(pdir, id.name, 'summary.json');
      let st;
      try { st = fs.statSync(summary); } catch { continue; }
      if (since !== null && st.mtimeMs < since) continue;
      const s = readJson(summary);
      let title = null, model = null;
      if (s && typeof s === 'object') {
        if (typeof s.generated_title === 'string' && s.generated_title.trim()) title = s.generated_title.trim().slice(0, 200);
        if (typeof s.current_model_id === 'string' && s.current_model_id) model = s.current_model_id;
      }
      metas.push({ id: id.name, project, title, model });
    }
  }
  const usages = new Array(metas.length);
  let cursor = 0;
  const workers = Math.min(GROK_POOL, metas.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= metas.length) return;
      usages[i] = await grokUsage(cmd, metas[i].id);
    }
  }));

  const wt = herdrWorktrees(home);
  const mapProject = projectMapper(metas.map((m) => ({ path: m.project, where: 'host' })), wt);
  const today = localParts(now).d;
  const hourlyFrom = dayShift(today, -(HOURLY_DAYS - 1));
  const punchFrom = dayShift(today, -PUNCH_DAYS);
  const topFrom = now - TOP_DAYS * 86400000;
  const rows = new Map(), sessIds = new Map(), tops = new Map(), recent = new Map(), punch = new Map();
  let firstDay = null;
  const todaySum = { cost: 0, tok: 0, n: 0 };
  for (let i = 0; i < metas.length; i++) {
    const meta = metas[i];
    const project = mapProject(meta.project);
    const usage = usages[i];
    const turns = usage && Array.isArray(usage.turns) ? usage.turns : [];
    for (const turn of turns) {
      const ts = Date.parse(turn && turn.endedAt);
      if (!Number.isFinite(ts)) continue;
      const { d, h, dow } = localParts(ts);
      for (const part of grokParts(turn, meta.model)) {
        const tok = tokSum(part);
        if (d === today && ts <= now + 60000) {
          todaySum.tok += tok; todaySum.n += part.n;
          if (part.cost !== null) todaySum.cost += part.cost;
        }
        if (ts > now - RECENT_MS && ts <= now + RECENT_SHORT_MS) {
          const rk = JSON.stringify([project, part.model]);
          let x = recent.get(rk);
          if (!x) x = recent.set(rk, { agent: 'grok', where: 'host', box: null, project, model: part.model, cost15: 0, cost60: 0, n15: 0, n60: 0, tok60: 0, last: 0 }).get(rk);
          x.n60 += part.n; x.tok60 += tok;
          if (part.cost !== null) x.cost60 += part.cost;
          if (ts > now - RECENT_SHORT_MS) { x.n15 += part.n; if (part.cost !== null) x.cost15 += part.cost; }
          if (part.n > 0 && ts > x.last) x.last = ts;
        }
        if (firstDay === null || d < firstDay) firstDay = d;
        if (d >= punchFrom && d <= today) {
          const pk = dow * 24 + h;
          let p = punch.get(pk);
          if (!p) { p = { dow, h, cost: 0, n: 0 }; punch.set(pk, p); }
          p.n += part.n;
          if (part.cost !== null) p.cost += part.cost;
        }
        const r = { d, h: d >= hourlyFrom ? h : null, agent: 'grok', where: 'host', box: null, project, model: part.model, sub: false };
        const rk = rowKey(r, true);
        let row = rows.get(rk);
        if (!row) { row = { ...r, n: 0, in: 0, out: 0, cr: 0, cw: 0, cost: null }; rows.set(rk, row); }
        row.n += part.n; row.in += part.in; row.out += part.out; row.cr += part.cr; row.cw += part.cw;
        if (part.cost !== null) row.cost = (row.cost ?? 0) + part.cost;
        const sk = sessKey(r);
        let sr = sessIds.get(sk);
        if (!sr) { sr = { d, agent: 'grok', where: 'host', box: null, project, ids: new Set() }; sessIds.set(sk, sr); }
        sr.ids.add(meta.id);
        if (ts >= topFrom && ts <= now + 60000) {
          let top = tops.get(meta.id);
          if (!top) {
            top = { agent: 'grok', sessionId: meta.id, project, where: 'host', box: null, title: meta.title, first: ts, last: ts, n: 0, tok: 0, cost: null, est: false, sub: 0, use: new Map() };
            tops.set(meta.id, top);
          }
          top.n += part.n; top.tok += tok;
          if (ts < top.first) top.first = ts;
          if (ts > top.last) top.last = ts;
          if (part.cost !== null) top.cost = (top.cost ?? 0) + part.cost;
          if (!top.title && meta.title) top.title = meta.title;
          used(top.use, part, part.cost);
        }
      }
    }
  }
  let punchDays = 0;
  if (firstDay !== null) for (let d = firstDay < punchFrom ? punchFrom : firstDay; d <= today; d = dayShift(d, 1)) punchDays++;
  const roundRow = (r) => ({ ...r, cost: r.cost === null ? null : round6(r.cost) });
  const topOut = [...tops.values()].map(({ use, ...t }) => {
    let model = null, most = -1;
    for (const [mk, u] of [...use].sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (u[0] > most) { most = u[0]; model = mk; }
    return { ...t, model, cost: t.cost === null ? null : round6(t.cost), models: useOut(use) };
  });
  return {
    rows: [...rows.values()].map(roundRow),
    sessions: [...sessIds.values()].map(({ ids, ...r }) => ({ ...r, n: ids.size })),
    top: topOut,
    recent: [...recent.values()].filter((x) => x.n60 > 0).map((x) => ({ ...x, cost15: round6(x.cost15), cost60: round6(x.cost60) })),
    punch: [...punch.values()].filter((p) => p.n > 0).map((p) => ({ ...p, cost: round6(p.cost) })),
    punchDays,
    files: metas.length,
    today: { cost: todaySum.cost, tok: todaySum.tok, n: todaySum.n },
  };
}

function mergeExtra(res, extra) {
  if (!extra || !extra.files) return res;
  const punch = new Map(res.punch.map((p) => [p.dow * 24 + p.h, { ...p }]));
  for (const p of extra.punch) {
    const k = p.dow * 24 + p.h;
    const o = punch.get(k);
    if (!o) punch.set(k, { ...p });
    else { o.n += p.n; o.cost = round6(o.cost + p.cost); }
  }
  const recent = [...res.recent, ...extra.recent].sort((a, b) => b.tok60 - a.tok60 || b.n60 - a.n60 || (a.project < b.project ? -1 : a.project > b.project ? 1 : a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  const top = [...res.top, ...extra.top].sort((a, b) => b.tok - a.tok || (a.sessionId < b.sessionId ? -1 : 1)).slice(0, TOP_MOST);
  return {
    ...res,
    rows: res.rows.concat(extra.rows),
    sessions: res.sessions.concat(extra.sessions),
    top,
    recent,
    punch: [...punch.values()].sort((a, b) => a.dow - b.dow || a.h - b.h),
    punchDays: Math.max(res.punchDays, extra.punchDays),
  };
}

// ---------------------------------------------------------------- main

function cmp(a, b) {
  const ka = [a.d, a.h ?? -1, a.agent, a.where, a.box ?? '', a.project, a.model ?? '', a.sub ? 1 : 0];
  const kb = [b.d, b.h ?? -1, b.agent, b.where, b.box ?? '', b.project, b.model ?? '', b.sub ? 1 : 0];
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
  return 0;
}

const HELP = `usage: node collect.mjs [--home <dir>] [--state <dir> | --no-state] [--no-rg] [--now <ms>] [--no-devcontainers] [--no-claude] [--no-codex] [--no-copilot] [--no-agy] [--no-grok] [--docker-timeout <ms>] [--pretty] [--limits] [--agy-limits] [--grok-today]\n`;

async function main(argv) {
  const t0 = Date.now();
  const opt = parseArgs(argv);
  if (opt.help) { process.stdout.write(HELP); return; }
  const home = opt.home ? path.resolve(opt.home) : os.homedir();
  const customHome = opt.home !== null;
  const now = opt.now ?? Date.now();
  const stateDir = opt.state === null ? null : opt.state ? path.resolve(opt.state) : path.join(home, '.local', 'state', 'herdr-usage');

  // The sidebar widget's poll: Claude's reading by the same rule as a collection's, from the
  // statusline's file and limits.json alone.
  const on = (agent) => !opt.off.includes(agent);
  if (opt.limits) {
    const limits = on('claude') ? claudeLimits(home) : null;
    if (limits && stateDir) {
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        withLock(stateDir, () => {
          const lfile = path.join(stateDir, 'limits.json');
          const l = readState(lfile, () => ({ v: STATE_V, claudeWeeks: {}, codexWeeks: {} }));
          const { key, changed } = claudeWeek(l, limits);
          if (changed || (key !== null && !exists(lfile))) writeAtomic(lfile, limitsState(l));
        });
      } catch (e) {
        process.stderr.write(`collect: limits not kept: ${e.message}\n`);
      }
    }
    if (limits) delete limits.obs;
    const copilot = on('copilot') ? copilotReading(readCopilotCache(copilotCacheFile(home, !opt.home)), now, stateDir) : null;
    const grok = on('grok') ? grokReading(home, now, stateDir) : null;
    process.stdout.write(JSON.stringify({ v: V, at: now, limits: { claude: limits, copilot, ...(grok ? { grok } : {}) } }, null, opt.pretty ? 1 : 0) + '\n');
    return;
  }

  if (opt.agyLimits) {
    const agyLim = on('agy') ? await agyLimits(home, now, customHome) : null;
    if (agyLim && stateDir) {
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        withLock(stateDir, () => {
          const lfile = path.join(stateDir, 'limits.json');
          const l = readState(lfile, () => ({ v: STATE_V, claudeWeeks: {}, codexWeeks: {} }));
          const { key, changed } = agyWeek(l, agyLim, now);
          if (changed || (key !== null && !exists(lfile))) writeAtomic(lfile, limitsState(l));
        });
      } catch (e) {
        process.stderr.write(`collect: limits not kept: ${e.message}\n`);
      }
    }
    process.stdout.write(JSON.stringify({ v: V, at: now, limits: { agy: agyLim } }, null, opt.pretty ? 1 : 0) + '\n');
    return;
  }

  if (opt.grokToday) {
    const g = on('grok') ? await collectGrok(home, now, { since: now - 36 * 3600000 }) : { today: { cost: 0, tok: 0, n: 0 } };
    process.stdout.write(JSON.stringify({ at: now, cost: round6(g.today.cost), tok: g.today.tok, n: g.today.n }) + '\n');
    return;
  }

  const agyP = on('agy') ? collectAgy(home, now) : Promise.resolve({ rows: [], sessions: [], top: [], recent: [], punch: [], punchDays: 0, files: 0, bytes: 0 });
  const agyLimP = on('agy') ? agyLimits(home, now, customHome) : Promise.resolve(null);
  const grokP = on('grok') ? collectGrok(home, now) : Promise.resolve({ rows: [], sessions: [], top: [], recent: [], punch: [], punchDays: 0, files: 0, today: { cost: 0, tok: 0, n: 0 } });
  const sources = findSources(home, !opt.home && process.env.COPILOT_HOME ? path.resolve(process.env.COPILOT_HOME) : path.join(home, '.copilot'), opt.off);
  const col = new Collector();
  const useRg = opt.rg && hasRg();
  const boxAgents = ['claude', 'codex'].filter(on);
  const containers = opt.devcontainers && boxAgents.length ? readContainers(stateDir, opt.dockerTimeout, boxAgents) : null; // runs while the host is scanned
  if (useRg) {
    const owner = (file) => sources.find((s) => s.roots.some((r) => file.startsWith(r + path.sep)));
    const run = (agent, needles) => {
      const roots = sources.filter((s) => s.agent === agent).flatMap((s) => s.roots);
      if (!roots.length) return Promise.resolve();
      let lastFile = null;
      let lastSrc = null;
      return rgScan(roots, needles, (file, line) => {
        if (file !== lastFile) { lastFile = file; lastSrc = owner(file); }
        if (lastSrc) col.line(lastSrc, file, line);
      });
    };
    await Promise.all(AGENTS.map((a) => run(a, NEEDLES[a])));
  } else {
    await containers; // the scan below blocks: docker's timeouts would fire late, and wrongly
    for (const s of sources) {
      const needles = NEEDLES[s.agent].map((n) => Buffer.from(n));
      for (const f of s.files) scanFile(f, needles, (line) => col.line(s, f, line));
    }
  }
  const dk = await containers;
  for (const s of dk?.sources ?? []) {
    if (!on(s.agent)) continue;
    s.id = sources.length;
    sources.push(s);
    for (const f of s.files) {
      const e = s.data.get(f);
      if (s.agent === 'claude') col.heads.set(f, e.cwd);
      for (const line of e.lines) col.line(s, f, line);
    }
  }

  const [agy, agyLim, grok] = await Promise.all([agyP, agyLimP, grokP]);
  const res = mergeExtra(mergeExtra(finish(col, sources, home, now, on('claude') ? (folders) => readEvals(folders, stateDir) : null,
    on('copilot') ? readCopilotCache(copilotCacheFile(home, !opt.home)) : []), agy), grok);
  const limits = on('claude') ? claudeLimits(home) : null;
  const codex = res.codexLimits;
  if (codex) codex.weeks = earlierCodexWeeks(Object.fromEntries(res.codexWindows.slice(-TRAIL_WEEKS).map((w) => [String(w.resets), w.trail])), codex.week ? String(res.codexWindows.find((w) => w.current).resets) : null);
  const grokLim = on('grok') ? grokLimits(home, now) : { limits: null, windows: [] };
  // Copilot on with no reading at all: an empty one, so history() still gives its earlier months;
  // left out again when there are none.
  let copilot = res.copilotLimits ?? (on('copilot') && stateDir ? { at: null, entitlement: null, unlimited: false, month: null, months: [] } : null);
  if (res.copilotLimits) copilot.months = earlierWeeks(Object.fromEntries(res.copilotWindows.slice(-TRAIL_MONTHS).map((w) => [String(w.resets), w.trail])), copilot.month ? String(copilot.month.resets) : null).filter((w) => w.resets <= now);
  let rows = res.rows;
  let sessions = res.sessions;
  let seen = res.seen;
  if (stateDir) {
    try { ({ rows, sessions } = history(stateDir, res, limits, codex, now, copilot, agyLim, grokLim)); } catch (e) {
      process.stderr.write(`collect: history not kept: ${e.message}\n`);
    }
    if (copilot && copilot.at === null && !copilot.months.length) copilot = null;
    try { seen = keepModels(stateDir, res.seen); } catch (e) {
      process.stderr.write(`collect: models not kept: ${e.message}\n`);
    }
  }
  // Hide previously collected container usage, and an agent turned off, from the answer, not
  // from the saved history.
  const shown = (r) => (opt.devcontainers || r.where !== 'container') && on(r.agent);
  rows = rows.filter(shown);
  sessions = sessions.filter(shown);
  if (limits) delete limits.obs;
  // Codex's estimates, from history's rows too, never kept there.
  rows = rows.map((r) => {
    if (r.agent !== 'codex') return r;
    const c = codexCost(r.model, r);
    return { ...r, cost: c === null ? null : round6(c), est: true };
  });
  rows.sort(cmp);
  sessions.sort(cmp);

  // Eval results are no transcripts: a run before the first transcript leaves Claude Code's own counts.
  const firstClaude = rows.reduce((m, r) => (r.agent === 'claude' && r.where !== 'eval' && (m === null || r.d < m) ? r.d : m), null);
  const stats = on('claude') ? readJson(path.join(home, '.claude', 'stats-cache.json')) : null;
  const before = (x) => x && typeof x.date === 'string' && (firstClaude === null || x.date < firstClaude);
  const older = {
    activity: stats && Array.isArray(stats.dailyActivity) ? stats.dailyActivity.filter(before) : [],
    tokens: stats && Array.isArray(stats.dailyModelTokens) ? stats.dailyModelTokens.filter(before) : [],
  };

  const doc = {
    v: V,
    at: now,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
    took: {
      ms: Date.now() - t0,
      via: useRg ? 'rg' : 'node',
      files: sources.reduce((a, s) => a + s.files.length, 0) + agy.files + grok.files,
      bytes: sources.reduce((a, s) => a + s.bytes, 0) + agy.bytes,
      lines: col.lines,
      bad: col.bad,
      sources: [
        ...sources.filter((s) => s.files.length).map((s) => ({ agent: s.agent, where: s.where, box: s.box, files: s.files.length, bytes: s.bytes, ...(s.via ? { via: s.via } : {}) })),
        ...(agy.files ? [{ agent: 'agy', where: 'host', box: null, files: agy.files, bytes: agy.bytes, via: 'brain' }] : []),
        ...(grok.files ? [{ agent: 'grok', where: 'host', box: null, files: grok.files, via: 'grok usage' }] : []),
        ...(dk?.entries ?? []),
      ],
      // "ok", "absent" (no docker on PATH), "timeout", or the first line of docker's error
      ...(dk ? { docker: dk.status, dockerMs: dk.ms } : {}),
      ...(res.evals ? { evals: res.evals } : {}),
    },
    limits: { claude: limits, codex, ...(copilot ? { copilot } : {}), ...(agyLim ? { agy: agyLim } : {}), ...(grokLim.limits ? { grok: grokLim.limits } : {}) },
    rows,
    sessions,
    older,
    top: res.top,
    punch: res.punch,
    punchDays: res.punchDays,
    recent: res.recent,
    other: Object.fromEntries(Object.entries(otherModels(seen)).map(([a, m]) => [a, on(a) ? m : []])),
    ...(opt.off.length ? { off: opt.off } : {}),
  };
  process.stdout.write(JSON.stringify(doc, null, opt.pretty ? 1 : 0) + '\n');
}

const evalMode = /\[eval\d*\]$/.test(import.meta.url);
main(process.argv.slice(evalMode ? 1 : 2)).catch((e) => {
  process.stderr.write(`collect: ${e && e.stack ? e.stack : e}\n`);
  process.exit(1);
});
