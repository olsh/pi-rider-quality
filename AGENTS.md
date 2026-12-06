# pi-rider-quality

## Objective and principles

Integrate JetBrains Rider's original Quality Hook with Pi Coding Agent. Keep the extension simple, maintainable, model-agnostic, and context-efficient. Favor native Pi APIs over additional infrastructure. Reuse the original hook rather than reimplementing it. Reduce context overhead without losing meaningful information and never make additional LLM calls.

Investigate the original hook and Pi APIs before changing the integration. See [README.md](README.md#verified-hook-contract) for the verified protocol and lifecycle decisions.

## Rider availability

Use existing Pi capabilities to determine whether `rider_mcp` is available where possible. When unavailable, the extension must remain completely inactive: do not start Rider or an MCP server, run checks, inject messages or instructions, or produce unnecessary warnings or errors. Do not interfere with normal Pi operation or offer an alternative analyzer or fallback.

## Change tracking

Investigate native Pi file creation or modification events first. If none are suitable, use successful `edit` and `write` tool results. Accumulate unique modified paths in a simple `Set<string>`; do not track contents, history, or dependencies. Do not use Git diff or status, filesystem watchers, Rider VFS listeners, or a separate change-tracking subsystem. Arbitrary script-driven changes are out of scope unless suitable native events cover them.

## Deferred batch checks

Intermediate states are expected during multi-file edits and refactoring. Accumulate modified files during agent execution and run the hook as a batch before a recognized `git commit`, with `agent_before_settle` as a fallback, not after each edit. Use Pi tool preflight, not Git hooks or Git-based change tracking. A pre-commit report defers the attempt so Pi can review diagnostics and re-read and restage files Rider changed. Allow repair passes and recheck subsequent modifications. If the original hook cannot batch natively, aggregate individual invocations internally and return one combined result. Leave dependency and solution-wide validation to build tooling.

## Investigate the original Rider Quality Hook first

Inspect the actual hook bundled for Claude Code and Codex before choosing an integration design. Determine:

- How it is invoked and how it relates to `rider_mcp`.
- Its input and output formats and the meaning of stdout, stderr, and exit codes.
- Whether it supports native batching and how it represents errors and warnings.
- Whether it returns agent-specific instructions.
- How it reports formatting and automatic quick-fixes.
- How it handles unavailable Rider instances.

Do not assume `get_file_problems` is equivalent to the original hook.

## Rider edits and stale contents

The hook may reformat files, apply automatic quick-fixes, or otherwise modify source code. The agent must not rely on pre-hook file contents. Investigate how the original hook communicates changes and preserve relevant modification notifications and instructions. If the hook cannot report changes reliably, consider a minimal before/after content comparison of affected files only, with no watchers or persistent snapshots.

## Diagnostic completeness and context efficiency

Do not inject raw diagnostic JSON when a compact representation preserves the same meaningful information. Format deterministically: group by file, use relative paths, remove redundant metadata and exact duplicates, and preserve severity, identifiers when available, relevant source locations, meaningful messages, and relevant file modification information.

Include every diagnostic matching the configured severity filter. Do not truncate output, cap the diagnostic count, impose a maximum context token budget, drop results because of size, paginate diagnostics, summarize with an LLM, or cache diagnostics persistently. Reduce representation overhead, not completeness.

## Agent instructions and silent operation

Inspect instructions in the original hook output. Decide which to preserve verbatim, shorten, adapt to the Pi lifecycle, or supplement with necessary Pi-specific behavior. Preserve the original intent, do not repeat identical instructions per file in a batch, and do not invent instructions before investigating the hook.

Do not add anything to the LLM context when there are no actionable diagnostics or relevant file modifications. When Rider edits files, preserve what the agent needs to avoid relying on stale contents. When Rider MCP is unavailable, remain inactive.

## Configuration and Code Mode

Expose only settings with a demonstrated practical purpose, such as enabling or disabling the extension, choosing the trigger, or filtering by diagnostic severity. Do not add speculative settings. Investigate Pi Code Mode only if it offers a concrete context-efficiency benefit. Ordinary deterministic TypeScript is sufficient for formatting diagnostic JSON.

## Implementation guidelines

Use TypeScript and verify the current official Pi extension API against documentation and source. Keep runtime dependencies to an absolute minimum. Prefer a single extension entry point until more files are needed, and avoid classes or abstraction layers without a concrete reason. Support Windows and Linux without platform-specific assumptions where possible.

## Out of scope

- Custom Rider plugins, ACP integration, and Git hooks.
- Git-based change tracking, filesystem watchers, and Rider VFS listeners.
- Baseline diagnostics, dependency tracking, build orchestration, and solution-wide analysis.
- Background services, databases, and persistent caches.
- Additional LLM calls and complex architecture.

## References

- [Pi](https://github.com/badlogic/pi-mono) and [current upstream](https://github.com/earendil-works/pi)
- [Pi extension documentation](https://docs.pi.dev/latest/extensions)
- [Rider MCP documentation](https://www.jetbrains.com/help/rider/mcp-server.html)
- [Original Rider Quality Hook issue](https://youtrack.jetbrains.com/issue/RIDER-139195)
- [JetBrains Rider Skills](https://github.com/JetBrains/rider-skills)
