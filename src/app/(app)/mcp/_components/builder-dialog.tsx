"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Alert, Button, Modal, Spinner, toast, type useOverlayState } from "@heroui/react";
import { Sparkles } from "lucide-react";
import { useTranslations } from "next-intl";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { normalizeBaseUrl } from "@/lib/mcp/base-url";
import { docsLoginFor } from "@/lib/mcp/docs-login";
import { MAX_HOSTED_TOOLS, authNameValid } from "@/schemas/mcp";
import type {
  HostedTool,
  McpAccessLevel,
  McpAssignmentView,
  McpBuilderModel,
  McpBuilderTemplate,
  McpDocsFileRow,
  McpDocsLinkRow,
  McpDraft,
  McpServerView,
} from "@/types/mcp";
import type { McpBuildReviewInput, McpBuildView } from "@/types/mcp-build";
import {
  cancelMcpBuildAction,
  createServerFromBuildAction,
  extendServerFromBuildAction,
  latestMcpBuildAction,
  loadMcpBuildAction,
  recrawlMcpBuildAction,
  retryMcpBuildOperationsAction,
  retryMcpBuildPagesAction,
  reuseMcpBuildDocsAction,
  setBuilderJevModelAction,
  setBuilderModelAction,
} from "../_action";
import BuilderAccess from "./builder-access";
import BuilderBrief from "./builder-brief";
import { BUILD_POLL_MS, buildOpen } from "./builder-build-view";
import { DEFAULT_REVIEW } from "./builder-jev";
import BuilderProgress from "./builder-progress";
import BuilderReview, { type BuilderServer } from "./builder-review";
import { sourcesReady } from "./builder-sources";

const STEPS = ["brief", "build", "review", "access"] as const;
type StepId = (typeof STEPS)[number];

export type BuilderExtend = { id: string; name: string; url: string };

const EMPTY_SERVER: BuilderServer = {
  name: "",
  description: "",
  baseUrl: "",
  internal: false,
  authType: "none",
  authHeader: "",
  secret: "",
  shared: false,
  loginFrom: null,
};

function problemOf(body: unknown): { code: string; pointer: string } {
  const record = body && typeof body === "object" ? (body as { code?: unknown; errors?: unknown }) : {};
  const code = typeof record.code === "string" && record.code ? record.code : "REQUEST_FAILED";
  const first = Array.isArray(record.errors) ? (record.errors[0] as { pointer?: unknown } | undefined) : undefined;
  return {
    code: code === "PAYLOAD_TOO_LARGE" ? "MCP_BUILDER_FILES_SIZE" : code,
    pointer: typeof first?.pointer === "string" ? first.pointer : "",
  };
}

function startedBuild(body: unknown): McpBuildView | null {
  const build = body && typeof body === "object" ? (body as { build?: unknown }).build : null;
  return build && typeof build === "object" ? (build as McpBuildView) : null;
}

export default function BuilderDialog({
  state,
  model,
  jevModel,
  models,
  canTestModels,
  extend = null,
  onModel,
  onJevModel,
  onCreated,
}: {
  state: ReturnType<typeof useOverlayState>;
  model: string;
  jevModel: string;
  models: McpBuilderModel[];
  canTestModels: boolean;
  extend?: BuilderExtend | null;
  onModel: (model: string) => void;
  onJevModel: (model: string) => void;
  onCreated: (server: McpServerView) => void;
}) {
  const t = useTranslations("Mcp");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const initial = t("builder.templateText", { template: "readonly" });
  const [step, setStep] = useState<StepId>("brief");
  const [template, setTemplate] = useState<McpBuilderTemplate>("readonly");
  const [instruction, setInstruction] = useState(initial);
  const [docs, setDocs] = useState("");
  const [address, setAddress] = useState(extend?.url ?? "");
  const [review, setReview] = useState<McpBuildReviewInput>(DEFAULT_REVIEW);
  const [links, setLinks] = useState<McpDocsLinkRow[]>([]);
  const [files, setFiles] = useState<McpDocsFileRow[]>([]);
  const [sourceErrors, setSourceErrors] = useState<Record<string, string>>({});
  const [build, setBuild] = useState<McpBuildView | null>(null);
  const [resumable, setResumable] = useState<McpBuildView | null>(null);
  const [draft, setDraft] = useState<McpDraft | null>(null);
  const [server, setServer] = useState<BuilderServer>(EMPTY_SERVER);
  const [tools, setTools] = useState<HostedTool[]>([]);
  const [enabled, setEnabled] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [defaultAccess, setDefaultAccess] = useState<McpAccessLevel>("none");
  const [rules, setRules] = useState<McpAssignmentView[]>([]);
  const [savingModel, startModel] = useTransition();
  const [drafting, startDraft] = useTransition();
  const [acting, startAct] = useTransition();
  const [saving, startSave] = useTransition();
  const checked = useRef(false);
  const pending = savingModel || drafting || saving || acting;
  const existing = new Set(
    extend ? (draft?.coverage?.operations ?? []).filter((operation) => operation.code === "existing").map((operation) => operation.tool) : [],
  );
  const offered = extend ? tools.filter((tool) => !existing.has(tool.name)) : tools;
  const chosen = offered.filter((tool) => enabled.includes(tool.name));
  const baseValid = /^https?:\/\/[^\s/]+/i.test(normalizeBaseUrl(server.baseUrl));
  const tooMany = chosen.length > MAX_HOSTED_TOOLS;
  const nameValid = authNameValid(server.authType, server.authHeader);
  const needsSecret = server.authType !== "none" && !server.shared && !server.secret.trim();
  const reviewReady = extend
    ? chosen.length > 0 && !tooMany
    : Boolean(server.name.trim() && baseValid && chosen.length && !tooMany && nameValid && !needsSecret);
  const canDraft = Boolean(instruction.trim()) && sourcesReady(links, docs, files);
  const steps: readonly StepId[] = extend ? STEPS.filter((id) => id !== "access") : STEPS;

  function patchServer(patch: Partial<BuilderServer>) {
    setServer((current) => ({ ...current, ...patch }));
  }

  function applyDraft(result: McpDraft) {
    setDraft(result);
    const login = docsLoginFor(result.baseUrl, links);
    patchServer({
      name: result.name,
      description: result.description,
      baseUrl: extend?.url || result.baseUrl,
      internal: result.internal,
      authType: login?.authType ?? result.authType,
      authHeader: login ? login.authHeader : result.authHeader,
      ...(login ? { secret: login.secret } : {}),
      loginFrom: login?.link ?? null,
    });
    setTools(result.tools);
    setEnabled(result.included);
    setSearch("");
    setStep("review");
  }

  function receive(next: McpBuildView) {
    setBuild(next);
    if (next.status === "done" && next.draft) applyDraft(next.draft);
  }

  useEffect(() => {
    if (!state.isOpen || checked.current || extend) return;
    checked.current = true;
    void latestMcpBuildAction().then((result) => {
      if (isActionFail(result) || !result.build) return;
      const found = result.build;
      if (buildOpen(found.status)) {
        setBuild((current) => current ?? found);
        setStep((current) => (current === "brief" ? "build" : current));
      } else if (found.status === "done") {
        setResumable(found);
      }
    });
  }, [state.isOpen, extend]);

  const polling = build && buildOpen(build.status) ? build.id : null;

  useEffect(() => {
    if (!polling || !state.isOpen) return;
    let active = true;
    const timer = setTimeout(() => {
      void loadMcpBuildAction({ id: polling }).then((result) => {
        if (!active) return;
        if (isActionFail(result)) {
          showError(result.error);
          return;
        }
        receive(result.build);
      });
    }, BUILD_POLL_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  });

  function chooseModel(next: string) {
    startModel(async () => {
      const result = await setBuilderModelAction(next);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onModel(result.model);
    });
  }

  function chooseJevModel(next: string) {
    startModel(async () => {
      const result = await setBuilderJevModelAction(next);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onJevModel(result.model);
    });
  }

  function markSource(pointer: string, code: string) {
    const match = /^#\/(links|files)\/(\d+)$/.exec(pointer);
    const rows = match?.[1] === "links" ? links : match?.[1] === "files" ? files : [];
    const key = pointer === "#/docs" ? "docs" : rows[Number(match?.[2])]?.key;
    if (key) setSourceErrors({ [key]: code });
  }

  function runDraft() {
    setSourceErrors({});
    startDraft(async () => {
      const body = new FormData();
      const sent = links.map((row) => ({
        url: row.url,
        internal: row.internal,
        crawl: row.crawl,
        auth: row.auth,
        name: row.name,
        secret: row.secret,
      }));
      body.append("request", JSON.stringify({ template, instruction, docs, links: sent, address, serverId: extend?.id ?? null, review }));
      for (const row of files) body.append("file", row.file, row.file.name);
      let res: Response;
      try {
        res = await fetch("/internal-api/mcp/builds", { method: "POST", body });
      } catch {
        showError("REQUEST_FAILED");
        return;
      }
      const json: unknown = await res.json().catch(() => null);
      const started = res.ok ? startedBuild(json) : null;
      if (!started) {
        const problem = problemOf(json);
        markSource(problem.pointer, problem.code);
        showError(problem.code);
        return;
      }
      setDraft(null);
      setResumable(null);
      receive(started);
      setStep("build");
    });
  }

  function reuseDocs() {
    if (!extend) return;
    startDraft(async () => {
      const result = await reuseMcpBuildDocsAction({ serverId: extend.id, template, instruction, review });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setDraft(null);
      receive(result.build);
      setStep("build");
    });
  }

  function act(run: typeof cancelMcpBuildAction) {
    if (!build) return;
    const id = build.id;
    startAct(async () => {
      const result = await run({ id });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      if (result.build.id !== id) setDraft(null);
      receive(result.build);
      setStep("build");
    });
  }

  function resume() {
    if (!resumable) return;
    const id = resumable.id;
    startAct(async () => {
      const result = await loadMcpBuildAction({ id });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setResumable(null);
      receive(result.build);
      if (result.build.status !== "done" || !result.build.draft) setStep("build");
    });
  }

  function actionsOf(list: HostedTool[]): Record<string, HostedTool["action"]> {
    return Object.fromEntries(list.map((tool) => [tool.name, tool.action]));
  }

  function create(close: () => void) {
    if (!build) return;
    startSave(async () => {
      if (extend) {
        const result = await extendServerFromBuildAction({
          buildId: build.id,
          tools: chosen.map((tool) => tool.name),
          actions: actionsOf(chosen),
        });
        if (isActionFail(result)) {
          showError(result.error);
          return;
        }
        onCreated(result.server);
        toast(t("build.extended", { count: result.added }), { variant: "success" });
        close();
        return;
      }
      const included = new Set(chosen.map((tool) => tool.name));
      const result = await createServerFromBuildAction({
        buildId: build.id,
        name: server.name,
        description: server.description,
        baseUrl: normalizeBaseUrl(server.baseUrl),
        internal: server.internal,
        authType: server.authType,
        authHeader: server.authHeader,
        secret: server.shared ? "" : server.secret,
        tools: chosen.map((tool) => tool.name),
        actions: actionsOf(chosen),
        template: server.shared,
        defaultAccess,
        assignments: rules.map((rule) => ({
          scope: rule.scope,
          id: rule.id,
          access: rule.access,
          extraTools: rule.extraTools.filter((id) => included.has(id)),
          blockedTools: rule.blockedTools.filter((id) => included.has(id)),
        })),
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onCreated(result.server);
      toast(t("builder.created"), { variant: "success" });
      close();
    });
  }

  const stepIndex = steps.indexOf(step);
  const lastStep = steps.at(-1);
  const reachable = (id: StepId, index: number) => {
    if (index <= stepIndex) return true;
    if (id === "build") return Boolean(build);
    if (id === "review") return Boolean(draft);
    return Boolean(draft) && reviewReady;
  };

  return (
    <Modal.Backdrop isOpen={state.isOpen} onOpenChange={state.setOpen}>
      <Modal.Container>
        <Modal.Dialog className="max-w-3xl">
          {({ close }) => (
            <>
              <Modal.Header>
                <Modal.Heading>{extend ? t("build.extendTitle", { name: extend.name }) : t("builder.title")}</Modal.Heading>
                <p className="text-sm text-muted">{extend ? t("build.extendDescription") : t("builder.description")}</p>
              </Modal.Header>
              <Modal.Body>
                <div className="flex flex-col gap-4">
                  <div className="space-y-2">
                    <div className="flex flex-wrap gap-2" role="group" aria-label={t("builder.stepsLabel")}>
                      {steps.map((id, index) => (
                        <Button
                          key={id}
                          size="sm"
                          variant={id === step ? "primary" : "tertiary"}
                          isDisabled={pending || !reachable(id, index)}
                          onPress={() => setStep(id)}
                        >
                          {t("builder.step", { step: id })}
                        </Button>
                      ))}
                    </div>
                    <p className="text-sm text-muted">{t("builder.stepHint", { step })}</p>
                  </div>

                  {step === "brief" && resumable ? (
                    <Alert status="accent">
                      <Alert.Indicator />
                      <Alert.Content>
                        <Alert.Title>{t("build.resumeTitle")}</Alert.Title>
                        <Alert.Description>
                          {t("build.resumeText", { tools: resumable.coverage?.covered ?? 0, total: resumable.coverage?.total ?? 0 })}
                        </Alert.Description>
                        <Button size="sm" variant="secondary" className="mt-2" isDisabled={pending} onPress={resume}>
                          {t("build.resume")}
                        </Button>
                      </Alert.Content>
                    </Alert>
                  ) : null}

                  {step === "brief" && extend ? (
                    <Alert status="default">
                      <Alert.Indicator />
                      <Alert.Content>
                        <Alert.Description>{t("build.reuseHint")}</Alert.Description>
                        <Button size="sm" variant="secondary" className="mt-2" isDisabled={pending || !instruction.trim()} onPress={reuseDocs}>
                          {t("build.reuse")}
                        </Button>
                      </Alert.Content>
                    </Alert>
                  ) : null}

                  {step === "brief" ? (
                    <BuilderBrief
                      model={model}
                      jevModel={jevModel}
                      models={models}
                      canTestModels={canTestModels}
                      review={review}
                      template={template}
                      instruction={instruction}
                      address={address}
                      links={links}
                      docs={docs}
                      files={files}
                      sourceErrors={sourceErrors}
                      pending={pending}
                      drafting={drafting}
                      onModel={chooseModel}
                      onJevModel={chooseJevModel}
                      onReview={setReview}
                      onTemplate={setTemplate}
                      onInstruction={setInstruction}
                      onAddress={setAddress}
                      onLinks={setLinks}
                      onDocs={setDocs}
                      onFiles={setFiles}
                      onSourceErrors={setSourceErrors}
                    />
                  ) : null}

                  {step === "build" && build ? (
                    <BuilderProgress
                      build={build}
                      pending={pending}
                      onCancel={() => act(cancelMcpBuildAction)}
                      onRetryPages={() => act(retryMcpBuildPagesAction)}
                      onRetryOperations={() => act(retryMcpBuildOperationsAction)}
                      onRecrawl={() => act(recrawlMcpBuildAction)}
                    />
                  ) : null}

                  {step === "review" && draft ? (
                    <BuilderReview
                      draft={draft}
                      server={server}
                      baseValid={baseValid}
                      tools={offered}
                      enabled={enabled}
                      chosen={chosen}
                      tooMany={tooMany}
                      search={search}
                      pending={pending}
                      extending={Boolean(extend)}
                      onServer={patchServer}
                      onTools={setTools}
                      onEnabled={setEnabled}
                      onSearch={setSearch}
                      onRestart={() => setStep("brief")}
                    />
                  ) : null}

                  {step === "access" ? (
                    <BuilderAccess
                      tools={chosen}
                      defaultAccess={defaultAccess}
                      rules={rules}
                      pending={pending}
                      onDefaultAccess={setDefaultAccess}
                      onRules={setRules}
                    />
                  ) : null}
                </div>
              </Modal.Body>
              <Modal.Footer>
                <Button variant="tertiary" onPress={close} isDisabled={saving}>
                  {step === "build" && build && buildOpen(build.status) ? t("build.closeRunning") : tCommon("cancel")}
                </Button>
                {step !== "brief" ? (
                  <Button variant="secondary" isDisabled={pending} onPress={() => setStep(steps[Math.max(0, stepIndex - 1)]!)}>
                    {t("builder.back")}
                  </Button>
                ) : null}
                {step === "brief" ? (
                  <Button variant="primary" onPress={runDraft} isPending={drafting} isDisabled={pending || !canDraft}>
                    {({ isPending }) => (
                      <>
                        {isPending ? <Spinner color="current" size="sm" /> : <Sparkles size={14} aria-hidden />}
                        {t("builder.draft")}
                      </>
                    )}
                  </Button>
                ) : null}
                {step === "build" && draft ? (
                  <Button variant="primary" isDisabled={pending} onPress={() => setStep("review")}>
                    {tCommon("continue")}
                  </Button>
                ) : null}
                {step === "review" && lastStep !== "review" ? (
                  <Button variant="primary" isDisabled={pending || !reviewReady} onPress={() => setStep("access")}>
                    {tCommon("continue")}
                  </Button>
                ) : null}
                {step === lastStep ? (
                  <Button variant="primary" onPress={() => create(close)} isPending={saving} isDisabled={!reviewReady || pending}>
                    {({ isPending }) => (
                      <>
                        {isPending ? <Spinner color="current" size="sm" /> : null}
                        {extend ? t("build.addTools", { count: chosen.length }) : t("builder.create")}
                      </>
                    )}
                  </Button>
                ) : null}
              </Modal.Footer>
            </>
          )}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
