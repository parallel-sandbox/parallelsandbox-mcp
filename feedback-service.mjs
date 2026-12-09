// The background service: `parallelpreview-mcp service`, kept running by launchd (macOS) or a systemd user unit
// (Linux). It keeps one relay running for every signed-in account with a review still open on this computer, also
// while no AI client runs and after a restart, so feedback reaches a conversation that is not running: a Codex thread
// through its own Codex queue (feedback-relay.mjs codexQueue), a Claude Code session continued with claude --resume
// (feedback-resume.mjs). `install` sets it up with the person's consent and records that consent in run/resume.json;
// `uninstall` removes both.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { credentialKey, defaultFeedbackDir, orNull, paths, privateDir, readJson, sha, sleep, spawnDetachedRelay, VERSION, versionBelow, writeJson } from "./feedback-relay.mjs";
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
    const program = args.map((a) => `    <string>${xml(a)}</string>`).join("\n");
    return {
      kind: "launchd", file: join(home, "Library", "LaunchAgents", `${LABEL}.plist`), program,
      content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${program}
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
      // bootout returns before the instance it stops has gone, and bootstrap fails until it has: tried again for 5 s.
      start: (uid) => [["launchctl", ["bootout", `gui/${uid}/${LABEL}`], true], ["launchctl", ["bootstrap", `gui/${uid}`, join(home, "Library", "LaunchAgents", `${LABEL}.plist`)], false, 20]],
      stop: (uid) => [["launchctl", ["bootout", `gui/${uid}/${LABEL}`], true]],
    };
  }
  const program = `ExecStart=${args.map(unitQuote).join(" ")}`;
  if (platform === "linux") return {
    kind: "systemd", file: join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user", UNIT), program,
    content: `[Unit]
Description=ParallelPreview: returns App feedback to the AI conversation that asked for it

[Service]
${program}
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

// The person agreed to a service on this computer: its unit is there and their consent is recorded.
export const serviceAgreed = (opts = {}) => {
  const unit = serviceUnit(opts);
  return !!unit && existsSync(unit.file) && !!orNull(() => readJson(resumeConsentFile(opts.dir || defaultFeedbackDir(opts.env))));
};

// Installed: the person agreed to it and its unit runs this same package (a unit an earlier release wrote runs that release).
export const serviceInstalled = (opts = {}) => {
  const unit = serviceUnit(opts);
  return serviceAgreed(opts) && !!orNull(() => readFileSync(unit.file, "utf8").includes(unit.program));
};

// The npm release a unit runs (parallelpreview-mcp@<release>); none for a checkout or a global install.
const pinnedRelease = (text) => /parallelpreview-mcp@(\d[^\s"<]*)/.exec(text || "")?.[1] || null;

// The part of a unit that names what it runs: launchd's ProgramArguments array, systemd's ExecStart line.
const PROGRAM = { launchd: /(<key>ProgramArguments<\/key>\s*<array>\n)[\s\S]*?(\n\s*<\/array>)/, systemd: /^ExecStart=.*$/m };

// A service the person agreed to runs the newest release an adapter on this computer runs: an adapter of a newer release
// than the unit's puts its own release in the unit and restarts it; the rest of the unit (PATH, folders) stays as the
// install wrote it. One adapter at a time does it (run/service-upgrade.lock, taken over after a minute); the others then
// find the unit current. The restart runs apart from the adapter (restartApart), which may be gone before it ends.
export async function upgradeService({ restart = restartApart, uid = process.getuid?.() ?? 0, ...opts } = {}) {
  const unit = serviceUnit(opts), dir = opts.dir || defaultFeedbackDir(opts.env);
  const consent = orNull(() => readJson(resumeConsentFile(dir)));
  const text = unit && orNull(() => readFileSync(unit.file, "utf8"));
  const from = pinnedRelease(text), to = pinnedRelease(unit?.program);
  if (!consent || !from || !to || !versionBelow(from, to)) return null;
  privateDir(paths(dir).run);
  const lock = join(paths(dir).run, "service-upgrade.lock");
  const take = () => { try { writeFileSync(lock, String(process.pid), { flag: "wx" }); return true; } catch (err) { if (err.code === "EEXIST") return false; throw err; } };
  if (!take()) {
    if (Date.now() - (orNull(() => statSync(lock).mtimeMs) ?? Date.now()) < 60_000) return null;
    orNull(() => unlinkSync(lock));
    if (!take()) return null;
  }
  try {
    const next = unit.kind === "launchd" ? text.replace(PROGRAM.launchd, (_, open, close) => `${open}${unit.program}${close}`) : text.replace(PROGRAM.systemd, unit.program);
    if (next === text) return null;
    writeFileSync(unit.file, next, { mode: 0o644 });
    writeJson(resumeConsentFile(dir), { ...consent, version: VERSION });
    await restart(unit.start(uid));
    return { from, to };
  } finally { orNull(() => unlinkSync(lock)); }
}

// restartApart runs a unit's start commands in a shell of its own session, retrying each as runAll does. The restart has
// to outlive the adapter that asks for it: launchd's bootout ends every process of the service's job, an adapter that a
// conversation resumed by the service started among them, and a client can close its adapter at any moment, also
// between bootout and bootstrap; either way the service would stay stopped.
export function restartApart(commands, { spawnImpl = spawn } = {}) {
  const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const script = commands.map(([cmd, args, , retries = 0]) =>
    `n=0; until ${[cmd, ...args].map(quote).join(" ")} >/dev/null 2>&1; do n=$((n+1)); [ "$n" -gt ${retries} ] && break; sleep 0.25; done`).join("\n");
  spawnImpl("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" }).unref();
}

// [command, args, mayFail, retries]: a command that fails is tried again every 250 ms, up to retries more times.
async function runAll(commands, exec) {
  for (const [cmd, args, mayFail, retries = 0] of commands) {
    for (let attempt = 0; ; attempt++) {
      try { await exec(cmd, args); break; } catch (err) {
        if (attempt < retries) { await sleep(250); continue; }
        if (!mayFail) throw new Error(`${cmd} ${args.join(" ")}: ${(err.stderr || err.message || "").toString().trim()}`);
        break;
      }
    }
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
