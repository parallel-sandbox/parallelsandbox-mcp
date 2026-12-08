// The background service: `parallelpreview-mcp service`, kept running by launchd (macOS) or a systemd user unit
// (Linux). It keeps one relay running for every signed-in account with a review still open on this computer, also
// while no AI client runs and after a restart, so feedback reaches a conversation that is not running: a Codex thread
// through its own Codex queue (feedback-relay.mjs codexQueue), a Claude Code session continued with claude --resume
// (feedback-resume.mjs). `install` sets it up with the person's consent and records that consent in run/resume.json;
// `uninstall` removes both.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { credentialKey, defaultFeedbackDir, orNull, paths, privateDir, readJson, sha, sleep, spawnDetachedRelay, VERSION, writeJson } from "./feedback-relay.mjs";
import { resumeConsentFile } from "./feedback-resume.mjs";

const run = promisify(execFile);
const INDEX = join(dirname(fileURLToPath(import.meta.url)), "index.mjs");
export const LABEL = "com.parallelpreview.feedback";
// The clients `install` offers the service to.
export const SERVICE_HOSTS = Object.freeze(["claude-code", "codex"]);
export const UNIT = "parallelpreview-feedback.service";
// One service per feedback directory: the default one has the plain names, any other (PSBX_FEEDBACK_DIR) its own.
export function serviceName(dir, home = homedir()) {
  const suffix = dir === defaultFeedbackDir({}, home) ? "" : sha("service", dir).slice(0, 8);
  return { label: suffix ? `${LABEL}.${suffix}` : LABEL, unit: suffix ? `parallelpreview-feedback-${suffix}.service` : UNIT };
}

// The service runs this same package: the pinned npm release for an npx install (its cache path is not stable),
// otherwise this exact checkout or global install.
export function serviceArgs(index = INDEX, node = process.execPath) {
  if (!/[\\/]_npx[\\/]/.test(index)) return [node, index, "service"];
  const npx = join(dirname(node), "npx");
  return [existsSync(npx) ? npx : "npx", "-y", `parallelpreview-mcp@${VERSION}`, "service"];
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unitQuote = (s) => `"${String(s).replace(/(["\\])/g, "\\$1")}"`;

export function serviceUnit({ platform = process.platform, home = homedir(), args = serviceArgs(), env = process.env, dir = defaultFeedbackDir(env) } = {}) {
  const path = env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const { label: LABEL, unit: UNIT } = serviceName(dir, home);
  // The relays it starts sign in where the adapter that wrote the tickets did.
  const auth = env.PARALLELSANDBOX_AUTH_DIR || "";
  if (platform === "darwin") {
    const log = join(paths(dir).run, "service.log");
    return {
      kind: "launchd", file: join(home, "Library", "LaunchAgents", `${LABEL}.plist`),
      content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(path)}</string>
    <key>PSBX_FEEDBACK_DIR</key><string>${xml(dir)}</string>${auth ? `
    <key>PARALLELSANDBOX_AUTH_DIR</key><string>${xml(auth)}</string>` : ""}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`,
      start: (uid) => [["launchctl", ["bootout", `gui/${uid}/${LABEL}`], true], ["launchctl", ["bootstrap", `gui/${uid}`, join(home, "Library", "LaunchAgents", `${LABEL}.plist`)]]],
      stop: (uid) => [["launchctl", ["bootout", `gui/${uid}/${LABEL}`], true]],
    };
  }
  if (platform === "linux") return {
    kind: "systemd", file: join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user", UNIT),
    content: `[Unit]
Description=ParallelPreview: returns App feedback to the AI conversation that asked for it

[Service]
ExecStart=${args.map(unitQuote).join(" ")}
Environment=${unitQuote(`PATH=${path}`)}
Environment=${unitQuote(`PSBX_FEEDBACK_DIR=${dir}`)}${auth ? `
Environment=${unitQuote(`PARALLELSANDBOX_AUTH_DIR=${auth}`)}` : ""}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`,
    start: () => [["systemctl", ["--user", "daemon-reload"]], ["systemctl", ["--user", "enable", "--now", UNIT]], ["systemctl", ["--user", "restart", UNIT]]],
    stop: () => [["systemctl", ["--user", "disable", "--now", UNIT], true]],
  };
  return null;
}

export const serviceInstalled = (opts = {}) => {
  const unit = serviceUnit(opts);
  return !!unit && existsSync(unit.file) && !!orNull(() => readJson(resumeConsentFile(opts.dir || defaultFeedbackDir(opts.env))));
};

async function runAll(commands, exec) {
  for (const [cmd, args, mayFail] of commands) {
    try { await exec(cmd, args); } catch (err) { if (!mayFail) throw new Error(`${cmd} ${args.join(" ")}: ${(err.stderr || err.message || "").toString().trim()}`); }
  }
}

export async function installService({ hosts, exec = (cmd, args) => run(cmd, args, { timeout: 30_000 }), uid = process.getuid?.() ?? 0, ...opts } = {}) {
  const unit = serviceUnit(opts);
  if (!unit) throw new Error(`a background service is not available on ${opts.platform || process.platform}`);
  const dir = opts.dir || defaultFeedbackDir(opts.env);
  privateDir(paths(dir).run);
  writeJson(resumeConsentFile(dir), { consentedAt: new Date().toISOString(), version: VERSION, ...(hosts ? { hosts } : {}) });
  mkdirSync(dirname(unit.file), { recursive: true });
  writeFileSync(unit.file, unit.content, { mode: 0o644 });
  await runAll(unit.start(uid), exec);
  return { kind: unit.kind, file: unit.file };
}

export async function uninstallService({ exec = (cmd, args) => run(cmd, args, { timeout: 30_000 }), uid = process.getuid?.() ?? 0, ...opts } = {}) {
  const unit = serviceUnit(opts);
  const dir = opts.dir || defaultFeedbackDir(opts.env);
  orNull(() => unlinkSync(resumeConsentFile(dir)));
  if (!unit) return { removed: false };
  await runAll(unit.stop(uid), exec);
  const removed = existsSync(unit.file);
  orNull(() => unlinkSync(unit.file));
  return { kind: unit.kind, file: unit.file, removed };
}

// The accounts that still wait for feedback on this computer, by the credential key their relay runs under. Only
// a ParallelPreview sign-in (OAuth) is usable here: an API key lives in the client's MCP settings, not on disk.
export function pendingCredentials(dir, now = Date.now()) {
  const out = new Set(), tickets = paths(dir).tickets;
  for (const name of orNull(() => readdirSync(tickets)) || []) {
    if (!name.endsWith(".json")) continue;
    let t; try { t = readJson(join(tickets, name)); } catch { continue; }
    if (!t || now > t.expiresAt || !t.apiUrl || !t.mcpUrl) continue;
    if (t.credKey === credentialKey({}, t.apiUrl, t.mcpUrl)) out.add(t.credKey);
  }
  return [...out];
}

export async function runService({ dir = defaultFeedbackDir(), env = process.env, everyMs = 15_000, signal, spawnRelay = spawnDetachedRelay, print = console.log } = {}) {
  const say = (...a) => print(new Date().toISOString(), ...a);
  privateDir(paths(dir).run);
  writeJson(join(paths(dir).run, "service.json"), { pid: process.pid, version: VERSION, startedAt: Date.now() });
  say("service started", VERSION);
  const relayEnv = { ...env };
  delete relayEnv.PARALLELSANDBOX_API_KEY;
  while (!signal?.aborted) {
    for (const credKey of pendingCredentials(dir)) {
      try {
        const relay = await spawnRelay({ dir, credKey, env: relayEnv });
        if (relay?.started) say("started relay", credKey, "pid", relay.pid);
      } catch (err) { say("relay", credKey, err.message); }
    }
    await sleep(everyMs, signal);
  }
}

export async function serviceMain() {
  const stopping = new AbortController();
  process.once("SIGTERM", () => stopping.abort());
  process.once("SIGINT", () => stopping.abort());
  await runService({ signal: stopping.signal });
  return 0;
}
