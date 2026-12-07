// App feedback back to the original AI conversation, for any MCP host.
//
// One pipeline, one small delivery driver per host:
//   adapter  -> after sandbox_review, or a design tool's new version, writes a ticket (review, its box, owner agent)
//               and starts the relay. A design version (dsn_…) has no box: its feedback is bound, claimed and read
//               by reviewId and reportId alone.
//   host     -> tells which conversation owns the review:
//                 Codex: tools/call _meta.threadId (the adapter records it in the ticket); with ParallelPreview's
//                        Codex hooks installed and trusted, its PostToolUse hook also attaches that thread
//                 Claude Code, Cursor, Gemini CLI: their after-tool hook attaches its session id
//   relay    -> registers a feedback consumer per conversation, claims App reports, delivers:
//                 hook   : a private mailbox the conversation's hook waits on (feedback-hook.mjs); a Codex thread
//                          takes it here while its Stop hook holds the end of the turn that opened the review
//                 codex  : otherwise `codex queue --thread` into Codex's own follow-up queue, which a Codex CLI or
//                          app-server daemon with the thread loaded runs at once, and Codex Desktop runs when its
//                          wake link opens (codex://threads/wake/<thread id>), even while the conversation is not open;
//                          chosen when the follow-up is sent, so feedback arriving after the turn ended is not left waiting
//               and acknowledges host acceptance only after the host took the follow-up.
//               A Claude Code follow-up no waiter is left to take (the conversation is closed or was stopped
//               by Claude Desktop) continues that session with `claude --resume`, and a Codex thread no running Codex
//               has loaded with `codex exec resume`, once the person agreed to that at install (feedback-resume.mjs);
//               otherwise, or when the session was deleted, it is reported to the App as host_inactive.
//               Each ticket binds on its own: one the server refuses never holds up the others.
//   adapter  -> when that conversation reads the report with sandbox_report, acknowledges `read`.
// One relay per machine and credential makes one long poll for all of its conversations (POST
// /v1/feedback-consumers/claim) and one heartbeat a minute for every live adapter that registered with it
// (POST /v1/agents/heartbeat). Until 10/27 it polled each conversation on its own, every 3 s for Claude Code: a Mac
// with 62 reviewed conversations in the last 7 days sent 1,200 requests a minute, 98% of its traffic, and used up the
// rate limit that every conversation on that machine shared. An older server without these routes still works:
// one 25-second poll per conversation, one heartbeat per adapter.
// Credentials stay in the adapter and relay environments; state files hold ids only. The relay reads a state directory
// again only when it changed, and drops a delivery's journal and mail with its report, after 7 days.
// A relay keeps the code it started with: an adapter from a newer package stops a relay started by an older one and
// starts its own, so the newer delivery routes apply without waiting for the machine to restart.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { claudeInvocation, codexInvocation, codexRollout, dropRefused, followUpEntry, readResumeInfo, resumeAllowed, resumeBlocker, resumeCommandName, startResume } from "./feedback-resume.mjs";

const run = promisify(execFile);
export const VERSION = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
// The MCP server name is whatever the person configured: parallelpreview now, parallelsandbox in earlier setups.
export const MCP_SERVER_NAMES = Object.freeze(["parallelpreview", "parallelpreview-mcp", "parallelsandbox", "parallelsandbox-mcp"]);
// Whether relay version a is older than b; a relay that names no version predates the field.
export function versionBelow(a, b) {
  if (!a) return true;
  const parts = (v) => String(v).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  return false;
}
export const TICKET_LIFETIME_MS = 7 * 24 * 3600_000; // Reports and media are kept for 7 days.
export const HOOK_HOSTS = Object.freeze(["claude-code", "cursor", "gemini", "codex"]);
export const CAPABILITIES = Object.freeze({ codex: "codex/thread-queue", "claude-code": "claude-code/async-rewake", cursor: "cursor/stop-followup", gemini: "gemini-cli/after-agent" });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const sha = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const defaultFeedbackDir = (env = process.env, home = homedir()) => env.PSBX_FEEDBACK_DIR || join(home, ".cache", "parallelsandbox", "feedback");
// A design version (sandbox_draft, id dsn_…) belongs to the account and the
// conversation that drew it, not to a box, even when the tool was given a box id.
export const isDesignVersion = (reviewId) => typeof reviewId === "string" && reviewId.startsWith("dsn_");
// The box a review's feedback goes with: none for a design version.
export const reviewBox = (boxId, reviewId) => (isDesignVersion(reviewId) ? undefined : boxId);
// The sandbox_report arguments that read one report of this review.
export const reportArgs = ({ boxId, reviewId, reportId }) => (isDesignVersion(reviewId) ? { reportId } : { id: boxId, reportId });
export const ticketKey = (boxId, reviewId) => sha("ticket", reviewBox(boxId, reviewId) ?? "", reviewId).slice(0, 40);
export const sessionKey = (host, session) => sha("session", host, session).slice(0, 40);
export const credentialKey = (env, apiUrl, mcpUrl) => sha("cred", apiUrl, env.PARALLELSANDBOX_API_KEY ? sha(env.PARALLELSANDBOX_API_KEY) : `oauth:${mcpUrl}`).slice(0, 16);
const stamp = () => new Date().toISOString();

// ---------- private files ----------
export function privateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) throw new Error(`${path} must be a user-owned directory`);
  if (st.mode & 0o077) chmodSync(path, 0o700);
  return path;
}
export function readJson(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return JSON.parse(readFileSync(fd, "utf8")); } finally { closeSync(fd); }
}
export function writeJson(path, value) {
  const temp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
}
// Exactly one writer wins; used for "handed" markers.
export function createOnce(path, value) {
  try { writeFileSync(path, JSON.stringify(value), { mode: 0o600, flag: "wx" }); return true; }
  catch (err) { if (err.code === "EEXIST") return false; throw err; }
}
export const orNull = (fn) => { try { return fn(); } catch (err) { if (err.code === "ENOENT") return null; throw err; } };
const list = (dir) => orNull(() => readdirSync(dir)) || [];
// Ticket files only: writeJson's in-flight "<key>.json.<pid>.<rand>.tmp" files are skipped.
const ticketNames = (dir) => list(dir).filter((n) => n.endsWith(".json"));
// One unreadable ticket must never stop the others from being considered.
const ticketOrNull = (path) => { try { return readJson(path); } catch { return null; } };
// Whether any of these state directories changed since a look that found them settled. Every writer here creates,
// renames (writeJson) or removes files, and each of those moves the directory's mtime; a missing directory is a state of
// its own. A change in the same clock tick as a look can leave the mtime as it was (filesystems keep it to 2 s at worst),
// so a directory changed within DIR_SETTLE_MS of a look counts as changed again at the next one.
const DIR_SETTLE_MS = 2000;
export function dirWatch(dirs) {
  let settled = null;
  return () => {
    const now = Date.now(), times = dirs.map((d) => lstatSync(d, { throwIfNoEntry: false })?.mtimeMs ?? -1), sig = times.join(" ");
    if (sig === settled) return false;
    settled = times.every((t) => t < 0 || now - t >= DIR_SETTLE_MS) ? sig : null;
    return true;
  };
}
// The JSON files of one state directory, read again only where they changed: while the directory stays put, a round
// costs one lstat. Reading all of them every round (295 tickets, 298 attach files and 283 journal entries on a Mac, 11/5)
// cost 4–10 ms of CPU a round, every second; now an unchanged round costs about 0.3 ms. A file that could not be read
// (one written in place can be caught half-written) keeps the directory listed every round, and only files whose stat
// changed are read.
function jsonFiles(dir) {
  const files = new Map(), changed = dirWatch([dir]); // name -> { st, value } or { st, error }
  let unreadable = false;
  return () => {
    if (!changed() && !unreadable) return files;
    const names = new Set(ticketNames(dir));
    for (const name of files.keys()) if (!names.has(name)) files.delete(name);
    for (const name of names) {
      const path = join(dir, name), fst = lstatSync(path, { throwIfNoEntry: false }), prev = files.get(name);
      if (!fst) { files.delete(name); continue; }
      if (!prev || prev.st.mtimeMs !== fst.mtimeMs || prev.st.size !== fst.size || prev.st.ino !== fst.ino) {
        try { files.set(name, { st: fst, value: readJson(path) }); }
        catch (err) { if (err.code === "ENOENT") files.delete(name); else files.set(name, { st: fst, error: err }); }
      }
    }
    unreadable = [...files.values()].some((f) => f.error);
    return files;
  };
}
export function alive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; } }
export const paths = (dir) => ({ dir, tickets: join(dir, "tickets"), attach: join(dir, "attach"), journal: join(dir, "journal"), mail: join(dir, "mail"), run: join(dir, "run"), presence: join(dir, "presence") });
export const presenceFile = (dir, agentId) => join(paths(dir).presence, `${sha("presence", agentId).slice(0, 40)}.json`);
// A relay writes this when it starts: an adapter hands its heartbeat only to a relay that sends it.
export const relayFeaturesFile = (dir, credKey) => join(paths(dir).run, `relay-${credKey}.features`);

// ---------- host identity ----------
// Only host-supplied metadata picks the destination; tool arguments come from the model.
export function codexThreadId(meta, clientName) {
  if (!/^codex/i.test(clientName || "")) return "";
  const id = meta?.threadId;
  if (typeof id !== "string" || !UUID.test(id)) return "";
  const turn = meta?.["x-codex-turn-metadata"];
  if (turn && typeof turn === "object" && turn.thread_id && turn.thread_id !== id) return "";
  return id;
}

// The exact codex executable that launched this adapter (same version as the host).
export async function hostCodexCli({ env = process.env, pid = process.ppid, ps = psParent } = {}) {
  if (env.PSBX_CODEX_CLI) {
    if (!isAbsolute(env.PSBX_CODEX_CLI)) throw new Error("PSBX_CODEX_CLI must be absolute");
    return env.PSBX_CODEX_CLI;
  }
  for (let depth = 0; pid > 1 && depth < 8; depth++) {
    const parent = await ps(pid).catch(() => null);
    if (!parent) break;
    if (basename(parent.exe) === "codex" && isAbsolute(parent.exe)) return parent.exe;
    pid = parent.ppid;
  }
  return "";
}
export async function parentOf(pid) {
  return psParent(pid);
}
async function psParent(pid) {
  if (process.platform === "win32") return null;
  if (process.platform === "linux") {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return { ppid: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]), exe: readlinkSync(`/proc/${pid}/exe`) };
  }
  const { stdout } = await run("ps", ["-o", "ppid=", "-o", "comm=", "-p", String(pid)]);
  const m = stdout.trim().match(/^(\d+)\s+(.+)$/);
  return m ? { ppid: Number(m[1]), exe: m[2].trim() } : null;
}

// The follow-up carries only a pointer: codex queue cannot attach images and hook output
// is plain text. The conversation reads the complete report through its own MCP connection.
export function followUpText(event) {
  if (isDesignVersion(event.reviewId)) return [
    `[ParallelPreview] The person sent feedback in the ParallelPreview app on design version ${event.reviewId}. Call the ParallelPreview sandbox_report tool with exactly ${JSON.stringify(reportArgs(event))} to read it, change what they asked, then call the same design tool again with the same topic for the next version.`,
    "This message was delivered automatically by ParallelPreview; it contains no feedback content.",
  ].join("\n");
  return [
    `[ParallelPreview] The person submitted feedback from the ParallelPreview App for review ${event.reviewId} on box ${event.boxId}.`,
    `Call the ParallelPreview sandbox_report tool with exactly ${JSON.stringify(reportArgs(event))} to read the complete report (text, annotated images, recordings and timed transcripts), then handle it in this conversation.`,
    "This message was delivered automatically by ParallelPreview; it contains no feedback content.",
  ].join("\n");
}

// ---------- adapter side ----------
export function createFeedbackRoute({ apiUrl, mcpUrl, agentId, authorizedFetch, headers, env = process.env, dir = defaultFeedbackDir(env), spawnRelay = spawnDetachedRelay, findCli = hostCodexCli, log = () => {}, pid = process.pid, platform = process.platform }) {
  const api = apiUrl.replace(/\/+$/, "");
  const p = paths(dir);
  const credKey = credentialKey(env, api, mcpUrl);
  let cliPromise;
  return {
    // This adapter's minute heartbeat goes through the machine's relay together with every other live adapter's.
    // Rewritten every minute (resume interval): the relay drops a file whose process is gone or that went quiet.
    // Returns whether the relay sends it; when it does not (an older relay), the adapter keeps its own heartbeat.
    async trackPresence({ client }) {
      privateDir(dir); privateDir(p.presence);
      writeJson(presenceFile(dir, agentId), { agentId, pid, client: client || "", apiUrl: api, mcpUrl, credKey, at: Date.now() });
      const relay = await spawnRelay({ dir, credKey, env, log });
      if (relay?.started) return true; // this package's relay
      const features = ticketOrNull(relayFeaturesFile(dir, credKey));
      return !!relay?.pid && features?.pid === relay.pid && features.presence === true;
    },
    dropPresence() {
      orNull(() => unlinkSync(presenceFile(dir, agentId)));
    },
    // Called after a successful sandbox_review or design version. Codex names its thread here; hook hosts attach later.
    async trackReview({ boxId, reviewId, clientName, meta }) {
      boxId = reviewBox(boxId, reviewId);
      privateDir(dir); privateDir(p.tickets);
      const file = join(p.tickets, `${ticketKey(boxId, reviewId)}.json`);
      // Only the agent that opened a review may bind its feedback (the server answers 403 to anyone else), and that
      // review's feedback belongs to the conversation that opened it. Another conversation, or this one after its
      // adapter restarted with a new agent id, resuming the same reviewId keeps the original ticket untouched:
      // rewriting it with this agent id would leave a ticket the server never binds.
      const prev = ticketOrNull(file);
      if (prev?.agentId && prev.agentId !== agentId && prev.boxId === boxId && prev.reviewId === reviewId && Date.now() < prev.expiresAt) {
        if (prev.credKey === credKey) await spawnRelay({ dir, credKey, env, log });
        log(`feedback: review ${reviewId}${boxId ? ` on box ${boxId}` : ""} was opened by another agent; its App feedback keeps returning to the conversation that opened it`);
        return { automatic: false, host: prev.codex ? "codex" : (prev.client || "unknown"), route: "original conversation", reason: "opened_by_another_agent",
          note: "This review was opened by another conversation, or by this one before its ParallelPreview connection restarted. Its App feedback keeps returning to the conversation that opened it; if no follow-up arrives here, read a submitted report with sandbox_report." };
      }
      const ticket = { ...(boxId ? { boxId } : {}), reviewId, agentId, apiUrl: api, mcpUrl, credKey, client: clientName || "", createdAt: Date.now(), expiresAt: Date.now() + TICKET_LIFETIME_MS };
      const threadId = codexThreadId(meta, clientName);
      if (threadId) {
        cliPromise ||= findCli({ env });
        const cliPath = await cliPromise;
        if (cliPath) { ticket.codex = { threadId, cliPath, codexHome: env.CODEX_HOME || "" }; ticket.cwd = process.cwd(); }
      }
      writeJson(file, ticket);
      await spawnRelay({ dir, credKey, env, log });
      if (threadId && !ticket.codex) return { automatic: false, host: "codex", reason: "codex_cli_not_found", note: "Set PSBX_CODEX_CLI to this host's absolute codex executable." };
      // Codex Desktop runs the queued follow-up once woken, so its feedback returns either way (in the same turn through
      // the Codex hooks, otherwise as the next turn); a Codex CLI conversation gets it in the same turn once the hooks
      // are installed and trusted.
      if (ticket.codex) return desktopCodex(ticket.codex.cliPath, platform)
        ? { automatic: true, host: "codex", route: "Codex Stop hook, or codex queue woken in Codex Desktop", threadId }
        : { automatic: "when_hooks_installed", host: "codex", route: "Codex Stop hook", threadId };
      return { automatic: "when_hooks_installed", host: clientName || "unknown", route: "host hook" };
    },
    // The original conversation read this exact report: the App receipt becomes `read`. A design report is read without
    // a box id, and with one it is the same report.
    async onReportRead({ boxId, reportId }) {
      for (const name of list(p.journal)) {
        const path = join(p.journal, name);
        const j = orNull(() => readJson(path));
        // The conversation can read the report before the relay acknowledged acceptance.
        if (!j || (j.boxId && j.boxId !== boxId) || j.reportId !== reportId || !["mailed", "handed", "accepted"].includes(j.state)) continue;
        const res = await authorizedFetch(`${api}/v1/feedback-consumers/${encodeURIComponent(j.consumerId)}/ack`, { method: "POST", headers: { ...headers, "X-Psbx-Agent": j.agentId, "Content-Type": "application/json" }, body: JSON.stringify({ eventId: j.eventId, reportId, leaseToken: j.leaseToken, state: "read" }) });
        if (!res.ok) throw new Error(`read acknowledgement failed (${res.status})`);
        writeJson(path, { ...j, state: "read", readAt: Date.now() });
        return true;
      }
      return false;
    },
    // After a reboot or a crashed relay, any adapter start brings pending tickets back.
    async resumeRelay() {
      const pending = ticketNames(p.tickets).some((n) => { const t = ticketOrNull(join(p.tickets, n)); return t && t.credKey === credKey && Date.now() < t.expiresAt; });
      return pending ? spawnRelay({ dir, credKey, env, log }) : null;
    },
  };
}

// A running relay from an older package (its features file names an older version, or none) is stopped first and
// this package's relay takes over its tickets; one as new or newer keeps running.
export async function spawnDetachedRelay({ dir, credKey, env, stop = stopRelay, start = startRelay }) {
  const p = paths(dir);
  privateDir(p.run);
  const pid = Number(orNull(() => readFileSync(join(p.run, `relay-${credKey}.pid`), "utf8")) || 0);
  if (alive(pid)) {
    const features = ticketOrNull(relayFeaturesFile(dir, credKey));
    const outdated = features ? features.pid === pid && versionBelow(features.version, VERSION) : true;
    if (!outdated || !(await stop(pid))) return { running: true, pid, started: false };
  }
  return { running: true, pid: start({ dir, credKey, env }), started: true };
}

function startRelay({ dir, credKey, env }) {
  const out = openSync(join(paths(dir).run, `relay-${credKey}.log`), "a", 0o600);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "relay", "--dir", dir, "--cred", credKey], { detached: true, stdio: ["ignore", out, out], env });
  child.unref();
  closeSync(out);
  return child.pid;
}

// SIGTERM: a relay from this package finishes the delivery in hand and exits; an older one exits at once, and what it
// had claimed but not delivered is claimed again once its lease runs out.
export async function stopRelay(pid, { timeoutMs = 10_000 } = {}) {
  try { process.kill(pid, "SIGTERM"); } catch { return !alive(pid); }
  for (const end = Date.now() + timeoutMs; Date.now() < end && alive(pid);) await sleep(100);
  return !alive(pid);
}

// ---------- hook side: attach a review to the calling conversation ----------
export function attachReview({ dir = defaultFeedbackDir(), host, session, boxId, reviewId }) {
  if (!HOOK_HOSTS.includes(host) || typeof session !== "string" || !session || session.length > 256) return false;
  const p = paths(dir);
  const key = ticketKey(boxId, reviewId);
  const ticket = orNull(() => readJson(join(p.tickets, `${key}.json`)));
  if (!ticket || Date.now() > ticket.expiresAt) return false;
  // A Codex review belongs to the thread its tool call named; only that thread's own hook takes it over from codex queue.
  if (ticket.codex && (host !== "codex" || ticket.codex.threadId !== session)) return false;
  privateDir(p.attach);
  const file = join(p.attach, `${key}.json`);
  const prev = orNull(() => readJson(file));
  if (prev && (prev.host !== host || prev.session !== session)) return false; // A review belongs to one conversation.
  if (!prev) writeJson(file, { host, session, at: Date.now() });
  return true;
}

// Claude Code runs a turn's asyncRewake hook once: when one turn opens several reviews or design versions
// (two drafts, or a draft and a review), only the first one's hook attaches (Claude Code 2.1.310). One stdio adapter
// serves one Claude Code conversation, so that conversation's waiter also attaches the other tickets its adapter
// (the same agentId) wrote. Other hosts may share an adapter between conversations and keep attaching per hook.
export function attachSiblings({ dir = defaultFeedbackDir(), host, session }) {
  if (host !== "claude-code") return 0;
  const p = paths(dir);
  const agents = new Set();
  for (const name of list(p.attach)) {
    const a = orNull(() => readJson(join(p.attach, name)));
    if (!a || a.host !== host || a.session !== session) continue;
    const t = orNull(() => readJson(join(p.tickets, name)));
    if (t?.agentId) agents.add(t.agentId);
  }
  let attached = 0;
  for (const name of list(p.tickets)) {
    if (agents.size === 0 || existsSync(join(p.attach, name))) continue;
    const t = orNull(() => readJson(join(p.tickets, name)));
    if (!t || t.codex || !agents.has(t.agentId) || Date.now() > t.expiresAt) continue;
    writeJson(join(p.attach, name), { host, session, at: Date.now() });
    attached++;
  }
  return attached;
}

// Pending follow-ups for one conversation, oldest first.
export function mailFor({ dir = defaultFeedbackDir(), host, session }) {
  const box = join(paths(dir).mail, sessionKey(host, session));
  return list(box).filter((n) => n.endsWith(".json")).map((n) => ({ path: join(box, n), handed: join(box, n.replace(/\.json$/, ".handed")), mail: orNull(() => readJson(join(box, n))) }))
    .filter((m) => m.mail && !existsSync(m.handed)).sort((a, b) => a.mail.at - b.mail.at);
}
// Take one follow-up; only one waiter can take it.
export function takeMail(entry, by) { return createOnce(entry.handed, { by, at: Date.now() }); }

// Does this conversation still expect App feedback (an attached, unexpired review)?
export function sessionExpectsFeedback({ dir = defaultFeedbackDir(), host, session }) {
  const p = paths(dir);
  return list(p.attach).some((n) => {
    const a = orNull(() => readJson(join(p.attach, n)));
    if (!a || a.host !== host || a.session !== session) return false;
    const t = orNull(() => readJson(join(p.tickets, n)));
    return t && Date.now() < t.expiresAt;
  });
}

// The Claude Code hook keeps one background waiter per conversation (feedback-hook.mjs), and it dies with
// that conversation's CLI: Claude Desktop stops idle sessions under memory pressure, and opening such a
// session does not start it again, only sending it a message does. A killed waiter can leave its pid file
// behind, so the pid must still be this package's hook for that host.
export const waiterPidFile = (dir, host, session) => join(paths(dir).run, `waiter-${sessionKey(host, session)}.pid`);
async function commandLine(pid) {
  if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
  const { stdout } = await run("ps", ["-ww", "-o", "command=", "-p", String(pid)]);
  return stdout;
}
export async function waiterRunning({ dir = defaultFeedbackDir(), host, session, commandOf = commandLine }) {
  const pid = Number(orNull(() => readFileSync(waiterPidFile(dir, host, session), "utf8")) || 0);
  if (!alive(pid)) return false;
  if (process.platform === "win32") return true;
  return (await commandOf(pid).catch(() => "")).includes(`hook --host ${host}`);
}

// ---------- relay ----------
// The abort listener goes when the timer fires. The relay sleeps on its own lifetime signal every round, and the
// listener left on it each time kept its Timeout, Promise and closures, 525 bytes a round (heap snapshots, 11/5):
// 45 MB of live heap a day, and a relay on a Mac at 3.5 GB after 9 days.
export const sleep = (ms, signal) => new Promise((done) => {
  if (signal?.aborted) return done();
  const finish = () => { clearTimeout(timer); signal?.removeEventListener("abort", finish); done(); };
  const timer = setTimeout(finish, ms);
  signal?.addEventListener("abort", finish, { once: true });
});

// A ticket the server refuses to bind is set aside until its file changes; a failure that may pass
// (network, timeout, 401/408/425/429, 5xx) is retried after 30 s, doubling up to 10 minutes.
export const BIND_RETRY_MS = 30_000, BIND_RETRY_MAX_MS = 600_000;
const retryableStatus = (status) => !status || status >= 500 || [401, 408, 425, 429].includes(status);
// A conversation just woken by one follow-up starts its next waiter at its next sandbox_report call, so a
// waiter missing for a moment is normal; one still missing after this long means the conversation stopped.
export const HOST_GRACE_MS = 30_000;
// The server takes at most this many conversations in one claim; more are claimed in several requests at once.
export const CLAIM_BATCH_MAX = 200;
// The relay sends one heartbeat a minute for every live adapter on this machine (the server counts a
// conversation gone after 3 minutes without one). A presence file not rewritten for this long is dropped.
export const HEARTBEAT_MS = 60_000, PRESENCE_STALE_MS = 3 * 60_000;
// A Claude Code conversation that is not running is checked again at most this often (ps per live waiter).
const HOST_CHECK_MS = 5000;
// When a continued turn that failed is tried again; after the last, its follow-up waits for the conversation's next start.
export const RESUME_RETRY_MS = Object.freeze([60_000, 5 * 60_000, 30 * 60_000]);
// An older server answers the batch routes with 404 (no such route) or 405.
const missingRoute = (status) => status === 404 || status === 405;
const chunks = (list, n) => { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; };

// keepMs: how long a delivery's journal and mail, and an attach file whose ticket is gone, are kept (reports are kept 7 days).
export async function runRelay({ dir, credKey, env = process.env, fetchImpl, queue = codexQueue, once = false, idleExitMs = 60_000, scanMs = 1000, claimWaitSec = 25, bindRetryMs = BIND_RETRY_MS, bindRetryMaxMs = BIND_RETRY_MAX_MS, hostGraceMs = HOST_GRACE_MS, heartbeatMs = HEARTBEAT_MS, keepMs = TICKET_LIFETIME_MS, waiting = waiterRunning, resumer = { blocker: resumeBlocker, start: startResume }, resumeRetryMs = RESUME_RETRY_MS, signal, print = console.log }) {
  const p = paths(dir);
  privateDir(p.run); privateDir(p.journal); privateDir(p.mail);
  const attachFiles = jsonFiles(p.attach), ticketFiles = jsonFiles(p.tickets), journalFiles = jsonFiles(p.journal);
  const pidFile = join(p.run, `relay-${credKey}.pid`);
  const featuresFile = relayFeaturesFile(dir, credKey);
  const say = (...a) => print(stamp(), ...a);
  const owner = Number(orNull(() => readFileSync(pidFile, "utf8")) || 0);
  if (owner && owner !== process.pid && alive(owner)) { say("another relay owns", credKey); return; }
  writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
  if (!once) writeJson(featuresFile, { pid: process.pid, presence: true, batchClaim: true, version: VERSION });
  const controller = new AbortController();
  if (signal) { if (signal.aborted) controller.abort(); else signal.addEventListener("abort", () => controller.abort(), { once: true }); }
  const consumers = new Map(); // consumerId -> { id, agentId, ticket, target }: every conversation the one claim asks for
  const bound = new Map(); // ticket key -> the consumerId it was bound to
  const gone = new Set(); // consumers the server no longer has for their agent: never asked again by this relay
  const legacy = new Map(); // consumerId -> its own poll, only against a server without the batch claim
  // Tickets that could not be bound or read, by ticket key: { sig, message, retryAt, delay }.
  // retryAt is Infinity for a refusal: that ticket is tried again only after its file changes (sig).
  const setAside = new Map();
  let fetcher = fetchImpl, lastWork = Date.now(), batch = true, claimWake = null, lastResumeSweep = 0;
  try {
    const fetcherFor = async (mcpUrl) => {
      if (!fetcher) {
        if (env.PARALLELSANDBOX_API_KEY) fetcher = (url, init) => fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${env.PARALLELSANDBOX_API_KEY}` } });
        else { const { OAuthSession } = await import("./oauth.mjs"); const oauth = new OAuthSession({ mcpUrl, open: () => {} }); fetcher = (url, init) => oauth.fetch(url, init); }
      }
      return fetcher;
    };
    // One POST to the control API; `wake` cuts a long poll short when the set of conversations changed. The request has
    // its own AbortController, which follows the relay's lifetime and the wake only while the request runs: an
    // AbortSignal.any of them kept up to 390 bytes per request (Node 20–25) after the request and its timeout were over (11/5).
    const call = async ({ apiUrl, mcpUrl }, agentId, path, body, wake) => {
      const f = await fetcherFor(mcpUrl);
      const request = new AbortController(), follow = [controller.signal, ...(wake ? [wake] : [])], abort = () => request.abort();
      const timer = setTimeout(() => request.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), 40_000);
      for (const s of follow) { if (s.aborted) request.abort(); else s.addEventListener("abort", abort, { once: true }); }
      try {
        const res = await f(`${apiUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(agentId ? { "X-Psbx-Agent": agentId } : {}), "X-Psbx-Client": "parallelsandbox-feedback-relay" }, body: JSON.stringify(body), signal: request.signal });
        const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
        if (!res.ok) { const err = new Error(data.error || `HTTP ${res.status}`); err.status = res.status; throw err; }
        return data;
      } finally {
        clearTimeout(timer);
        for (const s of follow) s.removeEventListener("abort", abort);
      }
    };
    const request = (ticket, agentId, path, body) => call(ticket, agentId, `/v1/feedback-consumers${path}`, body);
    // A Codex review belongs to the thread its tool call named; whether its Stop hook or codex queue takes a follow-up
    // is decided when that follow-up is sent (deliver).
    const targetOf = (ticket, a) => {
      if (ticket.codex) return { kind: "codex", host: "codex", id: ticket.codex.threadId, codex: ticket.codex };
      return a ? { kind: "hook", host: a.host, id: a.session } : null;
    };
    // A review handed over through codex queue: no later Stop hook of that thread holds its turn for it.
    const handOverAttach = (event) => {
      const file = join(p.attach, `${ticketKey(event.boxId, event.reviewId)}.json`);
      const a = orNull(() => readJson(file));
      if (a && !a.delivered) writeJson(file, { ...a, delivered: Date.now() });
    };
    // Where a ticket's feedback goes, worked out again only when its ticket or attach file changed.
    const routeOf = (file, attach) => {
      if (!file.route || file.route.attach !== attach) {
        const target = targetOf(file.value, attach?.value);
        file.route = { attach, target, consumerId: target && `fr_${sha("consumer", file.value.agentId, target.host, target.id).slice(0, 40)}` };
      }
      return file.route;
    };
    // A conversation not running any more continues with its client's own resume command (feedback-resume.mjs).
    // One continued turn per conversation at a time. The follow-up is in the conversation once, whatever becomes of the
    // turn: a Claude Code turn that fails is tried again (resumeRetryMs) and, when its message reached the transcript,
    // keeps it out of the mailbox and resumes at the entry before it; a Codex turn that fails is queued only when its
    // message is not in the thread.
    const resuming = new Set(), resumeChecked = new Map(), blockers = new Map();
    const resumeInfo = (host, id, extra = {}) => { const info = readResumeInfo(dir, host, id); return info || Object.keys(extra).length ? { ...extra, ...(info || {}), host, session: id } : null; };
    const blocked = async (key, info) => {
      const why = await resumer.blocker(info);
      if (why && blockers.get(key) !== why) say("not continuing", key, why === "deleted" ? "- the session was deleted; its feedback stays in the App"
        : why === "earlier_hooks" ? `- an earlier ParallelPreview hook in its settings would wait inside the continued turn; npx -y parallelpreview-mcp install ${info.host} replaces it` : `(${why})`);
      blockers.set(key, why);
      return why;
    };
    const continueCodex = async (consumer, event) => {
      const id = consumer.target.id, key = `codex ${id}`;
      if (!resumeAllowed(dir, "codex") || desktopCodex(consumer.target.codex.cliPath) || resuming.has(key)) return 0;
      const info = resumeInfo("codex", id, { cwd: consumer.ticket.cwd, codexHome: consumer.target.codex.codexHome });
      if (await blocked(key, info)) return 0;
      resuming.add(key);
      try {
        return resumer.start(codexInvocation(info, followUpText(event), { cli: consumer.target.codex.cliPath, dir }), { dir, host: "codex", session: id, onExit: (code) => {
          resuming.delete(key);
          if (code === 0) return say("continued turn of codex thread", id, "finished");
          if (followUpEntry(codexRollout(info), event)) return say("codex exec resume of thread", id, "exited with", code, "- its follow-up is in the thread already and is not queued again");
          say("codex exec resume of thread", id, "exited with", code, "- queueing the follow-up for its next start");
          queue({ ...consumer.target.codex, threadId: id }, followUpText(event)).catch((err) => say("codex queue:", err.message));
        } });
      } catch (err) { resuming.delete(key); say("cannot start codex exec resume:", err.message); return 0; }
    };
    const continueClaude = async (consumer, j, jpath) => {
      const key = `${j.host} ${j.target}`, retry = j.resume;
      if (j.host !== "claude-code" || !resumeAllowed(dir, j.host)) return false;
      if (retry && (retry.over || Date.now() < retry.nextAt)) return false;
      if (resuming.has(key)) return true; // its continued turn takes the next follow-up when it is done
      if (Date.now() - (j.mailedAt || 0) < hostGraceMs) return false;
      // Between two checks the conversation counts as about to be continued, unless the last check found it could not be.
      if (!once) { if (Date.now() - (resumeChecked.get(key) || 0) < HOST_CHECK_MS) return !blockers.get(key); resumeChecked.set(key, Date.now()); }
      if (await waiting({ dir, host: j.host, session: j.target })) return false;
      const info = resumeInfo(j.host, j.target);
      if (await blocked(key, info)) return false;
      // A follow-up a failed turn left in the transcript was taken from the mailbox then and stays taken.
      const replace = retry?.replace, handed = join(p.mail, sessionKey(j.host, j.target), `${j.eventId}.handed`);
      if (!replace) {
        const entry = mailFor({ dir, host: j.host, session: j.target }).find((m) => m.mail.eventId === j.eventId);
        if (!entry || !takeMail(entry, `resume:${process.pid}`)) return false;
      }
      resuming.add(key);
      try {
        const pid = resumer.start(claudeInvocation(info, followUpText(j), { dir, env, replace }), { dir, host: j.host, session: j.target, onExit: (code) => {
          resuming.delete(key);
          const now = orNull(() => readJson(jpath));
          if (code === 0) {
            if (now?.resume) { const { resume, ...rest } = now; writeJson(jpath, rest); }
            return say("continued turn of", key, "finished");
          }
          const landed = followUpEntry(info.transcript, j), attempts = (retry?.attempts || 0) + 1;
          const refused = !!replace && dropRefused(dir, j.host, j.target);
          const over = refused || attempts > resumeRetryMs.length || (!!landed && !landed.parentUuid);
          if (!landed) orNull(() => unlinkSync(handed));
          if (now) writeJson(jpath, { ...now, ...(landed ? {} : { state: "mailed" }), hostInactive: false,
            resume: { attempts, nextAt: Date.now() + (resumeRetryMs[attempts - 1] || 0), ...(landed?.uuid ? { replace: landed } : {}), ...(over ? { over: true } : {}) } });
          say(resumeCommandName(j.host, info), "exited with", code, "-", refused ? "the conversation went on after its follow-up, which stays in it"
            : landed ? (over ? "its follow-up stays in the conversation" : "its follow-up stays in the conversation and is sent again in place of the failed turn")
              : over ? "its follow-up waits for the conversation's next start" : "its follow-up waits for the conversation's next start or the next try");
        } });
        const now = orNull(() => readJson(jpath)) || j;
        writeJson(jpath, { ...now, resumedAt: Date.now(), resumePid: pid });
        say("continued", key, "with", resumeCommandName(j.host, info), replace ? "in place of its failed turn" : "", "for report", j.reportId);
        return true;
      } catch (err) {
        resuming.delete(key);
        if (!replace) orNull(() => unlinkSync(handed));
        say("cannot continue", key, ":", err.message);
        return false;
      }
    };
    const deliver = async (consumer, event) => {
      const jpath = join(p.journal, `${sha(consumer.id, event.eventId).slice(0, 40)}.json`);
      let j = orNull(() => readJson(jpath));
      if (j && (j.reportId !== event.reportId || j.boxId !== event.boxId)) throw new Error("delivery journal does not match its event");
      if (j?.state === "sending") { say("uncertain earlier codex queue attempt for", event.reportId, "- not repeating"); return; }
      if (!j) {
        // A Codex thread takes the follow-up in the same turn while its Stop hook holds the end of that turn, and
        // otherwise as its next turn through codex queue.
        const queued = consumer.target.kind === "codex" && !(await waiting({ dir, host: "codex", session: consumer.target.id }));
        j = { consumerId: consumer.id, agentId: consumer.agentId, host: consumer.target.host, target: consumer.target.id, eventId: event.eventId, ...(event.boxId ? { boxId: event.boxId } : {}), reviewId: event.reviewId, reportId: event.reportId, leaseToken: event.leaseToken, state: "sending" };
        writeJson(jpath, j);
        const continued = queued && await continueCodex(consumer, event);
        if (continued) {
          j.queuedId = `exec:${continued}`;
          j.state = "handed";
          handOverAttach(event);
          say("continued codex thread", consumer.target.id, "with codex exec resume for report", event.reportId);
        } else if (queued) {
          try { j.queuedId = await queue({ ...consumer.target.codex, threadId: consumer.target.id }, followUpText(event)); }
          catch (err) { if (!err.uncertain) unlinkSync(jpath); throw err; }
          j.state = "handed";
          handOverAttach(event);
          say("queued report", event.reportId, "as", j.queuedId, "for codex thread", consumer.target.id);
        } else {
          const box = privateDir(join(p.mail, sessionKey(consumer.target.host, consumer.target.id)));
          writeJson(join(box, `${event.eventId}.json`), { eventId: event.eventId, ...(event.boxId ? { boxId: event.boxId } : {}), reviewId: event.reviewId, reportId: event.reportId, text: followUpText(event), at: Date.now() });
          j.state = "mailed";
          j.mailedAt = Date.now();
          say("mailed report", event.reportId, "to", consumer.target.host, "session", consumer.target.id);
        }
      }
      j.leaseToken = event.leaseToken; // A re-claim hands out a new lease for the same event.
      if (j.state === "mailed" && existsSync(join(p.mail, sessionKey(consumer.target.host, consumer.target.id), `${event.eventId}.handed`))) j.state = "handed";
      writeJson(jpath, j);
      if (j.state === "handed" || j.state === "accepted" || j.state === "read") {
        await request(consumer.ticket, consumer.agentId, `/${encodeURIComponent(consumer.id)}/ack`, { eventId: event.eventId, reportId: event.reportId, leaseToken: event.leaseToken, state: j.state === "read" ? "read" : "host_accepted" });
        if (j.state === "handed") { j.state = "accepted"; writeJson(jpath, j); }
        say("acknowledged", event.reportId, j.state);
      }
    };
    // Claude Code takes a mailed follow-up only through a live waiter, and a Codex thread only through its Stop hook
    // holding at the end of a turn. While none runs, the conversation is not running (closed, stopped by Claude Desktop
    // while idle, or a Codex turn that already ended) and the App asks the person to send it a message; the follow-up
    // stays mailed for the waiter or Stop hook of that conversation's next turn.
    let hostReports = true;
    const hostChecked = new Map(); // eventId -> last check, so a long-running relay runs ps at most every HOST_CHECK_MS
    const reportHost = async (consumer, j, jpath) => {
      if (!hostReports || !["claude-code", "codex"].includes(consumer.target.host) || Date.now() - (j.mailedAt || 0) < hostGraceMs) return;
      if (!once) { if (Date.now() - (hostChecked.get(j.eventId) || 0) < HOST_CHECK_MS) return; hostChecked.set(j.eventId, Date.now()); }
      const inactive = !(await waiting({ dir, host: j.host, session: j.target }));
      if (inactive === !!j.hostInactive) return;
      try {
        await request(consumer.ticket, consumer.agentId, `/${encodeURIComponent(consumer.id)}/ack`, { eventId: j.eventId, reportId: j.reportId, leaseToken: j.leaseToken, state: inactive ? "host_inactive" : "host_active" });
      } catch (err) {
        if (err.status === 400) { hostReports = false; say("this server does not take conversation status:", err.message); return; }
        if (err.status === 404 || err.status === 409) return; // Lease expired or taken: the next claim renews it.
        throw err;
      }
      const now = orNull(() => readJson(jpath));
      if (now?.state === "mailed") writeJson(jpath, { ...now, hostInactive: inactive });
      say("reported", j.reportId, inactive ? "conversation is not running" : "conversation is running again", j.host, j.target);
    };
    // Mailed follow-ups are acknowledged as soon as their conversation takes them, and a Claude Code conversation
    // that does not take one is reported. One pass over the journal for every conversation, from the scan loop:
    // local files only, and a request only when something changed (a failed one backs off per event).
    const retryAt = new Map(); // eventId -> { at, delay }
    // A delivery is kept as long as its report: its journal, its mail with the handed marker, and the conversation's
    // mailbox once that is empty, go 7 days after the follow-up was mailed (or the journal last changed).
    const dropDelivery = (jpath, j) => {
      if (j?.eventId) {
        const box = join(p.mail, sessionKey(j.host, j.target));
        orNull(() => unlinkSync(join(box, `${j.eventId}.json`)));
        orNull(() => unlinkSync(join(box, `${j.eventId}.handed`)));
        try { rmdirSync(box); } catch { /* other follow-ups are still there, or there never was a mailbox (Codex) */ }
        retryAt.delete(j.eventId); hostChecked.delete(j.eventId);
      }
      orNull(() => unlinkSync(jpath));
    };
    const settle = async () => {
      let firstError = null;
      for (const [name, file] of journalFiles()) {
        if (controller.signal.aborted) break;
        const jpath = join(p.journal, name), j = file.value;
        if (Date.now() - (j?.mailedAt || file.st.mtimeMs) > keepMs) { dropDelivery(jpath, j); continue; }
        // A follow-up a failed continued turn left in the conversation is tried again until the conversation read it.
        const retrying = j?.state === "accepted" && !!j.resume?.replace && !j.resume.over;
        if (!j || (j.state !== "mailed" && !retrying)) continue;
        const consumer = consumers.get(j.consumerId);
        if (!consumer) continue;
        const retry = retryAt.get(j.eventId);
        if (retry && Date.now() < retry.at) continue;
        try {
          if (retrying) await continueClaude(consumer, j, jpath);
          else if (existsSync(join(p.mail, sessionKey(j.host, j.target), `${j.eventId}.handed`))) {
            try {
              await request(consumer.ticket, consumer.agentId, `/${encodeURIComponent(consumer.id)}/ack`, { eventId: j.eventId, reportId: j.reportId, leaseToken: j.leaseToken, state: "host_accepted" });
              writeJson(jpath, { ...j, state: "accepted", acceptedAt: Date.now() });
              say("acknowledged", j.reportId, "accepted");
            } catch (err) { if (err.status !== 409) throw err; } // Lease expired: the next claim renews it.
          } else if (!(await continueClaude(consumer, j, jpath))) await reportHost(consumer, j, jpath);
          retryAt.delete(j.eventId);
        } catch (err) {
          if (controller.signal.aborted) break;
          const delay = retry ? Math.min(retry.delay * 2, 60_000) : 1000;
          retryAt.set(j.eventId, { at: Date.now() + delay, delay });
          say("delivery pending:", err.message);
          firstError ||= err;
        }
      }
      return firstError;
    };
    // One claim for every conversation of this relay (in chunks of CLAIM_BATCH_MAX, asked at the same time).
    // A chunk that brings events wakes the others, so the next round starts at once; a report the server leased
    // to a request cut short that way is claimed again when its lease runs out. Returns the events and the
    // first delivery error (logged here; a one-shot run reports it).
    const claimAll = async (wake) => {
      let events = 0, deliveryError = null;
      await Promise.all(chunks([...consumers.values()], CLAIM_BATCH_MAX).map(async (chunk) => {
        let data;
        try {
          data = await call(chunk[0].ticket, "", "/v1/feedback-consumers/claim", { consumers: chunk.map((c) => ({ consumerId: c.id, agentId: c.agentId })), waitSec: once ? 0 : claimWaitSec }, wake?.signal);
        } catch (err) {
          if (wake?.signal.aborted && !controller.signal.aborted) return;
          if (missingRoute(err.status)) { batch = false; return; }
          throw err;
        }
        for (const id of data.gone || []) {
          gone.add(id);
          if (consumers.delete(id)) say("consumer is gone:", id);
        }
        for (const event of data.events || []) {
          const consumer = consumers.get(event.consumerId);
          if (!consumer) continue;
          events++; lastWork = Date.now();
          try { await deliver(consumer, event); }
          catch (err) { if (controller.signal.aborted) return; say("delivery pending:", err.message); deliveryError ||= err; }
        }
        if (events) wake?.abort();
      }));
      return { events, deliveryError };
    };
    const claimLoop = async () => {
      let backoff = 1000;
      // Stopping the relay also ends the wait between two claims, through that round's wake.
      controller.signal.addEventListener("abort", () => claimWake?.abort(), { once: true });
      while (!controller.signal.aborted && batch) {
        const wake = new AbortController();
        claimWake = wake;
        const started = Date.now();
        try {
          const { events } = consumers.size ? await claimAll(wake) : { events: 0 };
          backoff = 1000;
          if (!batch) break;
          // Nothing to ask for, or a server that answered at once: wait a moment (a new conversation wakes it).
          if (!events && !wake.signal.aborted && Date.now() - started < 1000) await sleep(Math.max(scanMs, 1000), wake.signal);
        } catch (err) {
          if (controller.signal.aborted) return;
          say("delivery pending:", err.message);
          await sleep(backoff, controller.signal); backoff = Math.min(backoff * 2, 60_000);
        } finally { if (claimWake === wake) claimWake = null; }
      }
      if (!batch && !controller.signal.aborted) say("this server has no batch claim: one long poll per conversation");
    };
    // Against an older server: one long poll per conversation, the full claimWaitSec for every host (it was
    // 3 s for hook hosts so that follow-ups taken meanwhile were acknowledged quickly; settle does that now).
    const consume = async (consumer) => {
      let backoff = 1000;
      while (!controller.signal.aborted && consumers.has(consumer.id)) {
        try {
          const { events = [] } = await request(consumer.ticket, consumer.agentId, `/${encodeURIComponent(consumer.id)}/claim`, { waitSec: once ? 0 : claimWaitSec });
          for (const event of events) { lastWork = Date.now(); await deliver(consumer, event); }
          backoff = 1000;
          if (once) return;
        } catch (err) {
          if (controller.signal.aborted) return;
          if (err.status === 404 || err.status === 403) { say("consumer is gone:", consumer.id, err.message); gone.add(consumer.id); consumers.delete(consumer.id); return; }
          say("delivery pending:", err.message);
          if (once) throw err;
          await sleep(backoff, controller.signal); backoff = Math.min(backoff * 2, 60_000);
        }
      }
    };
    // Every live adapter of this credential on this machine, in one heartbeat a minute.
    const livePresences = () => {
      const out = [];
      for (const name of list(p.presence)) {
        if (!name.endsWith(".json")) continue;
        const path = join(p.presence, name);
        const a = ticketOrNull(path);
        if (!a || a.credKey !== credKey) continue;
        if (!alive(a.pid) || Date.now() - (a.at || 0) > PRESENCE_STALE_MS) { orNull(() => unlinkSync(path)); continue; }
        out.push(a);
      }
      return out;
    };
    const presenceLoop = async () => {
      let batchBeats = true, lastError = "";
      while (!controller.signal.aborted) {
        const live = livePresences();
        if (live.length) {
          try {
            if (batchBeats) {
              try {
                for (const chunk of chunks(live, CLAIM_BATCH_MAX)) await call(chunk[0], "", "/v1/agents/heartbeat", { agents: chunk.map((a) => ({ id: a.agentId, client: a.client || "" })) });
              } catch (err) {
                if (!missingRoute(err.status)) throw err;
                batchBeats = false;
                say("this server has no batch heartbeat: one per conversation");
              }
            }
            if (!batchBeats) for (const a of live) await call(a, a.agentId, `/v1/agents/${encodeURIComponent(a.agentId)}/heartbeat`, { client: a.client || "" });
            lastError = "";
          } catch (err) {
            if (controller.signal.aborted) return;
            if (err.message !== lastError) say("heartbeat failed:", err.message);
            lastError = err.message;
          }
        }
        await sleep(heartbeatMs, controller.signal);
      }
    };
    // Records one ticket that could not be read or bound. It is logged the first time, and again only when the
    // error or the ticket file changes; a refusal waits for the ticket file to change, anything else backs off.
    const setTicketAside = (key, sig, err, describe, retry = retryableStatus(err.status)) => {
      const prev = setAside.get(key);
      const delay = !retry ? 0 : prev && prev.sig === sig && prev.delay ? Math.min(prev.delay * 2, bindRetryMaxMs) : bindRetryMs;
      const message = `${err.message || err}${err.status ? ` (HTTP ${err.status})` : ""}`;
      if (!prev || prev.sig !== sig || prev.message !== message) {
        say(describe, message, retry ? `- retrying in ${delay < 1000 ? `${delay}ms` : `${Math.round(delay / 1000)}s`}; other reviews are not affected` : "- set aside until its ticket file changes; other reviews are not affected");
      }
      setAside.set(key, { sig, message, delay, retryAt: retry ? Date.now() + delay : Infinity });
    };
    // Every ticket is handled on its own: one that cannot be read or bound never holds up the others.
    // A ticket set aside still counts as active, like a ticket whose conversation has not attached yet:
    // every unexpired ticket keeps the relay up, matching resumeRelay, which would otherwise start a new relay
    // that tries the same ticket again a minute later. A conversation none of whose tickets is left (expired,
    // removed) is no longer asked for.
    const scan = async () => {
      let active = 0, firstError = null, changed = false;
      const seen = new Set(), wanted = new Set();
      // Attach files first: a ticket is written before its attach file, so every attach file read here has its ticket below.
      const attached = attachFiles(), tickets = ticketFiles();
      for (const [name, file] of tickets) {
        if (controller.signal.aborted) break;
        const key = name.slice(0, -".json".length), path = join(p.tickets, name);
        seen.add(key);
        if (file.error) { setTicketAside(key, `file:${file.st.mtimeMs}:${file.st.size}`, file.error, `cannot read ticket ${key}:`, false); continue; }
        const ticket = file.value;
        // An expired ticket is nobody's: whichever relay meets it removes it, also one of another credential.
        if (Date.now() > ticket?.expiresAt) { orNull(() => unlinkSync(path)); orNull(() => unlinkSync(join(p.attach, name))); setAside.delete(key); continue; }
        if (!ticket || ticket.credKey !== credKey) continue;
        active++;
        const attach = attached.get(name);
        const { target, consumerId } = routeOf(file, attach);
        if (!target) continue;
        if (gone.has(consumerId)) continue;
        if (bound.get(key) !== consumerId) {
          const sig = sha(JSON.stringify(ticket), target.host, target.id, file.st.mtimeMs);
          const prev = setAside.get(key);
          if (prev && prev.sig === sig && Date.now() < prev.retryAt) continue;
          try {
            await request(ticket, ticket.agentId, "", { consumerId, ...(ticket.boxId ? { boxId: ticket.boxId } : {}), reviewId: ticket.reviewId, host: target.host, capability: CAPABILITIES[target.host] });
          } catch (err) {
            if (controller.signal.aborted) break;
            setTicketAside(key, sig, err, `cannot bind review ${ticket.reviewId}${ticket.boxId ? ` on box ${ticket.boxId}` : ""} (ticket ${key}, agent ${ticket.agentId}, ${target.host} ${target.id}):`);
            firstError ||= err;
            continue;
          }
          setAside.delete(key);
          bound.set(key, consumerId);
          lastWork = Date.now();
          say("bound review", ticket.reviewId, "to", target.host, target.id);
        }
        wanted.add(consumerId);
        if (!consumers.has(consumerId)) { consumers.set(consumerId, { id: consumerId, agentId: ticket.agentId, ticket, target }); changed = true; }
      }
      for (const key of setAside.keys()) if (!seen.has(key)) setAside.delete(key);
      for (const key of bound.keys()) if (!seen.has(key)) bound.delete(key);
      // An attach file outlives its ticket only when a relay stopped between removing the two.
      for (const [name, a] of attached) if (!tickets.has(name) && Date.now() - a.st.mtimeMs > keepMs) orNull(() => unlinkSync(join(p.attach, name)));
      // How to continue a conversation is kept as long as a review of it could still bring feedback.
      if (Date.now() - lastResumeSweep > 3600_000) {
        lastResumeSweep = Date.now();
        for (const name of list(p.run)) if (/^resume-[0-9a-f]{40}\.(json|log)$/.test(name)) {
          const st = lstatSync(join(p.run, name), { throwIfNoEntry: false });
          if (st && Date.now() - st.mtimeMs > keepMs) orNull(() => unlinkSync(join(p.run, name)));
        }
      }
      if (!controller.signal.aborted) for (const id of consumers.keys()) if (!wanted.has(id)) { consumers.delete(id); changed = true; }
      return { active, firstError, changed };
    };
    say("relay started", credKey);
    if (once) {
      // One pass (tests, diagnostics): bind, claim without waiting, deliver, settle; the first failure is reported
      // after every other ticket was handled.
      const errors = [(await scan()).firstError];
      try { errors.push((await claimAll(null)).deliveryError); } catch (err) { errors.push(err); }
      if (!batch) for (const c of [...consumers.values()]) { try { await consume(c); } catch (err) { errors.push(err); } }
      errors.push(await settle());
      const firstError = errors.find(Boolean);
      if (firstError) throw firstError;
      return;
    }
    const loops = [claimLoop(), presenceLoop()];
    while (!controller.signal.aborted) {
      if (!existsSync(dir)) { say("state directory removed; relay exits"); break; }
      let active = 0;
      try {
        const scanned = await scan();
        active = scanned.active;
        if (scanned.changed) claimWake?.abort(); // the long poll asks again with the new set of conversations
        if (!batch) for (const c of consumers.values()) if (!legacy.has(c.id)) legacy.set(c.id, consume(c).finally(() => legacy.delete(c.id)));
        await settle();
      } catch (err) { say("scan:", err.message); }
      if (!active && !consumers.size && !legacy.size && !livePresences().length && Date.now() - lastWork > idleExitMs) { say("no pending reviews or live conversations; relay exits"); break; }
      await sleep(scanMs, controller.signal);
    }
    controller.abort();
    await Promise.allSettled([...loops, ...legacy.values()]);
  } finally {
    controller.abort();
    await Promise.allSettled([...legacy.values()]);
    if (Number(orNull(() => readFileSync(pidFile, "utf8"))) === process.pid) {
      orNull(() => unlinkSync(pidFile));
      if (ticketOrNull(featuresFile)?.pid === process.pid) orNull(() => unlinkSync(featuresFile));
    }
  }
}

// The codex that launched the adapter is Codex Desktop's own (inside its app bundle on macOS).
export function desktopCodex(cliPath, platform = process.platform) {
  return platform === "darwin" && /\.app\/Contents\/Resources\/codex-cli\//.test(cliPath || "");
}

// Codex Desktop runs a thread's queued follow-up when its wake link opens, whether or not that conversation is open;
// -g leaves the person's frontmost app in front.
export async function wakeCodexDesktop(threadId, { open = (url) => run("open", ["-g", url], { timeout: 15_000 }) } = {}) {
  await open(`codex://threads/wake/${threadId}`);
}

export async function codexQueue(target, message, { wake = wakeCodexDesktop, platform = process.platform } = {}) {
  accessSync(target.cliPath, constants.X_OK);
  const env = { ...process.env, ...(target.codexHome ? { CODEX_HOME: target.codexHome } : {}) };
  try {
    const { stdout } = await run(target.cliPath, ["queue", "--thread", target.threadId, "--message", message], { env, timeout: 60_000, maxBuffer: 1 << 20 });
    const m = stdout.match(/Queued message (\S+) for thread (\S+?)\.?\s*$/m);
    if (!m || m[2] !== target.threadId) { const err = new Error("codex queue did not confirm the original thread"); err.uncertain = true; throw err; }
    // The follow-up is in the thread's queue either way; without Codex Desktop running, it waits for the thread's next start.
    if (desktopCodex(target.cliPath, platform)) await wake(target.threadId).catch(() => {});
    return m[1];
  } catch (err) {
    if (err.uncertain) throw err;
    const e = new Error(`codex queue failed: ${(err.stderr || err.message || "").toString().split("\n").filter((l) => l && !/ignoring|unrecognized|is ignored/i.test(l)).slice(-2).join(" ")}`);
    e.uncertain = err.killed === true; // A timed-out command may have written the queue row.
    throw e;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "relay") {
  const opt = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : ""; };
  const dir = opt("dir"), cred = opt("cred");
  if (!isAbsolute(dir || "") || !/^[0-9a-f]{16}$/.test(cred || "")) { console.error("relay --dir <absolute> --cred <key>"); process.exit(2); }
  const stopping = new AbortController();
  process.once("SIGTERM", () => { console.log(stamp(), "relay stopping (SIGTERM)"); stopping.abort(); });
  runRelay({ dir, credKey: cred, signal: stopping.signal }).then(() => process.exit(0), (err) => { console.error(stamp(), "relay stopped:", err?.message || err); process.exit(1); });
}
