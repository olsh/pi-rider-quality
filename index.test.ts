import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentBeforeSettleEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
      result = { protocolVersion: "2025-11-25", serverInfo: { name: "JetBrains Rider MCP Server", version: "2026.3.0.2" }, capabilities: { tools: {} } };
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
  let registeredUrl: string | undefined;
  let trusted = true;
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const pi = {
    on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => { handlers.set(name, handler); },
    getAllTools: () => exposure ? [{ name: "mcp__rider_mcp__post_edit_quality_check", exposure }] : [],
    getMcpServers: () => registeredUrl ? [{ name: "rider_mcp", config: { url: registeredUrl } }] : [],
  } as unknown as ExtensionAPI;
  extension(pi);
  const ctx = { cwd, isProjectTrusted: () => trusted } as ExtensionContext;
  handlers.get("session_start")?.({ reason: "startup" }, ctx);
  const write = (path: string, isError = false, toolName = "write") => handlers.get("tool_result")?.({ toolName, input: { path }, isError }, ctx);
  const priorEntry = { type: "custom", customType: "another-extension" };
  const settle = (outcome = "completed") => handlers.get("agent_before_settle")?.({ entries: [priorEntry], outcome }, ctx) as Promise<AgentBeforeSettleEventResult | undefined>;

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
    const warning = "- A.cs:9:12 [WEAK WARNING] RID123 Unused local";
    const count = 140_000;
    const many = Array.from({ length: count }, (_, i) => `- B.cs:${i + 1}:1 [ERROR] Test diagnostic number ${i}`);
    payload = { decision: "block", reason: [
      ` The solution code style changed the edited file(s); re-read them before making further edits. Rider code analysis found ${count} error(s) that must be fixed:`,
      ...many, "Also 2 fixable warning(s):", warning, warning,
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
    assert.match(content, /A\.cs:\n- 9:12 \[WEAK WARNING\] RID123 Unused local/);
    assert.equal(content.match(/RID123/g)?.length, 1);
    assert.equal(content.match(/Test diagnostic number /g)?.length, count);
    assert.doesNotMatch(content, /formatter source|not context|Formatter diff:/);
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
    assert.match(String(entry.content), /Rider may have changed: B\.cs\. Re-read/);
    assert.doesNotMatch(String(entry.content), /Rider changed: B\.cs/);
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
      "- [WARNING] No location provided", "  Additional details",
      "- [WARNING] No location provided", "  Additional details",
    ].join("\n"));
    write("A.cs");
    const withoutLocation = await settle();
    assert.equal(withoutLocation?.continue, true);
    const unlocated = withoutLocation.entries?.[1];
    assert.equal(unlocated?.type, "custom_message");
    assert.match(String(unlocated.content), /A\.cs:\n- 1:9 \[WARNING\] A warning\nNo location:\n- \[WARNING\] No location provided\n  Additional details/);
    assert.equal(String(unlocated.content).match(/No location provided/g)?.length, 1);
    handlers.clear();
    process.env.PI_RIDER_QUALITY = "off";
    extension(pi);
    assert.equal(handlers.size, 0);
  });
});
