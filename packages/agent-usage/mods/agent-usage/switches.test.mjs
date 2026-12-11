import test from "node:test";
import assert from "node:assert/strict";
import { events, view } from "../../../../docs/tests/mod-view.mjs";
import { AGENTS, AGENT_IDS, AGY_QUOTA_NETWORK, agentsOn } from "./usage-agents.js";
import { HOUR_MS, WEEK_MS } from "./pace.js";
import { byDanger, limitBlock, verdict, widgetRows } from "./limits.js";
import * as rules from "./model-rules.js";

const source = name => new URL(name, import.meta.url);
const dashboard = "agent-usage.limits";

test("the widget applies switches on redraw and ignores a poll for the old selection", async () => {
  const { cx, settle } = events();
  const now = Date.now(), week = { at: now, pct: 0, resets: now + WEEK_MS };
  const state = { [dashboard]: { at: now, claude: week, codex: { week }, copilot: { ...week, start: now - WEEK_MS }, agy: week },
    [AGY_QUOTA_NETWORK]: true };
  const shared = key => state[key];
  const mod = view(source("glance.js"), { shared, checking: () => true, AGENTS, AGY_QUOTA_NETWORK, agentsOn, widgetRows,
    theme: () => ({}), layout: () => null });
  mod.init(cx, "side");
  mod.side = (_t, rows) => rows.map(r => r.agent);
  const polls = [];
  mod.readLimits = async on => { polls.push(AGENT_IDS.filter(on)); return {}; };
  mod.readClaude = async () => week;
  mod.readCopilot = async () => state[dashboard].copilot;
  mod.readAgy = async () => week;
  let release;
  mod.readCodex = () => new Promise(resolve => { release = resolve; });
  assert.deepEqual(mod.render(cx), AGENT_IDS);
  const old = mod.look(cx, true);
  state["agent-usage.codex"] = false;
  assert.deepEqual(mod.render(cx), ["claude", "copilot", "agy"]);
  await settle();
  release({ week: { ...week, pct: 99 } });
  await old;
  state["agent-usage.codex"] = true;
  mod.readCodex = async () => ({ week });
  assert.deepEqual(mod.render(cx), AGENT_IDS);
  assert.equal(mod.shown[1].pct, 0);
  await settle();
  assert.deepEqual(polls, [AGENT_IDS, ["claude", "copilot", "agy"], AGENT_IDS]);
});

test("Agy quota polling is opt-in and its row disappears when disabled", async () => {
  const now = Date.now(), week = { at: now, pct: 25, resets: now + WEEK_MS };
  const state = new Map();
  const calls = [];
  const mod = view(source("glance.js"), {
    AGENTS, AGY_QUOTA_NETWORK, agentsOn, widgetRows,
    shared: key => state.get(key),
    appHome: () => "/fixture",
    exec: async (...args) => {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify({ limits: { agy: { at: now, week } } }) };
    },
  });
  assert.equal(await mod.readAgy(false), null);
  assert.equal(calls.length, 0);

  state.set(AGY_QUOTA_NETWORK, true);
  mod.enabled = ["agy"];
  mod.agy = await mod.readAgy(true);
  assert.ok(calls[0][1].includes("--agy-quota-network"));
  mod.updateShown(now);
  assert.deepEqual(mod.shown.map(row => row.agent), ["agy"]);

  state.set(AGY_QUOTA_NETWORK, false);
  mod.updateShown(now);
  assert.deepEqual(mod.shown, []);
});

test("the open panel discards a superseded collection and refreshes the latest switches once", async () => {
  const { cx, settle } = events();
  const state = {};
  const shared = k => state[k];
  let finish;
  const mod = view(source("main.js"), { ...rules, HOUR_MS, AGENT_LIST: AGENTS, AGENT_IDS, AGY_QUOTA_NETWORK, agentsOn, shared,
    appHome: () => "/fixture", machines: () => [], exec: () => new Promise(resolve => { finish = resolve; }) });
  const old = mod.collect(cx);
  state["agent-usage.claude"] = false;
  state["agent-usage.codex"] = false;
  state["agent-usage.agy"] = false;
  mod.followSettings(cx, agentsOn(shared));
  finish({ code: 0, stdout: "{}" });
  await old;
  assert.equal(mod.failed, null);
  assert.equal(mod.snap, undefined);
  const attempts = [];
  mod.collect = async () => { attempts.push(agentsOn(shared)); };
  mod.followSettings(cx, agentsOn(shared));
  mod.followSettings(cx, agentsOn(shared));
  await settle();
  assert.deepEqual(attempts, [["copilot"]]);
});

test("the panel retires a known quota on reset and shows the new week's zero", () => {
  let now = Date.now();
  const reset = now + 60_000;
  const mod = view(source("main.js"), { HOUR_MS, AGENT_LIST: AGENTS, AGENT_IDS, AGY_QUOTA_NETWORK, WEEK_MS, byDanger, limitBlock, verdict,
    Date: class extends Date { static now() { return now; } } });
  mod.version = 1;
  mod.snap = { at: now, weeks: { codex: { pct: 54, end: reset } } };
  assert.equal(mod.reading().rulers[0].block.pct, 54);
  now = reset;
  assert.equal(mod.weekly().length, 0);
  assert.deepEqual([...mod.reading().waiting], ["codex"]);
  mod.version++;
  mod.snap = { at: now, weeks: { codex: { pct: 0, end: now + WEEK_MS } } };
  assert.equal(mod.reading().waiting.length, 0);
  assert.equal(mod.reading().rulers[0].block.pct, 0);
});

test("an open panel retires each Copilot Free balance at its own reset", () => {
  let now = Date.now();
  const chatReset = now + HOUR_MS, completionsReset = now + 2 * HOUR_MS;
  const balance = resets => ({ pct: 25, remaining: 150, entitlement: 200, at: now,
    start: resets - 30 * 24 * HOUR_MS, resets });
  const free = { chat: balance(chatReset), completions: balance(completionsReset) };
  const mod = view(source("main.js"), { HOUR_MS, WEEK_MS, AGENT_LIST: AGENTS, AGENT_IDS, AGY_QUOTA_NETWORK, byDanger, limitBlock, verdict,
    Date: class extends Date { static now() { return now; } } });
  mod.version = 1;
  mod.snap = { at: now, weeks: { copilot: { at: now, none: true, free } } };
  assert.deepEqual(Array.from(mod.reading().rulers, r => r.name), ["Copilot Chat", "Copilot Completions"]);
  assert.equal(mod.reading().verdicts[0].at, free.chat.at);
  now = chatReset;
  assert.deepEqual(Array.from(mod.reading().rulers, r => r.name), ["Copilot Completions"]);
  assert.equal(mod.reading().verdicts.length, 0);
  assert.equal(mod.reading().waiting.length, 0);
  now = completionsReset;
  assert.equal(mod.reading().rulers.length, 0);
  assert.deepEqual([...mod.reading().waiting], ["copilot"]);
});

test("the panel keeps Agy's cached reading during selection changes only when Agy quota polling is enabled", () => {
  const { cx } = events();
  const now = Date.now(), week = { at: now, pct: 37, resets: now + WEEK_MS };
  const state = {
    [dashboard]: { at: now, claude: week, agy: week },
    "agent-usage.codex": false,
    [AGY_QUOTA_NETWORK]: true,
  };
  const shared = k => state[k];
  const el = () => new Proxy({}, { get: () => () => el() });
  const drawn = [];
  const mod = view(source("main.js"), {
    ...rules, HOUR_MS, WEEK_MS, AGENT_LIST: AGENTS, AGENT_IDS, AGY_QUOTA_NETWORK, DASHBOARD_LIMITS: dashboard, agentsOn, shared, widgetRows,
    props: () => ({}), theme: () => ({}), div: el, v_flex: el, h_flex: el,
  });
  mod.snap = { at: now, agents: AGENT_IDS, ranges: {} };
  mod.followSettings = () => {};
  mod.header = () => el();
  mod.quotaRow = (_t, agent, words) => { drawn.push([agent, words]); return el(); };

  mod.render(cx);
  assert.deepEqual(drawn, [["claude", "37%"], ["agy", "37%"]]);

  drawn.length = 0;
  state[AGY_QUOTA_NETWORK] = false;
  mod.render(cx);
  assert.deepEqual(drawn, [["claude", "37%"]]);
});
