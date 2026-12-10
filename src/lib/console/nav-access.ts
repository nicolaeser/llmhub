import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import type { Permission } from "@/types/auth";
import type { ConsoleSectionAccess, NavScope, ScopeKind } from "@/types/console";

const OVERVIEW_PERMISSIONS = {
  platform: [
    PERMISSIONS.TENANCY_READ,
    PERMISSIONS.KEYS_READ,
    PERMISSIONS.PROVIDERS_READ,
    PERMISSIONS.MODELS_READ,
    PERMISSIONS.SPEND_READ,
  ],
  company: [PERMISSIONS.TENANCY_READ, PERMISSIONS.KEYS_READ, PERMISSIONS.SPEND_READ],
} as const satisfies Record<ScopeKind, readonly Permission[]>;

export const CONSOLE_SECTIONS: readonly ConsoleSectionAccess[] = [
  { href: "/overview", scope: "platform", permission: OVERVIEW_PERMISSIONS.platform },
  { href: "/overview", scope: "company", permission: OVERVIEW_PERMISSIONS.company },
  { href: "/chat", scope: "both", permission: PERMISSIONS.CHAT_USE },
  { href: "/companies", scope: "platform", permission: PERMISSIONS.TENANCY_READ },
  { href: "/companies", scope: "company", permission: PERMISSIONS.TENANCY_READ },
  { href: "/keys", scope: "both", permission: PERMISSIONS.KEYS_READ },
  { href: "/users", scope: "platform", permission: [PERMISSIONS.USERS_READ, PERMISSIONS.ROLES_MANAGE] },
  { href: "/providers", scope: "platform", permission: PERMISSIONS.PROVIDERS_READ },
  { href: "/models", scope: "platform", permission: PERMISSIONS.MODELS_READ },
  { href: "/guardrails", scope: "both", permission: PERMISSIONS.SETTINGS_READ },
  { href: "/knowledge", scope: "both", permission: PERMISSIONS.KNOWLEDGE_READ },
  { href: "/mcp", scope: "both", permission: [PERMISSIONS.MCP_READ, PERMISSIONS.MCP_CONNECT] },
  { href: "/usage", scope: "both", permission: [PERMISSIONS.SPEND_READ, PERMISSIONS.PRICING_READ] },
  { href: "/logs", scope: "both", permission: PERMISSIONS.SPEND_READ },
  { href: "/settings", scope: "platform", permission: PERMISSIONS.SETTINGS_READ },
  { href: "/developer", scope: "both", permission: [PERMISSIONS.PLAYGROUND_USE, PERMISSIONS.KEYS_READ] },
];

export function sectionAccess(href: string, scope: NavScope): ConsoleSectionAccess {
  const entry = CONSOLE_SECTIONS.find((section) => section.href === href && section.scope === scope);
  if (!entry) throw new Error(`unknown console section ${href} (${scope})`);
  return entry;
}

function inScope(entry: Pick<ConsoleSectionAccess, "scope">, scope: ScopeKind): boolean {
  return entry.scope === "both" || entry.scope === scope;
}

function matchesPath(entry: Pick<ConsoleSectionAccess, "href">, pathname: string): boolean {
  return pathname === entry.href || pathname.startsWith(`${entry.href}/`);
}

export function sectionVisible(
  permissions: readonly Permission[],
  entry: Pick<ConsoleSectionAccess, "permission" | "scope">,
  scope: ScopeKind = "platform",
): boolean {
  if (!inScope(entry, scope)) return false;
  const needed: readonly Permission[] = Array.isArray(entry.permission) ? entry.permission : [entry.permission];
  return needed.some((permission) => hasPerm(permissions, permission));
}

export function canOpenSection(permissions: readonly Permission[], pathname: string, scope: ScopeKind): boolean {
  return CONSOLE_SECTIONS.some((entry) => matchesPath(entry, pathname) && sectionVisible(permissions, entry, scope));
}

export function openSections(permissions: readonly Permission[], scope: ScopeKind): string[] {
  const open = CONSOLE_SECTIONS.filter((entry) => sectionVisible(permissions, entry, scope)).map((entry) =>
    entry.href.slice(1),
  );
  return [...new Set(open)];
}
