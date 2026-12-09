import { createHash } from "node:crypto";
import { MAX_HOSTED_TOOLS } from "@/schemas/mcp";
import type { McpBoundTool, McpEffectiveServer } from "@/types/mcp";

const LEGACY_TOOL_PREFIX = "mcp__";
export const HUB_TOOL_PREFIX = "hub__";
export const MAX_TOOL_NAME_LENGTH = 64;
export const MAX_MCP_TOOLS = 128;
const MAX_SERVER_ENDPOINT_TOOLS = MAX_HOSTED_TOOLS;

const SERVER_PART = 24;

function slug(text: string, max: number): string {
  const cleaned = text
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "");
  return (cleaned || "x").slice(0, max);
}

function shortHash(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 8);
}

export function isMcpToolName(name: unknown): boolean {
  return typeof name === "string" && (name.startsWith(HUB_TOOL_PREFIX) || name.startsWith(LEGACY_TOOL_PREFIX));
}

export function mcpToolName(server: string, tool: string): string {
  const toolPart = slug(tool, MAX_TOOL_NAME_LENGTH);
  const base = `${HUB_TOOL_PREFIX}${slug(server, SERVER_PART)}__${toolPart}`;
  if (base.length <= MAX_TOOL_NAME_LENGTH && toolPart === tool) return base;
  return `${base.slice(0, MAX_TOOL_NAME_LENGTH - 9)}_${shortHash(server, tool)}`;
}

export type McpToolDrop = { serverId: string; serverName: string; offered: number; kept: number; dropped: string[] };

export type McpToolBinding = { tools: McpBoundTool[]; dropped: McpToolDrop[] };

type Candidate = { bound: McpBoundTool; pinned: boolean };

function candidatesOf(servers: readonly McpEffectiveServer[], reserved: Iterable<string>): Candidate[][] {
  const taken = new Set(reserved);
  return servers.map((server) => {
    const pinned = new Set(server.pinned ?? []);
    const out: Candidate[] = [];
    for (const tool of server.tools) {
      let name = mcpToolName(server.serverName, tool.name);
      if (taken.has(name)) name = `${name.slice(0, MAX_TOOL_NAME_LENGTH - 9)}_${shortHash(server.serverId, tool.name)}`;
      if (taken.has(name)) continue;
      taken.add(name);
      out.push({ bound: { name, serverId: server.serverId, serverName: server.serverName, tool }, pinned: pinned.has(tool.name) });
    }
    return out;
  });
}

function roundRobin(queues: Candidate[][], slots: number, chosen: Set<Candidate>): number {
  const cursors = queues.map(() => 0);
  let left = slots;
  while (left > 0) {
    let took = false;
    for (const [index, queue] of queues.entries()) {
      if (left <= 0) break;
      const at = cursors[index] ?? 0;
      const next = queue[at];
      if (!next) continue;
      cursors[index] = at + 1;
      chosen.add(next);
      left -= 1;
      took = true;
    }
    if (!took) break;
  }
  return left;
}

function levelFill(queues: Candidate[][], counts: number[], slots: number, chosen: Set<Candidate>): void {
  const cursors = queues.map(() => 0);
  for (let left = slots; left > 0; left -= 1) {
    let pick = -1;
    for (const [index, queue] of queues.entries()) {
      if ((cursors[index] ?? 0) >= queue.length) continue;
      if (pick < 0 || (counts[index] ?? 0) < (counts[pick] ?? 0)) pick = index;
    }
    if (pick < 0) return;
    const at = cursors[pick] ?? 0;
    chosen.add(queues[pick]![at]!);
    cursors[pick] = at + 1;
    counts[pick] = (counts[pick] ?? 0) + 1;
  }
}

export function allocateTools(
  servers: readonly McpEffectiveServer[],
  reserved: Iterable<string> = [],
  limit = MAX_MCP_TOOLS,
): McpToolBinding {
  const candidates = candidatesOf(servers, reserved);
  const chosen = new Set<Candidate>();
  const pinned = candidates.map((list) => list.filter((entry) => entry.pinned));
  const left = roundRobin(pinned, limit, chosen);
  levelFill(
    candidates.map((list) => list.filter((entry) => !entry.pinned)),
    pinned.map((list) => list.filter((entry) => chosen.has(entry)).length),
    left,
    chosen,
  );
  const tools: McpBoundTool[] = [];
  const dropped: McpToolDrop[] = [];
  for (const [index, list] of candidates.entries()) {
    const kept = list.filter((entry) => chosen.has(entry));
    tools.push(...kept.map((entry) => entry.bound));
    const server = servers[index]!;
    const offered = server.tools.length;
    if (kept.length < offered) {
      const keptNames = new Set(kept.map((entry) => entry.bound.tool.name));
      dropped.push({
        serverId: server.serverId,
        serverName: server.serverName,
        offered,
        kept: kept.length,
        dropped: server.tools.filter((tool) => !keptNames.has(tool.name)).map((tool) => tool.name),
      });
    }
  }
  return { tools, dropped };
}

export function bindTools(servers: McpEffectiveServer[], reserved: Iterable<string> = []): McpBoundTool[] {
  return allocateTools(servers, reserved).tools;
}

const PLAIN_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function plainToolName(name: string, salt: string): string {
  if (PLAIN_TOOL_NAME.test(name)) return name;
  return `${slug(name, MAX_TOOL_NAME_LENGTH - 9)}_${shortHash(salt, name)}`;
}

export function bindServerTools(server: McpEffectiveServer): McpBoundTool[] {
  const taken = new Set<string>();
  const out: McpBoundTool[] = [];
  for (const tool of server.tools) {
    if (out.length >= MAX_SERVER_ENDPOINT_TOOLS) return out;
    let name = plainToolName(tool.name, server.serverId);
    if (taken.has(name)) name = `${slug(name, MAX_TOOL_NAME_LENGTH - 9)}_${shortHash(server.serverId, tool.name)}`;
    if (taken.has(name)) continue;
    taken.add(name);
    out.push({ name, serverId: server.serverId, serverName: server.serverName, tool });
  }
  return out;
}
