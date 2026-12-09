"use client";

import { Card, Disclosure } from "@heroui/react";
import { CircleCheck, CircleMinus } from "lucide-react";
import { useTranslations } from "next-intl";
import type { McpCapabilities, McpCapabilityKey } from "@/types/mcp";

const KEYS = ["view", "useSelf", "setupCompany", "managePlatform", "issueForOthers"] as const satisfies readonly McpCapabilityKey[];

export function heldCapabilities(capabilities: McpCapabilities): Record<McpCapabilityKey, boolean> {
  return {
    view: capabilities.view,
    useSelf: capabilities.useSelf,
    setupCompany: capabilities.setupCompany.all || capabilities.setupCompany.orgIds.length > 0,
    managePlatform: capabilities.managePlatform,
    issueForOthers: capabilities.issueForOthers,
  };
}

export default function CapabilitiesCard({ capabilities }: { capabilities: McpCapabilities }) {
  const t = useTranslations("McpAccess.capabilities");
  const held = heldCapabilities(capabilities);
  const missing = KEYS.filter((key) => !held[key]);
  if (!missing.length) return null;

  return (
    <Card variant="secondary">
      <Disclosure>
        <Disclosure.Heading>
          <Disclosure.Trigger className="flex w-full items-center justify-between gap-3 text-left">
            <span className="min-w-0">
              <span className="block text-sm font-medium text-foreground">{t("title")}</span>
              <span className="block text-xs text-muted">{t("hint", { count: missing.length })}</span>
            </span>
            <Disclosure.Indicator />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="pt-3">
            <ul className="space-y-2">
              {KEYS.map((key) => {
                const ok = held[key];
                const reason = capabilities.reasons[key];
                const Icon = ok ? CircleCheck : CircleMinus;
                return (
                  <li key={key} className="flex items-start gap-2">
                    <Icon size={16} aria-hidden className={ok ? "mt-0.5 shrink-0 text-success" : "mt-0.5 shrink-0 text-muted"} />
                    <span className="sr-only">{ok ? t("allowed") : t("missing")}</span>
                    <span className="min-w-0 text-sm">
                      <span className={ok ? "text-foreground" : "text-muted"}>{t("item", { key })}</span>
                      {!ok && reason ? <span className="block text-xs text-muted">{t("reason", { reason })}</span> : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </Card>
  );
}
