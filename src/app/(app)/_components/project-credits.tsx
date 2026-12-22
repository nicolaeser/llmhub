"use client";

import type { ReactNode } from "react";
import { buttonVariants } from "@heroui/react";
import { ExternalLink } from "lucide-react";
import { useTranslations } from "next-intl";
import { PROJECT_AUTHOR, PROJECT_LICENSE, PROJECT_LINKS, PROJECT_REPOSITORY, releaseUrl } from "@/lib/updates/project";
import { Fact } from "./updater-panel";

function ProjectLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className="font-medium text-accent">
      {children}
    </a>
  );
}

function ProjectButton({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={buttonVariants({ size: "sm", variant: "secondary" })}>
      {children}
      <ExternalLink size={14} aria-hidden />
    </a>
  );
}

export function VersionLink({ version }: { version: string }) {
  const href = releaseUrl(version);
  const name = <code className="font-mono text-xs break-all">{version}</code>;
  return href ? <ProjectLink href={href}>{name}</ProjectLink> : name;
}

export function ProjectCredits() {
  const t = useTranslations("Common.project");
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        {t.rich("credit", {
          name: PROJECT_AUTHOR,
          license: PROJECT_LICENSE,
          author: (chunks) => <ProjectLink href={PROJECT_LINKS.author}>{chunks}</ProjectLink>,
          terms: (chunks) => <ProjectLink href={PROJECT_LINKS.license}>{chunks}</ProjectLink>,
        })}
      </p>
      <div className="flex flex-wrap gap-2">
        <ProjectButton href={PROJECT_LINKS.repository}>{t("github")}</ProjectButton>
        <ProjectButton href={PROJECT_LINKS.issues}>{t("issue")}</ProjectButton>
      </div>
    </div>
  );
}

export function ProjectFacts({ version }: { version: string }) {
  const t = useTranslations("Common.project");
  return (
    <div className="space-y-4">
      <ul className="divide-y divide-border">
        <Fact label={t("version")}>
          <VersionLink version={version} />
        </Fact>
        <Fact label={t("author")}>
          <ProjectLink href={PROJECT_LINKS.author}>{PROJECT_AUTHOR}</ProjectLink>
        </Fact>
        <Fact label={t("source")}>
          <ProjectLink href={PROJECT_LINKS.repository}>{PROJECT_REPOSITORY}</ProjectLink>
        </Fact>
        <Fact label={t("license")}>
          <ProjectLink href={PROJECT_LINKS.license}>{PROJECT_LICENSE}</ProjectLink>
        </Fact>
      </ul>
      <div className="flex flex-wrap gap-2">
        <ProjectButton href={PROJECT_LINKS.releases}>{t("releases")}</ProjectButton>
        <ProjectButton href={PROJECT_LINKS.issues}>{t("issue")}</ProjectButton>
      </div>
    </div>
  );
}
