# pi-rider-quality

Runs JetBrains Rider’s native Quality Hook on batches of successful Pi `edit` and `write` calls, before a recognized `git commit` or, for remaining edits, before the agent settles. Rider can reformat the files before inspecting them. Pi receives a compact, per-file diagnostic list and a re-read notice for files Rider changed, not the formatter diff or raw JSON.

## Setup

1. In Rider, open the solution and enable **Tools → MCP Server**. Leave the desired formatting and inspections enabled in Rider’s hook settings.
2. Configure the local **Streamable HTTP** URL Rider provides under `rider_mcp` (or use an existing `rider` entry) in Pi’s `mcp.json`. Enable it and do not hide `post_edit_quality_check`. For example, replacing the port with Rider’s actual port:

   ```json
   {
     "mcpServers": {
       "rider_mcp": {
         "url": "http://127.0.0.1:12345/stream",
         "exposure": "deferred"
       }
     }
   }
   ```

   Use `~/.pi/agent/mcp.json` or a trusted project’s `.pi/mcp.json`. `/mcp` should show Rider connected and offering `post_edit_quality_check`. Use the HTTP URL, not Rider’s stdio launcher; the extension never starts Rider or an MCP server. Reload Pi after changing the Rider endpoint.
3. With Pi 1.8.0 and Node.js 22.19+ (24 LTS recommended), run `npm ci` and `pi install .` from this checkout. Start Pi in the open solution. If you use `--extension`, pass the directory (`pi -e /path/to/pi-rider-quality`), not a copy of `index.ts` by itself.

### Git worktrees

Rider 2026.3 can [create and open Git worktrees natively](https://www.jetbrains.com/help/rider/Use-Git-worktrees.html). Use **Git → New Worktree → Create and Open Worktree**, or use **Git → Worktrees → Open Worktree** for a checkout created outside Rider. These actions open the worktree as a separate project; the MCP server does not open it on Pi’s behalf.

Open the solution **from the worktree** in Rider and start Pi in that worktree. Opening the main checkout alone is not enough: Rider rejects a sibling worktree it hasn't opened, and it can mistake a nested worktree for a directory in the main solution. For linked checkouts the extension uses Rider’s read-only `list_directory_tree` tool to verify the selected project before running the hook; leave that tool available in `/mcp` too. If Rider selects another checkout or rejects the worktree, Pi shows one UI notice per session and skips the check without blocking the commit or adding model context.

Pi reads `.pi/mcp.json` from its own working directory, not from the main checkout. If you use a project-local Rider entry or enable override, make sure it is present in the worktree and that you trust that directory in Pi. `/mcp` should show Rider connected in that session.

### Checks and feedback

By default Pi sees Rider’s warnings and errors but filters out weak warnings. Weak warnings alone do not defer a commit or request another turn. Set `PI_RIDER_QUALITY=error` to request errors only, or `PI_RIDER_QUALITY=off` to disable the extension without disabling Rider’s other MCP tools. Start a new Pi process after changing this value.

Before a literal `git commit` in a Pi `bash` or `powershell` call (including `git add … && git commit …`), the extension checks the pending files. Diagnostics or Rider changes defer that command so the agent can review the findings, re-read and restage affected files, and retry. The report is delivered once; retries without more edits aren’t checked again. If the commit shares a parallel tool batch with pending `edit` or `write` calls, run it separately after the edits finish. Nested tool calls should await edits before committing; an edit that would race an already-preflighted commit is deferred and can be retried separately. This is a Pi tool guard, not a Git hook: it does not inspect arbitrary scripts, SSH commands, or Git aliases.

A clean result is silent. When Rider reports formatting changes, Pi uses the diff headers to identify the changed files and tells the agent to re-read those files and preserve Rider’s formatting. If Rider confirms formatting but doesn’t identify the changed files in a multi-file check, Pi asks the agent to re-read the checked files without claiming they all changed. At settle time, diagnostics let Pi continue and repair the files; a formatting-only result records the notice without triggering a model request. If a dispatched hook loses its response, temporary content fingerprints let Pi warn about files that changed during the check. Files outside Pi’s working directory, arbitrary shell writes, and canceled runs are outside the check. The extension stays inactive when Rider MCP is unavailable.

## Verified hook contract

The installed Rider 2026.3.0.2 Codex and Claude Code plugin manifests both register `post_edit_quality_check` as a post-edit MCP hook. Actual Codex traces show blocking diagnostics delivered as context and separate failures when the MCP call did not complete. Claude Code traces show warning and formatting-only context; the runner records successful protocol JSON as stdout with exit code 0 even when the response carries an instruction. There is no shell subprocess contract for Pi to reproduce: Rider returns text inside an MCP result, with `isError` for invocation failures, `decision: "block"` and `reason` for diagnostics including errors, and `hookSpecificOutput.additionalContext` for warnings or clean/formatting notices. Rider’s output calls some warnings fixable but did not report automatically applying quick-fixes in the inspected runs. Formatter edits were reported explicitly with a diff and a re-read instruction.

Live tests verified that the original hook accepts an `input` patch containing multiple absolute paths and context-only hunks. Rider reads the files from disk; the extension sends no source text and does not apply a patch. This checks the whole edited files, not just changed lines, and honors Rider’s formatting and inspection settings. Pi 1.8.0 exposes the MCP tool registry but does not expose tool execution from lifecycle event handlers. The extension uses that registry to gate a short-lived connection to the same existing local HTTP endpoint via Pi’s standalone MCP client. It does not use Code Mode or make auxiliary LLM calls.

## Development

```sh
npm ci
npm run typecheck
npm test
```

Pi loads `index.ts` directly; there is no separate build. The tests use a local protocol fixture, not Rider or an LLM.

See [AGENTS.md](AGENTS.md) for the architectural requirements.
