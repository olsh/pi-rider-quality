import assert from "node:assert/strict";
import fs, { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentBeforeSettleEventResult, ExtensionAPI, ExtensionContext, ToolCallEventResult, TurnEndEventResult } from "@earendil-works/pi-coding-agent";
import extension from "./index.ts";

const hookOutput = (additionalContext: string) => ({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext } });

test("Rider Quality Hook lifecycle and full MCP feedback", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "pi-rider-quality-test-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const cwd = join(tmp, "project with spaces");
  const agentDir = join(tmp, "agent");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await mkdir(agentDir);
  await Promise.all(["A.cs", "B.cs"].map(file => writeFile(join(cwd, file), "fixture")));
  const caseDistinct = await writeFile(join(cwd, "a.cs"), "fixture", { flag: "wx" }).then(() => true, error => {
    if (error?.code === "EEXIST") return false;
    throw error;
  });
  await writeFile(join(tmp, "outside.cs"), "fixture");
  const sibling = join(tmp, "PROJECT WITH SPACES");
  const caseDistinctSibling = await mkdir(sibling).then(() => true, error => {
    if (error?.code === "EEXIST") return false;
    throw error;
  });
  if (caseDistinctSibling) await writeFile(join(sibling, "outside.cs"), "fixture");

  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  let payload: object = {};
  let isError = false;
  let unavailable = false;
  let offersHook = true;
  let riderProject: string | null | undefined;
  const projectProbes: Record<string, unknown>[] = [];
  let dropResponse: "changed" | "unchanged" | undefined;
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    requests.push(req.url ?? "");
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    if (request.method === "notifications/initialized") { res.writeHead(202).end(); return; }
    let result: object;
    if (request.method === "initialize") {
      if (unavailable) { res.writeHead(503).end(); return; }
      result = { protocolVersion: "2025-11-25", serverInfo: { name: "JetBrains Rider MCP Server", version: "2026.3.0.2" }, capabilities: { tools: {} } };
    } else if (request.method === "tools/list") {
      result = { tools: ["list_directory_tree", ...(offersHook ? ["post_edit_quality_check"] : [])].map(name => ({ name, inputSchema: { type: "object" } })) };
    } else if (request.method === "tools/call" && request.params.name === "list_directory_tree") {
      const args = request.params.arguments;
      projectProbes.push(args);
      if (riderProject === null) {
        result = { isError: true, content: [{ type: "text", text: `\`rootFolder\`=\`${args.rootFolder}\` doesn't correspond to any open project.\n Currently open projects: {"projects":[]}` }] };
      } else {
        const listing = { traversedDirectory: ".", tree: riderProject ? `${riderProject}/\n` : "", errors: [] };
        result = { structuredContent: listing, content: [{ type: "text", text: JSON.stringify(listing) }] };
      }
    } else if (request.method === "tools/call") {
      calls.push(request.params);
      if (dropResponse) {
        if (dropResponse === "changed") await writeFile(join(cwd, "B.cs"), "formatted fixture");
        res.destroy();
        return;
      }
      result = { isError, content: [{ type: "text", text: JSON.stringify(payload) }] };
    } else {
      res.writeHead(500).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(done => server.close(() => done())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/stream`;
  const configure = (endpoint: string) => writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { rider_mcp: { url: endpoint, headers: {} } } }));
  await configure(url);

  for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: agentDir, PI_RIDER_QUALITY: "warning" })) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }

  let exposure: string | undefined = "deferred";
  let treeExposure = "deferred";
  let registeredUrl: string | undefined;
  let trusted = true;
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const pi = {
    on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => { handlers.set(name, handler); },
    getAllTools: () => [
      ...(exposure ? [{ name: "mcp__rider_mcp__post_edit_quality_check", exposure }] : []),
      { name: "mcp__rider_mcp__list_directory_tree", exposure: treeExposure },
    ],
    getMcpServers: () => registeredUrl ? [{ name: "rider_mcp", config: { url: registeredUrl } }] : [],
  } as unknown as ExtensionAPI;
  extension(pi);
  const ctx = { cwd, isProjectTrusted: () => trusted } as ExtensionContext;
  handlers.get("session_start")?.({ reason: "startup" }, ctx);
  const write = (path: string, isError = false, toolName = "write") => handlers.get("tool_result")?.({ toolName, input: { path }, isError }, ctx);
  const priorEntry = { type: "custom", customType: "another-extension" };
  const settle = (outcome = "completed") => handlers.get("agent_before_settle")?.({ entries: [priorEntry], outcome }, ctx) as Promise<AgentBeforeSettleEventResult | undefined>;
  const turnEnd = () => handlers.get("turn_end")?.({ entries: [priorEntry] }, ctx) as TurnEndEventResult | undefined;
  const report = (turn: TurnEndEventResult | undefined) => {
    const entry = turn?.entries?.[1];
    assert.equal(entry?.type, "custom_message");
    return String(entry.content);
  };
  let shellId = 0;
  const shell = async (command: string, toolName = "bash", parentToolCallId?: string, toolCallId = `shell-${++shellId}`) =>
    await handlers.get("tool_call")?.({ toolCallId, toolName, input: { command }, parentToolCallId }, ctx) as ToolCallEventResult | undefined;

  await t.test("silent if the tool is missing, hidden, or the project disables the server", async () => {
    for (exposure of [undefined, "hidden"]) {
      write("A.cs");
      assert.equal(await settle(), undefined);
    }
    exposure = "deferred";
    await writeFile(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { rider_mcp: { enabled: false } } }));
    write("A.cs");
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, 0);
    trusted = false; // The same project override must not take effect in an untrusted project.
    write("A.cs");
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, 1);
    trusted = true;
    await rm(join(cwd, ".pi", "mcp.json"));
    calls.length = 0;
  });

  await t.test("does not connect to a URL that changed after Pi loaded its MCP configuration", async () => {
    const requestCount = requests.length;
    await configure(new URL("/different-rider", url).href);
    write("A.cs");
    assert.equal(await settle(), undefined);
    assert.equal(requests.length, requestCount);
    await configure(url);
  });

  await t.test("never invokes a conflicting registration or a hook hidden on disk", async () => {
    const requestCount = requests.length;
    registeredUrl = new URL("/different-rider", url).href;
    handlers.get("session_start")?.({ reason: "reload" }, ctx);
    write("A.cs");
    assert.equal(await settle(), undefined);
    assert.equal(requests.length, requestCount);
    registeredUrl = undefined;
    handlers.get("session_start")?.({ reason: "reload" }, ctx);

    const localConfig = join(cwd, ".pi", "mcp.json");
    for (const toolExposure of [{ post_edit_quality_check: "hidden" }, { "post_edit_*": "hidden" }]) {
      await writeFile(localConfig, JSON.stringify({ mcpServers: { rider_mcp: { toolExposure } } }));
      write("A.cs");
      assert.equal(await settle(), undefined);
      assert.equal(requests.length, requestCount);
    }
    await rm(localConfig);
  });

  await t.test("batches edits made before discovery and keeps diagnostics beyond the JS call argument limit", async () => {
    const warning = "- A.cs:9:12 [WARNING] RID123 Prefer a simpler expression";
    const count = 140_000;
    const many = Array.from({ length: count }, (_, i) => `- B.cs:${i + 1}:1 [ERROR] Test diagnostic number ${i}`);
    payload = { decision: "block", reason: [
      ` The solution code style changed the edited file(s); re-read them before making further edits. Rider code analysis found ${count} error(s) that must be fixed:`,
      ...many, "Also 4 fixable warning(s):", warning, warning,
      "- A.cs:10:1 [WEAK WARNING] Weak warning with a location", "  More weak warning details",
      "- [WEAK WARNING] Weak warning without a location",
      "Formatter diff:", `--- a/${join(cwd, "A.cs").replaceAll("\\", "/")}`, `+++ b/${join(cwd, "A.cs").replaceAll("\\", "/")}`, "@@ -1 +1 @@", "-formatter source", "+not context",
    ].join("\n") };
    exposure = undefined;
    write("A.cs");
    write(join(cwd, "A.cs"), false, "edit");
    exposure = "deferred";
    if (caseDistinct) write("a.cs");
    write("B.cs", false, "edit");
    write("ignored.cs", true);
    write("B.cs", false, "bash");
    write("../outside.cs");
    if (caseDistinctSibling) write(join(sibling, "outside.cs"));
    write("missing.cs");
    assert.equal(calls.length, 0);
    const settled = await settle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "post_edit_quality_check");
    assert.equal(calls[0].arguments.min_severity, "warning");
    const input = String(calls[0].arguments.input);
    assert.equal(input.match(/\*\*\* Update File:/g)?.length, caseDistinct ? 3 : 2);
    assert.match(input, /A\.cs\n@@\n context/);
    if (caseDistinct) assert.match(input, /a\.cs\n@@\n context/);
    assert.match(input, /B\.cs\n@@\n context/);
    assert.equal(settled?.continue, true);
    assert.deepEqual(settled.entries?.[0], priorEntry);
    const entry = settled.entries?.[1];
    assert.equal(entry?.type, "custom_message");
    const content = String(entry.content);
    assert.match(content, /Rider changed: A\.cs\. Re-read/);
    assert.match(content, /A\.cs:\n- 9:12 \[WARNING\] RID123 Prefer a simpler expression/);
    assert.equal(content.match(/RID123/g)?.length, 1);
    assert.equal(content.match(/Test diagnostic number /g)?.length, count);
    assert.doesNotMatch(content, /weak warning|No location:|fixable warning\(s\)|formatter source|not context|Formatter diff:/i);
    assert.equal(await settle(), undefined);
  });

  await t.test("checks repair edits but does not request a turn for formatting alone", async () => {
    write("B.cs", false, "edit");
    payload = hookOutput("Rider post-edit check passed: no problems found at 'warning' severity or above. The solution code style changed the edited file(s); re-read them before making further edits.");
    const settled = await settle();
    assert.equal(calls.length, 2);
    assert.doesNotMatch(String(calls[1].arguments.input), /A\.cs/);
    assert.equal(settled?.continue, undefined);
    const entry = settled?.entries?.[1];
    assert.equal(entry?.type, "custom_message");
    assert.equal(entry.content, [
      "Rider Quality Hook",
      "Rider changed: B.cs. Re-read these files before editing them again.",
      "Preserve Rider's formatting when making further edits.",
    ].join("\n"));
  });

  await t.test("clean and unavailable results are silent; an aborted run leaves no pending files", async () => {
    for (payload of [{}, hookOutput("Rider post-edit check passed: no problems found at 'warning' severity or above. The edited file(s) already match the solution code style."), hookOutput("IDE quality-check unavailable: no open project")]) {
      write("B.cs");
      assert.equal(await settle(), undefined);
    }
    isError = true;
    payload = { decision: "block", reason: "not a diagnostic, this is an MCP error" };
    write("B.cs");
    assert.equal(await settle(), undefined);
    write("A.cs");
    handlers.get("agent_settled")?.({ aborted: true }, ctx);
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, 6);
  });

  await t.test("a lost response preserves re-read advice only for affected files", async () => {
    dropResponse = "changed";
    write("A.cs");
    write("B.cs");
    const settled = await settle();
    assert.equal(settled?.continue, undefined);
    const entry = settled?.entries?.[1];
    assert.equal(entry?.type, "custom_message");
    assert.match(String(entry.content), /Files changed while Rider was checking: B\.cs\. Re-read/);
    assert.doesNotMatch(String(entry.content), /A\.cs/);
    dropResponse = "unchanged";
    write("B.cs");
    assert.equal(await settle(), undefined);
    dropResponse = undefined;
  });

  await t.test("warnings alone request a repair pass; off registers no hooks", async () => {
    isError = false;
    payload = hookOutput("Rider post-edit check: 1 fixable warning(s) found. The edited file(s) already match the solution code style.\n- B.cs:2:5 [WARNING] Name does not match rule");
    write("B.cs");
    const settled = await settle();
    assert.equal(settled?.continue, true);
    const entry = settled.entries?.[1];
    assert.equal(entry?.type, "custom_message");
    assert.match(String(entry.content), /B\.cs:\n- 2:5 \[WARNING\] Name does not match rule/);
    assert.doesNotMatch(String(entry.content), /fixable warning\(s\) found|already match/);

    payload = hookOutput([
      "Rider post-edit check: 3 fixable warning(s) found.",
      "- A.cs:1:9 [WARNING] A warning",
      "- B.cs:2 [WARNING] No column provided",
      "- B.cs:2 [WARNING] No column provided",
    ].join("\n"));
    write("A.cs");
    write("B.cs");
    const withoutColumn = await settle();
    assert.equal(withoutColumn?.continue, true);
    const warning = withoutColumn.entries?.[1];
    assert.equal(warning?.type, "custom_message");
    assert.match(String(warning.content), /A\.cs:\n- 1:9 \[WARNING\] A warning\nB\.cs:\n- 2 \[WARNING\] No column provided/);
    assert.equal(String(warning.content).match(/No column provided/g)?.length, 1);

    payload = hookOutput([
      "Rider post-edit check: 3 fixable warning(s) found.",
      "- A.cs:1:9 [WARNING] A warning",
      "- [WARNING] See A.cs:12 [WEAK WARNING] for context", "  Additional details",
      "- [WARNING] See A.cs:12 [WEAK WARNING] for context", "  Additional details",
    ].join("\n"));
    write("A.cs");
    const withoutLocation = await settle();
    assert.equal(withoutLocation?.continue, true);
    const unlocated = withoutLocation.entries?.[1];
    assert.equal(unlocated?.type, "custom_message");
    assert.match(String(unlocated.content), /A\.cs:\n- 1:9 \[WARNING\] A warning\nNo location:\n- \[WARNING\] See A\.cs:12 \[WEAK WARNING\] for context\n  Additional details/);
    assert.equal(String(unlocated.content).match(/for context/g)?.length, 1);
  });

  await t.test("weak warnings alone are silent at settle and before commit", async () => {
    const count = calls.length;
    const weakWarnings = "Rider post-edit check: 1 fixable warning(s) found.\n- A.cs:9:12 [WEAK WARNING] Unused local";
    for (payload of [hookOutput(weakWarnings), { decision: "block", reason: weakWarnings }]) {
      write("A.cs");
      assert.equal(await settle(), undefined);
    }
    assert.equal(calls.length, count + 2);

    payload = hookOutput("Rider post-edit check: 1 fixable warning(s) found.\n- [WEAK WARNING] Unused local");
    write("A.cs");
    assert.equal(await shell("git commit -m weak-only"), undefined);
    assert.equal(turnEnd(), undefined);
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, count + 3);
  });

  await t.test("filtering weak warnings preserves Rider's blocking fallback", async () => {
    const header = "Rider code analysis found 1 error(s) that must be fixed:";
    const error = "Analysis error: invalid declaration in A.cs";
    const weakWarning = "- A.cs:9:12 [WEAK WARNING] Unused local";
    for (const [result, expected] of [
      [{ decision: "block", reason: error, ...hookOutput(`Rider post-edit check: 1 fixable warning(s) found.\n${weakWarning}`) }, error],
      [{ decision: "block", reason: `${header}\n${error}\nAlso 1 fixable warning(s):\n${weakWarning}` }, error],
      [{ decision: "block", reason: `${header}\nAlso 1 fixable warning(s):\n${weakWarning}` }, header],
    ] as const) {
      payload = result;
      write("A.cs");
      assert.equal((await shell("git commit -m blocked"))?.block, true);
      const content = report(turnEnd());
      assert.ok(content.includes(expected), content);
      assert.doesNotMatch(content, /WEAK WARNING|Unused local|fixable warning\(s\)/);
    }
  });

  await t.test("blocks the Skull-style compound command before staging or committing and reports once per batch", async () => {
    const count = calls.length;
    const command = `git diff --check && git add -- src/{A,B}.cs "\${files[@]}" && git commit -m "Show crest blockers; include 'details'"`;
    payload = hookOutput("Rider post-edit check: 1 fixable warning(s) found.\n- A.cs:6:3 [WARNING] RID42 Prefer a simpler expression");
    write("A.cs", false, "edit");
    write("B.cs");
    write(join(cwd, "A.cs"));
    assert.equal(calls.length, count);
    const [first, nested] = await Promise.all([shell(command), shell("git commit -m retry", "bash", "script")]);
    assert.equal(first?.block, true);
    assert.equal(nested?.block, true);
    assert.match(first?.reason ?? "", /Command not run/);
    assert.equal(calls.length, count + 1);
    assert.equal(String(calls.at(-1)?.arguments.input).match(/\*\*\* Update File:/g)?.length, 2);
    const turn = turnEnd();
    assert.equal(turn?.continue, undefined);
    assert.deepEqual(turn?.entries?.[0], priorEntry);
    assert.match(report(turn), /A\.cs:\n- 6:3 \[WARNING\] RID42 Prefer a simpler expression/);
    assert.equal(turnEnd(), undefined);
    assert.equal(await shell(command), undefined); // Warning is advisory after delivery.
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, count + 1);

    payload = { decision: "block", reason: "Rider code analysis found 1 error(s) that must be fixed:\n- B.cs:9:1 [ERROR] Invalid declaration" };
    write("B.cs", false, "edit");
    assert.equal((await shell("git commit --amend --no-edit"))?.block, true);
    assert.match(report(turnEnd()), /B\.cs:\n- 9:1 \[ERROR\] Invalid declaration/);
    assert.equal(calls.length, count + 2);
    assert.doesNotMatch(String(calls.at(-1)?.arguments.input), /A\.cs/);
  });

  await t.test("defers for formatting even when every diagnostic is filtered", async () => {
    const count = calls.length;
    payload = hookOutput("Rider post-edit check: 1 fixable warning(s) found. The solution code style changed the edited file(s); re-read them before making further edits.\n- B.cs:1:1 [WEAK WARNING] Unused local\nFormatter diff:\n--- a/bot/B.cs\n+++ b/B.cs\n@@ -1 +1 @@\n-before\n+after");
    write("B.cs");
    assert.equal((await shell("git add B.cs; git.exe commit -m 'format; tests'", "powershell"))?.block, true);
    const content = report(turnEnd());
    assert.match(content, /Rider changed: B\.cs\. Re-read/);
    assert.match(content, /Preserve Rider's formatting.*\nReview and restage the affected files/);
    assert.doesNotMatch(content, /Fix the reported issues|fixable warning\(s\)|WEAK WARNING|Unused local|Formatter diff/);
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, count + 1);

    dropResponse = "changed";
    await writeFile(join(cwd, "B.cs"), "fixture for failed check");
    write("B.cs");
    assert.equal((await shell("git commit -m check"))?.block, true);
    assert.match(report(turnEnd()), /changed while Rider was checking: B\.cs\..*\nReview and restage/);
    dropResponse = undefined;
  });

  await t.test("ignores commit lookalikes; a clean check in a nested shell allows the command silently", async () => {
    const count = calls.length;
    write("A.cs");
    for (const [command, toolName] of [
      ["git diff --staged"],
      ["echo 'already checked; git commit -m fake'"],
      ["echo \"already checked; git commit -m fake\""],
      ["# git commit -m fake\necho done"],
      ["ssh example 'git commit -m remote'"],
      ["bash -c 'git commit -m wrapped'"],
      ["echo $(printf '%s\\n' 'git commit')"],
      ["git commit$(printf -- '-tree')"],
      ["git commit\\\n-tree"],
      ["gh pr create --body-file - <<'EOF'\ngit commit\nEOF"],
      ["@'\ngit commit\n'@", "powershell"],
      ["<#\ngit commit\n#>", "powershell"],
    ] as const) assert.equal(await shell(command, toolName), undefined, command);
    assert.equal(calls.length, count);
    payload = {};
    assert.equal(await shell("git add A.cs && \\\n  git commit -m clean", "bash", "script"), undefined);
    assert.equal(calls.length, count + 1);
    assert.equal(turnEnd(), undefined);
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, count + 1);
  });

  await t.test("literal commits survive shell continuations without joining comments or escaped backslashes", async () => {
    payload = {};
    const count = calls.length;
    const slash = "\\";
    for (const [command, tool] of [
      [`# comment ending in a backslash ${slash}\ngit commit -am update`, "bash"],
      [`printf '%s' ${slash}${slash}\ngit commit -am update`, "bash"],
      [`git ${slash}\r\ncommit -m update`, "bash"],
      ["# PowerShell comment ending in a backtick `\r\ngit commit -am update", "powershell"],
      ["git add A.cs; `\r\n  git commit -m update", "powershell"],
    ]) {
      write("A.cs");
      assert.equal(await shell(command, tool), undefined, command);
      assert.equal(turnEnd(), undefined);
    }
    assert.equal(calls.length, count + 5);
  });

  await t.test("defers a commit preflight before sibling edits start, then checks the finished batch", async () => {
    const count = calls.length;
    const assistant = (...tools: string[]) => handlers.get("message_end")?.({ message: { role: "assistant", content: tools.map(name => ({ type: "toolCall", id: name, name })) } }, ctx);
    const endEdit = () => handlers.get("tool_execution_end")?.({ toolName: "edit", toolCallId: "edit" }, ctx);
    assistant("bash", "edit");
    const blocked = await shell("git commit -m early");
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /pending edit\/write/);
    assert.equal(calls.length, count); // Neither checked nor formatted while edits were pending.
    write("B.cs", false, "edit");
    endEdit();
    assert.equal((await shell("git commit -m same-turn"))?.block, true);
    assert.equal(turnEnd(), undefined);
    assert.equal(await shell("git commit -m ready"), undefined);
    assert.equal(calls.length, count + 1);

    assistant("edit", "bash");
    write("A.cs", false, "edit");
    endEdit(); // In sequential mode the earlier sibling has already finished.
    assert.equal(await shell("git commit -m sequential"), undefined);
    assert.equal(calls.length, count + 2);
    assert.equal(turnEnd(), undefined);
    assert.equal(await settle(), undefined);
  });

  await t.test("defers a late nested edit without waiting for a preflighted commit to execute", async () => {
    payload = {};
    for (const priorEdit of [undefined, "A.cs", "../outside.cs"]) {
      const count = calls.length;
      const requestCount = requests.length;
      if (priorEdit) write(priorEdit);
      const committing = shell("git commit -am first", "bash", "script", "script/1");
      if (priorEdit === "../outside.cs") {
        assert.equal(await committing, undefined);
        assert.equal(requests.length, requestCount); // The filtered batch needs no probe before a collision.
      }
      const expected = count + Number(priorEdit === "A.cs");
      const edit = { toolName: "edit", toolCallId: "script/2", parentToolCallId: "script", input: { path: "B.cs" } };
      handlers.get("tool_execution_start")?.(edit, ctx);
      const editing = await handlers.get("tool_call")?.(edit, ctx) as ToolCallEventResult | undefined;
      assert.equal(editing?.block, true); // The shell could still be waiting for this parent tool.
      assert.equal(await committing, undefined);
      assert.equal(calls.length, expected);
      handlers.get("tool_execution_end")?.(edit, ctx);
      handlers.get("tool_execution_end")?.({ toolName: "bash", toolCallId: "script/1", parentToolCallId: "script" }, ctx);
      assert.match(report(turnEnd()), /edit\/write was not run/);
      write("B.cs", false, "edit");
      assert.equal(await shell("git commit -m second", "bash", "script"), undefined);
      assert.equal(calls.length, expected + 1);
      assert.match(String(calls.at(-1)?.arguments.input), /B\.cs/);
      assert.doesNotMatch(String(calls.at(-1)?.arguments.input), /A\.cs/);
      assert.equal(turnEnd(), undefined);
    }
  });

  await t.test("rechecks registry availability after resolving paths", async () => {
    const requestCount = requests.length;
    for (const trigger of [() => shell("git commit -m hidden during resolution"), settle]) {
      write("A.cs");
      const checking = trigger();
      exposure = "hidden";
      assert.equal(await checking, undefined);
      assert.equal(requests.length, requestCount);
      assert.equal(turnEnd(), undefined);
      handlers.get("agent_settled")?.({}, ctx);
      exposure = "deferred";
    }
  });

  await t.test("does not defer commands when Rider is hidden, unreachable, or returns no usable result", async () => {
    const count = calls.length;
    const requestCount = requests.length;
    write("A.cs");
    exposure = "hidden";
    assert.equal(await shell("git commit -m hidden"), undefined);
    assert.equal(requests.length, requestCount);
    exposure = "deferred";
    const startNestedEdit = () => handlers.get("tool_execution_start")?.({ toolName: "edit", toolCallId: "script/0", parentToolCallId: "script" }, ctx);
    offersHook = false;
    startNestedEdit();
    assert.equal(await shell("git commit -m missing-hook", "bash", "script"), undefined);
    assert.equal(turnEnd(), undefined);
    offersHook = true;
    unavailable = true;
    startNestedEdit();
    assert.equal(await shell("git commit -m unreachable", "bash", "script"), undefined);
    assert.equal(turnEnd(), undefined);
    const committing = shell("git commit -m unreachable");
    startNestedEdit();
    const edit = { toolName: "edit", toolCallId: "script/0", parentToolCallId: "script", input: { path: "B.cs" } };
    assert.equal(await handlers.get("tool_call")?.(edit, ctx), undefined);
    assert.equal(await committing, undefined);
    assert.equal(await handlers.get("tool_call")?.(edit, ctx), undefined);
    assert.equal(turnEnd(), undefined);
    assert.equal(calls.length, count);
    unavailable = false;
    // Rider came back after preflight but no additional write occurred.
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, count + 1);
    assert.match(String(calls.at(-1)?.arguments.input), /A\.cs/);
    payload = hookOutput("IDE quality-check unavailable: no open project");
    write("A.cs");
    const noProject = shell("git commit -m unavailable");
    startNestedEdit();
    assert.equal(await handlers.get("tool_call")?.(edit, ctx), undefined);
    assert.equal(await noProject, undefined);
    assert.equal(turnEnd(), undefined);
    assert.equal(calls.length, count + 2);
    payload = {};
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, count + 3);
    assert.match(String(calls.at(-1)?.arguments.input), /A\.cs/);
  });

  await t.test("retains completed edits when the live server omits its hook despite Pi's registry", async () => {
    const count = calls.length;
    payload = {};
    offersHook = false;
    write("A.cs");
    assert.equal(await shell("git commit -m missing-hook"), undefined);
    assert.equal(turnEnd(), undefined);
    assert.equal(calls.length, count);
    offersHook = true;
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, count + 1);
    assert.match(String(calls.at(-1)?.arguments.input), /A\.cs/);

    isError = true; // The tool can also disappear between tools/list and tools/call.
    write("B.cs");
    assert.equal(await shell("git commit -m refused-hook-call"), undefined);
    assert.equal(turnEnd(), undefined);
    assert.equal(calls.length, count + 2);
    isError = false;
    assert.equal(await settle(), undefined);
    assert.equal(calls.length, count + 3);
    assert.match(String(calls.at(-1)?.arguments.input), /B\.cs/);
  });

  await t.test("uses Rider's clean formatting report to name only the files in the diff", async () => {
    const notice = "Rider post-edit check passed: no problems found at 'warning' severity or above. The solution code style changed the edited file(s); re-read them before making further edits.";
    const file = join(cwd, "B.cs").replaceAll("\\", "/");
    payload = hookOutput([notice, "Formatter diff:", `--- a/${file}`, `+++ b/${file}`, "@@ -214,1 +214,2 @@", "-before", "+after", "+more"].join("\n"));
    write("A.cs");
    write("B.cs");
    const settled = await settle();
    assert.equal(settled?.continue, undefined);
    assert.equal(report(settled), [
      "Rider Quality Hook",
      "Rider changed: B.cs. Re-read these files before editing them again.",
      "Preserve Rider's formatting when making further edits.",
    ].join("\n"));

    payload = hookOutput(notice);
    write("A.cs");
    write("B.cs");
    const withoutDiff = await settle();
    assert.equal(withoutDiff?.continue, undefined);
    assert.equal(report(withoutDiff), [
      "Rider Quality Hook",
      "Rider reported formatting changes without identifying every changed file. Re-read the checked files before editing them again: A.cs, B.cs.",
      "Preserve Rider's formatting when making further edits.",
    ].join("\n"));
  });

  await t.test("defers commits when Rider reports a formatter diff with unrecognized paths", async () => {
    payload = hookOutput([
      "Rider post-edit check passed: no problems found at 'warning' severity or above.",
      "Formatter diff:", '--- "a/B.cs"', '+++ "b/B.cs"', "@@ -1 +1 @@", "-before", "+after",
    ].join("\n"));
    write("A.cs");
    write("B.cs");
    assert.equal((await shell("git commit -m formatted"))?.block, true);
    const content = report(turnEnd());
    assert.match(content, /Re-read the checked files before editing them again: A\.cs, B\.cs/);
    assert.match(content, /Review and restage the affected files/);
    assert.doesNotMatch(content, /Rider changed:|Formatter diff:/);
  });

  await t.test("verifies Rider's project before checking a linked worktree", async () => {
    assert.equal(projectProbes.length, 0); // Ordinary checkouts do not need this probe.
    const main = await realpath(cwd);
    await mkdir(join(main, ".git"));
    const worktree = join(main, ".worktrees", "feature");
    await mkdir(join(worktree, "src"), { recursive: true });
    const worktreeCwd = await realpath(join(worktree, "src"));
    const marker = join(worktree, ".git");
    await writeFile(marker, `gitdir: ${join(main, ".git", "worktrees", "feature")}\n`);
    await writeFile(join(worktreeCwd, "A.cs"), "worktree fixture");
    const notices: string[] = [];
    const worktreeCtx: ExtensionContext = { ...ctx, cwd: worktreeCwd, hasUI: true, ui: { ...ctx.ui, notify: text => { notices.push(text); } } };
    const emit = (name: string, event: unknown) => handlers.get(name)?.(event, worktreeCtx);
    const preflight = () => emit("tool_call", { toolName: "bash", toolCallId: `shell-${++shellId}`, input: { command: "git commit -m worktree" } });
    const finish = () => emit("agent_before_settle", { entries: [], outcome: "completed" });
    emit("agent_settled", {});
    emit("session_start", { reason: "startup" });
    emit("tool_result", { toolName: "write", input: { path: "A.cs" } });
    const count = calls.length;

    treeExposure = "hidden";
    assert.equal(await preflight(), undefined);
    assert.equal(projectProbes.length, 0);
    treeExposure = "deferred";

    // Pi can still report a visible tool after the trusted worktree config hides it.
    await mkdir(join(worktreeCwd, ".pi"));
    const worktreeConfig = join(worktreeCwd, ".pi", "mcp.json");
    riderProject = await realpath(worktree);
    for (const toolExposure of [{ list_directory_tree: "hidden" }, { "list_directory_*": "hidden" }]) {
      await writeFile(worktreeConfig, JSON.stringify({ mcpServers: { rider_mcp: { toolExposure } } }));
      assert.equal(await preflight(), undefined);
      assert.equal(projectProbes.length, 0);
      assert.equal(calls.length, count);
    }
    await rm(worktreeConfig);

    const realStat = fs.stat;
    fs.stat = new Proxy(realStat, {
      apply(target, thisArg, args) {
        if (args[0] === marker) return Promise.reject(Object.assign(new Error("Unreadable checkout marker"), { code: "EACCES" }));
        return Reflect.apply(target, thisArg, args);
      },
    });
    syncBuiltinESMExports();
    try {
      const requestCount = requests.length;
      assert.equal(await preflight(), undefined);
      assert.equal(requests.length, requestCount); // Never fall through to the parent checkout.
    } finally {
      fs.stat = realStat;
      syncBuiltinESMExports();
    }

    riderProject = undefined;
    assert.equal(await finish(), undefined); // No usable project root: fail closed, silently.
    assert.deepEqual(notices, []);

    riderProject = main;
    assert.equal(await preflight(), undefined);
    assert.deepEqual(projectProbes.at(-1), { rootFolder: worktreeCwd, directoryPath: ".", maxDepth: 1 });
    assert.equal(await finish(), undefined);
    riderProject = null;
    assert.equal(await finish(), undefined);
    assert.equal(calls.length, count);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /open this worktree's solution in Rider/);
    assert.equal(emit("turn_end", { entries: [] }), undefined);

    riderProject = await realpath(worktree);
    payload = hookOutput("Rider post-edit check: 1 fixable warning(s) found.\n- src/A.cs:1 [WARNING] Worktree diagnostic");
    assert.equal((await preflight() as ToolCallEventResult | undefined)?.block, true);
    assert.equal(calls.length, count + 1);
    assert.equal(calls.at(-1)?.arguments.rootFolder, worktreeCwd);
    const file = join(worktreeCwd, "A.cs").replaceAll("\\", "/");
    assert.equal(calls.at(-1)?.arguments.input, `*** Begin Patch\n*** Update File: ${file}\n@@\n context\n*** End Patch`);
    assert.match(report(emit("turn_end", { entries: [priorEntry] }) as TurnEndEventResult | undefined), /A\.cs:\n- 1 \[WARNING\] Worktree diagnostic/);
    assert.equal(await finish(), undefined);
  });

  await t.test("off registers no hooks", () => {
    handlers.clear();
    process.env.PI_RIDER_QUALITY = "off";
    extension(pi);
    assert.equal(handlers.size, 0);
  });
});
