"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "@heroui/react";
import { useTranslations } from "next-intl";
import { useErrorToast } from "@/components/console/use-error-toast";
import { noteDenied } from "@/lib/auth/access-watch";
import { useActionData } from "@/lib/hooks/use-action-data";
import { setSearchParams, useSearchParam } from "@/lib/hooks/use-search-param";
import { isActionFail, settleAction } from "@/lib/http/action-result";
import type {
  ChatConversation,
  ChatConversationSummary,
  ChatMessage,
  ChatSendBody,
  ChatSettings,
  ChatSettingsResolved,
  ChatStreamEvent,
} from "@/types/chat";
import { useConsoleUser } from "../../_components/console-user";
import {
  createConversationAction,
  deleteConversationAction,
  listConversationsAction,
  loadChatSetupAction,
  loadConversationAction,
  stopChatAction,
  updateConversationAction,
} from "../_action";
import { closeRun, createSseParser, EMPTY_RUN, reduceRunEvents, runMessages, startedAssistant, type ChatRun } from "./chat-stream";
import {
  accessError,
  activeToolCount,
  attachmentFromUpload,
  attachmentKind,
  busyRetryDelay,
  chatErrorText,
  checkFiles,
  defaultSettings,
  draftEmpty,
  DRAFT_STASH_KEY,
  EMPTY_DRAFT,
  fileType,
  mergeConversationPage,
  mergeDrafts,
  messagesBefore,
  openAnswerId,
  messagesHref,
  optimisticUser,
  patchConversation,
  previewText,
  problemCode,
  refreshConversationPage,
  sendErrorCode,
  sendLanded,
  shownConversations,
  signedOutError,
  staleSetupError,
  stashDrafts,
  stashedDrafts,
  summaryOf,
  titlePending,
  uploadFailure,
  upsertConversation,
  usableSettings,
  userAttachments,
  userMessageBefore,
  withConversation,
  withUpload,
  type ChatDraft,
  type ChatErrorPhase,
  type FileRejection,
  type PendingUpload,
  type SentMessage,
} from "./chat-view";

export type { ChatDraft, PendingUpload, UploadStatus } from "./chat-view";

export const NEW_CHAT = "";

const SEARCH_DELAY_MS = 300;
const STOP_GRACE_MS = 5_000;
const STOP_PENDING_GRACE_MS = 4_000;
const SETTLE_MS = 600;
const RECONCILE_DELAYS_MS: readonly number[] = [1_500, 3_000, 5_000, 8_000];
const RUNNING_POLL_MS = 2_500;
const REFRESH_GAP_MS = 15_000;
const ERROR_TOAST_MS = 8_000;
const UPLOAD_ROUTE = "/internal-api/chat/attachments";

export type ChatView = "booting" | "new" | "loading" | "failed" | "ready";

type LiveRun = {
  base: ChatMessage[];
  pendingUser: ChatMessage | null;
  waiting: ChatMessage;
  run: ChatRun;
  stopping: boolean;
};

type Opening = { token: number; id: string | null; user: ChatMessage; waiting: ChatMessage; stopping: boolean };

type Attempt = {
  token: number;
  id: string | null;
  controller: AbortController;
  stopped: boolean;
  removed: boolean;
  detached: boolean;
  started: boolean;
  pausing: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

type Posted = { kind: "stream"; body: ReadableStream<Uint8Array> } | { kind: "refused"; code: string } | { kind: "unknown"; code: string };

type Fresh = { model: string | null; settings: ChatSettingsResolved | null };

type SendInput = { text: string; retryOf?: string; editOf?: string };

const listFirstPage = () => listConversationsAction({});

function subscribeOnline(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

function locationOpenId(): string | null {
  return new URLSearchParams(window.location.search).get("c");
}

function showConversation(id: string | null) {
  window.history.pushState(null, "", id ? `?c=${encodeURIComponent(id)}` : window.location.pathname);
  setSearchParams({});
}

function reloadPage() {
  window.location.reload();
}

function networkCode(): string {
  return navigator.onLine ? "REQUEST_FAILED" : "OFFLINE";
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

function readStash(owner: string): Record<string, ChatDraft> {
  if (typeof window === "undefined") return {};
  try {
    return stashedDrafts(window.sessionStorage.getItem(DRAFT_STASH_KEY), owner, Date.now());
  } catch {
    return {};
  }
}

function writeStash(stash: string | null) {
  try {
    if (stash) window.sessionStorage.setItem(DRAFT_STASH_KEY, stash);
    else window.sessionStorage.removeItem(DRAFT_STASH_KEY);
  } catch {
    return;
  }
}

function readUploadBody(xhr: XMLHttpRequest): unknown {
  try {
    return JSON.parse(xhr.responseText) as unknown;
  } catch {
    return null;
  }
}

async function postTurn(id: string, body: ChatSendBody, attempt: Attempt): Promise<Posted> {
  for (let tries = 0; ; tries += 1) {
    let response: Response;
    try {
      response = await fetch(messagesHref(id), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(body),
        signal: attempt.controller.signal,
      });
    } catch {
      return { kind: "unknown", code: networkCode() };
    }
    const streamed = (response.headers.get("content-type") ?? "").includes("text/event-stream");
    if (response.ok && response.body && streamed) return { kind: "stream", body: response.body };
    const code = response.ok ? "REQUEST_FAILED" : problemCode(await response.json().catch(() => null), response.status);
    const delay = sendErrorCode(code) === "CHAT_BUSY" && !attempt.stopped ? busyRetryDelay(tries) : null;
    if (delay === null) return { kind: "refused", code };
    attempt.pausing = true;
    await pause(delay, attempt.controller.signal);
    attempt.pausing = false;
    if (attempt.controller.signal.aborted) return { kind: "refused", code };
  }
}

export function useChat() {
  const t = useTranslations("Chat");
  const showError = useErrorToast();
  const owner = useConsoleUser().user.email;
  const openId = useSearchParam("c");
  const setup = useActionData(loadChatSetupAction);
  const list = useActionData(listFirstPage);
  const { reloadWith: reloadList, setData: setList } = list;
  const { reload: reloadSetup } = setup;
  const online = useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  );
  const [query, setQuery] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [conversations, setConversations] = useState<Record<string, ChatConversation>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [runs, setRuns] = useState<Record<string, LiveRun>>({});
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>(() => readStash(owner));
  const [sessionEnded, setSessionEnded] = useState(false);
  const [fresh, setFresh] = useState<Fresh>({ model: null, settings: null });
  const [opening, setOpening] = useState<Opening | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const [remoteStop, setRemoteStop] = useState<string | null>(null);
  const attempts = useRef(new Map<string, Attempt>());
  const openingAttempt = useRef<Attempt | null>(null);
  const reconciles = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const requests = useRef(new Map<string, XMLHttpRequest>());
  const previews = useRef(new Set<string>());
  const sequence = useRef(0);
  const patches = useRef(new Map<string, number>());
  const searched = useRef("");
  const refreshedAt = useRef(0);
  const signedOut = useRef(false);
  const toolless = useRef(new Set<string>());
  const latest = useRef<{ fresh: Fresh; refresh: () => void }>({ fresh, refresh: () => {} });

  const starting = opening && (openId === null || (openId !== undefined && openId === opening.id)) ? opening : null;
  const key = starting ? NEW_CHAT : (openId ?? NEW_CHAT);
  const conversation = openId ? conversations[openId] : undefined;
  const live = openId ? runs[openId] : undefined;
  const failure = openId ? (failures[openId] ?? null) : null;
  const hasRun = Boolean(live);
  const remoteRunning = Boolean(conversation?.running) && !hasRun;
  const draft = drafts[key] ?? EMPTY_DRAFT;
  const data = setup.data;
  const labels = useMemo(
    () => new Map((data?.models ?? []).map(({ id, label, route }) => [id, t("model.routed", { label, route })])),
    [data?.models, t],
  );
  const modelLabel = useCallback((id: string) => labels.get(id) ?? id, [labels]);

  const view: ChatView =
    openId === undefined ? "booting" : openId === null ? "new" : failure ? "failed" : conversation || live || starting ? "ready" : "loading";
  const model = conversation?.model ?? fresh.model ?? data?.defaultModel ?? null;
  const settings: ChatSettingsResolved | null = data ? (conversation?.settings ?? fresh.settings ?? defaultSettings(data)) : null;
  const messages = live
    ? [...live.base, ...runMessages(live.run, live.pendingUser, live.waiting)]
    : starting
      ? [starting.user, starting.waiting]
      : (conversation?.messages ?? []);
  const streaming = Boolean(live && !live.run.ended) || Boolean(starting);
  const streamingId =
    live && !live.run.ended
      ? (live.run.assistant?.id ?? live.waiting.id)
      : (starting?.waiting.id ?? (remoteRunning ? openAnswerId(messages) : null));
  const remoteMark = `${openId ?? ""}:${openAnswerId(messages) ?? ""}`;
  const runningIds = new Set([
    ...Object.entries(runs)
      .filter(([, run]) => !run.run.ended)
      .map(([id]) => id),
    ...Object.values(conversations)
      .filter((item) => item.running)
      .map((item) => item.id),
  ]);
  const allRows = list.data?.rows;
  const runningKey = [...runningIds].sort().join(" ");
  const shownRows = useMemo(
    () => (allRows ? shownConversations(allRows, openId ?? null, new Set(runningKey.split(" "))) : null),
    [allRows, openId, runningKey],
  );
  const listed = list.data && shownRows ? { ...list, data: { ...list.data, rows: shownRows } } : list;
  const uploading = draft.uploads.some((upload) => upload.status === "uploading");
  const readyUploads = draft.uploads.filter((upload) => upload.status === "ready");
  const modelKnown = Boolean(model && data?.models.some((item) => item.id === model));
  const canCompose = Boolean(data && model && view !== "loading" && view !== "failed" && view !== "booting");
  const canSend =
    canCompose &&
    modelKnown &&
    online &&
    !streaming &&
    !remoteRunning &&
    !uploading &&
    (draft.text.trim().length > 0 || readyUploads.length > 0);

  const applyLoaded = useCallback(
    (loaded: ChatConversation) => {
      setConversations((current) => ({ ...current, [loaded.id]: withConversation(current[loaded.id], loaded) }));
      setList((current) => ({ ...current, rows: patchConversation(current.rows, loaded.id, summaryOf(loaded)) }));
    },
    [setList],
  );

  const forget = useCallback(
    (id: string) => {
      const pending = reconciles.current.get(id);
      if (pending) clearTimeout(pending);
      reconciles.current.delete(id);
      setList((current) => ({ ...current, rows: current.rows.filter((row) => row.id !== id) }));
      setConversations((current) => without(current, id));
      setRuns((current) => without(current, id));
      setFailures((current) => without(current, id));
      if (locationOpenId() === id) {
        setDrafts((current) =>
          draftEmpty(current[id]) ? current : { ...without(current, id), [NEW_CHAT]: mergeDrafts(current[id], current[NEW_CHAT]) },
        );
        setSearchParams({ c: null });
      } else {
        setDrafts((current) => without(current, id));
      }
    },
    [setList],
  );

  const gone = useCallback(
    (id: string) => {
      if (locationOpenId() === id) toast.warning(t("notFound.title"), { description: t("notFound.description") });
      forget(id);
    },
    [forget, t],
  );

  const scheduleReconcile = useCallback(
    (id: string, soon = false) => {
      const arm = (step: number, delay: number) => {
        const pending = reconciles.current.get(id);
        if (pending) clearTimeout(pending);
        const timer = setTimeout(async () => {
          reconciles.current.delete(id);
          if (attempts.current.has(id)) return;
          const result = await settleAction(() => loadConversationAction(id));
          if (attempts.current.has(id) || reconciles.current.has(id)) return;
          const wait = RECONCILE_DELAYS_MS[step + 1];
          if (isActionFail(result)) {
            if (result.error === "NOT_FOUND") gone(id);
            else if (wait !== undefined && !accessError(result.error)) arm(step + 1, wait);
            return;
          }
          applyLoaded(result);
          if (wait !== undefined && titlePending(result)) arm(step + 1, wait);
        }, delay);
        reconciles.current.set(id, timer);
      };
      arm(0, soon ? 0 : RECONCILE_DELAYS_MS[0]);
    },
    [applyLoaded, gone],
  );

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === searched.current) return;
    const timer = setTimeout(() => {
      searched.current = trimmed;
      reloadList(() => listConversationsAction(trimmed ? { q: trimmed } : {}));
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [query, reloadList]);

  useEffect(() => {
    if (!openId || failure || attempts.current.has(openId)) return;
    let cancelled = false;
    void (async () => {
      const result = await settleAction(() => loadConversationAction(openId));
      if (cancelled || attempts.current.has(openId)) return;
      if (isActionFail(result)) {
        if (result.error === "NOT_FOUND") gone(openId);
        else setFailures((current) => ({ ...current, [openId]: result.error }));
        return;
      }
      applyLoaded(result);
    })();
    return () => {
      cancelled = true;
    };
  }, [openId, failure, applyLoaded, gone]);

  useEffect(() => {
    if (!openId || !remoteRunning) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const result = await settleAction(() => loadConversationAction(openId));
      if (cancelled || attempts.current.has(openId)) return;
      if (isActionFail(result)) {
        if (result.error === "NOT_FOUND") gone(openId);
        else setPollTick((current) => current + 1);
        return;
      }
      applyLoaded(result);
    }, RUNNING_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [openId, remoteRunning, conversation, pollTick, applyLoaded, gone]);

  useEffect(() => {
    latest.current = {
      fresh,
      refresh: () => {
        if (document.visibilityState !== "visible" || !navigator.onLine) return;
        const now = Date.now();
        if (now - refreshedAt.current < REFRESH_GAP_MS) return;
        refreshedAt.current = now;
        const id = locationOpenId();
        if (id && !attempts.current.has(id)) scheduleReconcile(id, true);
        const trimmed = searched.current;
        void settleAction(() => listConversationsAction(trimmed ? { q: trimmed } : {})).then((result) => {
          if (isActionFail(result) || searched.current !== trimmed) return;
          const keep = new Set(attempts.current.keys());
          setList((current) => refreshConversationPage(current, result, keep));
        });
      },
    };
  });

  useEffect(() => {
    writeStash(null);
  }, []);

  useEffect(() => {
    if (sessionEnded) writeStash(stashDrafts(owner, drafts, Date.now()));
  }, [sessionEnded, owner, drafts]);

  useEffect(() => {
    const refresh = () => latest.current.refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, []);

  useEffect(() => {
    const timers = reconciles.current;
    const pending = requests.current;
    const urls = previews.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      for (const request of pending.values()) request.abort();
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, []);

  const updateDraft = useCallback((draftKey: string, update: (current: ChatDraft) => ChatDraft) => {
    setDrafts((current) => ({ ...current, [draftKey]: update(current[draftKey] ?? EMPTY_DRAFT) }));
  }, []);

  const updateUpload = useCallback((uploadKey: string, patch: Partial<PendingUpload>) => {
    setDrafts((current) => withUpload(current, uploadKey, patch));
  }, []);

  function releasePreview(url: string | null) {
    if (!url) return;
    URL.revokeObjectURL(url);
    previews.current.delete(url);
  }

  function setDraftText(text: string) {
    updateDraft(key, (current) => ({ ...current, text }));
  }

  function showSignedOut() {
    setSessionEnded(true);
    noteDenied("UNAUTHORIZED");
    if (signedOut.current) return;
    signedOut.current = true;
    const text = chatErrorText("UNAUTHORIZED", "send");
    toast.danger(t("errors.title", text), {
      description: t("errors.hint", text),
      timeout: 0,
      actionProps: { children: t("errors.signIn"), onPress: reloadPage },
      onClose: () => {
        signedOut.current = false;
      },
    });
  }

  function showSendError(code: string, phase: ChatErrorPhase = "send") {
    if (signedOutError(code)) {
      showSignedOut();
      return;
    }
    const text = chatErrorText(code, phase);
    toast.danger(t("errors.title", text), { description: t("errors.hint", text), timeout: ERROR_TOAST_MS });
    if (accessError(code)) noteDenied("FORBIDDEN");
  }

  function rejectFiles(rejected: { file: File; reason: FileRejection }[]) {
    if (!rejected.length || !data) return;
    const first = rejected[0];
    toast.warning(t("upload.rejected", { count: rejected.length, name: first.file.name }), {
      description: t("upload.reason", {
        reason: first.reason,
        limit: data.limits.maxAttachments,
        megabytes: Math.floor(data.limits.maxAttachmentBytes / (1024 * 1024)),
      }),
    });
  }

  function showUploadError(name: string, code: string) {
    if (signedOutError(code)) {
      showSignedOut();
      return;
    }
    const reason = uploadFailure(code);
    toast.danger(t("upload.failed", { name }), {
      description: reason
        ? t("upload.reason", {
            reason,
            limit: data?.limits.maxAttachments ?? 0,
            megabytes: Math.floor((data?.limits.maxAttachmentBytes ?? 0) / (1024 * 1024)),
          })
        : t("errors.hint", chatErrorText(code, "send")),
      timeout: ERROR_TOAST_MS,
    });
    if (accessError(code)) noteDenied("FORBIDDEN");
  }

  function startUpload(uploadKey: string, file: File) {
    const request = new XMLHttpRequest();
    requests.current.set(uploadKey, request);
    const finish = () => requests.current.delete(uploadKey);
    const fail = (code: string) => {
      finish();
      updateUpload(uploadKey, { status: "failed" });
      showUploadError(file.name, code);
    };
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && event.total > 0) {
        updateUpload(uploadKey, { progress: Math.min(0.99, event.loaded / event.total) });
      }
    });
    request.addEventListener("load", () => {
      const body = readUploadBody(request);
      const attachment = request.status >= 200 && request.status < 300 ? attachmentFromUpload(body) : null;
      if (!attachment) {
        fail(problemCode(body, request.status));
        return;
      }
      finish();
      updateUpload(uploadKey, { attachment, status: "ready", progress: 1 });
    });
    request.addEventListener("error", () => fail(networkCode()));
    const form = new FormData();
    form.append("file", file);
    request.open("POST", UPLOAD_ROUTE);
    request.send(form);
  }

  function addFiles(files: readonly File[]) {
    if (!data || !files.length) return;
    const held = draft.uploads.filter((upload) => upload.status !== "failed").length;
    const { accepted, rejected } = checkFiles(files, data.limits, held);
    rejectFiles(rejected);
    if (!accepted.length) return;
    const added = accepted.map((file): { upload: PendingUpload; file: File } => {
      sequence.current += 1;
      const uploadKey = `upload-${sequence.current}`;
      const type = fileType(file.name, file.type);
      const kind = attachmentKind(type);
      const preview = kind === "image" ? URL.createObjectURL(file) : null;
      if (preview) previews.current.add(preview);
      return {
        file,
        upload: {
          key: uploadKey,
          attachment: { id: uploadKey, name: file.name, mimeType: type, size: file.size, kind, width: null, height: null },
          status: "uploading",
          progress: 0,
          preview,
        },
      };
    });
    updateDraft(key, (current) => ({ ...current, uploads: [...current.uploads, ...added.map((item) => item.upload)] }));
    for (const item of added) startUpload(item.upload.key, item.file);
  }

  function removeUpload(uploadKey: string) {
    requests.current.get(uploadKey)?.abort();
    requests.current.delete(uploadKey);
    const upload = draft.uploads.find((item) => item.key === uploadKey);
    releasePreview(upload?.preview ?? null);
    updateDraft(key, (current) => ({ ...current, uploads: current.uploads.filter((item) => item.key !== uploadKey) }));
  }

  function touchList(id: string, patch: Partial<ChatConversationSummary>, fallback: ChatConversationSummary) {
    setList((current) => {
      const listed = current.rows.find((item) => item.id === id);
      if (!listed && searched.current) return current;
      return { ...current, rows: upsertConversation(current.rows, { ...(listed ?? summaryOf(fallback)), ...patch }) };
    });
  }

  function closeOpening(attempt: Attempt) {
    if (openingAttempt.current === attempt) openingAttempt.current = null;
    setOpening((current) => (current?.token === attempt.token ? null : current));
  }

  function release(id: string, attempt: Attempt) {
    if (attempts.current.get(id) === attempt) attempts.current.delete(id);
    if (attempt.timer) clearTimeout(attempt.timer);
    attempt.timer = null;
  }

  function discard(id: string) {
    void settleAction(() => deleteConversationAction(id));
  }

  function requestStop(attempt: Attempt) {
    if (attempt.stopped) return;
    attempt.stopped = true;
    const id = attempt.id;
    if (!id) return;
    if (attempt.pausing) {
      attempt.controller.abort();
      return;
    }
    attempt.timer = setTimeout(() => attempt.controller.abort(), attempt.started ? STOP_GRACE_MS : STOP_PENDING_GRACE_MS);
    void settleAction(() => stopChatAction(id)).then((result) => {
      if (isActionFail(result)) attempt.controller.abort();
    });
  }

  function noteToolless(modelId: string) {
    reloadSetup();
    if (toolless.current.has(modelId)) return;
    toolless.current.add(modelId);
    toast.warning(t("tools.toolless.title", { model: modelLabel(modelId) }), {
      description: t("tools.toolless.description"),
      timeout: ERROR_TOAST_MS,
    });
  }

  function reportRefusal(code: string, id: string | null) {
    showSendError(code);
    if (staleSetupError(code)) reloadSetup();
    if (!id) return;
    const known = sendErrorCode(code);
    if (known === "CHAT_BUSY") scheduleReconcile(id, true);
    if (known === "NOT_FOUND") forget(id);
  }

  async function send(input: SendInput) {
    if (!data || !model || !modelKnown || !settings || streaming || remoteRunning) return;
    const plain = !input.retryOf && !input.editOf;
    if (!plain && !conversation) return;
    const text = input.text.trim();
    const sentDraft = draft;
    const attachments = plain ? readyUploads.map((upload) => upload.attachment) : [];
    if (plain && (uploading || (!text && !attachments.length))) return;
    if (input.editOf && !text) return;
    if (!navigator.onLine) {
      showSendError("OFFLINE");
      return;
    }

    const returned: ChatDraft | null = plain ? sentDraft : input.editOf ? { text, uploads: [] } : null;
    if (plain) updateDraft(key, () => EMPTY_DRAFT);
    const giveBack = (toKey: string) => {
      if (!returned) return;
      updateDraft(toKey, (current) => (plain ? mergeDrafts(returned, current) : draftEmpty(current) ? returned : current));
    };

    const now = new Date().toISOString();
    sequence.current += 1;
    const attempt: Attempt = {
      token: sequence.current,
      id: conversation?.id ?? null,
      controller: new AbortController(),
      stopped: false,
      removed: false,
      detached: false,
      started: false,
      pausing: false,
      timer: null,
    };
    const sentSettings = fresh.settings;
    const waiting = startedAssistant({
      id: `pending-${attempt.token}-assistant`,
      model: conversation?.model ?? model,
      createdAt: now,
    });
    let pendingUser: ChatMessage | null = optimisticUser(`pending-${attempt.token}`, text, attachments, now);
    let base: ChatMessage[] = conversation?.messages ?? [];
    let target = conversation;

    if (target) {
      const existing = target.id;
      const stored = base;
      if (input.retryOf) {
        const user = userMessageBefore(stored, input.retryOf);
        base = user ? messagesBefore(stored, user.id) : messagesBefore(stored, input.retryOf);
        pendingUser = user;
      } else if (input.editOf) {
        const original = stored.find((message) => message.id === input.editOf);
        base = messagesBefore(stored, input.editOf);
        pendingUser = optimisticUser(`pending-${attempt.token}`, text, original ? userAttachments(original) : [], now);
      }
      const shown: LiveRun = { base, pendingUser, waiting, run: EMPTY_RUN, stopping: false };
      attempts.current.set(existing, attempt);
      setRuns((current) => ({ ...current, [existing]: shown }));
    } else {
      openingAttempt.current = attempt;
      setOpening({ token: attempt.token, id: null, user: pendingUser, waiting, stopping: false });
      const made = await settleAction(() => createConversationAction({ model, settings: usableSettings(settings, data) }));
      if (isActionFail(made)) {
        closeOpening(attempt);
        giveBack(NEW_CHAT);
        if (!attempt.stopped) reportRefusal(made.error, null);
        return;
      }
      attempt.id = made.id;
      if (attempt.stopped) {
        discard(made.id);
        closeOpening(attempt);
        giveBack(NEW_CHAT);
        return;
      }
      target = { ...made, messages: [] };
      attempts.current.set(made.id, attempt);
      setOpening((current) => (current?.token === attempt.token ? { ...current, id: made.id } : current));
    }

    const opened = target;
    const created = !conversation;
    const id = opened.id;
    const stored = opened.messages ?? [];

    const body: ChatSendBody = input.retryOf
      ? { text: "", retryOf: input.retryOf }
      : input.editOf
        ? { text, editOf: input.editOf }
        : { text, ...(attachments.length ? { attachmentIds: attachments.map((item) => item.id) } : {}) };
    const sent: SentMessage = {
      text,
      attachmentIds: attachments.map((item) => item.id),
      retryOf: input.retryOf,
      editOf: input.editOf,
    };

    const arrive = (shown: ChatConversation, run: LiveRun | null) => {
      setConversations((current) => ({ ...current, [id]: withConversation(current[id], shown) }));
      setRuns((current) => (run ? { ...current, [id]: run } : without(current, id)));
      touchList(id, summaryOf(shown), shown);
      if (!created) return;
      const changed = latest.current.fresh.settings;
      setFresh((current) => ({ model: current.model, settings: null }));
      if (changed && changed !== sentSettings) void patch(id, { settings: usableSettings(changed, data) });
      if (!attempt.detached && locationOpenId() === null) {
        setDrafts((current) =>
          draftEmpty(current[NEW_CHAT]) ? current : { ...without(current, NEW_CHAT), [id]: mergeDrafts(current[NEW_CHAT], current[id]) },
        );
        setSearchParams({ c: id });
      }
      closeOpening(attempt);
    };

    const posted = await postTurn(id, { ...body, model }, attempt);

    if (posted.kind !== "stream") {
      let loaded: ChatConversation | null = null;
      if (posted.kind === "unknown" && !attempt.removed) {
        await pause(SETTLE_MS);
        const result = await settleAction(() => loadConversationAction(id));
        if (!isActionFail(result)) loaded = result;
      }
      release(id, attempt);
      if (attempt.removed) {
        closeOpening(attempt);
        return;
      }
      if (loaded && sendLanded(stored, loaded.messages ?? [], sent)) {
        arrive(loaded, null);
        if (!loaded.running) scheduleReconcile(id);
        return;
      }
      if (created) {
        if (loaded || posted.kind === "refused") discard(id);
        closeOpening(attempt);
        giveBack(NEW_CHAT);
      } else {
        if (loaded) applyLoaded(loaded);
        setRuns((current) => without(current, id));
        giveBack(id);
      }
      if (!attempt.stopped) reportRefusal(posted.code, created ? null : id);
      return;
    }

    if (created) arrive(opened, { base, pendingUser, waiting, run: EMPTY_RUN, stopping: attempt.stopped });

    let state: ChatRun = EMPTY_RUN;
    const apply = (events: ChatStreamEvent[]) => {
      if (!events.length || attempt.removed) return;
      const before = state;
      state = reduceRunEvents(state, events);
      const next = state;
      setRuns((current) => (current[id] ? { ...current, [id]: { ...current[id], run: next } } : current));
      if (!before.assistant && next.assistant) {
        attempt.started = true;
        if (attempt.stopped) void settleAction(() => stopChatAction(id));
        if (events.some((event) => event.event === "message.start" && event.data.toolsOmitted)) {
          noteToolless(next.assistant.model ?? opened.model);
        }
        touchList(
          id,
          {
            updatedAt: next.assistant.createdAt,
            messageCount: base.length + 2,
            preview: previewText(next.user) ?? opened.preview,
          },
          opened,
        );
      }
      if (next.title && next.title !== before.title) {
        const title = next.title;
        setList((current) => ({ ...current, rows: patchConversation(current.rows, id, { title }) }));
        setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], title } } : current));
      }
    };

    const parser = createSseParser();
    const reader = posted.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        apply(parser.push(value));
      }
      apply(parser.flush());
    } catch {
      apply(parser.flush());
    }

    release(id, attempt);
    if (plain) for (const upload of sentDraft.uploads) releasePreview(upload.preview);
    if (attempt.removed) return;
    const final = state.ended ? state : closeRun(state, attempt.stopped ? "stopped" : "interrupted");
    const user = final.user ?? pendingUser;
    const settled = [...base, ...(user ? [user] : []), ...(final.assistant ? [final.assistant] : [])];
    setConversations((current) => ({
      ...current,
      [id]: {
        ...(current[id] ?? opened),
        running: false,
        title: final.title ?? current[id]?.title ?? opened.title,
        messageCount: settled.length,
        messages: settled,
      },
    }));
    setRuns((current) => without(current, id));
    const preview = previewText(final.assistant);
    if (preview) setList((current) => ({ ...current, rows: patchConversation(current.rows, id, { preview }) }));
    scheduleReconcile(id);
    if (!state.ended && !attempt.stopped && !state.error && locationOpenId() !== id) {
      showSendError(navigator.onLine ? "INTERRUPTED" : "OFFLINE", "answer");
    }
  }

  function stop() {
    if (starting) {
      const attempt = openingAttempt.current;
      if (!attempt || attempt.token !== starting.token) return;
      setOpening((current) => (current?.token === attempt.token ? { ...current, stopping: true } : current));
      requestStop(attempt);
      return;
    }
    if (openId && remoteRunning) {
      const id = openId;
      const mark = remoteMark;
      setRemoteStop(mark);
      void settleAction(() => stopChatAction(id)).then((result) => {
        if (isActionFail(result)) setRemoteStop((current) => (current === mark ? null : current));
        scheduleReconcile(id, true);
      });
      return;
    }
    if (!openId || !live || live.run.ended) return;
    const id = openId;
    const attempt = attempts.current.get(id);
    if (!attempt) return;
    setRuns((current) => (current[id] ? { ...current, [id]: { ...current[id], stopping: true } } : current));
    requestStop(attempt);
  }

  function openConversation(id: string) {
    if (id === openId) return;
    if (failures[id]) setFailures((current) => without(current, id));
    showConversation(id);
  }

  function startNew() {
    if (openId) {
      setFresh((current) => ({ model: conversation?.model ?? current.model, settings: null }));
      showConversation(null);
      return;
    }
    const attempt = openingAttempt.current;
    if (!starting || !attempt || attempt.token !== starting.token) return;
    attempt.detached = true;
    setOpening((current) => (current?.token === attempt.token ? null : current));
  }

  function retryOpen() {
    if (openId) setFailures((current) => without(current, openId));
  }

  async function patch(id: string, body: { title?: string; pinned?: boolean; model?: string; settings?: ChatSettings }) {
    const ticket = (patches.current.get(id) ?? 0) + 1;
    patches.current.set(id, ticket);
    const result = await settleAction(() => updateConversationAction(id, body));
    if (isActionFail(result)) {
      if (result.error === "NOT_FOUND") gone(id);
      else showError(result.error);
      return null;
    }
    if (patches.current.get(id) === ticket) {
      setConversations((current) => (current[id] ? { ...current, [id]: withConversation(current[id], result) } : current));
    }
    setList((current) => ({
      ...current,
      rows: patchConversation(current.rows, id, { title: result.title, pinned: result.pinned, model: result.model }),
    }));
    return result;
  }

  function chooseModel(next: string) {
    if (!conversation) {
      setFresh((current) => ({ ...current, model: next }));
      return;
    }
    const id = conversation.id;
    const previous = conversation.model;
    setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], model: next } } : current));
    void patch(id, { model: next }).then((result) => {
      if (!result) {
        setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], model: previous } } : current));
      }
    });
  }

  function changeSettings(change: ChatSettings) {
    if (!settings) return;
    const merged: ChatSettingsResolved = { ...settings, ...change };
    if (!conversation) {
      setFresh((current) => ({ ...current, settings: merged }));
      return;
    }
    const id = conversation.id;
    const previous = conversation.settings;
    setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], settings: merged } } : current));
    void patch(id, { settings: change }).then((result) => {
      if (!result) {
        setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], settings: previous } } : current));
      }
    });
  }

  async function rename(id: string, title: string): Promise<boolean> {
    const result = await patch(id, { title });
    if (!result) return false;
    setConversations((current) => (current[id] ? { ...current, [id]: { ...current[id], title: result.title } } : current));
    return true;
  }

  async function setPinned(id: string, pinned: boolean): Promise<boolean> {
    return Boolean(await patch(id, { pinned }));
  }

  async function remove(id: string): Promise<boolean> {
    const attempt = attempts.current.get(id);
    if (attempt) attempt.removed = true;
    const result = await settleAction(() => deleteConversationAction(id));
    if (isActionFail(result) && result.error !== "NOT_FOUND") {
      if (attempt) attempt.removed = false;
      showError(result.error);
      return false;
    }
    const running = attempts.current.get(id);
    if (running) {
      running.removed = true;
      running.controller.abort();
    }
    forget(id);
    return true;
  }

  async function loadMore() {
    const cursor = list.data?.nextCursor;
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    const trimmed = searched.current;
    const result = await settleAction(() => listConversationsAction(trimmed ? { q: trimmed, cursor } : { cursor }));
    setLoadingMore(false);
    if (isActionFail(result)) {
      showError(result.error);
      return;
    }
    if (searched.current !== trimmed) return;
    setList((current) => ({ rows: mergeConversationPage(current.rows, result.rows), nextCursor: result.nextCursor }));
  }

  return {
    setup,
    modelLabel,
    openId,
    view,
    conversation,
    failure,
    retryOpen,
    messages,
    streamingId,
    streaming,
    stopping: Boolean(live?.stopping || starting?.stopping || (remoteRunning && remoteStop === remoteMark)),
    remoteRunning,
    model,
    modelKnown,
    settings,
    toolCount: data && settings ? activeToolCount(settings, data, model) : 0,
    list: listed,
    query,
    setQuery,
    loadMore,
    loadingMore,
    runningIds,
    draft,
    setDraftText,
    addFiles,
    removeUpload,
    uploading,
    online,
    canCompose,
    canSend,
    send: () => send({ text: draft.text }),
    retry: (assistantId: string) => send({ text: "", retryOf: assistantId }),
    edit: (userId: string, text: string) => send({ text, editOf: userId }),
    stop,
    openConversation,
    startNew,
    chooseModel,
    changeSettings,
    rename,
    setPinned,
    remove,
  };
}

export type ChatStore = ReturnType<typeof useChat>;
