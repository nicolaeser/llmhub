import { createHash } from "node:crypto";
import { MAX_HOSTED_TOOLS } from "@/schemas/mcp";
import type { McpBoundTool, McpEffectiveServer } from "@/types/mcp";

const LEGACY_TOOL_PREFIX = "mcp__";
export const HUB_TOOL_PREFIX = "hub__";
export const MAX_TOOL_NAME_LENGTH = 64;
const MAX_MCP_TOOLS = 128;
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

export function bindTools(servers: McpEffectiveServer[], reserved: Iterable<string> = []): McpBoundTool[] {
  const taken = new Set(reserved);
  const out: McpBoundTool[] = [];
  for (const server of servers) {
    for (const tool of server.tools) {
      if (out.length >= MAX_MCP_TOOLS) return out;
      let name = mcpToolName(server.serverName, tool.name);
      if (taken.has(name)) name = `${name.slice(0, MAX_TOOL_NAME_LENGTH - 9)}_${shortHash(server.serverId, tool.name)}`;
      if (taken.has(name)) continue;
      taken.add(name);
      out.push({ name, serverId: server.serverId, serverName: server.serverName, tool });
    }
  }
  return out;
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
