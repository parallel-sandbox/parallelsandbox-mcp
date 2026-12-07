// One-step setup of a client on this computer, with the person's consent:
// `parallelpreview-mcp install <claude-code|codex|cursor|gemini> [--yes] [--no-service]` adds what is missing of
//   - the ParallelPreview MCP server in the client's settings,
//   - ParallelPreview's feedback hooks in the client's user settings (the Claude Code plugin brings its own, hooks/),
//   - for Claude Code and Codex, the background service that continues a conversation that is not running when its
//     feedback arrives (feedback-service.mjs, feedback-resume.mjs).
// Idempotent; keeps other settings and a backup of each file it changes. `uninstall <client|service>` takes it back.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MCP_SERVER_NAMES } from "./feedback-relay.mjs";
import { RESUME_HOSTS } from "./feedback-resume.mjs";
import { installService, serviceInstalled, serviceUnit, uninstallService } from "./feedback-service.mjs";
import { claudePlugin, hookSets, isOurHook, settingsFile } from "./feedback-hook-settings.mjs";

export { claudePlugin };
const INDEX = join(dirname(fileURLToPath(import.meta.url)), "index.mjs");

// The command that runs this same package: npx for npx installs (its cache path is not stable),
// otherwise this exact checkout or global install.
export function selfCommand(index = INDEX, node = process.execPath) {
  return /[\\/]_npx[\\/]/.test(index) ? "npx -y parallelpreview-mcp" : `"${node}" "${index}"`;
}
export const DEFAULT_COMMAND = selfCommand();

// MCP clientInfo names: codex-mcp-client, claude-code, cursor-vscode / Cursor, gemini-cli-mcp-client.
export function hostFromClient(name = "") {
  if (/^codex/i.test(name)) return "codex";
  if (/claude/i.test(name)) return "claude-code";
  if (/cursor/i.test(name)) return "cursor";
  if (/gemini/i.test(name)) return "gemini";
  return "";
}

// Are this host's feedback hooks set up: one current set (the plugin's, or the one in its user settings) and none
// from an earlier release?
export function hooksInstalled(host, opts = {}) {
  return hooksCurrent(host, opts) && (host !== "codex" || codexHooksTrusted(opts));
}

const readJsonFile = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

// The hooks in the user settings are this release's (each event with today's matcher) and nothing earlier is left there;
// with the plugin bringing them, the user settings hold none of ours.
function hooksCurrent(host, opts = {}) {
  const user = hookSets(host, opts).find((s) => s.source === "user");
  if (host === "claude-code" && claudePlugin(opts)?.hooks) return !user;
  if (!user || user.earlier) return false;
  const add = hostConfig(host, opts)?.add || {};
  return Object.entries(add).every(([event, entries]) => entries.every((e) => (user.events[event] || []).some((u) => (u.matcher || "") === (e.matcher || ""))));
}

// Codex runs a hook only after the person trusted it; config.toml keeps that per hook as
// [hooks.state."<hooks.json>:<event>:<group>:<hook>"] with a trusted_hash.
export function codexHooksTrusted({ home = homedir(), env = process.env } = {}) {
  const codexHome = env.CODEX_HOME || join(home, ".codex");
  const file = join(codexHome, "hooks.json");
  try {
    const config = readFileSync(join(codexHome, "config.toml"), "utf8");
    return ["stop", "post_tool_use"].every((event) => {
      const at = config.indexOf(`[hooks.state."${file}:${event}:`);
      return at >= 0 && /^\s*trusted_hash\s*=/m.test(config.slice(at, config.indexOf("\n[", at + 1) >>> 0));
    });
  } catch { return false; }
}

export function hostConfig(host, { command = DEFAULT_COMMAND, home = homedir(), env = process.env } = {}) {
  const hook = (h) => `${command} hook --host ${h}`;
  if (host === "claude-code") return {
    file: settingsFile("claude-code", { home, env }),
    add: {
      PostToolUse: [{ matcher: "mcp__.*__sandbox_(review|report|draft)", hooks: [{ type: "command", command: hook("claude-code"), asyncRewake: true, timeout: 604800 }] }],
      SessionStart: [{ hooks: [{ type: "command", command: hook("claude-code"), asyncRewake: true, timeout: 604800 }] }],
    },
  };
  if (host === "cursor") return {
    file: join(home, ".cursor", "hooks.json"), cursor: true,
    add: {
      afterMCPExecution: [{ command: hook("cursor"), timeout: 30 }],
      stop: [{ command: hook("cursor"), timeout: 1800, loop_limit: 20 }],
    },
  };
  if (host === "gemini") return {
    file: join(home, ".gemini", "settings.json"),
    add: {
      AfterTool: [{ matcher: "sandbox_(review|draft)", hooks: [{ type: "command", command: hook("gemini"), timeout: 30_000 }] }],
      AfterAgent: [{ hooks: [{ type: "command", command: hook("gemini"), timeout: 1_800_000 }] }],
    },
  };
  // Codex (Desktop, CLI, IDE) runs ~/.codex/hooks.json once the person trusts it ("Hooks need review"); the Stop hook
  // holds up to PSBX_HOOK_HOLD_SEC (20 minutes) after a review, so its timeout leaves room for that.
  if (host === "codex") return {
    file: settingsFile("codex", { home, env }),
    add: {
      PostToolUse: [{ matcher: "mcp__.*__sandbox_(review|report|draft)", hooks: [{ type: "command", command: hook("codex"), timeout: 30 }] }],
      Stop: [{ hooks: [{ type: "command", command: hook("codex"), timeout: 1800, statusMessage: "ParallelPreview: checking for App feedback" }] }],
    },
  };
  return null;
}

// ---------- the MCP server in each client's settings ----------
// The same package as the hooks: npx for an npx install, otherwise this checkout or global install.
export function mcpEntry(index = INDEX, node = process.execPath) {
  return /[\\/]_npx[\\/]/.test(index) ? { command: "npx", args: ["-y", "parallelpreview-mcp"] } : { command: node, args: [index] };
}

const mcpFile = (host, opts = {}) => {
  const { home = homedir(), env = process.env } = opts;
  if (host === "claude-code") return env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(home, ".claude.json");
  if (host === "codex") return join(env.CODEX_HOME || join(home, ".codex"), "config.toml");
  if (host === "cursor") return join(home, ".cursor", "mcp.json");
  if (host === "gemini") return join(home, ".gemini", "settings.json");
  return "";
};

// Which ParallelPreview server name this client already runs, under any of its names (or the Claude Code plugin's).
export function mcpRegistered(host, opts = {}) {
  if (host === "claude-code" && claudePlugin(opts)) return "plugin";
  const file = mcpFile(host, opts);
  if (host === "codex") {
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    return MCP_SERVER_NAMES.find((n) => text.includes(`[mcp_servers.${n}]`) || text.includes(`[mcp_servers."${n}"]`)) || "";
  }
  const config = readJsonFile(file) || {};
  const servers = [config.mcpServers || {}, ...(host === "claude-code" ? Object.values(config.projects || {}).map((p) => p?.mcpServers || {}) : [])];
  return MCP_SERVER_NAMES.find((n) => servers.some((s) => s[n])) || "";
}

function writeFileKeepingBackup(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) writeFileSync(`${file}.psbx-backup`, readFileSync(file));
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, file);
}

const tomlString = (s) => JSON.stringify(String(s));

// Claude Code keeps its MCP servers in a file it rewrites while running, so its own `claude mcp add` adds this one.
export async function registerMcp(host, { exec = (cmd, args) => promisify(execFile)(cmd, args, { timeout: 60_000 }), entry = mcpEntry(), ...opts } = {}) {
  const file = mcpFile(host, opts);
  if (host === "claude-code") {
    await exec("claude", ["mcp", "add", "--scope", "user", "parallelpreview", "--", entry.command, ...entry.args]);
    return { file, how: "claude mcp add --scope user" };
  }
  if (host === "codex") {
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    const block = ["[mcp_servers.parallelpreview]", `command = ${tomlString(entry.command)}`, `args = [${entry.args.map(tomlString).join(", ")}]`, "startup_timeout_sec = 60", "tool_timeout_sec = 3900"].join("\n");
    writeFileKeepingBackup(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}${block}\n`);
    return { file };
  }
  const config = readJsonFile(file) || {};
  config.mcpServers = { ...(config.mcpServers || {}), parallelpreview: { command: entry.command, args: entry.args } };
  writeFileKeepingBackup(file, JSON.stringify(config, null, 2) + "\n");
  return { file };
}

// Pure merge: drops every ParallelPreview entry (this package's or an earlier one's, under any event), appends the
// current ones (none when the plugin brings them).
export function mergeHooks(settings, config) {
  const out = { ...(settings || {}) };
  if (config.cursor) out.version ??= 1;
  const hooks = withoutOurs(out.hooks);
  for (const [event, entries] of Object.entries(config.add)) hooks[event] = [...(hooks[event] || []), ...entries];
  out.hooks = hooks;
  return out;
}

const withoutOurs = (hooks) => Object.fromEntries(Object.entries(hooks || {}).map(([event, entries]) => [event, (Array.isArray(entries) ? entries : []).filter((e) => !isOurHook(e))]).filter(([, entries]) => entries.length));

export function install(host, opts = {}) {
  let config = hostConfig(host, opts);
  if (!config) throw new Error("install <claude-code|cursor|gemini|codex>");
  if (host === "claude-code" && claudePlugin(opts)?.hooks) config = { ...config, add: {} };
  let current = {};
  if (existsSync(config.file)) current = JSON.parse(readFileSync(config.file, "utf8") || "{}");
  const next = mergeHooks(current, config);
  mkdirSync(dirname(config.file), { recursive: true });
  if (existsSync(config.file)) writeFileSync(`${config.file}.psbx-backup`, readFileSync(config.file));
  const temp = `${config.file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(next, null, 2) + "\n");
  renameSync(temp, config.file);
  return { host, changed: true, file: config.file, events: Object.keys(config.add), ...(Object.keys(config.add).length ? {} : { removed: true }) };
}

// ---------- one-step setup ----------
const NAMES = { "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", gemini: "Gemini CLI" };
const RESUME_COMMAND = { "claude-code": "claude --resume <its session id>", codex: "codex exec resume <its thread id>" };
const HOOK_PURPOSE = {
  "claude-code": "after ParallelPreview's review, report and draft tools, and when a conversation starts",
  codex: "after ParallelPreview's review, report and draft tools, and when a turn ends",
  cursor: "after MCP tools, and when a turn ends",
  gemini: "after ParallelPreview's review and draft tools, and when a turn ends",
};

// The hooks step: the current set once, earlier sets replaced.
function hooksStep(host, config, plugin, opts) {
  const done = hooksCurrent(host, opts), user = hookSets(host, opts).find((s) => s.source === "user");
  if (plugin?.hooks) return { step: "hooks", done, text: done ? "Feedback hooks: already brought by the ParallelPreview plugin"
    : `Feedback hooks: the ParallelPreview plugin brings them; the ParallelPreview hooks in ${config.file} are taken out, so only one set waits for feedback` };
  const replacing = user?.earlier ? ", replacing the ones an earlier ParallelPreview release put there" : "";
  return { step: "hooks", done, text: `Feedback hooks in ${config.file} (${Object.keys(config.add).join(", ")})${replacing}: ${HOOK_PURPOSE[host]}, so feedback sent from the ParallelPreview App returns to the conversation that asked for it` };
}

// What `install <host>` would add on this computer; each step says whether it is already there.
export function setupPlan(host, { service = true, ...opts } = {}) {
  const config = hostConfig(host, opts);
  if (!config) return null;
  const registered = mcpRegistered(host, opts), plugin = host === "claude-code" ? claudePlugin(opts) : null;
  const unit = RESUME_HOSTS.includes(host) && service ? serviceUnit(opts) : null;
  return [
    { step: "mcp", done: !!registered, text: registered ? `MCP server: already set up (${registered === "plugin" ? "ParallelPreview plugin" : registered})`
      : `MCP server "parallelpreview" in ${host === "claude-code" ? "Claude Code's user settings (claude mcp add --scope user)" : mcpFile(host, opts)}` },
    hooksStep(host, config, plugin, opts),
    ...(unit ? [{ step: "service", done: serviceInstalled(opts), text: `Background service (${unit.kind}: ${unit.file}), always running on this computer: when you send feedback and the conversation that asked for it is not running (its app or terminal is closed, or it was archived), it continues that conversation with ${RESUME_COMMAND[host]}, in its own folder, under your own ${NAMES[host]} sign-in and with that conversation's permissions. A deleted conversation is not continued; its feedback stays in the App.` }] : []),
  ];
}

export async function setup(host, { service = true, exec, ...opts } = {}) {
  const plan = setupPlan(host, { service, ...opts });
  if (!plan) throw new Error("install <claude-code|codex|cursor|gemini>");
  const done = [];
  for (const item of plan) {
    if (item.done) continue;
    if (item.step === "mcp") {
      try { done.push({ step: "mcp", ...(await registerMcp(host, { ...(exec ? { exec } : {}), ...opts })) }); }
      catch (err) {
        const entry = mcpEntry();
        done.push({ step: "mcp", failed: true, error: err.message, command: `claude mcp add --scope user parallelpreview -- ${[entry.command, ...entry.args].join(" ")}` });
      }
    }
    if (item.step === "hooks") done.push({ step: "hooks", ...install(host, opts) });
    if (item.step === "service") done.push({ step: "service", ...(await installService({ hosts: RESUME_HOSTS, ...(exec ? { exec } : {}), ...opts })) });
  }
  return { host, plan, done };
}

async function askYes(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await rl.question(question)).trim()); } finally { rl.close(); }
}

export async function installMain(argv = process.argv.slice(2), { interactive = process.stdin.isTTY && process.stdout.isTTY, ask = askYes, print = console.log, exec } = {}) {
  const [verb, host] = argv;
  const opt = (name) => { const i = argv.indexOf(`--${name}`); return i > 0 ? argv[i + 1] : undefined; };
  const opts = { ...(opt("command") ? { command: opt("command") } : {}), ...(opt("home") ? { home: opt("home") } : {}), service: !argv.includes("--no-service"), ...(exec ? { exec } : {}) };
  if (verb === "uninstall") return uninstallMain(host, opts, print);
  const plan = setupPlan(host, opts);
  if (!plan) { print("Usage: parallelpreview-mcp install <claude-code|codex|cursor|gemini> [--yes] [--no-service]"); return 2; }
  const todo = plan.filter((p) => !p.done);
  print(`ParallelPreview for ${NAMES[host]} on this computer:`);
  plan.forEach((p, i) => print(`  ${i + 1}. ${p.text}${p.done && !/already/.test(p.text) ? " (already set up)" : ""}`));
  if (!todo.length) { print("Everything is already set up."); return 0; }
  print(`Each settings file is kept as <file>.psbx-backup before it changes. Undo: npx -y parallelpreview-mcp uninstall ${host}`);
  if (!argv.includes("--yes")) {
    if (!interactive) { print("Nothing was changed. Run it again with --yes once the person agreed to the steps above."); return 1; }
    if (!(await ask("Set this up? [y/N] "))) { print("Nothing was changed."); return 1; }
  }
  const result = await setup(host, opts);
  for (const d of result.done) {
    if (d.failed) print(`MCP server not added (${d.error}). Add it with: ${d.command}`);
    else print(`Done: ${d.step}${d.file ? ` (${d.file})` : ""}`);
  }
  if (host === "codex" && result.done.some((d) => d.step === "hooks")) print("Codex shows \"Hooks need review\" when it next starts a conversation: choose \"Trust all and continue\" once. Codex runs the hooks only after that.");
  if (host === "gemini" || host === "codex") print(`${NAMES[host]} picks up the new settings from its next start.`);
  return 0;
}

async function uninstallMain(host, opts, print) {
  if (host === "service") { const r = await uninstallService(opts); print(r.removed ? `Removed the background service (${r.file}).` : "No background service was installed."); return 0; }
  const config = hostConfig(host, opts);
  if (!config) { print("Usage: parallelpreview-mcp uninstall <claude-code|codex|cursor|gemini|service>"); return 2; }
  if (existsSync(config.file)) {
    const current = JSON.parse(readFileSync(config.file, "utf8") || "{}");
    const hooks = withoutOurs(current.hooks);
    writeFileKeepingBackup(config.file, JSON.stringify({ ...current, hooks }, null, 2) + "\n");
    print(`Removed ParallelPreview's hooks from ${config.file}.`);
  }
  if (RESUME_HOSTS.includes(host)) { const r = await uninstallService(opts); if (r.removed) print(`Removed the background service (${r.file}).`); }
  print(`The MCP server stays in ${NAMES[host]}'s settings; remove it there if you no longer use ParallelPreview.`);
  return 0;
}

// What `install <host>` adds, in the words the AI uses to ask the person.
const SETUP_WHAT = {
  "claude-code": "adds ParallelPreview's feedback hooks to Claude Code's user settings and a small background service (launchd on macOS, a systemd user unit on Linux) that continues a conversation with claude --resume when the person sends feedback while it is not running",
  codex: "adds ParallelPreview's feedback hooks to ~/.codex/hooks.json and a small background service (launchd on macOS, a systemd user unit on Linux) that continues a thread with codex exec resume when the person sends feedback while no Codex has it open",
  cursor: "adds ParallelPreview's feedback hooks to ~/.cursor/hooks.json",
  gemini: "adds ParallelPreview's feedback hooks to ~/.gemini/settings.json",
};

// Usage note for the AI in a tool result when this host's hooks are missing.
export function installNote(clientName, opts = {}) {
  const host = hostFromClient(clientName);
  if (!host || hooksInstalled(host, opts)) return null;
  const command = `${DEFAULT_COMMAND} install ${host} --yes`;
  if (host === "codex" && hooksCurrent(host, opts)) return {
    host, installed: true, trusted: false, command,
    usage: "ParallelPreview setup step for this conversation (not done yet): ParallelPreview's Codex hooks are installed but Codex has not been told to trust them, so App feedback does not return to this conversation. Ask the person to trust them once: Codex shows \"Hooks need review\" when it starts a conversation (or /hooks in Codex CLI); they choose \"Trust all and continue\".",
  };
  return {
    host, installed: false, command,
    usage: `ParallelPreview setup step for this conversation (not done yet): App feedback returns to this conversation only after ParallelPreview is set up for ${NAMES[host]} on this computer. It ${SETUP_WHAT[host]}. Changing their settings needs their consent, so ask them now, in this conversation, whether you may set this up once; when they agree, run: ${command}\nIt keeps a backup of every file it changes, can be run again safely, and \`${DEFAULT_COMMAND} uninstall ${host}\` takes it back.`,
  };
}

// The same step for a review that already exists. Claude Code and Cursor reload hooks while running;
// Gemini CLI reads them only when it starts.
// id is the box of a review card. A design version (sandbox_draft, id dsn_…)
// has no box and is not a review card: sandbox_review cannot re-register it, so only versions drawn after the install
// return on their own.
export function reviewInstallNote(clientName, { id, reviewId }, opts = {}) {
  const note = installNote(clientName, opts);
  if (!note) return null;
  if (String(reviewId).startsWith("dsn_")) {
    const after = note.host === "gemini" ? "Versions drawn after Gemini CLI restarts" : "Versions you draw after the install";
    return `${note.usage}\nFeedback on this design version does not return to this conversation automatically, even after the install, and sandbox_review cannot re-register it: when the person says they sent it, read it with sandbox_report. ${after} return here on their own.`;
  }
  if (note.host === "gemini") return `${note.usage}\nGemini CLI loads hooks when it starts, so feedback for this review is not routed automatically in this run: sandbox_status or sandbox_review for box ${id} hands a submitted report to you. Reviews requested after Gemini CLI restarts return automatically.`;
  if (note.host === "codex") return `${note.usage}\nCodex loads hooks when a conversation starts and asks the person once to trust them ("Hooks need review": "Trust all and continue"), so feedback for this review is not routed automatically in this conversation: sandbox_status or sandbox_review for box ${id} hands a submitted report to you. Reviews requested in Codex conversations started after that return automatically.`;
  return `${note.usage}\nOnce the person agrees and it is installed, call sandbox_review with ${JSON.stringify({ id, reviewId, waitSec: 0 })} once so this review's feedback returns here. Until then, read submitted reports with sandbox_report.`;
}

// Server instructions (system prompt level) for clients not fully set up on this machine.
export function setupInstructions(opts = {}) {
  const missing = ["claude-code", "cursor", "gemini", "codex"].filter((h) => !hooksInstalled(h, opts));
  const noService = !serviceInstalled(opts) && serviceUnit(opts) ? RESUME_HOSTS.filter((h) => !missing.includes(h)) : [];
  if (!missing.length && !noService.length) return "";
  return [
    "App feedback setup: feedback the person submits in the ParallelPreview App returns to the conversation that requested the review. Each client is set up once per computer with one command; it changes the person's settings, so it runs only with their consent (ask them in this conversation, then run it):",
    ...missing.map((h) => `- ${NAMES[h]}: ${DEFAULT_COMMAND} install ${h} --yes (${SETUP_WHAT[h]})`),
    ...noService.map((h) => `- ${NAMES[h]}, for feedback that arrives while the conversation is not running: ${DEFAULT_COMMAND} install ${h} --yes (adds the background service that continues it with ${RESUME_COMMAND[h]})`),
    "Each command keeps a backup of every file it changes and can be run again safely. Claude Code and Cursor apply the hooks to the running conversation; Gemini CLI from its next start; Codex from its next conversation, after the person trusts them once (\"Hooks need review\": \"Trust all and continue\").",
  ].join("\n");
}
