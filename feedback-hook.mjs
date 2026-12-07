// Host hook for App feedback (see feedback-relay.mjs). One script, four hosts:
//   claude-code  PostToolUse / SessionStart with asyncRewake: waits in the background and
//                wakes the idle conversation by exiting 2 with the follow-up on stderr.
//                `claude -p "<prompt>"` runs the same hook in the foreground instead: the tool
//                result waits for it, so there only a fresh review waits for the person.
//                Claude Desktop keeps feedback under its own conversation name, which a rewind does
//                not change (see desktopConversation).
//   cursor       afterMCPExecution attaches the review; stop returns {followup_message}.
//   gemini       AfterTool attaches the review; AfterAgent returns {decision:"block", reason}.
//   codex        PostToolUse attaches the review to its thread (session_id is the thread id); Stop returns
//                {decision:"block", reason}, which Codex hands to the same turn as the next prompt. Codex Desktop
//                does not start a turn from codex queue on its own, so this hook is how feedback reaches it.
// Cursor, Gemini and Codex have no idle wake: their end-of-turn hook holds for a bounded time right
// after a review was requested, and otherwise hands over waiting feedback at the next turn end.
// Claude Code and Codex hooks also record how their conversation is continued once it is not running
// (feedback-resume.mjs). A turn the relay continued that way (PSBX_RESUMED_TURN) attaches its reviews and waits for
// nothing: it ends, and the relay continues the conversation again when the next feedback comes.
// When Claude Code runs more than one set of these hooks (the plugin's next to a copy in the settings, or one from an
// earlier release), only one of them waits (feedback-hook-settings.mjs); the others attach and record, and end.
import { execFile } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { claudeResumeInfo, codexResumeInfo, recordResumeInfo } from "./feedback-resume.mjs";
import { hookSets, waitingSet } from "./feedback-hook-settings.mjs";
import { alive, attachReview, attachSiblings, parentOf, defaultFeedbackDir, dirWatch, isDesignVersion, mailFor, orNull, paths, privateDir, readJson, sessionExpectsFeedback, sessionKey, takeMail, ticketKey, waiterPidFile, waiterRunning } from "./feedback-relay.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REVIEW_TOOL = /sandbox_(review|draft)$/;

// sandbox_review results are MCP content; the JSON payload may sit in text blocks, nested
// objects or a JSON string, depending on the host.
function reviewPayload(value, depth = 0) {
  if (depth > 6 || value == null) return null;
  if (typeof value === "string") {
    const s = value.trim();
    try { if (s.startsWith("{") || s.startsWith("[")) return reviewPayload(JSON.parse(s), depth + 1); } catch { /* try the embedded object below */ }
    // Some hosts wrap tool text, e.g. Gemini CLI's <untrusted_context>…</untrusted_context>.
    const start = s.indexOf("{"), end = s.lastIndexOf("}");
    if (start < 0 || end <= start || (start === 0 && end === s.length - 1)) return null;
    try { return reviewPayload(JSON.parse(s.slice(start, end + 1)), depth + 1); } catch { return null; }
  }
  if (Array.isArray(value)) { for (const v of value) { const r = reviewPayload(v, depth + 1); if (r) return r; } return null; }
  if (typeof value === "object") {
    if (typeof value.reviewId === "string" && value.ok !== false && /^[A-Za-z0-9_-]{6,128}$/.test(value.reviewId)) return value;
    for (const v of Object.values(value)) { const r = reviewPayload(v, depth + 1); if (r) return r; }
  }
  return null;
}

export const reviewFromResult = (value) => reviewPayload(value)?.reviewId || "";

// A review result that already carries the report (outcome "report") or ended the round leaves nothing to wait for.
export function reviewAwaitsPerson(value) {
  const r = reviewPayload(value);
  return !!r && (r.outcome === undefined || r.outcome === "timed_out" || r.outcome === "wait_cancelled");
}

const parseMaybe = (v) => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } };

// Normalizes each host's hook input to {session, tool, input, result}.
export function hookInput(host, raw) {
  if (host === "cursor") return { session: raw.conversation_id, tool: raw.tool_name, input: parseMaybe(raw.tool_input), result: parseMaybe(raw.result_json), status: raw.status };
  return { session: raw.session_id, tool: raw.tool_name, input: parseMaybe(raw.tool_input), result: raw.tool_response ?? raw.tool_result, source: raw.source };
}

// A design version needs no box id; a review card is keyed by the box it was opened on.
export function attachFromTool({ dir, host, input }) {
  if (!REVIEW_TOOL.test(input.tool || "")) return false;
  const reviewId = reviewFromResult(input.result);
  const boxId = isDesignVersion(reviewId) ? undefined : input.input?.id;
  if (!reviewId || (!isDesignVersion(reviewId) && typeof boxId !== "string")) return false;
  return attachReview({ dir, host, session: input.session, boxId, reviewId });
}

// A bounded end-of-turn hold only right after a review was attached and before any report came.
export function shouldHold({ dir, host, session, holdMs, now = Date.now() }) {
  const p = paths(dir);
  for (const name of orNull(() => readdirSync(p.attach)) || []) {
    const a = orNull(() => readJson(join(p.attach, name)));
    if (!a || a.host !== host || a.session !== session || now - a.at > holdMs) continue;
    if (a.delivered) continue;
    return true;
  }
  return false;
}

function markDelivered(dir, mail) {
  const p = paths(dir);
  const file = join(p.attach, `${ticketKey(mail.boxId, mail.reviewId)}.json`);
  const a = orNull(() => readJson(file));
  if (a && !a.delivered) writeFileSync(file, JSON.stringify({ ...a, delivered: Date.now() }), { mode: 0o600 });
}

// A waiter whose host process is gone must never take a follow-up it cannot hand over.
// Hooks may run under an intermediate shell, so the parent and grandparent are both checked.
export const hostGone = (ancestors) => ancestors.length > 0 && (process.ppid !== ancestors[0] || ancestors.some((pid) => !alive(pid)));

// A waiter polls every second for as long as its conversation lives, so it looks at the attach files and its mailbox
// again only when their directories changed: reading every attach file each second, 22 waiters on a Mac took 38% of a
// core (11/6).
async function waitForMail({ dir, host, session, also = [], until, by, ancestors = [], holdWhile }) {
  const p = paths(dir), sessions = [session, ...also];
  const reviewsChanged = dirWatch([p.attach, p.tickets]), mailChanged = dirWatch(sessions.map((s) => join(p.mail, sessionKey(host, s))));
  for (;;) {
    if (hostGone(ancestors)) return null;
    const reviews = reviewsChanged();
    if (reviews) attachSiblings({ dir, host, session });
    if (mailChanged()) for (const entry of sessions.flatMap((s) => mailFor({ dir, host, session: s }))) {
      if (takeMail(entry, by)) { markDelivered(dir, entry.mail); return entry.mail; }
    }
    // A Codex Stop hook lets its turn end once every review it held for was handed to the thread through codex queue.
    if (reviews && holdWhile && !holdWhile()) return null;
    if (Date.now() >= until) return null;
    await sleep(Math.min(1000, until - Date.now()));
  }
}

// The hook's parent and, when there is one, its grandparent (the host behind `sh -c`).
export async function hostAncestors(ps = parentOf) {
  const chain = [];
  let pid = process.ppid;
  for (let i = 0; i < 2 && pid > 1; i++) {
    chain.push(pid);
    pid = (await ps(pid).catch(() => null))?.ppid ?? 0;
  }
  return chain;
}

// Print mode with a text prompt (`claude -p "…"`) runs asyncRewake hooks in the foreground; stream-json
// input (the desktop app, SDKs) and the interactive CLI run them in the background.
export function foregroundHookArgs(args) {
  if (!args.some((a) => a === "-p" || a === "--print")) return false;
  return !args.some((a, i) => a === "--input-format=stream-json" || (a === "--input-format" && args[i + 1] === "stream-json"));
}

async function commandArgs(pid) {
  if (process.platform === "win32") return [];
  if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  const { stdout } = await promisify(execFile)("ps", ["-ww", "-o", "command=", "-p", String(pid)]);
  return stdout.trim().split(/\s+/);
}

// Claude Code names its own pid in CLAUDE_PID; older versions are found among the hook's ancestors
// (npx and a shell may sit in between).
export async function hostRunsHookInForeground({ env = process.env, argsOf = commandArgs, ps = parentOf } = {}) {
  const pids = [];
  if (Number(env.CLAUDE_PID) > 1) pids.push(Number(env.CLAUDE_PID));
  else for (let pid = process.ppid, i = 0; i < 5 && pid > 1; i++) { pids.push(pid); pid = (await ps(pid).catch(() => null))?.ppid ?? 0; }
  for (const pid of pids) if (foregroundHookArgs(await argsOf(pid).catch(() => []))) return true;
  return false;
}

// Cursor runs Claude Code hooks from ~/.claude/settings.json by default (without asyncRewake), and other
// clients may import them. The Claude route acts only inside the Claude Code conversation that runs it.
export function isClaudeCodeHook(raw, env = process.env) {
  if (raw.conversation_id !== undefined || raw.cursor_version !== undefined) return false;
  if (env.CLAUDE_CODE_SESSION_ID) return env.CLAUDE_CODE_SESSION_ID === raw.session_id;
  return env.CLAUDECODE === "1" && !Object.keys(env).some((k) => k.startsWith("CURSOR_"))
    && typeof raw.transcript_path === "string" && basename(raw.transcript_path) === `${raw.session_id}.jsonl`;
}

// Claude Desktop names each conversation in CLAUDE_CODE_HOST_SESSION_ID (local_…), and the name outlives the CLI's
// session id: a rewind stops the CLI, and the next message starts it with --resume --fork-session, a new session id in
// the same conversation (SessionStart source "fork", Claude Code 2.1.309). Feedback kept under the old id never reached
// it (11/2). A `claude` started by a tool in that conversation inherits the variable, so the name counts only for the
// CLI the app itself launched: CLAUDE_PID's parent is inside Claude.app. Anything else keeps its own session id.
const DESKTOP_APP = /\/Claude[^/]*\.app\/Contents\//;
export async function desktopConversation({ env = process.env, ps = parentOf } = {}) {
  const name = env.CLAUDE_CODE_HOST_SESSION_ID, cli = Number(env.CLAUDE_PID);
  if (!name || !(cli > 1)) return "";
  const parent = await ps(cli).then((c) => c && ps(c.ppid)).catch(() => null);
  return parent && DESKTOP_APP.test(parent.exe) ? name : "";
}

// The Claude Code executable running this conversation (CLAUDE_PID), so the relay continues it with the same one.
export async function claudeCli({ env = process.env, ps = parentOf } = {}) {
  const pid = Number(env.CLAUDE_PID);
  if (!(pid > 1)) return "";
  const exe = (await ps(pid).catch(() => null))?.exe || "";
  return exe.startsWith("/") ? exe : "";
}

// The settings a Claude Code conversation loads (--setting-sources user,project,local, from CLAUDE_PID's command line);
// "" for all of them.
export async function claudeSettingSources({ env = process.env, argsOf = commandArgs } = {}) {
  const pid = Number(env.CLAUDE_PID);
  if (!(pid > 1)) return "";
  const args = await argsOf(pid).catch(() => []);
  for (let i = 0; i < args.length; i++) {
    const value = args[i] === "--setting-sources" ? args[i + 1] : args[i].startsWith("--setting-sources=") ? args[i].slice("--setting-sources=".length) : null;
    if (value != null) return /^[a-z]+(,[a-z]+)*$/.test(value) ? value : "";
  }
  return "";
}

// The hook never fails its host, so whatever keeps a review from its conversation is written here
// (<feedback dir>/run/hook.log) instead of disappearing with the hook's exit code 0.
export function hookLog(dir, line) {
  try { appendFileSync(join(privateDir(paths(dir).run), "hook.log"), `${new Date().toISOString()} pid=${process.pid} ${line}\n`, { mode: 0o600 }); }
  catch { /* Logging must not break the host either. */ }
}

// The host's JSON arrives on stdin, read as a stream until it closes. index.mjs loads the MCP SDK before
// it dispatches `hook`, which leaves fd 0 non-blocking: readFileSync(0) then throws EAGAIN as soon as a
// large result (a draft's pictures) outruns the host's writes, and that review was never attached.
export async function readHookInput(stream = process.stdin) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export async function runHook({ host, raw, source = "", dir = defaultFeedbackDir(), env = process.env, sets = (cwd, sources) => hookSets("claude-code", { env, cwd, sources }), settingSources = claudeSettingSources, foreground = hostRunsHookInForeground, conversation = desktopConversation, out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), log = (line) => hookLog(dir, line) }) {
  if (host === "claude-code" && !isClaudeCodeHook(raw, env)) return 0;
  const input = hookInput(host, raw);
  if (typeof input.session !== "string" || !input.session) return 0;
  const cliSession = input.session;
  if (host === "claude-code") input.session = (await conversation({ env })) || cliSession;
  const event = raw.hook_event_name || "";
  const holdMs = Number(env.PSBX_HOOK_HOLD_SEC || 1200) * 1000;
  if (input.tool && !attachFromTool({ dir, host, input }) && REVIEW_TOOL.test(input.tool) && reviewFromResult(input.result)) {
    log(`${host} ${input.tool} review ${reviewFromResult(input.result)} was not attached to session ${input.session} (no ticket, expired, or another conversation's)`);
  }
  attachSiblings({ dir, host, session: input.session });

  // Only a conversation that expects feedback is ever continued, so only its hook records how.
  const sources = host === "claude-code" ? await settingSources({ env }) : "";
  if ((host === "claude-code" || host === "codex") && [input.session, cliSession].some((session) => sessionExpectsFeedback({ dir, host, session }))) {
    try {
      const info = host === "codex" ? codexResumeInfo({ raw, env }) : claudeResumeInfo({ raw, cliSession, env, cli: await claudeCli({ env }), settingSources: sources });
      recordResumeInfo(dir, host, input.session, info);
    } catch (e) { log(`${host} could not record how to continue session ${input.session}: ${e?.message || e}`); }
  }
  if (env.PSBX_RESUMED_TURN === "1") { if (host !== "claude-code") out("{}"); return 0; }

  if (host === "claude-code") {
    // One background waiter per conversation; the next one starts at the next review/report call.
    // Reviews attached under the CLI session id before 0.7.2 still expire within 7 days: keep watching them.
    const also = input.session === cliSession ? [] : [cliSession];
    if (![input.session, ...also].some((session) => sessionExpectsFeedback({ dir, host, session }))) return 0;
    const waits = waitingSet({ sets: sets(env.CLAUDE_PROJECT_DIR || (typeof raw.cwd === "string" ? raw.cwd : ""), sources), event, tool: input.tool, source });
    if (!waits.mine) { log(`claude-code ${event} of session ${input.session}: the ParallelPreview hooks in ${waits.other.file} wait for its feedback${waits.other.earlier ? " (an earlier release; npx -y parallelpreview-mcp install claude-code replaces them)" : ""}`); return 0; }
    // In the foreground only a review still open for the person waits. Waiting after sandbox_report, at
    // SessionStart or after a review that returned its report would hold that report from the conversation
    // until the next one came: hand over a follow-up already waiting and return.
    const opened = REVIEW_TOOL.test(input.tool || "") && reviewAwaitsPerson(input.result);
    const waitMs = opened || !(await foreground({ env })) ? 7 * 24 * 3600_000 : 0;
    privateDir(paths(dir).run);
    const lock = waiterPidFile(dir, host, input.session);
    const holder = Number(orNull(() => readFileSync(lock, "utf8")) || 0);
    // A waiter killed with its CLI leaves this file behind, and its pid may belong to another program by now.
    if (holder && holder !== process.pid && await waiterRunning({ dir, host, session: input.session })) return 0;
    writeFileSync(lock, String(process.pid), { mode: 0o600 });
    try {
      const mail = await waitForMail({ dir, host, session: input.session, also, until: Date.now() + waitMs, by: `claude:${process.pid}`, ancestors: await hostAncestors() });
      if (!mail) return 0;
      err(mail.text + "\n");
      return 2; // asyncRewake: wakes the idle conversation, or queues behind the running turn.
    } finally { if (Number(orNull(() => readFileSync(lock, "utf8"))) === process.pid) orNull(() => unlinkSync(lock)); }
  }

  const endOfTurn = (host === "cursor" && event === "stop") || (host === "gemini" && event === "AfterAgent") || (host === "codex" && event === "Stop");
  if (!endOfTurn) { out("{}"); return 0; }
  if (host === "cursor" && input.status && input.status !== "completed") { out("{}"); return 0; }
  const hold = shouldHold({ dir, host, session: input.session, holdMs });
  // The relay reports a Codex thread whose turn ended without this hook holding as not running, so the App can tell the
  // person to send it a message; while holding, this hook is that thread's waiter.
  const lock = host === "codex" && hold ? waiterPidFile(dir, host, input.session) : "";
  if (lock) { privateDir(paths(dir).run); writeFileSync(lock, String(process.pid), { mode: 0o600 }); }
  try {
    const mail = await waitForMail({ dir, host, session: input.session, until: Date.now() + (hold ? holdMs : 0) + 1, by: `${host}:${process.pid}`, ancestors: hold ? await hostAncestors() : [],
      holdWhile: lock ? () => shouldHold({ dir, host, session: input.session, holdMs }) : undefined });
    if (!mail) { out("{}"); return 0; }
    out(JSON.stringify(host === "cursor" ? { followup_message: mail.text } : { decision: "block", reason: mail.text }));
    return 0;
  } finally { if (lock && Number(orNull(() => readFileSync(lock, "utf8"))) === process.pid) orNull(() => unlinkSync(lock)); }
}

export async function hookMain(argv = process.argv.slice(2)) {
  const i = argv.indexOf("--host");
  const host = i >= 0 ? argv[i + 1] : "";
  const s = argv.indexOf("--source"), source = s >= 0 ? argv[s + 1] || "" : "";
  if (!["claude-code", "cursor", "gemini", "codex"].includes(host)) { process.stderr.write("hook --host <claude-code|cursor|gemini|codex>\n"); return 0; }
  let raw = {};
  try { raw = JSON.parse((await readHookInput()) || "{}"); }
  catch (e) { hookLog(defaultFeedbackDir(), `${host} hook input unreadable: ${e?.code || e?.message || e}`); } // Never break the host over a malformed input.
  try { return await runHook({ host, raw, source }); }
  catch (e) { process.stderr.write(`parallelsandbox hook: ${e?.message || e}\n`); if (host !== "claude-code") process.stdout.write("{}"); return 0; }
}
