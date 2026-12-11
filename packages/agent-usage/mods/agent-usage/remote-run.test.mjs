// remote-run.js against a real `sh` and `node`, in a scratch folder standing in for the other
// machine's home. Herdr's `exec` is a stand-in that runs the command there and counts the calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRemote, remotePath, utf8Length, REMOTE_DIR, INLINE_SCRIPT_LIMIT, shouldRunRemote } from "./remote-run.js";

const hasSh = spawnSync("sh", ["-c", "true"]).status === 0;
const opts = { skip: hasSh ? false : "no sh here" };

// On Windows the tests run Git for Windows' sh. Node quotes an argument only when it has a space,
// and that sh splits an unquoted one at a newline and rewrites one that looks like a path, so every
// argument is quoted here, and path rewriting is off.
const win = process.platform === "win32";
const env = win ? { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" } : process.env;
const quote = (a) => `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;

function machine() {
  const home = mkdtempSync(join(tmpdir(), "remote-run-"));
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push(args[1].split("\n")[0]);
    const r = spawnSync(cmd, win ? args.map(quote) : args, { cwd: home, encoding: "utf8", env, windowsVerbatimArguments: win });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return { home, calls, exec, done: () => rmSync(home, { recursive: true, force: true }) };
}

// A script that prints its arguments and TZ, with letters outside ASCII so bytes and characters differ.
const script = (tag = "") => `// ${tag} é ü 😀 ${"x".repeat(300)}\nconsole.log(JSON.stringify({ args: process.argv.slice(2), tz: process.env.TZ ?? null }));\n`;
const files = (m) => (existsSync(join(m.home, REMOTE_DIR)) ? readdirSync(join(m.home, REMOTE_DIR)).sort() : []);

test("the inline route stays under the safe argument-size limit", () => {
  assert.equal(shouldRunRemote("x".repeat(INLINE_SCRIPT_LIMIT), "linux"), false);
  assert.equal(shouldRunRemote("x".repeat(INLINE_SCRIPT_LIMIT + 1), "linux"), true);
  assert.equal(shouldRunRemote("", "windows"), true);
});

test("the first run copies the script in pieces and runs it; the next one runs the copy", opts, async () => {
  const m = machine();
  try {
    const text = script();
    const r = await runRemote(m.exec, "box", text, ["--limits"], { tz: "Europe/Berlin", chunk: 100 });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.args, ["--limits"]);
    // Git for Windows' sh keeps TZ from a Windows program it starts; a real machine passes it on.
    if (!win) assert.equal(out.tz, "Europe/Berlin");
    assert.equal(readFileSync(join(m.home, remotePath(text)), "utf8"), text);
    assert.deepEqual(files(m), [remotePath(text).split("/").pop()]); // no part left
    const copied = m.calls.length;
    assert.ok(copied > 5, `${copied} calls`);
    const again = await runRemote(m.exec, "box", text, [], {});
    assert.deepEqual(JSON.parse(again.stdout), { args: [], tz: null });
    assert.equal(m.calls.length, copied + 1); // one call: the copy is used
  } finally { m.done(); }
});

test("a copy that went away, or isn't whole, is copied again", opts, async () => {
  const m = machine();
  try {
    const text = script();
    await runRemote(m.exec, "box", text, []);
    const file = join(m.home, remotePath(text));
    rmSync(file);
    assert.equal((await runRemote(m.exec, "box", text, [])).code, 0);
    writeFileSync(file, text + text); // two copies written into one
    assert.equal((await runRemote(m.exec, "box", text, [])).code, 0);
    assert.equal(readFileSync(file, "utf8"), text);
    writeFileSync(file, text.slice(0, 50));
    assert.equal((await runRemote(m.exec, "box", text, [])).code, 0);
    assert.equal(readFileSync(file, "utf8"), text);
  } finally { m.done(); }
});

test("two copies at once each write their own part, and the copy is whole", opts, async () => {
  const m = machine();
  try {
    const text = script();
    // Turns taken strictly: every call of one copy, then the other's, interleaved.
    const [a, b] = await Promise.all([runRemote(m.exec, "a", text, [], { chunk: 64 }), runRemote(m.exec, "b", text, [], { chunk: 64 })]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    assert.equal(readFileSync(join(m.home, remotePath(text)), "utf8"), text);
    assert.deepEqual(files(m), [remotePath(text).split("/").pop()]);
  } finally { m.done(); }
});

test("a new copy deletes copies no host ran for two weeks and parts left for an hour, not a recent one", opts, async () => {
  const m = machine();
  try {
    const older = script("older"), recent = script("other host"), text = script("new");
    await runRemote(m.exec, "box", older, []);
    await runRemote(m.exec, "box", recent, []);
    const dir = join(m.home, REMOTE_DIR);
    const old = new Date(Date.now() - 20 * 86_400_000);
    utimesSync(join(m.home, remotePath(older)), old, old);
    writeFileSync(join(dir, "collect-x.mjs.stale.part"), "x");
    utimesSync(join(dir, "collect-x.mjs.stale.part"), old, old);
    writeFileSync(join(dir, "collect-y.mjs.busy.part"), "y"); // another copy, still being written
    await runRemote(m.exec, "box", text, []);
    assert.deepEqual(files(m), ["collect-y.mjs.busy.part", ...[recent, text].map((t) => remotePath(t).split("/").pop())].sort());
    // A run keeps a copy from being old: the older one, run again, is copied and stays.
    await runRemote(m.exec, "box", older, []);
    utimesSync(join(m.home, remotePath(recent)), old, old);
    await runRemote(m.exec, "box", recent, []); // run, so touched
    await runRemote(m.exec, "box", script("newer"), []);
    assert.ok(files(m).includes(remotePath(recent).split("/").pop()));
  } finally { m.done(); }
});

test("a failed piece is an error, and what node says is passed on", opts, async () => {
  const m = machine();
  try {
    const failing = async (cmd, args, o) => (args[1].startsWith("printf") ? { code: 1, stdout: "", stderr: "No space left on device\n" } : m.exec(cmd, args, o));
    await assert.rejects(runRemote(failing, "box", script(), [], { chunk: 100 }), /No space left/);
    const r = await runRemote(m.exec, "box", "process.stderr.write('bad flag\\n'); process.exit(2);", []);
    assert.equal(r.code, 2);
    assert.equal(r.stderr, "bad flag\n");
  } finally { m.done(); }
});

test("a machine without node says so, and gets no copy", opts, async () => {
  const m = machine();
  try {
    // `command -v node` finds nothing there.
    const noNode = (cmd, args, o) => m.exec(cmd, ["-c", "command() { return 1; }\n" + args[1], ...args.slice(2)], o);
    const r = await runRemote(noNode, "box", script(), []);
    assert.equal(r.code, 127);
    assert.match(r.stderr, /node: not found/);
    assert.deepEqual(files(m), []);
    assert.equal(m.calls.length, 1);
  } finally { m.done(); }
});

test("utf8Length counts what wc -c counts", () => {
  assert.equal(utf8Length("aé😀€"), 1 + 2 + 4 + 3);
});
