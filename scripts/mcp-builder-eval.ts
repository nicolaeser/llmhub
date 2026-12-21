import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { turnOf } from "@/lib/mcp/builder-agent";
import { scoreBuild, scoreLine, type EvalScore } from "@/lib/mcp/builder-eval";
import {
  draftEvalDocs,
  evalDocsPages,
  evalInventory,
  importEvalSpecs,
  inventoryProduced,
  type EvalCase,
  type EvalReviewOptions,
  type EvalSource,
} from "@/lib/mcp/builder-eval-run";
import { DEFAULT_REVIEW_ROUNDS } from "@/schemas/mcp-build";
import type { JsonMap } from "@/types/gateway";
import type { McpBuilderComplete } from "@/types/mcp";

const FIXTURES = path.join(process.cwd(), "src/tests/fixtures/mcp-builder-eval");
const MODEL_TIMEOUT_MS = 180_000;

type Row = { case: string; mode: string; score: EvalScore | null; note: string };

function argValue(name: string): string {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? "";
}

function loadCase(dir: string): EvalCase {
  const raw = JSON.parse(readFileSync(path.join(dir, "expected.json"), "utf8")) as JsonMap;
  const sources = (raw.sources as { file: string; url?: string }[]).map<EvalSource>((source) => ({
    file: source.file,
    text: readFileSync(path.join(dir, source.file), "utf8"),
    url: source.url ?? "",
  }));
  return {
    name: path.basename(dir),
    kind: raw.kind === "docs" ? "docs" : "spec",
    description: typeof raw.description === "string" ? raw.description : "",
    address: typeof raw.address === "string" ? raw.address : "",
    sources,
    expected: raw.expected as EvalCase["expected"],
  };
}

function modelComplete(override = ""): McpBuilderComplete | null {
  const baseUrl = (process.env.MCP_EVAL_BASE_URL ?? "").replace(/\/+$/, "");
  const model = override || (process.env.MCP_EVAL_MODEL ?? "");
  if (!baseUrl || !model) return null;
  const key = process.env.MCP_EVAL_API_KEY ?? "";
  return async (messages, tools, options) => {
    const body: JsonMap = { model, messages };
    if (tools?.length) body.tools = tools;
    if (options?.responseFormat && !tools?.length) body.response_format = options.responseFormat;
    const send = async (payload: JsonMap) =>
      fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      });
    let response = await send(body);
    if (response.status === 400 && body.response_format) {
      delete body.response_format;
      response = await send(body);
    }
    if (!response.ok) throw new Error(`MODEL_HTTP_${response.status}`);
    const json = (await response.json()) as JsonMap;
    const usage = json.usage && typeof json.usage === "object" ? (json.usage as JsonMap) : {};
    return {
      ...turnOf(json, Boolean(tools?.length)),
      usage: { inputTokens: Number(usage.prompt_tokens) || 0, outputTokens: Number(usage.completion_tokens) || 0 },
    };
  };
}

function reviewOptions(complete: McpBuilderComplete | null): EvalReviewOptions | null {
  if (!complete || process.argv.includes("--no-review")) return null;
  const jevModel = process.env.MCP_EVAL_JEV_MODEL ?? "";
  const judge = jevModel ? modelComplete(jevModel) : complete;
  const rounds = Number(argValue("rounds")) || DEFAULT_REVIEW_ROUNDS;
  return judge ? { complete: judge, model: jevModel || (process.env.MCP_EVAL_MODEL ?? ""), rounds } : null;
}

async function runCase(entry: EvalCase, complete: McpBuilderComplete | null, review: EvalReviewOptions | null): Promise<Row[]> {
  if (entry.kind === "spec") {
    const produced = importEvalSpecs(entry.sources, entry.address);
    return [
      {
        case: entry.name,
        mode: "import",
        score: scoreBuild(produced, entry.expected),
        note: `${produced.documents} document(s), ${produced.formats.join("+") || "none"}`,
      },
    ];
  }
  const pages = evalDocsPages(entry.sources);
  const inventory = evalInventory(pages, entry.address);
  const rows: Row[] = [
    {
      case: entry.name,
      mode: "inventory",
      score: scoreBuild(inventoryProduced(inventory, entry.expected.baseUrl ?? ""), {
        ...entry.expected,
        auth: undefined,
        operations: entry.expected.operations.map(({ method, path: route }) => ({ method, path: route })),
      }),
      note: `${inventory.operations.length} operation(s) found without a model, operations only`,
    },
  ];
  if (!complete) {
    rows.push({
      case: entry.name,
      mode: "model",
      score: null,
      note: "skipped: set MCP_EVAL_BASE_URL and MCP_EVAL_MODEL (MCP_EVAL_API_KEY optional)",
    });
    return rows;
  }
  try {
    const produced = await draftEvalDocs(pages, entry.address, complete, "", review);
    const reviewed = produced.review
      ? `, Jev passed ${produced.review.passed} fixed ${produced.review.fixed} unresolved ${produced.review.unresolved} unreviewed ${produced.review.unreviewed}, findings ${JSON.stringify(produced.review.categories)}`
      : ", Jev off";
    rows.push({
      case: entry.name,
      mode: "model",
      score: scoreBuild(produced, entry.expected),
      note: `${produced.tools.length} tool(s)${reviewed}`,
    });
  } catch (err) {
    rows.push({ case: entry.name, mode: "model", score: null, note: `failed: ${err instanceof Error ? err.message : "error"}` });
  }
  return rows;
}

async function main(): Promise<void> {
  const only = argValue("case");
  const asJson = process.argv.includes("--json");
  const verbose = process.argv.includes("--findings");
  const dirs = readdirSync(FIXTURES)
    .map((name) => path.join(FIXTURES, name))
    .filter((dir) => statSync(dir).isDirectory() && (!only || path.basename(dir) === only))
    .sort();
  const complete = modelComplete();
  const rows: Row[] = [];
  const review = reviewOptions(complete);
  for (const dir of dirs) rows.push(...(await runCase(loadCase(dir), complete, review)));
  if (asJson) {
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }
  for (const row of rows) {
    const label = `${row.case}:${row.mode}`;
    process.stdout.write(`${row.score ? scoreLine(label, row.score) : label.padEnd(18)}  ${row.note}\n`);
    if (verbose && row.score) {
      for (const finding of row.score.findings)
        process.stdout.write(`    ${finding.category.padEnd(18)} ${finding.operation} ${finding.field}: ${finding.problem}\n`);
    }
  }
  const scored = rows.filter((row) => row.score);
  const mean = scored.reduce((sum, row) => sum + row.score!.score, 0) / Math.max(1, scored.length);
  const categories: Record<string, number> = {};
  for (const row of scored)
    for (const [category, count] of Object.entries(row.score!.categories)) categories[category] = (categories[category] ?? 0) + (count ?? 0);
  process.stdout.write(`\nmean score ${Math.round(mean * 1000) / 10}% over ${scored.length} run(s)\n`);
  if (Object.keys(categories).length) process.stdout.write(`findings by category ${JSON.stringify(categories)}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
