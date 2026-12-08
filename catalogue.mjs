// Writes tools.json, the ParallelPreview tool list and server instructions this release ships, from the live endpoint.
// The adapter lists these before it is connected (the person has not signed in yet, or the network is down), so a
// client that reads the tool list only once when it starts (Codex) has every tool from the first moment, and a
// conversation in which the person signs in can use them without being restarted. Run before every release
// (RELEASING.md): `node catalogue.mjs` signs in with the adapter's saved sign-in (PARALLELSANDBOX_AUTH_DIR) or
// PARALLELSANDBOX_API_KEY, and prints the sign-in link when there is neither.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OAuthSession } from "./oauth.mjs";

const MCP_URL = process.env.PARALLELSANDBOX_MCP_URL || "https://mcp.parallelpreview.com/mcp";
const API_KEY = process.env.PARALLELSANDBOX_API_KEY || "";
const out = new URL("./tools.json", import.meta.url);

const oauth = API_KEY ? null : new OAuthSession({ mcpUrl: MCP_URL, log: (...a) => console.error(...a), open: () => {} });
if (oauth && !oauth.hasTokens()) await oauth.ensureLogin();
// The adapter names itself (X-Psbx-Agent): the endpoint then lists what a local adapter does (sandbox_sync, sandbox_pull).
const local = { "X-Psbx-Agent": randomBytes(9).toString("base64url") };
const headers = API_KEY ? { ...local, Authorization: `Bearer ${API_KEY}` } : await oauth.headers(local);
const client = new Client({ name: "parallelpreview-catalogue", version: "1" });
await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { requestInit: { headers } }));
const tools = [];
let cursor;
do { const page = await client.listTools(cursor ? { cursor } : {}); tools.push(...page.tools); cursor = page.nextCursor; } while (cursor);
const catalogue = { endpoint: MCP_URL, instructions: client.getInstructions() || "", tools };
writeFileSync(out, `${JSON.stringify(catalogue, null, 2)}\n`);
console.error(`wrote ${tools.length} tools to ${out.pathname}`);
await client.close();
