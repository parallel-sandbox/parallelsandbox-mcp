# Codex: App feedback back to the original conversation

Codex needs no setup beyond the MCP server. A version the AI hands over with `sandbox_review` or `sandbox_draft` in a
Codex conversation gets its App feedback back in that same conversation, however long after, as the conversation's
next turn: the AI reads the report with `sandbox_report`, makes the change and hands over the next version. The person
does nothing in Codex. Each piece of feedback appears in the conversation once.

This is how it works, as observed with Codex Desktop 26.1201 (codex 0.174) and the Codex CLI on macOS (12/8):

1. **The conversation is named by Codex itself.** Every `tools/call` Codex sends carries the thread in `_meta`
   (`threadId`, and `x-codex-turn-metadata.thread_id`), with `clientInfo.name` `codex-mcp-client`. The adapter records
   that thread in the review's ticket, together with the `codex` executable that started it. No hook is involved.
2. **The relay hands the feedback to Codex's own queue.** When the person submits feedback, the local relay runs
   `codex queue --thread <thread id> --message <follow-up>`, whenever that happens. The follow-up only names the report
   to read; the AI reads the complete report (text, annotated pictures, recordings, timed transcripts) itself.
3. **Codex runs it as the thread's next turn.** A Codex that has the thread loaded runs the queued message on its own,
   after a turn that is running:
   - Codex Desktop, whether or not the conversation is on screen;
   - the Codex CLI, whose threads live in its app-server daemon and stay there after the terminal is closed.

   A thread nothing has loaded is loaded so that it runs:
   - Codex Desktop: the relay opens `codex://threads/wake/<thread id>` (in the background, `open -g`). It starts Codex
     Desktop when it is closed and does not change the conversation the person is looking at.
   - Codex CLI: the relay starts the app-server daemon (`codex app-server daemon start`, nothing when it runs) and queues
     with `--resume`, which loads the thread there.

   The turn runs with the thread's own model, folder and permission settings.

The relay keeps a journal per feedback: it is written before the queue command runs, and a queue attempt whose outcome
is unknown is never repeated, so Codex never runs the same follow-up twice. The relay acknowledges the App receipt once
Codex took the message, and `read` once the conversation read the report.

The relay is a small background process the adapter starts; it outlives the Codex window. After the computer restarts
it comes back with the next adapter start, or at login with the background service
(`npx -y parallelpreview-mcp install codex`, which the AI offers to set up with the person's consent).

## Earlier releases

Releases up to 0.9.2 installed Codex hooks in `~/.codex/hooks.json` (`PostToolUse` to attach the review, `Stop` to hold
the end of a turn). Codex runs a hook only after the person trusts its exact content, so whenever a release changed the
hooks they stopped running without a word until the person trusted them again, and feedback did not come back.
From 0.9.3 Codex feedback does not use hooks. A remaining `hook --host codex` ends at once and does nothing;
`npx -y parallelpreview-mcp install codex` takes those hooks out. The experimental App Server bridge
(`PSBX_FEEDBACK_HOST=codex`, `parallelpreview-codex-hook`) was removed with it.

Before 0.9.3 the adapter also listed only `parallelsandbox_connect` until sign-in finished, and Codex, which reads the
tool list once, then had no `sandbox_*` tools for the rest of that conversation. The adapter now lists every tool from
the start (README, "It lists every tool from the start").
