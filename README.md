# parallelpreview-mcp

[![parallel-sandbox/parallelsandbox-mcp MCP server](https://glama.ai/mcp/servers/parallel-sandbox/parallelsandbox-mcp/badges/score.svg)](https://glama.ai/mcp/servers/parallel-sandbox/parallelsandbox-mcp)
[![ParallelPreview MCP connector](https://glama.ai/mcp/connectors/com.parallelpreview/parallelpreview/badges/score.svg)](https://glama.ai/mcp/connectors/com.parallelpreview/parallelpreview)

ParallelPreview puts the versions your AI hands over in one row on the web, nothing to install: open one, use it like a real user, talk and circle what's wrong, and the AI makes the next one. That's how you iterate fast on your user experience. Versions from tasks your AI runs at once all land there, and you can pass one waiting for you to someone else to try.

This package is the local stdio adapter that connects your AI to ParallelPreview, and it can send a folder from your machine, including changes you have not committed yet.

stdio adapter for the ParallelPreview MCP server. It exposes the same tools as `https://mcp.parallelpreview.com/mcp`
(`sandbox_*`, `logs_*`), signing in with OAuth, and implements `sandbox_sync` and `sandbox_pull`
locally: an agent can upload its working directory into a box without committing, and write files from the box back to
its machine. It opens the browser to sign in and allow the connection. No API key is needed.

It lists every tool from the start, also before the person signed in: a client that reads the tool list once when it
starts (Codex) then has them all, and the conversation in which the person signs in can use them right away. A call
made before sign-in returns the sign-in link. With a saved sign-in (or `PARALLELSANDBOX_API_KEY`) the adapter connects
before it answers the client, for at most 8 seconds (`PSBX_ADAPTER_CONNECT_WAIT_MS`), and keeps connecting in the
background when that takes longer; the server instructions say which of these states it is in. The list it gives
before it is connected is the one this release ships (`tools.json`); once connected, a live list that differs is
announced with `notifications/tools/list_changed`.

## Use

One command sets up a client on this computer: the MCP server, the hooks that bring App feedback back to the
conversation that asked for it (Codex needs none), and for Claude Code and Codex the background service that keeps
returning feedback while no client runs and after a restart. It lists what it will add and asks before changing anything:

```bash
npx -y parallelpreview-mcp install claude-code   # or: codex, cursor, gemini
```

Claude Code plugin (the adapter at this release, its feedback hooks and the ParallelPreview skill):

```bash
claude plugin marketplace add parallel-sandbox/parallelsandbox-mcp
claude plugin install parallelpreview@parallelpreview
```

With the plugin, feedback returns while the conversation is open; `npx -y parallelpreview-mcp install claude-code`
adds the background service for when it is not.

Any other MCP client: run `npx -y parallelpreview-mcp` as a stdio server.

Gemini CLI extension (the same adapter and skill):

```bash
gemini extensions install https://github.com/parallel-sandbox/parallelsandbox-mcp
```

The skill alone, for any agent that reads skills (`skills/parallelpreview/SKILL.md`, also at
https://parallelpreview.com/skill/SKILL.md):

```bash
npx skills add parallel-sandbox/parallelsandbox-mcp
```

The plugin and the extension start `npx -y parallelpreview-mcp@<version>`, pinned to the release they come with.

The first connection starts immediately, then opens the browser for OAuth. Until sign-in finishes, the
`parallelpreview_connect` tool returns the sign-in link. Afterwards the adapter announces its sandbox and log tools;
clients that do not reload tool lists need to reconnect once. Call `parallelpreview_connect` again to check status or
retry a cancelled sign-in. Sign-in waits five minutes before a retry is needed.

The token file lives in `~/.parallelsandbox`, separately for each MCP endpoint, with mode 0600. Multiple conversations
share this sign-in and serialize refreshes with a file lock. A lost refresh response requires a new sign-in so a used
refresh token is never replayed. Existing `PARALLELSANDBOX_API_KEY` configurations continue to work.

ChatGPT and claude.ai connect to `https://mcp.parallelpreview.com/mcp` directly (the ParallelPreview plugin and
connector) and bring the person's feedback back with the card they show in the conversation. Claude Code, Codex, Cursor
and Gemini CLI need this package for that: connected straight to the URL they show no card, so feedback reaches the
conversation only while the AI waits for it, and `sandbox_sync` and `sandbox_pull` return an error because they read and
write files on your machine. `install <client>` puts the adapter in place of such a connection.

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `PARALLELSANDBOX_API_KEY` | unset | Optional existing API key; skips OAuth |
| `PARALLELSANDBOX_AUTH_DIR` | `~/.parallelsandbox` | OAuth token files and locks |
| `PARALLELSANDBOX_NO_BROWSER` | unset | Set to `1` to get the sign-in link without opening a browser |
| `PARALLELSANDBOX_MCP_URL` | `https://mcp.parallelpreview.com/mcp` | MCP endpoint |
| `PARALLELSANDBOX_API_URL` | `https://api.parallelpreview.com` | REST base used by `sandbox_sync` |
| `PSBX_TOOL_TIMEOUT_SEC` | `60` | The MCP host’s configured absolute tool deadline in seconds; used to declare a safe review wait (default 25 seconds, maximum 1800) |
| `PSBX_ADAPTER_SILENCE_MS` | `75000` | How long a call's connection may stay silent before the adapter gives up on it (see Timeouts) |
| `PSBX_ADAPTER_CONNECT_WAIT_MS` | `8000` | How long the adapter, with a saved sign-in or an API key, waits for its connection before answering the client |
| `PSBX_FEEDBACK_HOST` | unset | Development feedback bridge: `claude-code` (Claude Channel); ordinary MCP connections remain unchanged |
| `PSBX_CODEX_CLI` | host `codex` process | Absolute `codex` executable used for `codex queue` feedback delivery |
| `PSBX_FEEDBACK_DIR` | `~/.cache/parallelsandbox/feedback` | Feedback tickets, mailboxes and relay state |
| `PSBX_HOOK_HOLD_SEC` | `1200` | How long Cursor's and Gemini CLI's end-of-turn hook waits right after a review is requested |

When using a dev endpoint, set both `PARALLELSANDBOX_MCP_URL` and `PARALLELSANDBOX_API_URL` to its dev addresses.

## sandbox_sync

`{"id": "<box id>", "localPath": "/abs/path/to/repo", "dest": "repo"}` syncs `localPath` into `/work/<dest>` on the box.
`dest` is relative to `/work` (`repo`, not `/work/repo`; a leading `/work/` is dropped and any other absolute path is
refused before anything is uploaded).
Pass an absolute path: a relative one resolves against this adapter's working directory (where your MCP client started
it), which is not necessarily the agent's. In a git working tree it takes the tracked files plus the untracked files `.gitignore` does not
exclude, asks the box which of them differ from what is already in `dest`, and uploads only those, so syncing after an edit
sends just that edit. A file changed inside the box counts as different and gets the local version back, unless an
`"exclude"` glob covers it (`["capacitor.config.ts", "renderer/dist-win"]`: such paths are neither sent nor compared,
and the box's copy is never listed as stale or pruned). Outside git, and with `commit`, it compares and sends only the
differences the same way; outside git it takes every file except `node_modules`, `.git`, `dist`, `build`, `coverage`,
`.venv` and similar. No `.git` is sent.

A sync that would send more than 100 MB (size on disk) sends nothing and lists the largest folders; raise the limit with
`"maxMB"` when that size is expected. `"dryRun": true` compares with the box and reports what would be sent without
sending or deleting anything. While it runs, the adapter reports progress every 10 seconds (hashing, comparing,
megabytes uploaded) to clients that ask for progress. An upload that fails with `fetch failed`, a reset connection or
HTTP 502/504 is sent once more, and `notes` says so; one where nothing moves for two minutes, or the box does not
answer within ten minutes of receiving everything, fails with a message naming that step.

The result says what happened: `sentPaths` (the first 50 files sent; `sentFiles` is the count), `changedOnBox` (files the
box actually rewrote), `remotePath`, and in a working tree `uncommitted`, the paths that differ from `HEAD`. If other
sessions share the checkout, those may be their unfinished work: pass `"commit": "HEAD"` with `"alsoPaths"` listing your
own files instead. `commit` takes any revision and fails if it does not exist. Without `commit`, `alsoPaths` sends only
those paths.

Files deleted or renamed locally stay in the box and are listed in `staleInDest`, leaving out paths your ignore rules skip
(`node_modules`, build output, `.env`). `"prune": true` deletes them. A single file in `localPath` lands at `dest` itself
(`"dest": "renderer/.env"` writes `/work/renderer/.env`), unless `dest` ends in `/` or is already a folder in the box.

`node_modules` is never sent, so `notes` (and `deps`) say when a folder with a `package-lock.json`, `pnpm-lock.yaml` or
`yarn.lock` has no `node_modules` in the box, or, for npm, one whose installed packages differ from the lockfile, with
the command to run there. On the first sync into a `dest`, `notes` also lists build settings the ignore rules kept out
(`tsconfig.json`, `.env.local`) and says how to send them, and a `gradlew`, `mvnw` or `*.sh` script starting with `#!`
that lacks the executable bit is pointed out whenever it is sent.

Submodules: without `commit`, an initialized submodule goes over as a plain directory, everything on disk in it. `git
archive` leaves them out, so with `commit` pass `"submodules": true` to add each initialized submodule at the commit
the tree records. `"baseline": "origin/main"` sends that commit to `<dest>-baseline` as well, so a failing test can be
run on both sides to see whether it was already failing; each `node_modules` in `dest` is copied into the baseline as
hard links where it has none (`"baselineDeps": false` skips that), leaving out Vite's cache so the two trees do not
share one. When a sync fails, nothing new reached the box; the next `sandbox_exec` on that box carries a reminder.

## sandbox_pull

`{"id": "<box id>", "path": "<path under /work>", "localPath": "/abs/path/on/your/machine"}` downloads a file or a
directory from the box. A file is written to `localPath`. A directory's contents are extracted straight into `localPath`,
the reverse of `sandbox_sync`: `path` `app/dist` with `localPath` `/abs/dist` gives `/abs/dist/index.html`, not
`/abs/dist/dist/index.html` (versions before 0.3.3 added that extra level). The result gives `files`, the number of
files written, and `paths`, the first 50 of them. Pass `"extract": false` to keep the tar.gz
as one file instead; it holds the directory itself as its top entry. Relative paths resolve the same way as for
`sandbox_sync`; `dest` is accepted as another name for `localPath`. Only the local copy stays: the hand-off copy on
ParallelPreview's side is deleted after about a day.

Extracting merges into what is already in `localPath`. `"clean": true` makes it exactly the box's directory instead: the
archive is unpacked next to it first and swapped in only when that succeeds, and the result's `removed` counts the local
files that went. `clean` is refused for a git checkout, your home directory, the adapter's working directory and their
parents. Files the box was still writing while it packed the directory are listed in `changedWhileReading`. The
download reports progress, gives up after two minutes without data, and fetches a fresh link once when the first is
refused.

## Which conversation is using a box

Ordinary MCP connections choose a random id when the adapter starts and send it as `X-Psbx-Agent` on every call. Registered native sessions keep one supervisor-owned id across all turns; the supervisor maintains its presence until it stops. After the first tool call
it is reported once a minute, and when its conversation closes (stdin ends, or SIGTERM, SIGINT
or SIGHUP) it reports `/v1/agents/<id>/leave`. With the feedback relay below, the relay sends one `/v1/agents/heartbeat`
a minute for every live adapter of the account on that machine (each adapter keeps a small presence file with its id and
process); otherwise each adapter reports `/v1/agents/<id>/heartbeat` itself. The app uses this to tell a box the AI is still working in from one whose
conversation was closed without `sandbox_review` or `sandbox_stop`; a conversation killed outright (no leave) counts as
gone three minutes after its last heartbeat. Nothing else is sent: no prompt, no transcript.
Restarting the client starts a new adapter with a new id, so a box the conversation used before the restart shows
`agent.state` `left` until it is used again; the restarted conversation can simply continue with it.

## Timeouts

`sandbox_takeover` blocks until a person hands the box back, up to 30 minutes. `sandbox_review` immediately creates
the person's review card, then waits for their report or completion within the caller’s declared budget. The default adapter and unknown HTTP clients wait up to 25 seconds; explicitly supported clients can wait up to 30 minutes. An explicit `waitSec` is capped by that budget and the time spent preparing the review. The result includes the effective `waitSec` and `callerWaitMaxSec`. Its progress
includes the review ID and entry URL before the final result. Use `waitSec: 0` for an explicit handoff without waiting,
or resume a timed-out round with `reviewId` instead of creating another card with `what`. The adapter waits 31 minutes
for takeover and review, and 65 minutes for other calls (a foreground `sandbox_exec` runs at most 60 minutes).
Cancelling a client call also cancels its control connection; it does not delete the review or feedback.
Each foreground `sandbox_exec` carries an `execId` the adapter picks. If its result is lost on the way back (no data for
75 seconds, or the stream ends without it), the command keeps running on the box, and the error names
`sandbox_procs {action: "wait", bgId: <execId>}`, which returns its exit code and the end of its output once it ends.
The adapter also checks the server's tool list every 10 minutes and sends `notifications/tools/list_changed` when it
changed, so a long conversation does not keep using an old schema.
The waiting-tool route lasts for that active call. Registered native sessions use the supervisor below to continue after a turn exits.

## Continue after the AI finishes

`parallelpreview-agent` runs a persistent supervisor for a registered native Claude Code, Codex or Gemini CLI session.
The first prompt and every subsequent prompt use that provider's native conversation history. A review created in that
session registers its box and review with the same supervisor. After an App report is submitted, the supervisor claims
it, waits until the current native turn has exited, and resumes the exact saved native session UUID. The resumed AI
calls `sandbox_report` to receive text, images, recordings and timed transcripts through its native MCP connection.
Only a successful native turn with that report read can acknowledge delivery. The App receipt polls independently after
submission; “received” does not mean the requested change is complete.

```bash
npx -y --package parallelpreview-mcp parallelpreview-agent start \
  --provider claude-code --cli /absolute/path/to/claude --cwd /absolute/path/to/project \
  --prompt "Work on this project and use sandbox_review when it is ready to try."
```

Choose `codex` with its native Codex executable or `gemini` with its native Gemini executable in the same command.
The command returns the exact session directory. Use `send --session <directory> --prompt <text>` for later prompts,
`status --session <directory>` to read results, and `stop --session <directory>` to stop that supervisor. Provider
runtime credentials must be available: `ANTHROPIC_API_KEY`, `CODEX_API_KEY`/`OPENAI_API_KEY`, or `GEMINI_API_KEY` with a valid provider endpoint. The runner uses a private native configuration directory; global CLI OAuth sign-in is not automatically inherited. See [SESSION_FEEDBACK.md](SESSION_FEEDBACK.md) for configuration,
recovery and the permission profile.

Registration happens when the original session is started with this runner. The older experimental Claude Channel
bridge remains a separate opt-in integration; it is not the delivery mechanism of the registered native runner.

### Feedback back to the original conversation (Codex, Claude Code, Cursor, Gemini CLI)

After `sandbox_review` succeeds, App feedback for that review returns to the same conversation that asked for it. The same holds for each version drawn with `sandbox_draft`: what the person circles and says about it in the App comes back to the conversation that drew it. A design belongs to the account
and that conversation, not to a box: `sandbox_draft` needs no box `id`, and its feedback is routed the same way without one.
The adapter writes a ticket (review, its box for a `sandbox_review` card, and the adapter's own agent id, no credentials) and starts one small local
relay per account. The relay registers a feedback consumer for that conversation, claims submitted reports (one long
poll for all of the machine's conversations, `/v1/feedback-consumers/claim`; an older server gets one per conversation) and hands
the conversation a short follow-up telling it which report to read with `sandbox_report`; that read marks the App
receipt read. Each host only differs in how the follow-up enters the conversation:

| Host | Set up | While the conversation runs | When it is not running |
|---|---|---|---|
| Claude Code (CLI, desktop app) | `install claude-code`, or the plugin (MCP server and hooks) | A background `asyncRewake` hook wakes the idle session; a busy session reads it after its current tool call. Rewinding a conversation in the Claude app starts it again under a new session id; the hook keeps feedback under the app's own name for the conversation (`CLAUDE_CODE_HOST_SESSION_ID`), so it still arrives. `claude -p "<prompt>"` runs the hook in the foreground, so there the call that opens a review waits for the report. | The background service runs `claude -p --resume <session id>` in the session's folder, with the person's own Claude Code sign-in, configuration directory and the session's permission mode, plus ParallelPreview's report, review, draft and status tools. |
| Codex (Desktop, CLI, IDE) | Nothing: no hooks. `install codex` adds the background service, for feedback that arrives after a restart. | Every tool call names its thread (`_meta.threadId`), so the adapter itself ties the review to that thread. Whenever the feedback comes, the relay puts the follow-up into the thread's own Codex queue (`codex queue --thread`), and Codex runs it as the thread's next turn, after a turn that is running. Codex Desktop runs it whether or not the conversation is on screen; the Codex CLI's app-server daemon keeps its threads after the terminal closes and runs it there. | A thread no Codex has loaded is loaded so that it runs: Codex Desktop through the thread's wake link (`codex://threads/wake/<thread id>`, which also starts Codex Desktop when it is closed); the Codex CLI by starting its app-server daemon (`codex app-server daemon start`) and resuming the thread there (`codex queue --resume`). The turn runs with the thread's own model, folder and permissions. |
| Cursor | `install cursor` | `afterMCPExecution` attaches the review; the `stop` hook returns it as `followup_message`. Not yet verified end to end with a real Cursor agent. | Delivered when that conversation's next turn ends. |
| Gemini CLI | `install gemini` | `AfterTool` attaches the review; the `AfterAgent` hook returns it with `decision: "block"`. | Delivered when that conversation's next turn ends. |

`install <client>` adds what is missing of: the MCP server in the client's settings (Claude Code through its own
`claude mcp add --scope user`), the hooks in the client's user settings (Claude Code honours `CLAUDE_CONFIG_DIR`; for
Codex it takes out the hooks releases up to 0.9.2 put in `~/.codex/hooks.json`), and
for Claude Code and Codex the background service, a launchd agent (`~/Library/LaunchAgents/com.parallelpreview.feedback.plist`)
on macOS or a systemd user unit (`parallelpreview-feedback.service`) on Linux that runs `parallelpreview-mcp service`. It
prints each step and changes nothing until the person agrees (`--yes` when an AI runs it after asking them;
`--no-service` leaves the service out). It keeps everything else in those files and writes a `.psbx-backup` of each
file it changes. `uninstall <client>` removes the hooks and the service; `uninstall service` only the service.

Nobody needs to set this up by hand. While a client is not set up on the machine, the adapter's server instructions
tell the AI to ask the person, in the conversation, for consent to run that one command, and the `sandbox_review`
result says when a review is not yet routed back. Once the person agrees, the AI runs it before its first review (or
runs it and requests that review again with `reviewId` and `waitSec: 0`). Claude Code and Cursor apply hooks added
this way to the running conversation; Gemini CLI loads hooks when it starts, so there the first review is handed over
by the next `sandbox_status` or `sandbox_review` on that box and later sessions are automatic. Cursor also runs Claude
Code's hooks by default; the Claude Code hook acts only inside the Claude Code session that runs it
(`CLAUDE_CODE_SESSION_ID`), so it never blocks or misroutes a Cursor conversation.

The background service keeps a relay running for every account signed in with OAuth that has a review open on the
computer, also while no AI client runs and after a restart; a Codex thread gets its feedback through its Codex queue as
above. There is one per feedback directory: a `PSBX_FEEDBACK_DIR`
other than the default gets its own service name, and `PARALLELSANDBOX_AUTH_DIR` goes with it. A conversation counts as not running when no hook of it
is waiting, no process has its session open (the Claude app starts a session's CLI with `--resume=<id>`), and its
transcript has not changed for 30 seconds. The relay then continues it once, in its folder, with its permission mode
and the settings it was started with (`--setting-sources`); the continued turn reads the report,
makes the change and hands over the next version, and ends; the next feedback continues it again. A session whose
transcript was deleted is not continued: its feedback stays in the App and the App's receipt says the conversation is
not running. A continued turn that fails (for example, nobody is signed in to Claude Code on the computer) is tried
again after 1, 5 and 30 minutes, and the follow-up is in the conversation once either way. When the failed turn had
already written it, it stays there: opening the conversation does not bring it again, and the next try resumes at the
message before it (`--resume-session-at`), taking the failed turn's place; once the person wrote to the conversation
after it, it stays as it is. Otherwise it waits for the next try or the conversation's next start. Without the service, feedback that arrives
while a Claude Code conversation is not running is handed over when the person next sends that conversation a message.

One set of these hooks waits for a conversation's feedback. Hooks an earlier release wrote (`parallelsandbox-mcp`, or
`parallelpreview-mcp` before 0.9.2) do not know a continued turn and would wait inside it: while they are in a client's
settings they are the ones that wait, the current hooks next to them only record and end, and the relay does not continue that
client's conversations. `install <client>` replaces them; with the Claude Code plugin bringing the hooks, it takes the
copy in the user settings out.

Cursor and Gemini CLI have no way to wake an idle conversation. Their end-of-turn hook waits up to 20 minutes
(`PSBX_HOOK_HOLD_SEC`) right after a review is requested, and otherwise delivers waiting feedback when that
conversation's next turn ends.

ChatGPT and claude.ai connect over the remote MCP endpoint, with no adapter on the person's computer: there the
handover shows a feedback card in the chat, and the feedback comes back by itself while that chat is open or as soon
as the person returns to it.

State lives in `~/.cache/parallelsandbox/feedback` (override with `PSBX_FEEDBACK_DIR`), mode 0600, for seven days.
A report is never handed to a different conversation, never handed over twice, and a hook whose host process has exited
takes nothing. A review that cannot be registered (the server lets only the conversation that opened a review route
its feedback) is logged once and set aside; it never holds up feedback for other reviews, and temporary server or
network errors are retried with backoff. Calling `sandbox_review` with an existing `reviewId` from another
conversation, or after the adapter restarted, keeps that review's original route. Set `PSBX_CODEX_CLI` only when the adapter cannot find its host `codex` process (for example on Windows).

To wait the full 30 minutes in Codex, set `tool_timeout_sec = 1920` for this MCP server and
`PSBX_TOOL_TIMEOUT_SEC = "1920"` in that server's adapter environment, then restart/reconnect the server using adapter
0.4.2 or later. Other hosts need an equivalent absolute tool timeout. Both settings are necessary: increasing
`waitSec` or the adapter setting alone cannot extend the host's deadline. Existing cached adapter processes keep
their old settings until restarted. This package does not change client configuration automatically.

`sandbox_report` reads an account-owned report by `reportId`, with the box `id` for a report on a `sandbox_review` card
(a report on a design needs only its `reportId`), including its media URLs, timed transcripts
and annotated frames. It can replay a report that an earlier tool already returned, without claiming the box or
consuming other pending messages. Reports and media remain available for 7 days. A receipt records preparation of
the complete tool result, rather than the AI understanding or completing the requested change.

While a call runs, the server writes a "still running" line on its connection every 20 seconds (every 15 for
`sandbox_takeover`). The adapter forwards those as MCP progress notifications when the client asked for progress, so
a client that cancels calls after a stretch of silence (Claude Code does after 30 minutes) keeps waiting for a long build.
If the connection ends without the result, or carries nothing for `PSBX_ADAPTER_SILENCE_MS`, the adapter returns an
error right away instead of waiting out the timeout. Replay-safe tools (`sandbox_report`, `sandbox_list`, `sandbox_get`,
the `logs_*` tools and the like) are retried once first. For anything else the error says the call may have run or
even finished on the box: check `sandbox_status` (its `steps[]` lists what was run) before running it again.
`sandbox_status` can hand off pending human feedback once, so it is not automatically retried after a lost result;
use `sandbox_report` with the report ID from the app to recover that report.

## Troubleshooting

- **The client times out starting the server (MCP `initialize` after 60 seconds) and shows no adapter error.**
  `npx` is still downloading the package, so the adapter has not started yet. Look at the newest file in
  `~/.npm/_logs/`. `ENETUNREACH` (or `ETIMEDOUT`) for `registry.npmjs.org` usually means the machine resolves an IPv6
  address it cannot reach: add `"NODE_OPTIONS": "--dns-result-order=ipv4first"` to the server's `env` in the client's
  MCP settings, or install once with `npm i -g parallelpreview-mcp` and run `parallelpreview-mcp` instead of `npx`.
- **`the result never came back (connection from this computer to ParallelPreview (...) failed: fetch failed (ENOTFOUND ...))`.**
  The link between this computer and ParallelPreview broke (DNS, proxy, VPN, Wi-Fi), not the box's own network. The
  code in parentheses is the cause Node reported. The box's connections to your environment are in `sandbox_status`
  `environment.connections[]`.
- **Feedback did not come back to a conversation.** The logs are in `~/.cache/parallelsandbox/feedback/run/`:
  `hook.log` (a review a hook could not attach), `relay-*.log` (binding, delivery and continuing a conversation),
  `resume-*.log` (the output of each continued turn) and `service.log` (the background service). A continued Claude
  Code turn needs someone signed in to Claude Code on the computer (`claude`, then `/login`).

## Source and issues

Source: https://github.com/parallel-sandbox/parallelsandbox-mcp. Report bugs there as issues, or from inside a session
with the `sandbox_feedback` tool. MIT licensed.
