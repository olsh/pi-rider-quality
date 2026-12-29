import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext, type ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { McpClient, StreamableHttpTransport, validateMcpServerConfig, type CallToolResult } from "@earendil-works/pi-mcp";

const hook = "post_edit_quality_check";
const projectTree = "list_directory_tree";
const servers = ["rider_mcp", "rider"];
const exposures = new Set(["codemode", "codemode-deferred", "deferred", "direct", "hidden"]);
const customType = "rider-quality";
const formatterNotice = "The solution code style changed the edited file(s); re-read them before making further edits.";

type ObjectValue = Record<string, unknown>;

function object(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : undefined;
}

function parse(text: string): ObjectValue | undefined {
  try { return object(JSON.parse(text)); } catch { return undefined; }
}

function readServers(dir: string): ObjectValue | undefined {
  try {
    const text = readFileSync(join(dir, "mcp.json"), "utf8");
    return object(parse(text.replace(/^\uFEFF/, ""))?.mcpServers);
  } catch { return undefined; }
}

function toolEndpoint(name: string, raw: unknown, tool: string): string | undefined {
  const validated = validateMcpServerConfig(name, raw);
  if (validated.kind !== "http") return;
  const { config } = validated;
  const tools = object(config.toolExposure);
  if (config.exposure !== undefined && (typeof config.exposure !== "string" || !exposures.has(config.exposure))) return;
  if (config.toolExposure !== undefined && (!tools || Object.values(tools).some(value => typeof value !== "string" || !exposures.has(value)))) return;
  // Match Pi's precedence: an exact override, then the first matching wildcard, then server exposure.
  const exposure = tools?.[tool] ?? Object.entries(tools ?? {}).find(([pattern]) =>
    pattern.includes("*") && new RegExp(`^${pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(tool),
  )?.[1] ?? config.exposure;
  if (exposure === "hidden" || config.enabled === false || (config.headers && Object.keys(config.headers).length > 0) || config.auth || config.oauth || config.bearerTokenEnvVar) return;
  const url = new URL(config.url);
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !url.username && !url.password) return url.href;
}

// Pi exposes discovered tool names, but not the associated clients. Snapshot endpoints at the
// same session boundary where Pi loads MCP configuration. A freshly read URL is not necessarily
// the URL that offered the already-registered hook.
function configuredEndpoints(pi: ExtensionAPI, ctx: ExtensionContext, tool = hook): Map<string, string> {
  const global = readServers(getAgentDir());
  const project = ctx.isProjectTrusted() ? readServers(join(ctx.cwd, CONFIG_DIR_NAME)) : undefined;
  const registered = pi.getMcpServers();
  const endpoints = new Map<string, string>();
  for (const name of servers) {
    // Pi maps hyphens to underscores in tool names. Do not guess if another name maps here.
    if (name === "rider_mcp" && (global?.["rider-mcp"] || project?.["rider-mcp"] || registered.some(s => s.name === "rider-mcp"))) continue;
    const base = object(global?.[name]);
    const local = object(project?.[name]);
    const override = local && !("url" in local || "command" in local || "type" in local);
    if (override && (!base || Object.keys(local).some(key => !["enabled", "exposure", "toolExposure"].includes(key)))) continue;
    const fileConfig = override ? { ...base, ...local } : local ?? base;
    const registeredConfig = registered.find(s => s.name === name)?.config;
    const url = toolEndpoint(name, fileConfig ?? registeredConfig, tool);
    if (fileConfig && registeredConfig && url !== toolEndpoint(name, registeredConfig, tool)) continue;
    if (url) endpoints.set(name, url);
  }
  return endpoints;
}

function availableServers(pi: ExtensionAPI): string[] {
  const tools = pi.getAllTools();
  return servers.filter(name => tools.some(tool => tool.name === `mcp__${name}__${hook}` && tool.exposure !== "hidden"));
}

const isEdit = (name: string) => name === "edit" || name === "write";

function hasGitCommit(command: string, powershell: boolean): boolean {
  // Recognize literal commands, not arbitrary shell programs. Skip quotes and comments,
  // and stop at opaque constructs rather than matching a commit in a script or here-doc body.
  const escape = powershell ? "`" : "\\";
  const continuation = powershell ? "`\\r?\\n" : String.raw`\\\r?\n`;
  const space = String.raw`(?:[ \t]|${continuation})`;
  const commit = new RegExp(String.raw`${space}*git(?:\.exe)?(?:${continuation})*[ \t]${space}*commit(?:${continuation})*(?=$|[ \t<>;&|\r\n])`, powershell ? "iy" : "y");
  const parameter = /\$\{(?:[a-zA-Z_]\w*|\d+|[-?@$!#*])(?:\[[\w@*+-]+\])?\}/y;
  const matches = (start: number) => { commit.lastIndex = start; return commit.test(command); };
  if (matches(0)) return true;
  let quote = "";
  let wordBoundary = true;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (char === quote) quote = "";
      continue;
    }
    if (char === escape) {
      if (next === "\r" && command[i + 2] === "\n") i += 2;
      else {
        if (next !== "\n") wordBoundary = false;
        i++;
      }
      continue;
    }
    if (!powershell && char === "$" && next === "{") {
      // Skip ordinary parameter expansions, not executable substitutions or script bodies.
      parameter.lastIndex = i;
      if (!parameter.test(command)) return false;
      i = parameter.lastIndex - 1;
      wordBoundary = false;
      continue;
    }
    if ((char === "$" && next === "(") || (!powershell && (char === "`" || (!quote && char === "$" && next === "'")))) return false;
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    // Bash's standalone `{` groups commands, but src/{A,B}.cs is an ordinary argument.
    if ((char === "<" && (next === "<" || (powershell && next === "#"))) ||
        (powershell && char === "@" && (next === "'" || next === '"')) || char === "(" ||
        (char === "{" && (powershell || /[\s;&|<>]/.test(next ?? " ")))) return false;
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#" && wordBoundary) {
      const newline = command.indexOf("\n", i);
      if (newline < 0) return false;
      i = newline;
      if (matches(i + 1)) return true;
      continue;
    } else if (/[;&|\r\n]/.test(char) && !(char === "&" && /[<>]/.test(command[i - 1] ?? ""))) {
      if (matches(i + 1)) return true;
    }
    wordBoundary = /[ \t;&|<>\r\n]/.test(char);
  }
  return false;
}

function resolveEditPath(input: string, cwd: string): string {
  // Match the path shorthands accepted by Pi's built-in edit and write tools.
  let path = input.replace(/^@/, "").replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (path.startsWith("file://")) return fileURLToPath(path);
  if (process.platform === "win32") {
    path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/|$)/i, "$1:/");
    path = path.replace(/^~\\/, "~/");
  }
  return path === "~" || path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(cwd, path);
}

const slash = (path: string) => sep === "\\" ? path.replaceAll("\\", "/") : path;
const pathKey = (path: string) => sep === "\\" ? slash(path).toLowerCase() : path;

async function workspaceFiles(cwd: string, paths: string[]): Promise<string[]> {
  const files = new Set<string>();
  const prefix = cwd.endsWith(sep) ? cwd : `${cwd}${sep}`;
  for (const path of paths) {
    const file = await realpath(path).catch(() => undefined);
    // Both paths are canonical. Node's Windows relative() would case-fold distinct siblings.
    if (!file || !file.startsWith(prefix) || /[\r\n]/.test(file)) continue;
    if ((await stat(file).catch(() => undefined))?.isFile()) files.add(file);
  }
  return [...files].sort();
}

async function linkedCheckout(cwd: string): Promise<string | null | undefined> {
  // A Git file marks a linked checkout (also used by submodules). This is only a routing
  // boundary: never resolve the Git file to the primary checkout or use it to track edits.
  for (let dir = cwd; ; dir = dirname(dir)) {
    try {
      const marker = await stat(join(dir, ".git"));
      return marker.isFile() ? dir : marker.isDirectory() ? undefined : null;
    } catch (error) {
      // An unreadable marker is not evidence that this directory belongs to the parent.
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
    }
    if (dir === dirname(dir)) return;
  }
}

async function riderProjectDir(client: McpClient, cwd: string, signal?: AbortSignal): Promise<string | null | undefined> {
  // Rider can resolve rootFolder to an open ancestor. A depth-one listing of '.' returns only
  // the selected project's absolute directory; depth zero omits even that directory.
  const result = await client.callTool(projectTree, { rootFolder: cwd, directoryPath: ".", maxDepth: 1 }, { signal, timeoutMs: 3_000 });
  const text = result.content.find(block => block.type === "text")?.text;
  if (result.isError) return text && /^`rootFolder`=`.+` doesn't correspond to any open project\./.test(text) ? null : undefined;
  const response = object(result.structuredContent) ?? (text === undefined ? undefined : parse(text));
  const root = response?.traversedDirectory === "." && typeof response.tree === "string" ? response.tree.split(/\r?\n/, 1)[0] : "";
  if (isAbsolute(root)) return realpath(root).catch(() => undefined);
}

function matchFile(path: string, paths: readonly string[]): string | undefined {
  const absolute = isAbsolute(path);
  const match = (file: string, key: string) => absolute ? file === key : file.endsWith(`/${key}`);
  const exact = paths.filter(file => match(slash(file), slash(path)));
  if (exact.length === 1) return exact[0];
  if (exact.length || sep !== "\\") return;
  const folded = paths.filter(file => match(pathKey(file), pathKey(path)));
  if (folded.length === 1) return folded[0];
}

function displayPath(cwd: string, path: string): string {
  return slash(isAbsolute(path) ? relative(cwd, path) : path);
}

function feedback(result: CallToolResult, cwd: string, paths: readonly string[]) {
  if (result.isError) return;
  const changed = new Set<string>();
  let needsBatchReread = false;
  const diagnostics = new Map<string, Set<string>>();
  const unlocated = new Set<string>();
  const pathLabels = new Map<string, string>();
  const notes = new Set<string>();
  let blocked = false;
  let unavailable = false;
  let warningSummary: string | undefined;
  let errorSummary: string | undefined;
  const errorSummaryPattern = /Rider code analysis found [1-9]\d* error\(s\) that must be fixed:/;

  for (const block of result.content) {
    if (block.type !== "text") continue;
    const payload = parse(block.text);
    if (!payload) continue;
    const additionalContext = object(payload.hookSpecificOutput)?.additionalContext;
    let reportedBlock = false;
    let reportedWarningSummary: string | undefined;
    let reportedErrorSummary: string | undefined;
    let reportedNotes = false;
    let filteredWeakWarning = false;
    for (const text of new Set([payload.reason, additionalContext])) {
      if (typeof text !== "string" || !text.trim()) continue;
      if (text.trimStart().startsWith("IDE quality-check unavailable:")) {
        unavailable = true;
        continue;
      }
      reportedBlock ||= payload.decision === "block";
      const separator = /^Formatter diff:[ \t]*\r?$/m.exec(text);
      const body = separator ? text.slice(0, separator.index) : text;
      reportedWarningSummary ??= /^[ \t]*(?:Rider post-edit check:|Also) [1-9]\d* fixable warning\(s\)(?: found\.|:)/m.exec(body)?.[0].trim();
      let hasDiffPaths = false;
      if (separator) {
        for (const match of text.slice(separator.index).matchAll(/^--- a\/.+\r?\n\+\+\+ b\/(.+)\r?$/gm)) {
          hasDiffPaths = true;
          const file = matchFile(match[1].trimEnd(), paths);
          if (file) changed.add(displayPath(cwd, file));
          else needsBatchReread = true;
        }
      }
      if (!hasDiffPaths) {
        const reportedFormatting = body.includes(formatterNotice);
        // Rider confirmed a change. With only one checked file, no diff is needed to name it.
        if (reportedFormatting && paths.length === 1) changed.add(displayPath(cwd, paths[0]));
        else if (reportedFormatting || separator) needsBatchReread = true;
      }

      // Strip only known summaries and boilerplate; keep diagnostic text and unfamiliar notes.
      // Between diagnostic bullets, continuation lines belong to the diagnostic above them.
      let current: { path?: string; location?: string; text: string } | undefined;
      function flushDiagnostic() {
        if (!current) return;
        const detail = current.text.trimEnd();
        if (detail.startsWith("[WEAK WARNING]")) filteredWeakWarning = true;
        else if (current.path === undefined) unlocated.add(detail);
        else {
          const group = diagnostics.get(current.path) ?? new Set<string>();
          group.add(`${current.location} ${detail}`);
          diagnostics.set(current.path, group);
        }
        current = undefined;
      }
      for (const line of body.split(/\r?\n/)) {
        const withoutLocation = /^- (\[[^\]]+\](?: .*)?)$/.exec(line);
        if (withoutLocation) {
          flushDiagnostic();
          current = { text: withoutLocation[1] };
          continue;
        }
        const diagnostic = /^- (.+?):(\d+)(?::(\d+))? (\[[^\]]+\](?: .*)?)$/.exec(line);
        if (diagnostic) {
          flushDiagnostic();
          const [, path, row, column, message] = diagnostic;
          let label = pathLabels.get(path);
          if (label === undefined) {
            label = displayPath(cwd, matchFile(path, paths) ?? path);
            pathLabels.set(path, label);
          }
          current = { path: label, location: column ? `${row}:${column}` : row, text: message };
          continue;
        }
        if (/^Also \d+ fixable warning\(s\):$/.test(line.trim())) {
          flushDiagnostic();
          continue;
        }
        if (current) {
          current.text += `\n${line}`;
          continue;
        }
        reportedErrorSummary ??= errorSummaryPattern.exec(line)?.[0];
        const detail = line.trim()
          .replace(formatterNotice, "")
          .replace(/^Rider post-edit check(?: passed: no problems found .*?severity or above\.|: \d+ fixable warning\(s\) found\.)\s*/, "")
          .replace(errorSummaryPattern, "")
          .replace(/(?:The edited file\(s\) already match the solution code style\.|Reformatting was skipped\.)/g, "").trim();
        if (detail) {
          notes.add(detail);
          reportedNotes = true;
        }
      }
      flushDiagnostic();
    }
    // Do not let an aggregate warning count keep a weak-only report actionable.
    if (!filteredWeakWarning) warningSummary ??= reportedWarningSummary;
    if (reportedBlock && (!filteredWeakWarning || reportedNotes || reportedErrorSummary)) {
      blocked = true;
      errorSummary ??= reportedErrorSummary;
    }
  }

  const actionable = blocked || diagnostics.size > 0 || unlocated.size > 0 || warningSummary !== undefined;
  const filesChanged = changed.size > 0 || needsBatchReread;
  if (!actionable && !filesChanged) return unavailable ? undefined : {};
  const lines = ["Rider Quality Hook"];
  if (changed.size) lines.push(`Rider changed: ${[...changed].sort().join(", ")}.`);
  if (needsBatchReread) {
    lines.push(`Rider reported formatting changes without identifying every changed file. Re-read the checked files before editing them again: ${paths.map(path => displayPath(cwd, path)).sort().join(", ")}.`);
  } else if (filesChanged) {
    lines[lines.length - 1] += " Re-read these files before editing them again.";
  }
  if (filesChanged) lines.push("Preserve Rider's formatting when making further edits.");
  if (actionable) lines.push("Fix the reported issues before finishing.");
  for (const file of [...diagnostics.keys()].sort()) {
    lines.push(`${file}:`);
    for (const diagnostic of [...diagnostics.get(file)!].sort()) lines.push(`- ${diagnostic}`);
  }
  if (unlocated.size) {
    lines.push("No location:");
    for (const diagnostic of [...unlocated].sort()) lines.push(`- ${diagnostic}`);
  }
  const summary = errorSummary ?? warningSummary;
  if (summary && !diagnostics.size && !unlocated.size && !notes.size) lines.push(summary);
  for (const note of notes) lines.push(note);
  return { feedback: { content: lines.join("\n"), actionable, changed: filesChanged } };
}

async function fingerprint(file: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    return hash.digest("hex");
  } catch { return undefined; }
}

async function connectRider(url: URL, signal?: AbortSignal) {
  if (signal?.aborted) return;
  const client = new McpClient({ name: "pi-rider-quality", version: "0.1.0", connectTimeoutMs: 3_000 });
  try {
    await client.connect(new StreamableHttpTransport({
      url,
      openGetStream: false,
      maxMessageBytes: Infinity,
      fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
    }));
    if (client.serverInfo?.name === "JetBrains Rider MCP Server" && !signal?.aborted) {
      const tools = await client.listTools({ signal, timeoutMs: 3_000 });
      if (tools.some(tool => tool.name === hook) && !signal?.aborted) return client;
    }
  } catch {
    // A stale registry or unreachable IDE must not block a commit.
  }
  await client.close().catch(() => {});
}

async function check(client: McpClient, cwd: string, paths: string[], minSeverity: "warning" | "error", consume: () => void, signal?: AbortSignal) {
  const before = new Map<string, string>();
  try {
    // Rider parses this only for paths. An Update File needs a hunk; a context-only hunk neither
    // supplies source nor limits inspections to added lines. Absolute paths also work in subdirs.
    const input = ["*** Begin Patch", ...paths.flatMap(path => [`*** Update File: ${slash(path)}`, "@@", " context"]), "*** End Patch"].join("\n");
    // Capture only hashes, and only after Rider has answered the handshake. If the call loses its
    // response after formatting, a changed fingerprint still tells Pi to discard its stale view.
    for (const path of paths) {
      if (signal?.aborted) return;
      const hash = await fingerprint(path, signal);
      if (hash !== undefined) before.set(path, hash);
    }
    if (signal?.aborted) return;
    const result = await client.callTool(hook, { input, rootFolder: cwd, min_severity: minSeverity, timeout: 30_000 }, { signal, timeoutMs: 32_000 });
    const checked = feedback(result, cwd, paths);
    if (checked) {
      consume();
      return checked;
    }
  } catch {
    // An unavailable IDE or transport must not interrupt Pi or inject error chatter.
  } finally {
    await client.close().catch(() => {});
  }
  const changed: string[] = [];
  for (const [path, hash] of before) if (await fingerprint(path) !== hash) changed.push(displayPath(cwd, path));
  if (changed.length) {
    consume();
    return { feedback: {
      content: `Rider Quality Hook\nFiles changed while Rider was checking: ${changed.sort().join(", ")}. Re-read these files before editing them again.`,
      actionable: false,
      changed: true,
    } };
  }
}

export default function (pi: ExtensionAPI): void {
  const mode = process.env.PI_RIDER_QUALITY;
  if (mode === "off") return;
  const minSeverity = mode === "error" ? "error" : "warning";
  const modified = new Set<string>();
  const unfinishedEdits = new Set<string>();
  // A reservation without a check is probed only if a nested edit actually collides with it.
  const commits = new Map<string, Promise<boolean | undefined> | undefined>();
  let sessionEndpoints = new Map<string, string>();
  let projectNoticeShown = false;
  let commitCheck: Promise<{ block?: ToolCallEventResult; ready?: boolean }> | undefined;
  let commitFeedback: string | undefined;
  let nestedEditDeferred = false;
  const nestedEditNotice = "A nested edit/write was not run because a Git commit was in flight. Retry the edit separately.";
  const message = (content: string) => ({ type: "custom_message" as const, customType, content, display: false });

  function activeEndpoint(ctx: ExtensionContext) {
    if (!sessionEndpoints.size || ctx.signal?.aborted) return;
    const available = availableServers(pi);
    if (!available.length) return;
    const current = configuredEndpoints(pi, ctx);
    const name = available.find(server => current.has(server) && current.get(server) === sessionEndpoints.get(server));
    if (name) return { name, url: new URL(sessionEndpoints.get(name)!) };
  }

  async function verifyLinkedProject(client: McpClient, ctx: ExtensionContext, cwd: string, checkout: string, endpoint: { name: string; url: URL }) {
    const treeTool = `mcp__${endpoint.name}__${projectTree}`;
    const canProbe = () => configuredEndpoints(pi, ctx, projectTree).get(endpoint.name) === endpoint.url.href &&
      pi.getAllTools().some(tool => tool.name === treeTool && tool.exposure !== "hidden");
    if (!canProbe()) return false;
    const project = await riderProjectDir(client, cwd, ctx.signal);
    const current = activeEndpoint(ctx);
    if (current?.name !== endpoint.name || current.url.href !== endpoint.url.href || !canProbe()) return false;
    if (project === checkout || project?.startsWith(`${checkout}${sep}`)) return true;
    if (project !== undefined && ctx.hasUI && !projectNoticeShown) {
      projectNoticeShown = true;
      ctx.ui.notify("Rider Quality Hook skipped: open this worktree's solution in Rider, not just the main checkout.", "warning");
    }
    return false;
  }

  async function connectWorkspace(url: URL, ctx: ExtensionContext, cwd: string) {
    const checkout = await linkedCheckout(cwd);
    if (checkout === null) return;
    const endpoint = activeEndpoint(ctx);
    if (endpoint?.url.href !== url.href) return;
    const client = await connectRider(url, ctx.signal);
    if (!client) return;
    try {
      const current = activeEndpoint(ctx);
      if (current?.name === endpoint.name && current.url.href === url.href &&
          (!checkout || await verifyLinkedProject(client, ctx, cwd, checkout, endpoint))) return client;
    } catch {
      // Don't run a mutating hook if the selected project could not be verified.
    }
    await client.close().catch(() => {});
  }

  async function checkPending(url: URL, ctx: ExtensionContext) {
    // Null means nothing eligible to check, unlike undefined for an unavailable check.
    if (!modified.size) return null;
    const paths = [...modified];
    const consume = () => { for (const path of paths) modified.delete(path); };
    const cwd = await realpath(ctx.cwd).catch(() => ctx.cwd);
    const files = await workspaceFiles(cwd, paths);
    if (!files.length) { consume(); return null; }
    const client = await connectWorkspace(url, ctx, cwd);
    if (client) return check(client, cwd, files, minSeverity, consume, ctx.signal);
  }

  async function hookAvailable(url: URL, ctx: ExtensionContext) {
    const cwd = await realpath(ctx.cwd).catch(() => ctx.cwd);
    const client = await connectWorkspace(url, ctx, cwd);
    if (!client) return false;
    await client.close().catch(() => {});
    return activeEndpoint(ctx)?.url.href === url.href;
  }

  async function beforeCommit(url: URL, ctx: ExtensionContext): Promise<{ block?: ToolCallEventResult; ready?: boolean }> {
    if (unfinishedEdits.size) {
      // Do not run the formatter while edits in this batch haven't finished.
      if (await hookAvailable(url, ctx)) {
        return { block: { block: true, reason: "Commit deferred until pending edit/write calls finish. Retry the commit separately." } };
      }
      return { ready: false };
    }
    const checked = await checkPending(url, ctx);
    if (checked === null) return {};
    const result = checked?.feedback;
    if (!result) return { ready: !!checked };
    commitFeedback = result.content + (result.changed ? "\nReview and restage the affected files before retrying the commit." : "");
    return { block: { block: true, reason: "Command not run: review the Rider Quality Hook feedback before retrying the commit." } };
  }

  function clearTurn() {
    unfinishedEdits.clear();
    commits.clear();
    commitCheck = undefined;
    commitFeedback = undefined;
    nestedEditDeferred = false;
  }

  pi.on("session_start", (_event, ctx) => {
    sessionEndpoints = configuredEndpoints(pi, ctx);
    projectNoticeShown = false;
  });

  pi.on("message_end", event => {
    if (!sessionEndpoints.size || event.message.role !== "assistant") return;
    for (const item of event.message.content) {
      if (item.type === "toolCall" && isEdit(item.name)) unfinishedEdits.add(item.id);
    }
  });

  pi.on("tool_execution_start", event => {
    if (sessionEndpoints.size && event.parentToolCallId && isEdit(event.toolName)) unfinishedEdits.add(event.toolCallId);
  });

  pi.on("tool_execution_end", event => {
    if (isEdit(event.toolName)) unfinishedEdits.delete(event.toolCallId);
    commits.delete(event.toolCallId);
  });

  pi.on("tool_result", (event, ctx) => {
    if (!sessionEndpoints.size || event.isError || !isEdit(event.toolName) || typeof event.input.path !== "string") return;
    try { modified.add(resolveEditPath(event.input.path, ctx.cwd)); } catch { /* invalid path */ }
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.parentToolCallId && isEdit(event.toolName) && commits.size) {
      const url = activeEndpoint(ctx)?.url;
      if (!url) return;
      // Later nested edits can't race a preflighted commit. Decide at preflight; waiting for
      // shell completion would deadlock when the shell can't start until the parent tool ends.
      let probe: Promise<boolean> | undefined;
      const earlier = [...commits].filter(([id]) => !event.toolCallId.startsWith(`${id}/`));
      const live = await Promise.all(earlier.map(async ([, checked]) => (await checked) ?? (probe ??= hookAvailable(url, ctx))));
      if (earlier.some(([id], i) => live[i] && commits.has(id)) && activeEndpoint(ctx)?.url.href === url.href) {
        nestedEditDeferred = true;
        return { block: true, reason: nestedEditNotice };
      }
      return;
    }
    if (!sessionEndpoints.size || (event.toolName !== "bash" && event.toolName !== "powershell")) return;
    if (typeof event.input.command !== "string" || !hasGitCommit(event.input.command, event.toolName === "powershell")) return;
    const url = activeEndpoint(ctx)?.url;
    if (!url) return;
    if (!commitCheck && (unfinishedEdits.size || modified.size)) {
      // Share a deferral across sibling commits (including nested calls), but don't reuse a
      // clean result after a later, sequential edit and commit in the same assistant turn.
      commitCheck = beforeCommit(url, ctx).then(result => {
        if (!result.block) commitCheck = undefined;
        return result;
      });
    }
    const pending = commitCheck;
    commits.set(event.toolCallId, pending?.then(result => {
      const ready = result.block ? false : result.ready;
      if (ready === false) commits.delete(event.toolCallId);
      return ready;
    }));
    if (pending) return (await pending).block;
  });

  pi.on("turn_end", event => {
    const content = [commitFeedback, nestedEditDeferred ? nestedEditNotice : undefined].filter(Boolean).join("\n");
    clearTurn();
    // Persist once even if a calling tool doesn't relay the nested shell error to the model.
    if (content) return { entries: [...event.entries, message(content)] };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (!modified.size || event.outcome !== "completed") return;
    const url = activeEndpoint(ctx)?.url;
    if (!url) return;
    const result = (await checkPending(url, ctx))?.feedback;
    if (!result) return;
    return {
      entries: [...event.entries, message(result.content)],
      ...(result.actionable ? { continue: true } : {}),
    };
  });

  pi.on("agent_settled", () => { modified.clear(); clearTurn(); });
  pi.on("session_shutdown", () => { modified.clear(); clearTurn(); sessionEndpoints.clear(); });
}
