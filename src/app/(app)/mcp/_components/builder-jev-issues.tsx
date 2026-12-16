"use client";

import { Chip, Disclosure } from "@heroui/react";
import { useTranslations } from "next-intl";
import type { McpJevIssue } from "@/types/mcp-build";
import { severityColor } from "./builder-build-view";

export default function BuilderJevIssues({ issues }: { issues: McpJevIssue[] }) {
  const t = useTranslations("Mcp");

  return (
    <Disclosure>
      <Disclosure.Heading>
        <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 text-left text-sm font-medium text-foreground">
          {t("jev.issues", { count: issues.length })}
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body>
          <ul className="flex flex-col gap-3">
            {issues.map((issue, index) => (
              <li key={`${issue.category}:${issue.field}:${index}`} className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Chip size="sm" variant="soft" color={severityColor(issue.severity)}>
                    {t("jev.severity", { severity: issue.severity })}
                  </Chip>
                  <Chip size="sm" variant="soft">
                    {t("jev.category", { category: issue.category })}
                  </Chip>
                  {issue.field ? <span className="font-mono text-xs break-all text-muted">{issue.field}</span> : null}
                </div>
                {issue.problem ? <p className="text-sm break-words text-foreground">{issue.problem}</p> : null}
                {issue.fix ? <p className="text-sm break-words text-muted">{t("jev.fix", { fix: issue.fix })}</p> : null}
                {issue.evidence ? (
                  <blockquote className="border-l-2 border-border pl-3 text-xs break-words text-muted">{issue.evidence}</blockquote>
                ) : null}
              </li>
            ))}
          </ul>
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}
