export type AuditSource = {
  channel: "mcp";
  keyId: string;
  keyKind: "mcp" | "oauth";
  tool: string;
};
