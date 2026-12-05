import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { McpClient, StreamableHttpTransport, type CallToolResult } from "@earendil-works/pi-mcp";

const hook = "post_edit_quality_check";
const servers = ["rider_mcp", "rider"];
const customType = "rider-quality";
const formatterNotice = "The solution code style changed the edited file(s); re-read them before making further edits.";

type ObjectValue = Record<string, unknown>;

function object(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : undefined;
}

function parse(text: string): ObjectValue | undefined {
  try { return object(JSON.parse(text)); } catch { return undefined; }
}

async function readServers(dir: string): Promise<ObjectValue | undefined> {
  const text = await readFile(join(dir, "mcp.json"), "utf8").catch(() => "");
  return object(parse(text.replace(/^\uFEFF/, ""))?.mcpServers);
}

// Pi exposes the discovered tools, but event contexts cannot call them or access their clients.
// Use the same configured local HTTP endpoint; never spawn a process or redirect a hook call.
async function endpoint(pi: ExtensionAPI, ctx: ExtensionContext, available: readonly string[]): Promise<URL | undefined> {
  const global = await readServers(getAgentDir());
  const project = ctx.isProjectTrusted() ? await readServers(join(ctx.cwd, CONFIG_DIR_NAME)) : undefined;
  for (const name of available) {
    const base = object(global?.[name]);
    const local = object(project?.[name]);
    const override = local && !("url" in local || "command" in local || "type" in local);
    const config = override ? { ...base, ...local } : local ?? base ?? object(pi.getMcpServers().find(s => s.name === name)?.config);
    if (!config || config.enabled === false || typeof config.url !== "string" || config.headers || config.auth || config.oauth || config.bearerTokenEnvVar) continue;
    try {
      const url = new URL(config.url);
      if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !url.username && !url.password) return url;
    } catch { /* invalid configuration */ }
  }
}

function availableServers(pi: ExtensionAPI): string[] {
  const tools = pi.getAllTools();
  return servers.filter(name => tools.some(tool => tool.name === `mcp__${name}__${hook}` && tool.exposure !== "hidden"));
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
  const files = new Map<string, string>();
  for (const path of paths) {
    const file = await realpath(path).catch(() => undefined);
    if (!file || /[\r\n]/.test(file)) continue;
    const rel = relative(cwd, file);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    if ((await stat(file).catch(() => undefined))?.isFile()) files.set(pathKey(file), file);
  }
  return [...files.values()].sort();
}

function matchFile(path: string, paths: readonly string[]): string | undefined {
  const key = pathKey(path);
  if (isAbsolute(path)) return paths.find(file => pathKey(file) === key);
  const matches = paths.filter(file => pathKey(file).endsWith(`/${key}`));
  return matches.length === 1 ? matches[0] : undefined;
}

function displayPath(cwd: string, path: string): string {
  return slash(isAbsolute(path) ? relative(cwd, path) : path);
}

function feedback(result: CallToolResult, cwd: string, paths: readonly string[]) {
  if (result.isError) return;
  const changed = new Set<string>();
  const diagnostics = new Map<string, Set<string>>();
  const notes = new Set<string>();
  let blocked = false;

  for (const block of result.content) {
    if (block.type !== "text") continue;
    const payload = parse(block.text);
    if (!payload) continue;
    const additionalContext = object(payload.hookSpecificOutput)?.additionalContext;
    for (const text of new Set([payload.reason, additionalContext])) {
      if (typeof text !== "string" || !text.trim() || text.startsWith("IDE quality-check unavailable:")) continue;
      blocked ||= payload.decision === "block";
      const separator = /^Formatter diff:[ \t]*\r?$/m.exec(text);
      const body = separator ? text.slice(0, separator.index) : text;
      if (separator || body.includes(formatterNotice)) {
        let identified = false;
        let ambiguous = false;
        for (const match of (separator ? text.slice(separator.index) : "").matchAll(/^--- a\/.+\r?\n\+\+\+ b\/(.+)\r?$/gm)) {
          const file = matchFile(match[1].trimEnd(), paths);
          if (!file) { ambiguous = true; continue; }
          identified = true;
          changed.add(displayPath(cwd, file));
        }
        if (!identified || ambiguous) for (const path of paths) changed.add(displayPath(cwd, path));
      }

      // Strip only known summaries and boilerplate; keep diagnostic text and unfamiliar notes.
      // Between diagnostic bullets, continuation lines belong to the diagnostic above them.
      let current: { path: string; text: string } | undefined;
      function flushDiagnostic() {
        if (!current) return;
        const group = diagnostics.get(current.path) ?? new Set<string>();
        group.add(current.text.trimEnd());
        diagnostics.set(current.path, group);
        current = undefined;
      }
      for (const line of body.split(/\r?\n/)) {
        const diagnostic = /^- (.+?):(\d+):(\d+) (\[[^\]]+\](?: .*)?)$/.exec(line);
        if (diagnostic) {
          flushDiagnostic();
          const [, path, row, column, message] = diagnostic;
          current = { path: displayPath(cwd, matchFile(path, paths) ?? path), text: `${row}:${column} ${message}` };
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
        const detail = line.trim()
          .replace(formatterNotice, "")
          .replace(/^Rider post-edit check(?: passed: no problems found .*?severity or above\.|: \d+ fixable warning\(s\) found\.)\s*/, "")
          .replace(/(?:The edited file\(s\) already match the solution code style\.|Reformatting was skipped\.|Rider code analysis found \d+ error\(s\) that must be fixed:)/g, "").trim();
        if (detail) notes.add(detail);
      }
      flushDiagnostic();
    }
  }

  const actionable = blocked || diagnostics.size > 0;
  if (!actionable && changed.size === 0) return;
  const lines = ["Rider Quality Hook"];
  if (changed.size) lines.push(`Rider changed: ${[...changed].sort().join(", ")}. Re-read these files before editing them again.`);
  if (actionable) lines.push("Fix the reported issues before finishing.");
  for (const file of [...diagnostics.keys()].sort()) {
    lines.push(`${file}:`, ...[...diagnostics.get(file)!].sort().map(diagnostic => `- ${diagnostic}`));
  }
  lines.push(...notes);
  return { content: lines.join("\n"), actionable };
}

async function check(url: URL, cwd: string, paths: string[], minSeverity: "warning" | "error", signal?: AbortSignal) {
  const client = new McpClient({ name: "pi-rider-quality", version: "0.1.0", connectTimeoutMs: 3_000 });
  try {
    await client.connect(new StreamableHttpTransport({
      url,
      openGetStream: false,
      maxMessageBytes: Infinity,
      fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
    }));
    if (client.serverInfo?.name !== "JetBrains Rider MCP Server" || signal?.aborted) return;
    // Rider parses this only for paths. An Update File needs a hunk; a context-only hunk neither
    // supplies source nor limits inspections to added lines. Absolute paths also work in subdirs.
    const input = ["*** Begin Patch", ...paths.flatMap(path => [`*** Update File: ${slash(path)}`, "@@", " context"]), "*** End Patch"].join("\n");
    const result = await client.callTool(hook, { input, rootFolder: cwd, min_severity: minSeverity, timeout: 30_000 }, { signal, timeoutMs: 32_000 });
    return feedback(result, cwd, paths);
  } catch {
    // An unavailable IDE or transport must not interrupt Pi or inject error chatter.
    return;
  } finally {
    await client.close().catch(() => {});
  }
}

export default function (pi: ExtensionAPI): void {
  const mode = process.env.PI_RIDER_QUALITY;
  if (mode === "off") return;
  const minSeverity = mode === "error" ? "error" : "warning";
  const modified = new Set<string>();

  pi.on("tool_result", (event, ctx) => {
    if (event.isError || (event.toolName !== "edit" && event.toolName !== "write") || typeof event.input.path !== "string") return;
    if (!availableServers(pi).length) return;
    try { modified.add(resolveEditPath(event.input.path, ctx.cwd)); } catch { /* invalid path */ }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (!modified.size) return;
    const paths = [...modified];
    modified.clear();
    if (event.outcome !== "completed" || ctx.signal?.aborted) return;
    const available = availableServers(pi);
    if (!available.length) return;
    const url = await endpoint(pi, ctx, available);
    if (!url) return;
    const cwd = await realpath(ctx.cwd).catch(() => ctx.cwd);
    const files = await workspaceFiles(cwd, paths);
    if (!files.length || ctx.signal?.aborted) return;
    const result = await check(url, cwd, files, minSeverity, ctx.signal);
    if (!result) return;
    return {
      entries: [...event.entries, { type: "custom_message", customType, content: result.content, display: false }],
      ...(result.actionable ? { continue: true } : {}),
    };
  });

  pi.on("agent_settled", () => { modified.clear(); });
  pi.on("session_shutdown", () => { modified.clear(); });
}
