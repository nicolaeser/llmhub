"use client";

import { useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { onWorkspaceChange } from "@/lib/auth/workspace-event";
import { isActionFail } from "@/lib/http/action-result";
import type { VectorHealth, VectorHealthState } from "@/types/knowledge";
import { loadVectorStatusAction } from "../_action";

const REFRESH_MS = 60_000;
const ALERT_STATES: readonly VectorHealthState[] = ["unconfigured", "unreachable", "extension_missing"];

type StatusStore = {
  value: VectorHealth | null;
  loadedAt: number;
  loading: boolean;
  listeners: Set<() => void>;
  stop: (() => void) | null;
};

const store: StatusStore = { value: null, loadedAt: 0, loading: false, listeners: new Set(), stop: null };

function emit() {
  for (const listener of store.listeners) listener();
}

function refresh(force: boolean) {
  if (store.loading || (!force && Date.now() - store.loadedAt < REFRESH_MS)) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  store.loading = true;
  loadVectorStatusAction()
    .then(
      (result) => {
        store.value = isActionFail(result) ? null : result;
      },
      () => undefined,
    )
    .finally(() => {
      store.loading = false;
      store.loadedAt = Date.now();
      emit();
    });
}

function start(): () => void {
  const timer = window.setInterval(() => refresh(false), REFRESH_MS);
  const onFocus = () => refresh(false);
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onFocus);
  const stopWorkspace = onWorkspaceChange(() => refresh(true));
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onFocus);
    stopWorkspace();
  };
}

function subscribe(listener: () => void): () => void {
  store.listeners.add(listener);
  store.stop ??= start();
  refresh(false);
  return () => {
    store.listeners.delete(listener);
    if (!store.listeners.size && store.stop) {
      store.stop();
      store.stop = null;
    }
  };
}

function subscribeNone(): () => void {
  return () => undefined;
}

function snapshot(): VectorHealth | null {
  return store.value;
}

function serverSnapshot(): VectorHealth | null {
  return null;
}

export function newerHealth(seed: VectorHealth | null, live: VectorHealth | null): VectorHealth | null {
  if (!seed) return live;
  if (!live) return seed;
  return Date.parse(live.checkedAt) >= Date.parse(seed.checkedAt) ? live : seed;
}

export function needsAttention(health: VectorHealth | null): boolean {
  return Boolean(health && ALERT_STATES.includes(health.state));
}

export function useVectorHealth(seed: VectorHealth | null, enabled = true): VectorHealth | null {
  const live = useSyncExternalStore(enabled ? subscribe : subscribeNone, snapshot, serverSnapshot);
  return newerHealth(seed, enabled ? live : null);
}

const KNOWLEDGE_HREF = "/knowledge";

export function useNavAlert(href: string): string | null {
  const t = useTranslations("KnowledgeVector");
  const health = useVectorHealth(null, href === KNOWLEDGE_HREF);
  return needsAttention(health) ? t("navAlert") : null;
}
