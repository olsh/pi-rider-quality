import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { McpClient, StreamableHttpTransport, validateMcpServerConfig, type CallToolResult } from "@earendil-works/pi-mcp";

const hook = "post_edit_quality_check";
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

function hookEndpoint(name: string, raw: unknown): string | undefined {
  const validated = validateMcpServerConfig(name, raw);
  if (validated.kind !== "http") return;
  const { config } = validated;
  const tools = object(config.toolExposure);
  if (config.exposure !== undefined && (typeof config.exposure !== "string" || !exposures.has(config.exposure))) return;
  if (config.toolExposure !== undefined && (!tools || Object.values(tools).some(value => typeof value !== "string" || !exposures.has(value)))) return;
  // Match Pi's precedence: an exact override, then the first matching wildcard, then server exposure.
  const hookExposure = tools?.[hook] ?? Object.entries(tools ?? {}).find(([pattern]) =>
    pattern.includes("*") && new RegExp(`^${pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(hook),
  )?.[1] ?? config.exposure;
  if (hookExposure === "hidden" || config.enabled === false || (config.headers && Object.keys(config.headers).length > 0) || config.auth || config.oauth || config.bearerTokenEnvVar) return;
  const url = new URL(config.url);
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !url.username && !url.password) return url.href;
}

// Pi exposes discovered tool names, but not the associated clients. Snapshot endpoints at the
// same session boundary where Pi loads MCP configuration. A freshly read URL is not necessarily
// the URL that offered the already-registered hook.
function configuredEndpoints(pi: ExtensionAPI, ctx: ExtensionContext): Map<string, string> {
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
    const url = hookEndpoint(name, fileConfig ?? registeredConfig);
    if (fileConfig && registeredConfig && url !== hookEndpoint(name, registeredConfig)) continue;
    if (url) endpoints.set(name, url);
  }
  return endpoints;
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
  const possiblyChanged = new Set<string>();
  const diagnostics = new Map<string, Set<string>>();
  const unlocated = new Set<string>();
  const pathLabels = new Map<string, string>();
  const notes = new Set<string>();
  let blocked = false;
  let warningSummary: string | undefined;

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
      warningSummary ??= /^[ \t]*(?:Rider post-edit check:|Also) [1-9]\d* fixable warning\(s\)(?: found\.|:)/m.exec(body)?.[0].trim();
      if (separator || body.includes(formatterNotice)) {
        let identified = false;
        let ambiguous = false;
        for (const match of (separator ? text.slice(separator.index) : "").matchAll(/^--- a\/.+\r?\n\+\+\+ b\/(.+)\r?$/gm)) {
          const file = matchFile(match[1].trimEnd(), paths);
          if (!file) { ambiguous = true; continue; }
          identified = true;
          changed.add(displayPath(cwd, file));
        }
        if (!identified || ambiguous) for (const path of paths) possiblyChanged.add(displayPath(cwd, path));
      }

      // Strip only known summaries and boilerplate; keep diagnostic text and unfamiliar notes.
      // Between diagnostic bullets, continuation lines belong to the diagnostic above them.
      let current: { path?: string; text: string } | undefined;
      function flushDiagnostic() {
        if (!current) return;
        const detail = current.text.trimEnd();
        if (current.path === undefined) unlocated.add(detail);
        else {
          const group = diagnostics.get(current.path) ?? new Set<string>();
          group.add(detail);
          diagnostics.set(current.path, group);
        }
        current = undefined;
      }
      for (const line of body.split(/\r?\n/)) {
        const diagnostic = /^- (.+?):(\d+)(?::(\d+))? (\[[^\]]+\](?: .*)?)$/.exec(line);
        if (diagnostic) {
          flushDiagnostic();
          const [, path, row, column, message] = diagnostic;
          let label = pathLabels.get(path);
          if (label === undefined) {
            label = displayPath(cwd, matchFile(path, paths) ?? path);
            pathLabels.set(path, label);
          }
          current = { path: label, text: `${column ? `${row}:${column}` : row} ${message}` };
          continue;
        }
        const withoutLocation = /^- (\[[^\]]+\](?: .*)?)$/.exec(line);
        if (withoutLocation) {
          flushDiagnostic();
          current = { text: withoutLocation[1] };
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

  const actionable = blocked || diagnostics.size > 0 || unlocated.size > 0 || warningSummary !== undefined;
  for (const path of changed) possiblyChanged.delete(path);
  if (!actionable && !changed.size && !possiblyChanged.size) return;
  const lines = ["Rider Quality Hook"];
  if (changed.size) lines.push(`Rider changed: ${[...changed].sort().join(", ")}.`);
  if (possiblyChanged.size) lines.push(`Rider may have changed: ${[...possiblyChanged].sort().join(", ")}.`);
  if (changed.size || possiblyChanged.size) lines[lines.length - 1] += " Re-read these files before editing them again.";
  if (actionable) lines.push("Fix the reported issues before finishing.");
  for (const file of [...diagnostics.keys()].sort()) {
    lines.push(`${file}:`);
    for (const diagnostic of [...diagnostics.get(file)!].sort()) lines.push(`- ${diagnostic}`);
  }
  if (unlocated.size) {
    lines.push("No location:");
    for (const diagnostic of [...unlocated].sort()) lines.push(`- ${diagnostic}`);
  }
  if (warningSummary && !diagnostics.size && !unlocated.size && !notes.size) lines.push(warningSummary);
  for (const note of notes) lines.push(note);
  return { content: lines.join("\n"), actionable };
}

async function fingerprint(file: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    return hash.digest("hex");
  } catch { return undefined; }
}

async function check(url: URL, cwd: string, paths: string[], minSeverity: "warning" | "error", signal?: AbortSignal) {
  const client = new McpClient({ name: "pi-rider-quality", version: "0.1.0", connectTimeoutMs: 3_000 });
  const before = new Map<string, string>();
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
    // Capture only hashes, and only after Rider has answered the handshake. If the call loses its
    // response after formatting, a changed fingerprint still tells Pi to discard its stale view.
    for (const path of paths) {
      if (signal?.aborted) return;
      const hash = await fingerprint(path, signal);
      if (hash !== undefined) before.set(path, hash);
    }
    if (signal?.aborted) return;
    const result = await client.callTool(hook, { input, rootFolder: cwd, min_severity: minSeverity, timeout: 30_000 }, { signal, timeoutMs: 32_000 });
    if (!result.isError) return feedback(result, cwd, paths);
  } catch {
    // An unavailable IDE or transport must not interrupt Pi or inject error chatter.
  } finally {
    await client.close().catch(() => {});
  }
  const changed: string[] = [];
  for (const [path, hash] of before) if (await fingerprint(path) !== hash) changed.push(displayPath(cwd, path));
  if (changed.length) return {
    content: `Rider Quality Hook\nFiles changed while Rider was checking: ${changed.sort().join(", ")}. Re-read these files before editing them again.`,
    actionable: false,
  };
}

export default function (pi: ExtensionAPI): void {
  const mode = process.env.PI_RIDER_QUALITY;
  if (mode === "off") return;
  const minSeverity = mode === "error" ? "error" : "warning";
  const modified = new Set<string>();
  let sessionEndpoints = new Map<string, string>();

  pi.on("session_start", (_event, ctx) => { sessionEndpoints = configuredEndpoints(pi, ctx); });

  pi.on("tool_result", (event, ctx) => {
    if (!sessionEndpoints.size || event.isError || (event.toolName !== "edit" && event.toolName !== "write") || typeof event.input.path !== "string") return;
    try { modified.add(resolveEditPath(event.input.path, ctx.cwd)); } catch { /* invalid path */ }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (!modified.size) return;
    const paths = [...modified];
    modified.clear();
    if (event.outcome !== "completed" || ctx.signal?.aborted) return;
    const available = availableServers(pi);
    if (!available.length) return;
    const cwd = await realpath(ctx.cwd).catch(() => ctx.cwd);
    const files = await workspaceFiles(cwd, paths);
    if (!files.length || ctx.signal?.aborted) return;
    const current = configuredEndpoints(pi, ctx);
    const name = availableServers(pi).find(server => current.has(server) && current.get(server) === sessionEndpoints.get(server));
    if (!name) return;
    const result = await check(new URL(sessionEndpoints.get(name)!), cwd, files, minSeverity, ctx.signal);
    if (!result) return;
    return {
      entries: [...event.entries, { type: "custom_message", customType, content: result.content, display: false }],
      ...(result.actionable ? { continue: true } : {}),
    };
  });

  pi.on("agent_settled", () => { modified.clear(); });
  pi.on("session_shutdown", () => { modified.clear(); sessionEndpoints.clear(); });
}
