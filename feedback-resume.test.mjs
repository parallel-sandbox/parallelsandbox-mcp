import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { attachReview, createFeedbackRoute, followUpText, mailFor, paths, readJson, runRelay, sessionKey, sleep, ticketKey, VERSION, waiterPidFile, writeJson } from "./feedback-relay.mjs";
import { claudeSettingSources, runHook } from "./feedback-hook.mjs";
import { claudeInvocation, claudeProjectName, DROP_REFUSED, followUpEntry, readResumeInfo, resumeBlocker, resumeConsentFile, resumeLogFile, startResume, toolPrefix } from "./feedback-resume.mjs";
import { claudePlugin, directConnections, hooksInstalled, installMain, installNote, mcpRegistered, setup, setupInstructions, setupPlan } from "./feedback-install.mjs";
import { hookCommandVersion, hookSets, isEarlierHook } from "./feedback-hook-settings.mjs";
import { installService, pendingCredentials, restartApart, runService, serviceAgreed, serviceArgs, serviceInstalled, serviceName, serviceUnit, upgradeService } from "./feedback-service.mjs";

// Hooks read the settings of the computer they run on: these tests run against an empty home.
process.env.HOME = mkdtempSync(join(tmpdir(), "psbx-home-"));

const S = "7d0c6f3e-1a2b-4c5d-8e9f-0a1b2c3d4e5f";
const T = "01a0f429-b209-77a2-b784-f314221e0c91";
const RID = "11111111-2222-3333-4444-555555555555";
const tmp = () => mkdtempSync(join(tmpdir(), "psbx-resume-"));
const json = (status, body) => new Response(status === 204 ? null : JSON.stringify(body), { status });
const route = (dir, over = {}) => createFeedbackRoute({ apiUrl: "https://api.test/", mcpUrl: "https://mcp.test/mcp", agentId: "agentA", headers: {}, env: { PARALLELSANDBOX_API_KEY: "k" }, dir,
  authorizedFetch: async () => json(200, {}), findCli: async () => "/abs/codex", spawnRelay: async () => ({ running: true }), ...over });
const credOf = (dir, box = "box1", review = "rev1") => readJson(join(paths(dir).tickets, `${ticketKey(box, review)}.json`)).credKey;

// One report waits on each bound review until it is acknowledged; conversation status is recorded apart.
function backend(reports) {
  const bound = new Map(), acked = new Map(), host = [];
  let lease = 0;
  const eventFor = (consumer) => {
    const r = reports.find((x) => bound.get(x.reviewId) === consumer && !acked.has(x.reportId));
    return r ? { eventId: `ev-${r.reportId}`, boxId: r.boxId, reviewId: r.reviewId, reportId: r.reportId, leaseToken: `l${++lease}` } : null;
  };
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body), path = new URL(url).pathname;
    if (path === "/v1/feedback-consumers") { bound.set(body.reviewId, body.consumerId); return json(200, { ok: true }); }
    if (path === "/v1/feedback-consumers/claim") return json(200, { events: body.consumers.map((c) => { const e = eventFor(c.consumerId); return e && { consumerId: c.consumerId, ...e }; }).filter(Boolean), gone: [] });
    if (path === "/v1/agents/heartbeat") return json(200, { ok: true });
    if (path.endsWith("/ack") && body.state.startsWith("host_") && body.state !== "host_accepted") { host.push([body.reportId, body.state]); return json(200, { ok: true }); }
    if (path.endsWith("/ack")) { acked.set(body.reportId, body.state); return json(200, { ok: true }); }
    return json(404, {});
  };
  return { fetchImpl, bound, acked, host };
}

// A Claude Code conversation that handed over a review and whose hook recorded how to continue it.
async function claudeConversation({ consent = true, transcript = true } = {}) {
  const dir = tmp(), project = join(tmp(), "my app"), projects = join(tmp(), "projects", claudeProjectName(project));
  mkdirSync(project, { recursive: true }); mkdirSync(projects, { recursive: true });
  const transcriptPath = join(projects, `${S}.jsonl`);
  if (transcript) { writeFileSync(transcriptPath, "{}\n"); const old = new Date(Date.now() - 120_000); utimesSync(transcriptPath, old, old); }
  await route(dir).trackReview({ boxId: "box1", reviewId: "rev1", clientName: "claude-code" });
  attachReview({ dir, host: "claude-code", session: S, boxId: "box1", reviewId: "rev1" });
  // The conversation's SessionStart hook runs with nothing waiting in its mailbox and leaves at once (its host is gone).
  await runHook({ host: "claude-code", dir, env: { CLAUDE_CODE_SESSION_ID: S, PATH: "/person/bin:/usr/bin", CLAUDE_CONFIG_DIR: "/person/.claude" }, foreground: async () => true,
    raw: { hook_event_name: "PostToolUse", session_id: S, cwd: project, transcript_path: transcriptPath, permission_mode: "acceptEdits", tool_name: "mcp__plugin_parallelpreview_parallelpreview__sandbox_report", tool_input: {}, tool_response: [] }, log: () => {} });
  if (consent) writeJson(resumeConsentFile(dir), { consentedAt: "now" });
  return { dir, project, transcriptPath };
}

const fakeResumer = (blocker = async () => "") => {
  const started = [];
  return { started, resumer: { blocker, start: (inv, opts) => { started.push({ inv, opts }); return 4242; } } };
};

test("a conversation that is not running is continued once with claude --resume, in its folder and permission mode", async () => {
  const { dir, project } = await claudeConversation();
  const info = readResumeInfo(dir, "claude-code", S);
  assert.equal(info.cwd, project, "the folder the transcript's project directory is named after");
  assert.equal(info.prefix, "mcp__plugin_parallelpreview_parallelpreview__");
  const be = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  const { started, resumer } = fakeResumer();
  const relay = () => runRelay({ dir, credKey: credOf(dir), fetchImpl: be.fetchImpl, once: true, print: () => {}, hostGraceMs: 0, waiting: async () => false, resumer });
  await relay();
  assert.equal(started.length, 1);
  const { inv } = started[0];
  assert.equal(inv.cwd, project);
  assert.deepEqual(inv.args.slice(0, 3), ["-p", "--resume", S]);
  assert.equal(inv.args[inv.args.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.ok(inv.args.includes("mcp__plugin_parallelpreview_parallelpreview__sandbox_report"));
  assert.ok(inv.args.includes("mcp__parallelsandbox__sandbox_review"), "older server names are allowed too");
  assert.equal(inv.env.PSBX_RESUMED_TURN, "1");
  assert.equal(inv.env.PATH, "/person/bin:/usr/bin", "the person's own PATH from the conversation");
  assert.equal(inv.env.CLAUDE_CONFIG_DIR, "/person/.claude", "the person's own Claude sign-in and sessions");
  assert.equal(inv.env.ANTHROPIC_API_KEY, undefined);
  const message = JSON.parse(inv.stdin);
  assert.equal(message.session_id, S);
  assert.match(message.message.content, /sandbox_report tool with exactly \{"id":"box1","reportId":"11111111/);
  assert.equal(mailFor({ dir, host: "claude-code", session: S }).length, 0, "the follow-up was taken");
  await relay();
  await relay();
  assert.equal(started.length, 1, "never continued twice");
  assert.equal(be.acked.get(RID), "host_accepted");
  assert.deepEqual(be.host, [], "a continued conversation is not reported as not running");
});

test("a running conversation keeps its waiter: nothing is continued", async () => {
  const { dir } = await claudeConversation();
  const be = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  const { started, resumer } = fakeResumer();
  await runRelay({ dir, credKey: credOf(dir), fetchImpl: be.fetchImpl, once: true, print: () => {}, hostGraceMs: 0, waiting: async () => true, resumer });
  assert.equal(started.length, 0);
  assert.equal(mailFor({ dir, host: "claude-code", session: S }).length, 1, "the waiter takes it");
  // Within the grace period after the follow-up was mailed nothing is continued either: a waiter may be starting.
  const late = await claudeConversation();
  const be2 = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  const two = fakeResumer();
  await runRelay({ dir: late.dir, credKey: credOf(late.dir), fetchImpl: be2.fetchImpl, once: true, print: () => {}, waiting: async () => false, resumer: two.resumer });
  assert.equal(two.started.length, 0);
});

test("a deleted session is not continued: its feedback stays in the App and the conversation is reported as not running", async () => {
  const { dir, transcriptPath } = await claudeConversation();
  unlinkSync(transcriptPath);
  assert.equal(await resumeBlocker(readResumeInfo(dir, "claude-code", S), { list: async () => [] }), "deleted");
  const be = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  const logs = [], started = [];
  await runRelay({ dir, credKey: credOf(dir), fetchImpl: be.fetchImpl, once: true, print: (...a) => logs.push(a.join(" ")), hostGraceMs: 0, waiting: async () => false,
    resumer: { blocker: (info) => resumeBlocker(info, { list: async () => [] }), start: (inv) => { started.push(inv); return 1; } } });
  assert.equal(started.length, 0);
  assert.deepEqual(be.host, [[RID, "host_inactive"]]);
  assert.ok(logs.some((l) => /session was deleted; its feedback stays in the App/.test(l)));
  assert.equal(mailFor({ dir, host: "claude-code", session: S }).length, 1);
});

test("without the person's consent at install the relay only reports the conversation as not running", async () => {
  const { dir } = await claudeConversation({ consent: false });
  const be = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  const { started, resumer } = fakeResumer();
  await runRelay({ dir, credKey: credOf(dir), fetchImpl: be.fetchImpl, once: true, print: () => {}, hostGraceMs: 0, waiting: async () => false, resumer });
  assert.equal(started.length, 0);
  assert.deepEqual(be.host, [[RID, "host_inactive"]]);
});

test("a session still in a turn, or open in a Claude app or terminal, is not continued", async () => {
  const { dir, transcriptPath } = await claudeConversation();
  const info = readResumeInfo(dir, "claude-code", S);
  assert.equal(await resumeBlocker(info, { list: async () => [] }), "");
  assert.equal(await resumeBlocker(info, { list: async () => [{ pid: 1, command: `/Applications/Claude.app/x/claude --output-format stream-json --resume=${S}` }] }), "running");
  assert.equal(await resumeBlocker(info, { list: async () => [{ pid: 1, command: `claude --resume ${S}` }] }), "running");
  writeFileSync(transcriptPath, "{}\n{}\n");
  assert.equal(await resumeBlocker(info, { list: async () => [] }), "busy");
  assert.equal(await resumeBlocker(null), "unknown");
});

test("a continued turn that fails before its message reached the transcript leaves the follow-up for the conversation's next start or the next try", async () => {
  const { dir } = await claudeConversation();
  const be = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  let exit;
  const starts = [];
  const resumer = { blocker: async () => "", start: (inv, { onExit }) => { starts.push(inv); exit = onExit; return 7; } };
  const relay = () => runRelay({ dir, credKey: credOf(dir), fetchImpl: be.fetchImpl, once: true, print: () => {}, hostGraceMs: 0, waiting: async () => false, resumer });
  await relay();
  assert.equal(starts.length, 1);
  exit(1); // e.g. not signed in to Claude Code on this computer
  assert.equal(mailFor({ dir, host: "claude-code", session: S }).length, 1, "the follow-up waits again");
  await relay();
  assert.equal(starts.length, 1);
  let err = "";
  assert.equal(await runHook({ host: "claude-code", dir, env: { CLAUDE_CODE_SESSION_ID: S }, foreground: async () => false, raw: { hook_event_name: "SessionStart", source: "resume", session_id: S }, err: (s) => { err += s; } }), 2);
  assert.match(err, /sandbox_report/, "the person's next message to the conversation brings it in");
});

test("a continued turn's hooks attach its new review and wait for nothing", async () => {
  const { dir } = await claudeConversation();
  await route(dir, { agentId: "agentB" }).trackReview({ boxId: "box1", reviewId: "review2", clientName: "claude-code" });
  const review = { hook_event_name: "PostToolUse", session_id: S, tool_name: "mcp__parallelpreview__sandbox_review", tool_input: { id: "box1" }, tool_response: [{ type: "text", text: JSON.stringify({ reviewId: "review2", status: "waiting" }) }] };
  const started = Date.now();
  assert.equal(await runHook({ host: "claude-code", dir, env: { CLAUDE_CODE_SESSION_ID: S, PSBX_RESUMED_TURN: "1" }, foreground: async () => true, raw: review, log: () => {} }), 0);
  assert.ok(Date.now() - started < 1500, "a continued turn ends; the next feedback continues it again");
  assert.equal(readJson(join(paths(dir).attach, `${ticketKey("box1", "review2")}.json`)).session, S);
  assert.equal(readResumeInfo(dir, "claude-code", S).prefix, "mcp__parallelpreview__");
});

test("a conversation that never handed anything over leaves no record of how to continue it", async () => {
  const dir = tmp();
  await runHook({ host: "claude-code", dir, env: { CLAUDE_CODE_SESSION_ID: S }, foreground: async () => false, raw: { hook_event_name: "SessionStart", session_id: S, cwd: "/x" }, log: () => {} });
  assert.equal(readResumeInfo(dir, "claude-code", S), null);
});

test("Codex is never continued by the relay itself: with the person's consent too, its follow-up goes into the thread's Codex queue", async () => {
  const dir = tmp();
  mkdirSync(paths(dir).run, { recursive: true });
  writeJson(resumeConsentFile(dir), { consentedAt: "now" });
  await route(dir, { findCli: async () => "/usr/local/bin/codex" }).trackReview({ boxId: "box1", reviewId: "rev1", clientName: "codex-mcp-client", meta: { threadId: T } });
  const be = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  const queued = [], { started, resumer } = fakeResumer();
  await runRelay({ dir, credKey: credOf(dir), fetchImpl: be.fetchImpl, once: true, print: () => {}, waiting: async () => false, resumer, queue: async (target, text) => { queued.push([target.threadId, text]); return "q1"; } });
  assert.equal(started.length, 0);
  assert.equal(queued.length, 1);
  assert.equal(queued[0][0], T);
  assert.equal(be.acked.get(RID), "host_accepted");
});

test("a fake claude CLI is continued for real: once, in the session's folder, with the follow-up on stdin", async () => {
  if (process.platform === "win32") return;
  const { dir, project } = await claudeConversation();
  const bin = tmp(), record = join(bin, "record.json");
  const cli = join(bin, "claude");
  writeFileSync(cli, `#!${process.execPath}
let input = ""; process.stdin.on("data", (c) => { input += c; }).on("end", () => {
  require("fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), input, resumed: process.env.PSBX_RESUMED_TURN }));
});
`);
  chmodSync(cli, 0o755);
  const info = readResumeInfo(dir, "claude-code", S);
  writeJson(join(paths(dir).run, `resume-${sessionKey("claude-code", S)}.json`), { ...info, cli });
  const be = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  const relay = () => runRelay({ dir, credKey: credOf(dir), fetchImpl: be.fetchImpl, once: true, print: () => {}, hostGraceMs: 0, waiting: async () => false });
  await relay();
  for (let i = 0; i < 100 && !existsSync(record); i++) await sleep(50);
  const got = JSON.parse(readFileSync(record, "utf8"));
  assert.equal(got.cwd, project);
  assert.deepEqual(got.argv.slice(0, 3), ["-p", "--resume", S]);
  assert.equal(got.resumed, "1");
  assert.match(JSON.parse(got.input).message.content, /11111111-2222-3333-4444-555555555555/);
  unlinkSync(record);
  await relay();
  await sleep(300);
  assert.equal(existsSync(record), false, "not sent twice");
  assert.equal(be.acked.get(RID), "host_accepted");
});

test("startResume runs the command on its own and reports its exit code", async () => {
  const dir = tmp();
  const keep = setInterval(() => {}, 100); // the continued turn does not keep its starter alive; the test waits for it
  const code = await new Promise((done) => startResume({ command: process.execPath, args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(3))"], cwd: dir, env: process.env, stdin: "x" }, { dir, host: "claude-code", session: S, onExit: done })).finally(() => clearInterval(keep));
  assert.equal(code, 3);
});

// ---------- one-step setup ----------
const pluginHome = ({ hooks = true, enabled = true } = {}) => {
  const home = tmp(), env = { CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"), PSBX_FEEDBACK_DIR: join(home, "fb"), PATH: "/usr/bin" };
  const path = join(home, ".claude", "plugins", "cache", "parallelpreview", "parallelpreview", "0.9.2");
  mkdirSync(join(path, "hooks"), { recursive: true });
  if (hooks) writeFileSync(join(path, "hooks", "hooks.json"), readFileSync(new URL("./hooks/hooks.json", import.meta.url)));
  writeFileSync(join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "parallelpreview@parallelpreview": [{ scope: "user", installPath: path }] } }));
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "parallelpreview@parallelpreview": enabled } }));
  return { home, env };
};

test("the Claude Code plugin brings the feedback hooks: they fire for every server name, and run this release", () => {
  const hooks = JSON.parse(readFileSync(new URL("./hooks/hooks.json", import.meta.url), "utf8")).hooks;
  const post = hooks.PostToolUse[0];
  for (const server of ["parallelpreview", "parallelpreview-mcp", "parallelsandbox", "parallelsandbox-mcp", "plugin_parallelpreview_parallelpreview"]) {
    for (const tool of ["sandbox_review", "sandbox_report", "sandbox_draft"]) assert.match(`mcp__${server}__${tool}`, new RegExp(`^${post.matcher}$`));
  }
  for (const entry of [post, hooks.SessionStart[0]]) {
    assert.equal(entry.hooks[0].command, `npx -y parallelpreview-mcp@${VERSION} hook --host claude-code --source plugin`);
    assert.equal(entry.hooks[0].asyncRewake, true);
    assert.equal(entry.hooks[0].timeout, 604800);
  }
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  assert.ok(pkg.files.includes("hooks") && pkg.files.includes("feedback-resume.mjs") && pkg.files.includes("feedback-service.mjs"));
  assert.equal(JSON.parse(readFileSync(new URL("./.mcp.json", import.meta.url), "utf8")).mcpServers.parallelpreview.args[1], `parallelpreview-mcp@${VERSION}`);
  assert.equal(JSON.parse(readFileSync(new URL("./.claude-plugin/plugin.json", import.meta.url), "utf8")).version, VERSION);
  assert.equal(toolPrefix("mcp__plugin_parallelpreview_parallelpreview__sandbox_review"), "mcp__plugin_parallelpreview_parallelpreview__");
});

test("with the plugin installed Claude Code needs no hook install, only the service is offered", () => {
  const { home, env } = pluginHome();
  assert.equal(claudePlugin({ home, env }).hooks, true);
  assert.equal(hooksInstalled("claude-code", { home, env }), true);
  assert.equal(installNote("claude-code", { home, env }), null);
  assert.equal(mcpRegistered("claude-code", { home, env }), "plugin");
  const plan = setupPlan("claude-code", { home, env, platform: "darwin" });
  assert.deepEqual(plan.map((p) => [p.step, p.done]), [["mcp", true], ["hooks", true], ["service", false]]);
  assert.match(plan[2].text, /claude --resume <its session id>/);
  assert.match(setupInstructions({ home, env, platform: "linux" }), /Claude Code, for feedback that arrives while the conversation is not running: .*install claude-code --yes/);
  const off = pluginHome({ enabled: false });
  assert.equal(claudePlugin(off), null, "a disabled plugin brings nothing");
  const old = pluginHome({ hooks: false });
  assert.equal(hooksInstalled("claude-code", old), false, "an earlier plugin version without hooks");
});

test("install sets up MCP, hooks and the service in one step, after consent, and only once", async () => {
  const home = tmp(), env = { CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"), PSBX_FEEDBACK_DIR: join(home, "fb"), PATH: "/usr/bin" };
  const ran = [];
  const exec = async (cmd, args) => { ran.push([cmd, ...args]); };
  const out = [];
  // Without --yes and nobody to ask, nothing changes.
  assert.equal(await installMain(["install", "claude-code", "--home", home], { interactive: false, print: (s) => out.push(s) }), 1);
  assert.ok(out.some((l) => /Background service \(/.test(l)) && out.some((l) => /Nothing was changed/.test(l)));
  assert.equal(existsSync(join(home, ".claude", "settings.json")), false);
  const result = await setup("claude-code", { home, env, exec, platform: "linux" });
  assert.deepEqual(result.done.map((d) => d.step), ["mcp", "hooks", "service"]);
  assert.deepEqual(ran[0].slice(0, 6), ["claude", "mcp", "add", "--scope", "user", "parallelpreview"]);
  const { unit: unitName } = serviceName(env.PSBX_FEEDBACK_DIR, home);
  assert.ok(ran.some((r) => r.join(" ") === `systemctl --user enable --now ${unitName}`));
  const unit = readFileSync(join(home, ".config", "systemd", "user", unitName), "utf8");
  assert.match(unit, /ExecStart=.*"service"/);
  assert.match(unit, /Restart=always/);
  assert.equal(existsSync(resumeConsentFile(env.PSBX_FEEDBACK_DIR)), true, "the consent the relay continues conversations under");
  assert.equal(serviceInstalled({ home, env, platform: "linux" }), true);
  // Claude Code wrote the server (here: by hand, as claude mcp add would); everything is set up now.
  writeFileSync(join(home, ".claude", ".claude.json"), JSON.stringify({ mcpServers: { parallelpreview: { command: "npx" } } }));
  assert.ok(setupPlan("claude-code", { home, env, platform: "linux" }).every((p) => p.done));
  ran.length = 0;
  assert.deepEqual((await setup("claude-code", { home, env, exec, platform: "linux" })).done, []);
  assert.deepEqual(ran, []);
});

test("Codex, Cursor and Gemini CLI each get their MCP server and hooks in one step", async () => {
  const home = tmp(), env = { CODEX_HOME: join(home, ".codex"), PSBX_FEEDBACK_DIR: join(home, "fb"), PATH: "/usr/bin" };
  mkdirSync(env.CODEX_HOME, { recursive: true });
  writeFileSync(join(env.CODEX_HOME, "config.toml"), 'model = "gpt-5"\n');
  const exec = async () => {};
  const codex = await setup("codex", { home, env, exec, platform: "darwin" });
  assert.deepEqual(codex.done.map((d) => d.step), ["mcp", "service"], "Codex needs no hooks");
  assert.equal(existsSync(join(env.CODEX_HOME, "hooks.json")), false);
  const toml = readFileSync(join(env.CODEX_HOME, "config.toml"), "utf8");
  assert.match(toml, /^model = "gpt-5"\n\n\[mcp_servers\.parallelpreview\]\ncommand = /);
  assert.match(toml, /tool_timeout_sec = 3900/);
  assert.equal(mcpRegistered("codex", { home, env }), "parallelpreview");
  assert.ok(existsSync(join(home, "Library", "LaunchAgents", `${serviceName(env.PSBX_FEEDBACK_DIR, home).label}.plist`)));
  for (const host of ["cursor", "gemini"]) {
    const r = await setup(host, { home, env, exec });
    assert.deepEqual(r.done.map((d) => d.step), ["mcp", "hooks"], `${host} needs no service: it has no resume command`);
    assert.equal(mcpRegistered(host, { home, env }), "parallelpreview");
    assert.equal(hooksInstalled(host, { home, env }), true);
  }
  const gemini = JSON.parse(readFileSync(join(home, ".gemini", "settings.json"), "utf8"));
  assert.ok(gemini.mcpServers.parallelpreview && gemini.hooks.AfterAgent);
  // An existing server under an earlier name is kept, not added again.
  const other = tmp();
  mkdirSync(join(other, ".cursor"), { recursive: true });
  writeFileSync(join(other, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { parallelsandbox: { command: "npx" } } }));
  assert.equal(mcpRegistered("cursor", { home: other, env }), "parallelsandbox");
});

test("a connection straight to the URL is not set up: installing puts the adapter in its place", async () => {
  const URL = "https://mcp.parallelpreview.com/mcp";
  // Claude Code: the URL entry in user settings and one in a project's local settings, under two of our names.
  const home = tmp(), env = { CLAUDE_CONFIG_DIR: join(home, ".claude"), PSBX_FEEDBACK_DIR: join(home, "fb"), PATH: "/usr/bin" };
  mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(join(env.CLAUDE_CONFIG_DIR, ".claude.json"), JSON.stringify({
    mcpServers: { parallelpreview: { type: "http", url: URL }, other: { command: "x" } },
    projects: { "/work/app": { mcpServers: { parallelsandbox: { type: "http", url: URL } } } },
  }));
  assert.equal(mcpRegistered("claude-code", { home, env }), "");
  assert.deepEqual(directConnections("claude-code", { home, env }).map((d) => [d.name, d.scope, d.project || ""]), [["parallelpreview", "user", ""], ["parallelsandbox", "local", "/work/app"]]);
  const step = setupPlan("claude-code", { home, env, service: false }).find((p) => p.step === "mcp");
  assert.equal(step.done, false);
  assert.match(step.text, /in place of the connection straight to https:\/\/mcp\.parallelpreview\.com\/mcp, which brings no feedback back in Claude Code/);
  const ran = [];
  const result = await setup("claude-code", { home, env, service: false, exec: async (cmd, args, options = {}) => { ran.push(`${[cmd, ...args].join(" ")}${options.cwd ? ` (in ${options.cwd})` : ""}`); } });
  assert.deepEqual(ran.slice(0, 2), ["claude mcp remove --scope user parallelpreview", "claude mcp remove --scope local parallelsandbox (in /work/app)"]);
  assert.match(ran[2], /^claude mcp add --scope user parallelpreview -- /);
  assert.deepEqual(result.done.find((d) => d.step === "mcp").replaced, [URL, URL]);

  // Codex: the URL table and its sub-table go, other servers and settings stay.
  const chome = tmp(), cenv = { CODEX_HOME: join(chome, ".codex"), PSBX_FEEDBACK_DIR: join(chome, "fb"), PATH: "/usr/bin" };
  mkdirSync(cenv.CODEX_HOME, { recursive: true });
  writeFileSync(join(cenv.CODEX_HOME, "config.toml"), `model = "gpt-5"\n\n[mcp_servers.parallelpreview]\nurl = "${URL}"\n\n[mcp_servers.parallelpreview.http_headers]\nX-Test = "1"\n\n[mcp_servers.other]\ncommand = "x"\n`);
  assert.equal(mcpRegistered("codex", { home: chome, env: cenv }), "");
  await setup("codex", { home: chome, env: cenv, exec: async () => {}, service: false });
  const toml = readFileSync(join(cenv.CODEX_HOME, "config.toml"), "utf8");
  assert.doesNotMatch(toml, /url = |http_headers/);
  assert.match(toml, /^model = "gpt-5"\n\n\[mcp_servers\.other\]\ncommand = "x"\n\n\[mcp_servers\.parallelpreview\]\ncommand = /);
  assert.equal(mcpRegistered("codex", { home: chome, env: cenv }), "parallelpreview");

  // Cursor: the URL entry is replaced, the other server kept.
  const uhome = tmp();
  mkdirSync(join(uhome, ".cursor"), { recursive: true });
  writeFileSync(join(uhome, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { parallelpreview: { url: URL }, other: { command: "x" } } }));
  await setup("cursor", { home: uhome, env: cenv, exec: async () => {} });
  const cursor = JSON.parse(readFileSync(join(uhome, ".cursor", "mcp.json"), "utf8"));
  assert.equal(cursor.mcpServers.other.command, "x");
  assert.ok(cursor.mcpServers.parallelpreview.command && !cursor.mcpServers.parallelpreview.url);
});

test("uninstall takes the hooks and the service back and keeps other settings", async () => {
  const home = tmp(), env = { CLAUDE_CONFIG_DIR: join(home, ".claude"), PSBX_FEEDBACK_DIR: join(home, "fb"), PATH: "/usr/bin" };
  mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(join(env.CLAUDE_CONFIG_DIR, "settings.json"), JSON.stringify({ model: "x", hooks: { PostToolUse: [{ matcher: "Bash", hooks: [] }] } }));
  await setup("claude-code", { home, env, exec: async () => {}, platform: "linux" });
  const prev = process.env.CLAUDE_CONFIG_DIR, prevFb = process.env.PSBX_FEEDBACK_DIR, prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR; process.env.PSBX_FEEDBACK_DIR = env.PSBX_FEEDBACK_DIR; delete process.env.XDG_CONFIG_HOME;
  try {
    const out = [];
    assert.equal(await installMain(["uninstall", "claude-code", "--home", home], { print: (s) => out.push(s), exec: async () => {} }), 0);
    const settings = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR, "settings.json"), "utf8"));
    assert.equal(settings.model, "x");
    assert.deepEqual(settings.hooks, { PostToolUse: [{ matcher: "Bash", hooks: [] }] });
    assert.equal(existsSync(resumeConsentFile(env.PSBX_FEEDBACK_DIR)), false);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    if (prevFb === undefined) delete process.env.PSBX_FEEDBACK_DIR; else process.env.PSBX_FEEDBACK_DIR = prevFb;
    if (prevXdg !== undefined) process.env.XDG_CONFIG_HOME = prevXdg;
  }
});

test("the service keeps a relay for every signed-in account with an open review, and its unit runs this release", async () => {
  const dir = tmp();
  await route(dir, { env: {} }).trackReview({ boxId: "box1", reviewId: "rev1", clientName: "claude-code" });
  await route(dir).trackReview({ boxId: "box2", reviewId: "review2", clientName: "claude-code" });
  const oauth = credOf(dir);
  assert.deepEqual(pendingCredentials(dir), [oauth], "an API key is not on disk: only signed-in accounts");
  const stop = new AbortController(), spawned = [];
  await runService({ dir, env: { PATH: "/usr/bin" }, everyMs: 10, signal: stop.signal, print: () => {}, spawnRelay: async ({ credKey }) => { spawned.push(credKey); stop.abort(); return { started: true, pid: 1 }; } });
  assert.deepEqual(spawned, [oauth]);
  assert.deepEqual(serviceArgs("/u/.npm/_npx/abc/node_modules/parallelpreview-mcp/index.mjs", "/opt/node/bin/node").slice(1), ["-y", `parallelpreview-mcp@${VERSION}`, "service"]);
  assert.deepEqual(serviceArgs("/src/pkg/index.mjs", "/bin/node"), ["/bin/node", "/src/pkg/index.mjs", "service"]);
  const plist = serviceUnit({ platform: "darwin", home: "/h", args: ["/bin/node", "/a&b/index.mjs", "service"], env: { PATH: "/p" }, dir: "/fb" });
  assert.match(plist.content, /<string>\/a&amp;b\/index\.mjs<\/string>/);
  assert.match(plist.content, /<key>KeepAlive<\/key><true\/>/);
  assert.equal(serviceUnit({ platform: "win32" }), null);
  // One service per feedback directory: the default one keeps the plain name, another gets its own, and its relays
  // sign in where the adapter did.
  assert.deepEqual(serviceName("/h/.cache/parallelsandbox/feedback", "/h"), { label: "com.parallelpreview.feedback", unit: "parallelpreview-feedback.service" });
  const other = serviceUnit({ platform: "darwin", home: "/h", args: ["/bin/node", "/x/index.mjs", "service"], env: { PATH: "/p", PARALLELSANDBOX_AUTH_DIR: "/t/auth" }, dir: "/t/fb" });
  assert.match(other.file, /^\/h\/Library\/LaunchAgents\/com\.parallelpreview\.feedback\.[0-9a-f]{8}\.plist$/);
  assert.match(other.content, /<key>PARALLELSANDBOX_AUTH_DIR<\/key><string>\/t\/auth<\/string>/);
  assert.doesNotMatch(plist.content, /PARALLELSANDBOX_AUTH_DIR/);
  assert.match(serviceUnit({ platform: "linux", home: "/h", args: ["/bin/node", "/x/index.mjs", "service"], env: { PATH: "/p" }, dir: "/t/fb" }).file, /parallelpreview-feedback-[0-9a-f]{8}\.service$/);
  assert.ok(readdirSync(dir).length > 0);
});

test("a service an earlier release installed is not installed: install puts this release in its place", async () => {
  const home = tmp(), dir = join(home, "fb"), env = { PSBX_FEEDBACK_DIR: dir, PATH: "/usr/bin" };
  const npx = (release) => ["/opt/node/bin/npx", "-y", `parallelpreview-mcp@${release}`, "service"];
  const exec = async () => {};
  await installService({ hosts: ["codex"], home, env, platform: "darwin", args: npx("0.9.2"), exec, uid: 501 });
  assert.equal(serviceAgreed({ home, env, platform: "darwin" }), true);
  assert.equal(serviceInstalled({ home, env, platform: "darwin", args: npx("0.9.2") }), true);
  assert.equal(serviceInstalled({ home, env, platform: "darwin", args: npx(VERSION) }), false, "the unit runs 0.9.2");
  const plan = setupPlan("codex", { home, env, platform: "darwin", args: npx(VERSION) });
  assert.deepEqual(plan.map((p) => [p.step, p.done]), [["mcp", false], ["hooks", true], ["service", false]]);
  assert.match(plan[2].text, /replacing the one an earlier ParallelPreview release set up/);
  assert.doesNotMatch(setupInstructions({ home, env, platform: "darwin" }), /Codex, for feedback/, "agreed once: the adapter keeps it on its release");
});

test("an adapter of a newer release moves the agreed service to it, keeping the rest of the unit", async () => {
  const home = tmp(), dir = join(home, "fb");
  const npx = (release) => ["/opt/node/bin/npx", "-y", `parallelpreview-mcp@${release}`, "service"];
  const ran = [];
  const exec = async (cmd, args) => { ran.push([cmd, ...args].join(" ")); };
  const restart = (commands) => { for (const [cmd, args] of commands) ran.push([cmd, ...args].join(" ")); };
  // Installed from a terminal with its PATH; the adapter that upgrades runs with another one.
  await installService({ hosts: ["claude-code", "codex"], home, env: { PSBX_FEEDBACK_DIR: dir, PATH: "/terminal/bin:/usr/bin" }, platform: "darwin", args: npx("0.9.2"), exec, uid: 501 });
  const consentedAt = readJson(resumeConsentFile(dir)).consentedAt;
  const adapter = { home, env: { PSBX_FEEDBACK_DIR: dir, PATH: "/app/bin" }, platform: "darwin", restart, uid: 501 };
  ran.length = 0;
  assert.equal(await upgradeService({ ...adapter, args: npx("0.9.1") }), null, "never back to an older release");
  assert.deepEqual(await upgradeService({ ...adapter, args: npx(VERSION) }), { from: "0.9.2", to: VERSION });
  const { file: unitFile } = serviceUnit({ home, env: adapter.env, platform: "darwin" }), { label } = serviceName(dir, home);
  const unit = readFileSync(unitFile, "utf8");
  assert.match(unit, new RegExp(`<string>parallelpreview-mcp@${VERSION.replace(/\./g, "\\.")}</string>`));
  assert.doesNotMatch(unit, /parallelpreview-mcp@0\.9\.2/);
  assert.match(unit, /<key>PATH<\/key><string>\/terminal\/bin:\/usr\/bin<\/string>/, "the PATH the install wrote");
  assert.deepEqual(readJson(resumeConsentFile(dir)), { consentedAt, version: VERSION, hosts: ["claude-code", "codex"] });
  assert.deepEqual(ran, [`launchctl bootout gui/501/${label}`, `launchctl bootstrap gui/501 ${unitFile}`]);
  assert.equal(serviceInstalled({ ...adapter, args: npx(VERSION) }), true);
  assert.equal(await upgradeService({ ...adapter, args: npx(VERSION) }), null, "already on this release");
  // Without consent nothing is touched; another adapter that holds the lock does it.
  const other = tmp();
  assert.equal(await upgradeService({ home: other, env: { PSBX_FEEDBACK_DIR: join(other, "fb") }, platform: "darwin", args: npx(VERSION), restart }), null);
  await installService({ hosts: ["codex"], home: other, env: { PSBX_FEEDBACK_DIR: join(other, "fb"), PATH: "/p" }, platform: "linux", args: npx("0.9.2"), exec, uid: 501 });
  writeFileSync(join(paths(join(other, "fb")).run, "service-upgrade.lock"), "1");
  assert.equal(await upgradeService({ home: other, env: { PSBX_FEEDBACK_DIR: join(other, "fb"), PATH: "/p" }, platform: "linux", args: npx(VERSION), restart }), null, "another adapter is at it");
  const stale = new Date(Date.now() - 120_000);
  utimesSync(join(paths(join(other, "fb")).run, "service-upgrade.lock"), stale, stale);
  assert.deepEqual(await upgradeService({ home: other, env: { PSBX_FEEDBACK_DIR: join(other, "fb"), PATH: "/p" }, platform: "linux", args: npx(VERSION), restart }), { from: "0.9.2", to: VERSION }, "a lock left for a minute is taken over");
  assert.match(readFileSync(serviceUnit({ home: other, env: { PSBX_FEEDBACK_DIR: join(other, "fb"), PATH: "/p" }, platform: "linux" }).file, "utf8"), new RegExp(`^ExecStart=.*parallelpreview-mcp@${VERSION.replace(/\./g, "\\.")}`, "m"));
});

test("launchd bootstrap is tried again while the instance bootout stopped is still going away", async () => {
  const home = tmp(), dir = join(home, "fb");
  let bootstraps = 0;
  const exec = async (cmd, args) => { if (args[0] === "bootstrap" && ++bootstraps < 3) throw Object.assign(new Error("failed"), { stderr: "Bootstrap failed: 5: Input/output error" }); };
  await installService({ hosts: ["codex"], home, env: { PSBX_FEEDBACK_DIR: dir, PATH: "/p" }, platform: "darwin", args: ["/bin/node", "/x/index.mjs", "service"], exec, uid: 501 });
  assert.equal(bootstraps, 3);
  const never = async (cmd, args) => { if (args[0] === "bootstrap") throw Object.assign(new Error("failed"), { stderr: "Bootstrap failed: 5: Input/output error" }); };
  await assert.rejects(installService({ hosts: ["codex"], home, env: { PSBX_FEEDBACK_DIR: dir, PATH: "/p" }, platform: "darwin", args: ["/bin/node", "/x/index.mjs", "service"], exec: never, uid: 501 }), /Bootstrap failed/);
});

test("the restart an upgrade asks for runs in a shell of its own, retrying each command, and outlives the adapter", async () => {
  const seen = [];
  const spawnImpl = (cmd, args, options) => { seen.push({ cmd, args, options }); return { unref: () => seen.push("unref") }; };
  restartApart([["launchctl", ["bootout", "gui/501/x"], true], ["launchctl", ["bootstrap", "gui/501", "/a b/x.plist"], false, 20]], { spawnImpl });
  assert.equal(seen[0].cmd, "/bin/sh");
  assert.deepEqual(seen[0].options, { detached: true, stdio: "ignore" }, "its own session: the service's bootout does not end it");
  assert.equal(seen[1], "unref", "the adapter does not wait for it");
  assert.match(seen[0].args[1], /'launchctl' 'bootout' 'gui\/501\/x'[^\n]*\[ "\$n" -gt 0 \][\s\S]*'launchctl' 'bootstrap' 'gui\/501' '\/a b\/x\.plist'[^\n]*\[ "\$n" -gt 20 \]/);
  // For real: the second command fails twice before it goes through, and the shell finishes after this call returned.
  const dir = tmp(), count = join(dir, "count"), first = join(dir, "first");
  restartApart([["/bin/sh", ["-c", `echo one > '${first}'`], true], ["/bin/sh", ["-c", `c=$(cat '${count}' 2>/dev/null || echo 0); echo $((c+1)) > '${count}'; [ "$c" -ge 2 ]`], false, 20]]);
  for (let i = 0; i < 60 && readFileSync(count, { flag: "a+" }).toString().trim() !== "3"; i++) await sleep(100);
  assert.equal(readFileSync(first, "utf8").trim(), "one");
  assert.equal(readFileSync(count, "utf8").trim(), "3");
});

// ---------- a follow-up is in a conversation once ----------
const journalOf = (dir) => { const name = readdirSync(paths(dir).journal).find((n) => n.endsWith(".json")); return { path: join(paths(dir).journal, name), value: readJson(join(paths(dir).journal, name)) }; };
const followUpLine = (uuid, parentUuid, text) => JSON.stringify({ parentUuid, type: "user", uuid, sessionId: S, message: { role: "user", content: text } });

test("a continued turn that fails after its message reached the transcript keeps it there once: nothing hands it over again, and the next try takes the failed turn's place", async () => {
  const { dir, transcriptPath } = await claudeConversation();
  const be = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  const starts = [];
  let exit;
  const resumer = { blocker: async () => "", start: (inv, { onExit }) => { starts.push(inv); exit = onExit; return 7; } };
  const relay = () => runRelay({ dir, credKey: credOf(dir), fetchImpl: be.fetchImpl, once: true, print: () => {}, hostGraceMs: 0, waiting: async () => false, resumer });
  await relay();
  assert.equal(starts.length, 1);
  const text = JSON.parse(starts[0].stdin).message.content;
  assert.ok(!starts[0].args.includes("--resume-session-at"), "a first try resumes the whole conversation");
  // Claude Code wrote the message, then the turn failed (signed out, API error, the computer went to sleep).
  writeFileSync(transcriptPath, `${followUpLine("u1", null, "make the button blue")}\n${followUpLine("u2", "u1", text)}\n{"type":"assistant","uuid":"u3","parentUuid":"u2","isApiErrorMessage":true}\n`);
  exit(1);
  assert.equal(mailFor({ dir, host: "claude-code", session: S }).length, 0, "the message is in the conversation: it is not waiting in the mailbox");
  let err = "";
  assert.equal(await runHook({ host: "claude-code", dir, env: { CLAUDE_CODE_SESSION_ID: S }, foreground: async () => true, raw: { hook_event_name: "SessionStart", source: "resume", session_id: S }, err: (x) => { err += x; } }), 0);
  assert.equal(err, "", "opening the conversation does not bring it a second time");
  assert.deepEqual(journalOf(dir).value.resume.replace, { uuid: "u2", parentUuid: "u1" });
  await relay();
  assert.equal(starts.length, 1, "the next try waits for its time");
  const j = journalOf(dir);
  writeJson(j.path, { ...j.value, resume: { ...j.value.resume, nextAt: 0 } });
  await relay();
  assert.equal(starts.length, 2);
  const again = starts[1].args;
  assert.deepEqual(again.slice(again.indexOf("--resume-session-at"), again.indexOf("--resume-session-at") + 4), ["--resume-session-at", "u1", "--resume-drops-turn", "u2"], "it resumes before the failed turn and drops it");
  assert.equal(JSON.parse(starts[1].stdin).message.content, text);
  // The person wrote to the conversation after the failed turn: Claude Code refuses to drop it, and it stays.
  writeFileSync(resumeLogFile(dir, "claude-code", S), `${DROP_REFUSED} the discarded range holds a later prompt\n`);
  exit(1);
  assert.equal(journalOf(dir).value.resume.over, true);
  const k = journalOf(dir);
  writeJson(k.path, { ...k.value, resume: { ...k.value.resume, nextAt: 0 } });
  await relay(); await relay();
  assert.equal(starts.length, 2, "never sent again");
  assert.equal(mailFor({ dir, host: "claude-code", session: S }).length, 0);
});

test("a retried turn that succeeds ends the retries", async () => {
  const { dir, transcriptPath } = await claudeConversation();
  const be = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  const starts = [];
  let exit;
  const resumer = { blocker: async () => "", start: (inv, { onExit }) => { starts.push(inv); exit = onExit; return 7; } };
  const relay = () => runRelay({ dir, credKey: credOf(dir), fetchImpl: be.fetchImpl, once: true, print: () => {}, hostGraceMs: 0, waiting: async () => false, resumer, resumeRetryMs: [0] });
  await relay();
  writeFileSync(transcriptPath, `${followUpLine("u1", null, "hi")}\n${followUpLine("u2", "u1", JSON.parse(starts[0].stdin).message.content)}\n`);
  exit(1);
  for (let i = 0; i < 3 && starts.length < 2; i++) await relay();
  assert.equal(starts.length, 2);
  exit(0);
  assert.equal(journalOf(dir).value.resume, undefined);
  await relay(); await relay();
  assert.equal(starts.length, 2);
});

test("the follow-up is found only as the message itself in a Claude Code transcript", () => {
  const dir = tmp(), event = { boxId: "box1", reviewId: "rev1", reportId: RID }, text = followUpText(event);
  const claude = join(dir, "c.jsonl");
  writeFileSync(claude, [followUpLine("a", null, "hi"), JSON.stringify({ type: "user", uuid: "b", parentUuid: "a", message: { role: "user", content: [{ type: "tool_result", content: `quoted: ${text}` }] } })].join("\n"));
  assert.equal(followUpEntry(claude, event), null, "a tool result quoting it is not the message");
  writeFileSync(claude, [followUpLine("a", null, "hi"), followUpLine("b", "a", text), followUpLine("c", "a", text)].join("\n"));
  assert.deepEqual(followUpEntry(claude, event), { uuid: "c", parentUuid: "a" }, "the latest try");
});

// ---------- earlier hooks next to these ----------
// What parallelsandbox-mcp 0.8.x wrote into each client's settings.
const EARLIER = {
  "claude-code": { PostToolUse: [{ matcher: "mcp__.*__sandbox_(review|report|draft|architecture|schema)", hooks: [{ type: "command", command: "npx -y parallelsandbox-mcp hook --host claude-code", timeout: 604800, asyncRewake: true }] }],
    SessionStart: [{ hooks: [{ type: "command", command: "npx -y parallelsandbox-mcp hook --host claude-code", timeout: 604800, asyncRewake: true }] }, { hooks: [{ type: "command", command: "/usr/bin/python3 /x/board hook --scope user", timeout: 5 }] }] },
  codex: { PostToolUse: [{ matcher: "mcp__.*__sandbox_(review|report|draft)", hooks: [{ type: "command", command: "npx -y parallelsandbox-mcp hook --host codex", timeout: 30 }] }],
    Stop: [{ hooks: [{ type: "command", command: "npx -y parallelsandbox-mcp hook --host codex", timeout: 1800, statusMessage: "ParallelSandbox: checking for App feedback" }] }] },
  cursor: { afterMCPExecution: [{ command: "npx -y parallelsandbox-mcp hook --host cursor", timeout: 30 }], stop: [{ command: "npx -y parallelsandbox-mcp hook --host cursor", timeout: 1800, loop_limit: 20 }] },
  gemini: { AfterTool: [{ matcher: "sandbox_(review|draft)", hooks: [{ type: "command", command: "npx -y parallelsandbox-mcp hook --host gemini", timeout: 30000 }] }], AfterAgent: [{ hooks: [{ type: "command", command: "npx -y parallelsandbox-mcp hook --host gemini", timeout: 1800000 }] }] },
};
const hookFile = (host, home) => ({ "claude-code": join(home, ".claude", "settings.json"), codex: join(home, ".codex", "hooks.json"), cursor: join(home, ".cursor", "hooks.json"), gemini: join(home, ".gemini", "settings.json") })[host];
const commandsIn = (file) => JSON.stringify(JSON.parse(readFileSync(file, "utf8")).hooks).match(/"command":"[^"]*"/g) || [];

test("which release a hook command runs", () => {
  assert.equal(hookCommandVersion("npx -y parallelsandbox-mcp hook --host claude-code"), "0.8");
  assert.equal(hookCommandVersion("npx -y parallelpreview-mcp@0.9.1 hook --host codex"), "0.9.1");
  assert.equal(hookCommandVersion(`npx -y parallelpreview-mcp@${VERSION} hook --host claude-code --source plugin`), VERSION);
  assert.equal(hookCommandVersion("npx -y parallelpreview-mcp hook --host cursor"), "", "unpinned: the latest");
  const pkg = new URL("./index.mjs", import.meta.url).pathname;
  assert.equal(hookCommandVersion(`"/usr/bin/node" "${pkg}" hook --host claude-code`), VERSION, "a checkout: its package.json");
  assert.equal(isEarlierHook(EARLIER.cursor.stop[0]), true);
  assert.equal(isEarlierHook({ hooks: [{ command: "npx -y parallelpreview-mcp hook --host codex" }] }), false);
  assert.equal(isEarlierHook(EARLIER["claude-code"].SessionStart[1]), false, "not ours");
});

test("install replaces the hooks an earlier release wrote, for every client, and keeps the person's other hooks", async () => {
  for (const host of ["claude-code", "codex", "cursor", "gemini"]) {
    const home = tmp(), env = { CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"), PSBX_FEEDBACK_DIR: join(home, "fb"), PATH: "/usr/bin" };
    mkdirSync(dirname(hookFile(host, home)), { recursive: true });
    writeFileSync(hookFile(host, home), JSON.stringify({ ...(host === "cursor" ? { version: 1 } : { model: "x" }), hooks: EARLIER[host] }));
    assert.equal(hooksInstalled(host, { home, env }), host === "codex", `${host}: an earlier set is not set up (Codex needs none)`);
    const plan = setupPlan(host, { home, env, service: false });
    assert.match(plan.find((p) => p.step === "hooks").text, host === "codex" ? /Codex needs none .* are taken out/ : /replacing the ones an earlier ParallelPreview release put there/);
    await setup(host, { home, env, exec: async () => {}, service: false, command: "npx -y parallelpreview-mcp" });
    const commands = commandsIn(hookFile(host, home));
    assert.ok(!commands.some((c) => c.includes("parallelsandbox-mcp")), `${host}: the earlier hooks are gone`);
    assert.equal(commands.filter((c) => c.includes(`parallelpreview-mcp hook --host ${host}`)).length, host === "codex" ? 0 : 2, `${host}: one current set`);
    if (host === "claude-code") assert.ok(commands.some((c) => c.includes("board hook")), "the person's own hooks stay");
    assert.equal(hookSets(host, { home, env }).length, host === "codex" ? 0 : 1);
    assert.equal(setupPlan(host, { home, env, service: false }).find((p) => p.step === "hooks").done, true);
  }
});

test("with the plugin bringing the hooks, install takes the settings' copy out, earlier or current", async () => {
  for (const copy of [EARLIER["claude-code"], { SessionStart: [{ hooks: [{ type: "command", command: "npx -y parallelpreview-mcp hook --host claude-code", asyncRewake: true, timeout: 604800 }] }] }]) {
    const { home, env } = pluginHome();
    const file = join(home, ".claude", "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), hooks: copy }));
    assert.equal(hooksInstalled("claude-code", { home, env }), false);
    assert.match(installNote("claude-code", { home, env }).usage, /install claude-code --yes/);
    const step = setupPlan("claude-code", { home, env, service: false }).find((p) => p.step === "hooks");
    assert.match(step.text, /the ParallelPreview plugin brings them; the ParallelPreview hooks in .* are taken out/);
    await setup("claude-code", { home, env, exec: async () => {}, service: false });
    const settings = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(!JSON.stringify(settings.hooks || {}).includes("hook --host claude-code"));
    assert.equal(settings.enabledPlugins["parallelpreview@parallelpreview"], true);
    assert.deepEqual(hookSets("claude-code", { home, env }).map((s) => s.source), ["plugin"]);
    assert.equal(hooksInstalled("claude-code", { home, env }), true);
  }
});

test("when Claude Code runs two sets, one waits: an earlier one if there is one, else the plugin's; the others record and end", async () => {
  const wait = async ({ settingsHooks, source, mail = true }) => {
    const { home, env: base } = pluginHome();
    const file = join(home, ".claude", "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), hooks: settingsHooks }));
    const dir = tmp(), env = { CLAUDE_CODE_SESSION_ID: S, CLAUDE_CONFIG_DIR: base.CLAUDE_CONFIG_DIR };
    await route(dir).trackReview({ boxId: "box1", reviewId: "rev1", clientName: "claude-code" });
    attachReview({ dir, host: "claude-code", session: S, boxId: "box1", reviewId: "rev1" });
    if (mail) { const box = join(paths(dir).mail, sessionKey("claude-code", S)); mkdirSync(box, { recursive: true }); writeJson(join(box, "ev1.json"), { eventId: "ev1", boxId: "box1", reviewId: "rev1", reportId: RID, text: "follow-up", at: Date.now() }); }
    const logs = [];
    const code = await runHook({ host: "claude-code", dir, env, source, foreground: async () => true, log: (l) => logs.push(l), err: () => {},
      raw: { hook_event_name: "SessionStart", source: "resume", session_id: S, cwd: tmp(), transcript_path: join(tmp(), `${S}.jsonl`) } });
    return { code, logs, info: readResumeInfo(dir, "claude-code", S), lock: existsSync(waiterPidFile(dir, "claude-code", S)), mailLeft: mailFor({ dir, host: "claude-code", session: S }).length };
  };
  const behindEarlier = await wait({ settingsHooks: EARLIER["claude-code"], source: "plugin" });
  assert.deepEqual([behindEarlier.code, behindEarlier.lock, behindEarlier.mailLeft], [0, false, 1], "the earlier release's waiter takes it, not this one");
  assert.ok(behindEarlier.info, "how to continue the conversation is still recorded");
  assert.match(behindEarlier.logs.join("\n"), /an earlier release; npx -y parallelpreview-mcp install claude-code replaces them/);
  const copy = { SessionStart: [{ hooks: [{ type: "command", command: "npx -y parallelpreview-mcp hook --host claude-code", asyncRewake: true, timeout: 604800 }] }] };
  const settingsCopy = await wait({ settingsHooks: copy, source: "" });
  assert.deepEqual([settingsCopy.code, settingsCopy.mailLeft], [0, 1], "the settings' copy stands back for the plugin's");
  const plugin = await wait({ settingsHooks: copy, source: "plugin" });
  assert.deepEqual([plugin.code, plugin.mailLeft], [2, 0], "the plugin's hook hands it over, once");
  const alone = await wait({ settingsHooks: {}, source: "plugin" });
  assert.equal(alone.code, 2);
});

test("the relay does not continue a conversation whose settings hold an earlier hook: it would wait inside the continued turn", async () => {
  const { dir, project } = await claudeConversation();
  const info = readResumeInfo(dir, "claude-code", S);
  const configDir = tmp();
  writeFileSync(join(configDir, "settings.json"), JSON.stringify({ hooks: EARLIER["claude-code"] }));
  writeJson(join(paths(dir).run, `resume-${sessionKey("claude-code", S)}.json`), { ...info, configDir });
  assert.equal(await resumeBlocker(readResumeInfo(dir, "claude-code", S), { list: async () => [] }), "earlier_hooks");
  writeJson(join(paths(dir).run, `resume-${sessionKey("claude-code", S)}.json`), info);
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ hooks: EARLIER["claude-code"] }));
  assert.equal(await resumeBlocker(info, { list: async () => [] }), "earlier_hooks", "the project's settings too");
  const be = backend([{ boxId: "box1", reviewId: "rev1", reportId: RID }]);
  const logs = [], started = [];
  await runRelay({ dir, credKey: credOf(dir), fetchImpl: be.fetchImpl, once: true, print: (...a) => logs.push(a.join(" ")), hostGraceMs: 0, waiting: async () => false,
    resumer: { blocker: (i) => resumeBlocker(i, { list: async () => [] }), start: (inv) => { started.push(inv); return 1; } } });
  assert.equal(started.length, 0);
  assert.deepEqual(be.host, [[RID, "host_inactive"]]);
  assert.ok(logs.some((l) => /earlier ParallelPreview hook .* install claude-code replaces it/.test(l)));
});

test("a conversation started with --setting-sources is continued with them, and only the hooks of those sources count", async () => {
  const { dir, project } = await claudeConversation();
  // The person's user settings hold an earlier release's hooks; this conversation does not load them.
  const configDir = tmp();
  writeFileSync(join(configDir, "settings.json"), JSON.stringify({ hooks: EARLIER["claude-code"] }));
  const raw = { hook_event_name: "SessionStart", source: "startup", session_id: S, cwd: project, transcript_path: readResumeInfo(dir, "claude-code", S).transcript };
  const env = { CLAUDE_CODE_SESSION_ID: S, CLAUDE_CONFIG_DIR: configDir, CLAUDE_PID: "4321" };
  const box = join(paths(dir).mail, sessionKey("claude-code", S));
  mkdirSync(box, { recursive: true });
  writeJson(join(box, "ev1.json"), { eventId: "ev1", boxId: "box1", reviewId: "rev1", reportId: RID, text: "follow-up", at: Date.now() });
  const argsOf = async (pid) => (pid === 4321 ? ["claude", "-p", "--setting-sources", "project,local", "--input-format", "stream-json"] : []);
  const code = await runHook({ host: "claude-code", dir, env, raw, foreground: async () => false, settingSources: ({ env: e }) => claudeSettingSources({ env: e, argsOf }), log: () => {}, err: () => {} });
  assert.equal(code, 2, "the user settings' earlier hooks are not this conversation's: its own hook hands the follow-up over");
  const info = readResumeInfo(dir, "claude-code", S);
  assert.equal(info.settingSources, "project,local");
  assert.equal(await resumeBlocker(info, { list: async () => [] }), "", "nor do they keep the relay from continuing it");
  const inv = claudeInvocation(info, "hi");
  assert.deepEqual(inv.args.slice(inv.args.indexOf("--setting-sources"), inv.args.indexOf("--setting-sources") + 2), ["--setting-sources", "project,local"]);
  assert.equal(await claudeSettingSources({ env: { CLAUDE_PID: "1234" }, argsOf: async () => ["claude", "--setting-sources=user,project"] }), "user,project");
  assert.equal(await claudeSettingSources({ env: {}, argsOf }), "");
  // Started with every source, the same conversation counts them and stands back.
  const all = await resumeBlocker({ ...info, settingSources: undefined }, { list: async () => [] });
  assert.equal(all, "earlier_hooks");
});
