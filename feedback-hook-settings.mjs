// Which ParallelPreview feedback hooks a client runs on this computer, and from where.
//
// A client may run more than one set: a Claude Code plugin brings its own (hooks/hooks.json) next to the ones an
// earlier `install` wrote into the person's settings, and settings written by an earlier package (parallelsandbox-mcp)
// stay until something replaces them. Every set waits for the same follow-ups, so exactly one of them takes them:
//   - a set from a release before RESUME_AWARE_VERSION does not know a continued turn (PSBX_RESUMED_TURN) and cannot
//     stand back, so while one is configured it is the one that waits, and the relay does not continue that client's
//     conversations (its hook would wait inside the continued turn); `install` replaces it;
//   - otherwise the plugin's set waits and the settings' copy stands back; `install` removes that copy.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { versionBelow } from "./feedback-relay.mjs";

// The first release whose hooks end at once in a turn the relay continued.
export const RESUME_AWARE_VERSION = "0.9.2";

const readJsonFile = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
export const claudeDir = ({ home = homedir(), env = process.env } = {}) => env.CLAUDE_CONFIG_DIR || join(home, ".claude");
const codexHome = ({ home = homedir(), env = process.env } = {}) => env.CODEX_HOME || join(home, ".codex");

// The user settings file that holds each client's hooks.
export function settingsFile(host, { home = homedir(), env = process.env } = {}) {
  if (host === "claude-code") return join(claudeDir({ home, env }), "settings.json");
  if (host === "cursor") return join(home, ".cursor", "hooks.json");
  if (host === "gemini") return join(home, ".gemini", "settings.json");
  if (host === "codex") return join(codexHome({ home, env }), "hooks.json");
  return "";
}

// The ParallelPreview plugin, when it is installed and enabled in Claude Code: { hooks } says whether that version
// brings the feedback hooks.
export function claudePlugin(opts = {}) {
  const dir = claudeDir(opts);
  const installed = readJsonFile(join(dir, "plugins", "installed_plugins.json"))?.plugins || {};
  const enabled = readJsonFile(join(dir, "settings.json"))?.enabledPlugins || {};
  for (const [id, entries] of Object.entries(installed)) {
    if (!/^parallelpreview@/.test(id) || enabled[id] === false) continue;
    const path = [].concat(entries).map((e) => e?.installPath).find(Boolean);
    if (path) return { id, path, hooks: existsSync(join(path, "hooks", "hooks.json")) };
  }
  return null;
}

// A hook entry this package or an earlier one (parallelsandbox-mcp) wrote.
export const isOurHook = (entry) => {
  const t = JSON.stringify(entry);
  return t.includes("parallelpreview-mcp hook") || t.includes("parallelsandbox-mcp hook") || / hook --host (claude-code|cursor|gemini|codex)\b/.test(t);
};

const commandsOf = (entry) => [entry?.command, ...(Array.isArray(entry?.hooks) ? entry.hooks.map((h) => h?.command) : [])].filter((c) => typeof c === "string");

// The release a hook command runs: npx names it (unpinned parallelpreview-mcp is the latest, parallelsandbox-mcp ended
// before RESUME_AWARE_VERSION), a checkout or global install has it in its package.json. "" when it cannot be told.
export function hookCommandVersion(command) {
  const npx = /(?:^|[\s"'/])(parallelpreview-mcp|parallelsandbox-mcp)(?:@([0-9][^\s"']*))?["']?\s+hook\b/.exec(command);
  if (npx && /(?:^|\s)npx\s/.test(command)) return npx[2] || (npx[1] === "parallelsandbox-mcp" ? "0.8" : "");
  const script = /"([^"]+[\\/]index\.mjs)"\s+hook\b/.exec(command) || /(?:^|\s)([^\s"]+[\\/]index\.mjs)\s+hook\b/.exec(command);
  if (script) return readJsonFile(join(dirname(script[1]), "package.json"))?.version || "";
  return "";
}

// A hook entry of ours from a release that does not know a continued turn.
export const isEarlierHook = (entry) => isOurHook(entry) && commandsOf(entry).some((c) => { const v = hookCommandVersion(c); return !!v && versionBelow(v, RESUME_AWARE_VERSION); });

// Our entries in one hooks object ({ <event>: [entry] }), by event.
function ourEntries(hooks) {
  const out = {};
  for (const [event, entries] of Object.entries(hooks || {})) {
    const mine = (Array.isArray(entries) ? entries : []).filter(isOurHook);
    if (mine.length) out[event] = mine;
  }
  return out;
}

// Every set of ParallelPreview hooks the client runs: { source, file, events: { <event>: [entry] }, earlier }.
// Claude Code reads the person's user settings, the project's (.claude/settings.json, settings.local.json under cwd)
// and its plugins', or only the sources a conversation was started with (--setting-sources, `sources`); the other
// clients one user settings file.
export function hookSets(host, { cwd = "", sources = "", ...opts } = {}) {
  const loads = (source) => !sources || sources.split(",").map((s) => s.trim()).includes(source);
  const files = (host === "claude-code"
    ? [["user", settingsFile(host, opts)], ...(cwd ? [["project", join(cwd, ".claude", "settings.json")], ["local", join(cwd, ".claude", "settings.local.json")]] : [])]
    : [["user", settingsFile(host, opts)]]).filter(([source]) => host !== "claude-code" || loads(source));
  if (host === "claude-code" && loads("user")) {
    const plugin = claudePlugin(opts);
    if (plugin?.hooks) files.push(["plugin", join(plugin.path, "hooks", "hooks.json")]);
  }
  const sets = [];
  for (const [source, file] of files) {
    if (!file) continue;
    const events = ourEntries(readJsonFile(file)?.hooks);
    if (!Object.keys(events).length) continue;
    sets.push({ source, file, events, earlier: Object.values(events).flat().some(isEarlierHook) });
  }
  return sets;
}

// The sets that fire for this event (and, after a tool, for this tool).
export function setsFiring(sets, event, tool = "") {
  return sets.filter((s) => (s.events[event] || []).some((e) => {
    if (!tool || !e.matcher || e.matcher === "*") return true;
    try { return new RegExp(`^(?:${e.matcher})$`).test(tool); } catch { return false; }
  }));
}

// Whether a hook of this release from `source` ("plugin" or settings) is the one that waits for this event, and if
// not, the set that does.
export function waitingSet({ sets, event, tool, source }) {
  const firing = setsFiring(sets, event, tool);
  const earlier = firing.find((s) => s.earlier);
  if (earlier) return { mine: false, other: earlier };
  const plugin = firing.find((s) => s.source === "plugin");
  if (plugin && source !== "plugin") return { mine: false, other: plugin };
  return { mine: true };
}
