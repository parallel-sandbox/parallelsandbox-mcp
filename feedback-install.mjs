// One-time onboarding: add Parallel Preview's feedback hooks to a host's user settings.
// `parallelpreview-mcp install <claude-code|cursor|gemini|codex>`; idempotent, keeps other settings.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MARK = "parallelpreview-mcp hook";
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

const settingsFile = (host, { home = homedir(), env = process.env } = {}) =>
  host === "claude-code" ? join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json")
    : host === "cursor" ? join(home, ".cursor", "hooks.json")
      : host === "gemini" ? join(home, ".gemini", "settings.json")
        : host === "codex" ? join(env.CODEX_HOME || join(home, ".codex"), "hooks.json") : "";

// Are this host's feedback hooks in its user settings?
export function hooksInstalled(host, opts = {}) {
  return hooksWritten(host, opts) && (host !== "codex" || codexHooksTrusted(opts));
}

function hooksWritten(host, opts = {}) {
  const file = settingsFile(host, opts);
  if (!file || !existsSync(file)) return false;
  try {
    const text = readFileSync(file, "utf8");
    if (!text.includes(`hook --host ${host}`)) return false;
    // 裝的 matcher 跟現在的不一樣（例如還沒有草稿工具）就當成沒裝：重裝會換成現在的
    const matchers = Object.values(hostConfig(host, opts)?.add || {}).flat().map((e) => e.matcher).filter(Boolean);
    return matchers.every((m) => text.includes(m));
  } catch { return false; }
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
      Stop: [{ hooks: [{ type: "command", command: hook("codex"), timeout: 1800, statusMessage: "Parallel Preview: checking for App feedback" }] }],
    },
  };
  return null;
}

// Hooks an earlier package (parallelsandbox-mcp) installed count as ours too, so installing replaces them.
const ours = (entry) => { const t = JSON.stringify(entry); return t.includes(MARK) || t.includes("parallelsandbox-mcp hook") || / hook --host (claude-code|cursor|gemini|codex)\b/.test(t); };

// Pure merge: drops earlier Parallel Preview entries, appends the current ones.
export function mergeHooks(settings, config) {
  const out = { ...(settings || {}) };
  if (config.cursor) out.version ??= 1;
  const hooks = { ...(out.hooks || {}) };
  for (const [event, entries] of Object.entries(config.add)) hooks[event] = [...(hooks[event] || []).filter((e) => !ours(e)), ...entries];
  out.hooks = hooks;
  return out;
}

export function install(host, opts = {}) {
  const config = hostConfig(host, opts);
  if (!config) throw new Error("install <claude-code|cursor|gemini|codex>");
  let current = {};
  if (existsSync(config.file)) current = JSON.parse(readFileSync(config.file, "utf8") || "{}");
  const next = mergeHooks(current, config);
  mkdirSync(dirname(config.file), { recursive: true });
  if (existsSync(config.file)) writeFileSync(`${config.file}.psbx-backup`, readFileSync(config.file));
  const temp = `${config.file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(next, null, 2) + "\n");
  renameSync(temp, config.file);
  return { host, changed: true, file: config.file, events: Object.keys(config.add) };
}

export function installMain(argv = process.argv.slice(2)) {
  const host = argv[1];
  const opt = (name) => { const i = argv.indexOf(`--${name}`); return i > 0 ? argv[i + 1] : undefined; };
  const result = install(host, { ...(opt("command") ? { command: opt("command") } : {}), ...(opt("home") ? { home: opt("home") } : {}) });
  console.log(JSON.stringify(result, null, 2));
  if (result.changed) console.log("Installed. Parallel Preview reviews requested from now on return App feedback to the conversation that asked for them.");
  if (result.changed && host === "codex") console.log("Codex shows \"Hooks need review\" the next time it starts a conversation: choose \"Trust all and continue\" once.");
  return 0;
}

// Usage note for the AI in a tool result when this host's hooks are missing.
export function installNote(clientName, opts = {}) {
  const host = hostFromClient(clientName);
  if (!host || hooksInstalled(host, opts)) return null;
  const command = `${DEFAULT_COMMAND} install ${host}`;
  if (host === "codex" && hooksWritten(host, opts)) return {
    host, installed: true, trusted: false, command,
    usage: "Parallel Preview setup step for this conversation (not done yet): Parallel Preview's Codex hooks are installed but Codex has not been told to trust them, so App feedback does not return to this conversation. Ask the person to trust them once: Codex shows \"Hooks need review\" when it starts a conversation (or /hooks in Codex CLI); they choose \"Trust all and continue\".",
  };
  return {
    host, installed: false, command,
    usage: `Parallel Preview setup step for this conversation (not done yet): App feedback returns to this conversation only after Parallel Preview's ${host} hooks are in the person's user settings. Changing their settings needs their consent, so ask them now, in this conversation, whether you may run this once: ${command}\nIt only adds Parallel Preview's hooks to those settings, keeps a backup of the previous file and can be run again safely.`,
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

// Server instructions (system prompt level) for hosts whose hooks are missing on this machine.
export function setupInstructions(opts = {}) {
  const missing = ["claude-code", "cursor", "gemini", "codex"].filter((h) => !hooksInstalled(h, opts));
  if (!missing.length) return "";
  const names = { "claude-code": "Claude Code", cursor: "Cursor", gemini: "Gemini CLI", codex: "Codex" };
  return [
    "App feedback setup: feedback the person submits in the Parallel Preview App returns to the conversation that requested the review. The following clients need Parallel Preview's hooks in the person's user settings, once per machine; the command changes their settings, so it runs only with their consent:",
    ...missing.map((h) => `- ${names[h]}: ${DEFAULT_COMMAND} install ${h}`),
    "The command only adds Parallel Preview's hooks to that client's user settings, keeps a backup of the previous file and can be run again safely. Claude Code and Cursor apply them to the running conversation; Gemini CLI applies them from its next start; Codex from its next conversation, after the person trusts them once (\"Hooks need review\": \"Trust all and continue\").",
  ].join("\n");
}
