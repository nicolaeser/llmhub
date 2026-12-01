"use client";

import { Alert, Card, Disclosure } from "@heroui/react";
import { useTranslations } from "next-intl";
import CopyButton from "@/components/console/copy-button";
import type { VectorHealth, VectorHealthState } from "@/types/knowledge";
import { useVectorHealth } from "../../_components/vector-status";

type ProblemState = Exclude<VectorHealthState, "ready" | "backfilling">;

type SetupStep = { key: string; command: string };

const COMPOSE_SERVICE = [
  "  vector:",
  "    image: pgvector/pgvector:pg18",
  "    restart: unless-stopped",
  '    command: ["postgres", "-c", "shared_buffers=64MB", "-c", "effective_cache_size=192MB", "-c", "work_mem=8MB", "-c", "maintenance_work_mem=128MB", "-c", "max_connections=40"]',
  "    environment:",
  "      POSTGRES_USER: ${POSTGRES_USER}",
  "      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}",
  "      POSTGRES_DB: ${POSTGRES_DB}",
  "    volumes:",
  "      - ./vector-data:/var/lib/postgresql",
  "    healthcheck:",
  '      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]',
  "      interval: 5s",
  "      timeout: 5s",
  "      retries: 10",
  "    mem_limit: ${VECTOR_MEMORY_LIMIT:-384m}",
].join("\n");

const APP_ENVIRONMENT = "      VECTOR_DATABASE_URL: postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@vector:5432/${POSTGRES_DB}";

const SETUP_STEPS: Record<ProblemState, SetupStep[]> = {
  unconfigured: [
    {
      key: "fetch",
      command:
        "curl -fsSLO https://raw.githubusercontent.com/nicolaeser/llmhub/main/generate-env.sh && ./generate-env.sh --force",
    },
    { key: "service", command: COMPOSE_SERVICE },
    { key: "env", command: APP_ENVIRONMENT },
    { key: "start", command: "docker compose up -d" },
  ],
  unreachable: [
    { key: "status", command: "docker compose ps vector && docker compose logs --tail 50 vector" },
    { key: "restart", command: "docker compose up -d vector" },
  ],
  extension_missing: [
    { key: "image", command: "docker compose pull vector && docker compose up -d vector" },
    {
      key: "update",
      command: `docker compose exec vector sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER EXTENSION vector UPDATE"'`,
    },
  ],
};

function problemState(state: VectorHealthState): ProblemState | null {
  return state === "ready" || state === "backfilling" ? null : state;
}

function CommandBlock({ command, label }: { command: string; label: string }) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <Card variant="secondary" className="min-w-0 flex-1">
        <Card.Content className="overflow-x-auto">
          <pre className="font-mono text-xs whitespace-pre text-foreground">{command}</pre>
        </Card.Content>
      </Card>
      <CopyButton text={command} label={label} variant="secondary" />
    </div>
  );
}

function SetupSteps({ state }: { state: ProblemState }) {
  const t = useTranslations("KnowledgeVector");
  return (
    <Disclosure>
      <Disclosure.Heading>
        <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 text-sm font-medium text-foreground">
          {t("setup")}
          <Disclosure.Indicator />
        </Disclosure.Trigger>
      </Disclosure.Heading>
      <Disclosure.Content>
        <Disclosure.Body className="pt-3">
          <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm text-muted">
            {SETUP_STEPS[state].map((step) => (
              <li key={step.key} className="space-y-2">
                <p>{t(`steps.${step.key}`)}</p>
                <CommandBlock command={step.command} label={t("copy")} />
              </li>
            ))}
          </ol>
        </Disclosure.Body>
      </Disclosure.Content>
    </Disclosure>
  );
}

export default function VectorBanner({ health: seed, canManage }: { health: VectorHealth | null; canManage: boolean }) {
  const t = useTranslations("KnowledgeVector");
  const health = useVectorHealth(seed);
  if (!health || health.state === "ready") return null;

  if (health.state === "backfilling") {
    return (
      <Alert status="accent">
        <Alert.Indicator />
        <Alert.Content className="min-w-0">
          <Alert.Title>{t("title.backfilling")}</Alert.Title>
          <Alert.Description>{t("body.backfilling", { count: health.pendingChunks })}</Alert.Description>
        </Alert.Content>
      </Alert>
    );
  }

  const state = problemState(health.state);
  if (!state) return null;
  return (
    <Alert status={state === "unconfigured" ? "warning" : "danger"}>
      <Alert.Indicator />
      <Alert.Content className="min-w-0 space-y-3">
        <div className="space-y-1">
          <Alert.Title>{t(`title.${state}`)}</Alert.Title>
          <Alert.Description>
            {t(`body.${state}`)} {canManage ? null : t("member")}
          </Alert.Description>
          {canManage && health.detail ? (
            <p className="text-xs text-muted">{t("detail", { code: health.detail })}</p>
          ) : null}
        </div>
        {canManage ? <SetupSteps state={state} /> : null}
      </Alert.Content>
    </Alert>
  );
}
