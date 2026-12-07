// Continuing a conversation that is not running when the person's feedback arrives.
//
// The relay hands feedback to a running conversation through its hook (Claude Code's waiter, Codex's Stop hook or
// codex queue). When nothing of that conversation runs any more (the terminal or the Claude app was closed, Claude
// Desktop stopped an idle session, the session was archived), the relay continues that same session with the client's
// own resume command, under the person's own sign-in of that client:
//   Claude Code  claude -p --resume <session id>, in the session's folder, with its configuration directory and
//                permission mode
//   Codex        codex exec resume <thread id>, in the thread's folder, with its CODEX_HOME
// The hook records what that takes (resumeInfo) each time it runs. A session whose transcript is gone was deleted: its
// feedback stays in the App. The person agrees to this once, when `parallelpreview-mcp install` sets up the background
// service; without that consent (run/resume.json) the relay only reports the conversation as not running.
// A follow-up is in a conversation once: a continued turn that fails after its message reached the transcript leaves it
// there (nothing hands it over again), and a later attempt for Claude Code resumes at the entry before it
// (--resume-session-at), which drops the failed turn, message included, before the follow-up is sent again.
import { spawn, execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { MCP_SERVER_NAMES, orNull, paths, privateDir, readJson, sessionKey, writeJson } from "./feedback-relay.mjs";
import { hookSets } from "./feedback-hook-settings.mjs";

const run = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const RESUME_HOSTS = Object.freeze(["claude-code", "codex"]);
// A session whose transcript changed this recently may still be in a turn of its own.
export const QUIET_MS = 30_000;
// The tools a continued turn needs without a prompt nobody is there to answer: everything ParallelPreview does in the
// box, from reading the report through changing and checking the version there to handing over the next one. Not what
// writes files on this computer (sandbox_pull), the account's secrets, a report to the ParallelPreview team, publishing
// a version or a takeover; those stay with the conversation's own permissions.
export const RESUME_TOOLS = Object.freeze(["sandbox_report", "sandbox_review", "sandbox_draft", "sandbox_status", "sandbox_start", "sandbox_exec", "sandbox_sync",
  "sandbox_procs", "sandbox_get", "sandbox_shot", "sandbox_build", "sandbox_device", "sandbox_scene", "sandbox_media", "sandbox_say", "sandbox_wire",
  "sandbox_list", "sandbox_versions", "sandbox_environments", "sandbox_design_final", "sandbox_stop", "logs_errors", "logs_search", "logs_tail"]);
const PERMISSION_MODES = new Set(["default", "acceptEdits", "bypassPermissions", "dontAsk", "auto"]);

export const resumeConsentFile = (dir) => join(paths(dir).run, "resume.json");
export const resumeInfoFile = (dir, host, session) => join(paths(dir).run, `resume-${sessionKey(host, session)}.json`);
export const resumeLogFile = (dir, host, session) => join(paths(dir).run, `resume-${sessionKey(host, session)}.log`);

export function resumeAllowed(dir, host) {
  const consent = orNull(() => readJson(resumeConsentFile(dir)));
  return !!consent && (!Array.isArray(consent.hosts) || consent.hosts.includes(host));
}

// Merged with what an earlier hook run of the same conversation recorded: SessionStart knows no tool name, a later
// PostToolUse knows the MCP server's name.
export function recordResumeInfo(dir, host, session, info) {
  if (!RESUME_HOSTS.includes(host) || typeof session !== "string" || !session) return null;
  privateDir(paths(dir).run);
  const file = resumeInfoFile(dir, host, session);
  const prev = orNull(() => readJson(file)) || {};
  const next = { ...prev, ...Object.fromEntries(Object.entries(info).filter(([, v]) => v !== undefined && v !== "")), host, session, at: Date.now() };
  writeJson(file, next);
  return next;
}
export const readResumeInfo = (dir, host, session) => { try { return readJson(resumeInfoFile(dir, host, session)); } catch { return null; } };

// The MCP server part of a tool name: mcp__parallelpreview__sandbox_review -> mcp__parallelpreview__, and the plugin's
// mcp__plugin_parallelpreview_parallelpreview__sandbox_review -> mcp__plugin_parallelpreview_parallelpreview__.
export const toolPrefix = (tool) => (/^(mcp__.+__)sandbox_[a-z_]+$/.exec(tool || "") || [])[1] || "";

// What the Claude Code hook knows about its conversation. `session` is the key feedback is mailed under (the Claude
// Desktop conversation name, or the CLI session id); `cliSession` is what `--resume` takes.
// `claude --resume <id>` finds a session from the folder it belongs to, the one its transcript's project directory is
// named after; a turn that moved to another folder does not change it. `seenCwd` is the folder of a session whose
// project directory name could not be matched (a long path Claude Code shortened).
export const claudeProjectName = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, "-");
// `settingSources` is the conversation's own --setting-sources, which its continued turn is started with too.
export function claudeResumeInfo({ raw, cliSession, env = process.env, cli = "", settingSources = "" }) {
  const cwd = typeof raw.cwd === "string" && isAbsolute(raw.cwd) ? raw.cwd : "";
  const project = typeof raw.transcript_path === "string" ? basename(dirname(raw.transcript_path)) : "";
  return {
    cliSession, cwd: cwd && project === claudeProjectName(cwd) ? cwd : undefined, seenCwd: cwd || undefined,
    transcript: typeof raw.transcript_path === "string" && isAbsolute(raw.transcript_path) ? raw.transcript_path : undefined,
    permissionMode: PERMISSION_MODES.has(raw.permission_mode) ? raw.permission_mode : undefined,
    prefix: toolPrefix(raw.tool_name) || undefined,
    configDir: env.CLAUDE_CONFIG_DIR || undefined, path: env.PATH || undefined, cli: cli || undefined, settingSources: settingSources || undefined,
  };
}

export function codexResumeInfo({ raw, env = process.env }) {
  const prefix = toolPrefix(raw.tool_name);
  return {
    cwd: typeof raw.cwd === "string" && isAbsolute(raw.cwd) ? raw.cwd : undefined,
    transcript: typeof raw.transcript_path === "string" && isAbsolute(raw.transcript_path) ? raw.transcript_path : undefined,
    server: prefix ? prefix.slice("mcp__".length, -2) : undefined,
    codexHome: env.CODEX_HOME || undefined, path: env.PATH || undefined,
  };
}

// Every process's command line, for telling whether something of a session still runs.
export async function processList() {
  if (process.platform === "win32") return [];
  const { stdout } = await run("ps", ["-axww", "-o", "pid=", "-o", "command="], { maxBuffer: 16 << 20 });
  return stdout.split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), command: m[2] }));
}

// A hook from a release before RESUME_AWARE_VERSION in the settings a continued turn loads would wait for the next
// follow-up inside that turn instead of ending it (feedback-hook-settings.mjs).
export function earlierHooks(info, { home } = {}) {
  const env = info.host === "codex" ? { CODEX_HOME: info.codexHome || undefined } : { CLAUDE_CONFIG_DIR: info.configDir || undefined };
  return hookSets(info.host, { env, ...(home ? { home } : {}), cwd: info.cwd || info.seenCwd || "", sources: info.settingSources || "" }).find((s) => s.earlier && s.source !== "plugin") || null;
}

// Why a session cannot be continued now, or "" when it can. `deleted` means it never will be.
export async function resumeBlocker(info, { list = processList, now = Date.now(), quietMs = QUIET_MS, home } = {}) {
  if (!info) return "unknown";
  const id = info.host === "codex" ? info.session : info.cliSession;
  if (!UUID.test(id || "")) return "unknown";
  const cwd = info.cwd || info.seenCwd;
  if (!cwd || !existsSync(cwd)) return "no_folder";
  if (info.host === "claude-code") {
    if (!info.transcript || !existsSync(info.transcript)) return "deleted";
    if (now - statSync(info.transcript).mtimeMs < quietMs) return "busy";
  }
  if (earlierHooks(info, { home })) return "earlier_hooks";
  const procs = await list();
  // The Claude app starts a session's CLI with --resume=<id>; a terminal resumes it with --resume <id>.
  if (procs.some((p) => p.pid !== process.pid && p.command.includes(id))) return "running";
  // codex queue reaches a thread loaded in a running Codex; one that is not continued by exec would be continued twice.
  if (info.host === "codex" && procs.some((p) => p.pid !== process.pid && /(^|\/)codex(\s|$)/.test(p.command.split(/\s+/)[0] || ""))) return "codex_running";
  return "";
}

// The environment the person's client runs in, without the variables that tie a process to the conversation or the
// app that launched the relay.
function cleanEnv(base, extra) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^(CLAUDECODE|CLAUDE_PID|CLAUDE_ENV_FILE|CLAUDE_PROJECT_DIR|CLAUDE_CODE_(SESSION_ID|HOST_SESSION_ID|ENTRYPOINT|SSE_PORT|OAUTH_TOKEN|SESSION_NAME)|CODEX_THREAD_ID|CODEX_SANDBOX.*|PSBX_FEEDBACK_HOST)$/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

// `replace` is the follow-up a failed continued turn left in the transcript (followUpEntry): the turn resumes at the
// entry before it and drops that failed turn, which Claude Code refuses when anything else came after it.
export function claudeInvocation(info, text, { dir, env = process.env, replace } = {}) {
  const prefixes = new Set([info.prefix, ...MCP_SERVER_NAMES.flatMap((n) => [`mcp__${n}__`, `mcp__plugin_parallelpreview_${n}__`])].filter(Boolean));
  const args = ["-p", "--resume", info.cliSession, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    ...(replace ? ["--resume-session-at", replace.parentUuid, "--resume-drops-turn", replace.uuid] : []),
    ...(info.permissionMode ? ["--permission-mode", info.permissionMode] : []),
    ...(info.settingSources ? ["--setting-sources", info.settingSources] : []),
    "--allowedTools", ...[...prefixes].flatMap((p) => RESUME_TOOLS.map((t) => `${p}${t}`))];
  const input = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: info.cliSession };
  return {
    command: info.cli && isAbsolute(info.cli) && existsSync(info.cli) ? info.cli : "claude", args, cwd: info.cwd || info.seenCwd,
    env: cleanEnv(env, { ...(info.path ? { PATH: info.path } : {}), ...(info.configDir ? { CLAUDE_CONFIG_DIR: info.configDir } : {}), ...(dir ? { PSBX_FEEDBACK_DIR: dir } : {}), PSBX_RESUMED_TURN: "1" }),
    stdin: `${JSON.stringify(input)}\n`,
  };
}

// Codex runs MCP tools that need approval only after someone approves them; exec has nobody to ask, so the tools of
// the ParallelPreview server this thread used are approved for this one run.
function codexServers(info) {
  if (info.server) return [info.server];
  const config = orNull(() => readFileSync(join(info.codexHome || join(process.env.HOME || "", ".codex"), "config.toml"), "utf8")) || "";
  return MCP_SERVER_NAMES.filter((n) => config.includes(`[mcp_servers.${n}]`) || config.includes(`[mcp_servers."${n}"]`));
}

export function codexInvocation(info, text, { cli = "codex", dir, env = process.env } = {}) {
  const approvals = codexServers(info).flatMap((s) => RESUME_TOOLS.flatMap((t) => ["-c", `mcp_servers.${s}.tools.${t}.approval_mode="approve"`]));
  return {
    command: cli, args: ["exec", "--json", "--skip-git-repo-check", "-C", info.cwd, ...approvals, "resume", info.session, "-"], cwd: info.cwd,
    env: cleanEnv(env, { ...(info.path ? { PATH: info.path } : {}), ...(info.codexHome ? { CODEX_HOME: info.codexHome } : {}), ...(dir ? { PSBX_FEEDBACK_DIR: dir } : {}), PSBX_RESUMED_TURN: "1" }),
    stdin: text,
  };
}

// Starts the continued turn on its own (it outlives the relay) and calls back with its exit code.
export function startResume(inv, { dir, host, session, onExit = () => {} }) {
  privateDir(paths(dir).run);
  const out = openSync(resumeLogFile(dir, host, session), "a", 0o600);
  try {
    const child = spawn(inv.command, inv.args, { cwd: inv.cwd, env: inv.env, detached: true, stdio: ["pipe", out, out] });
    child.on("error", (err) => onExit(-1, err));
    child.on("exit", (code, signal) => onExit(code ?? (signal ? 128 : -1)));
    child.stdin.on("error", () => {});
    child.stdin.end(inv.stdin);
    child.unref();
    return child.pid;
  } finally { closeSync(out); }
}

export const resumeCommandName = (host, info) => (host === "codex" ? `codex exec resume ${info.session}` : `${basename(info.cli || "claude")} --resume ${info.cliSession}`);

// A failed continued turn whose follow-up must not come back as a second message: Claude Code refused to drop it
// because the conversation went on after it (the person wrote to it).
export const DROP_REFUSED = "Resume rejected by --resume-drops-turn";
export function dropRefused(dir, host, session) {
  try { const log = readFileSync(resumeLogFile(dir, host, session), "utf8"); return log.slice(-65536).includes(DROP_REFUSED); } catch { return false; }
}

// The follow-up's message in a conversation's transcript, the last one when a retried turn left several: for Claude
// Code { uuid, parentUuid } of that user entry (parentUuid null when nothing came before it), for a Codex rollout {};
// null when it is not there. Only a message that
// is the follow-up itself counts, not a tool result or a reply that quotes it.
const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("") : "");
export function followUpEntry(transcript, { reportId }) {
  if (!transcript || !reportId) return null;
  const lines = (orNull(() => readFileSync(transcript, "utf8")) || "").split("\n");
  const isFollowUp = (text) => text.startsWith("[ParallelPreview]") && text.includes(reportId);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes(reportId)) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (e.type === "user" && e.message?.role === "user" && isFollowUp(textOf(e.message.content))) {
      return typeof e.uuid === "string" ? { uuid: e.uuid, parentUuid: typeof e.parentUuid === "string" ? e.parentUuid : null } : {};
    }
    const p = e.payload;
    if ((e.type === "response_item" && p?.type === "message" && p.role === "user" && isFollowUp(textOf(p.content)))
      || (e.type === "event_msg" && p?.type === "user_message" && isFollowUp(String(p.message || "")))) return {};
  }
  return null;
}

// A Codex thread's rollout: where its hook said, or under CODEX_HOME/sessions/<y>/<m>/<d>/rollout-…-<thread id>.jsonl.
export function codexRollout(info, { home = process.env.HOME || "" } = {}) {
  if (info.transcript && existsSync(info.transcript)) return info.transcript;
  const root = join(info.codexHome || join(home, ".codex"), "sessions");
  const walk = (dir, depth) => {
    for (const name of (orNull(() => readdirSync(dir)) || []).sort().reverse()) {
      const path = join(dir, name);
      if (depth < 3) { const found = walk(path, depth + 1); if (found) return found; }
      else if (name.endsWith(`${info.session}.jsonl`)) return path;
    }
    return "";
  };
  return walk(root, 0);
}
