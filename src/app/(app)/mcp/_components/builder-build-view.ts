import type {
  McpBuildStatus,
  McpBuildView,
  McpCoverage,
  McpJevCategory,
  McpJevSeverity,
  McpOperation,
  McpOperationStatus,
  McpReviewStatus,
  McpReviewSummary,
} from "@/types/mcp-build";

export const BUILD_POLL_MS = 2_000;
export const COVERAGE_PAGE = 50;

export type CoverageFilter = "all" | McpOperationStatus | "unresolved";

const OPEN: ReadonlySet<McpBuildStatus> = new Set(["waiting", "queued", "indexing", "drafting"]);
const BUSY: ReadonlySet<McpBuildStatus> = new Set(["queued", "indexing", "drafting"]);

export function buildOpen(status: McpBuildStatus): boolean {
  return OPEN.has(status);
}

export function buildBusy(status: McpBuildStatus): boolean {
  return BUSY.has(status);
}

export function buildColor(status: McpBuildStatus): "accent" | "success" | "danger" | "warning" | "default" {
  if (status === "done") return "success";
  if (status === "failed") return "danger";
  if (status === "cancelled") return "warning";
  if (status === "waiting") return "default";
  return "accent";
}

export function operationColor(status: McpOperationStatus): "success" | "warning" | "danger" | "default" {
  if (status === "covered") return "success";
  if (status === "skipped") return "warning";
  if (status === "failed") return "danger";
  return "default";
}

export function buildMeter(build: McpBuildView): { value: number; max: number; indeterminate: boolean } {
  const { phase, done, total } = build.progress;
  if (!buildOpen(build.status)) return { value: 1, max: 1, indeterminate: false };
  if ((phase === "index" || phase === "draft" || phase === "review") && total > 0)
    return { value: Math.min(done, total), max: total, indeterminate: false };
  return { value: 0, max: 1, indeterminate: true };
}

export function crawlCounts(build: McpBuildView): { found: number; indexed: number; failed: number; skipped: number } {
  const stats = build.crawl?.stats;
  return {
    found: stats?.found ?? 0,
    indexed: stats?.indexed ?? 0,
    failed: stats?.failed ?? 0,
    skipped: stats?.skipped ?? 0,
  };
}

export function canRetryPages(build: McpBuildView): boolean {
  return (
    build.docsStored &&
    !buildBusy(build.status) &&
    build.crawl?.status !== "running" &&
    build.crawl?.status !== "queued" &&
    crawlCounts(build).failed > 0
  );
}

export function canRetryOperations(build: McpBuildView): boolean {
  return build.docsStored && !buildOpen(build.status) && (build.coverage?.failed ?? 0) > 0;
}

export function operationMatches(operation: McpOperation, filter: CoverageFilter, needle: string): boolean {
  if (filter === "unresolved" ? operation.review?.status !== "unresolved" : filter !== "all" && operation.status !== filter) return false;
  if (!needle) return true;
  const text = `${operation.method} ${operation.path} ${operation.title} ${operation.tool} ${operation.reason}`.toLowerCase();
  return text.includes(needle);
}

export function coverageRows(coverage: McpCoverage, filter: CoverageFilter, search: string): McpOperation[] {
  const needle = search.trim().toLowerCase();
  return coverage.operations.filter((operation) => operationMatches(operation, filter, needle));
}

export function sourceLabel(source: McpOperation["sources"][number]): string {
  const page = source.url.replace(/^https?:\/\//, "");
  return `${page}${source.anchor ? `#${source.anchor}` : ""}`;
}

export function reviewColor(status: McpReviewStatus): "success" | "accent" | "warning" | "default" {
  if (status === "passed") return "success";
  if (status === "fixed") return "accent";
  if (status === "unresolved") return "warning";
  return "default";
}

export function severityColor(severity: McpJevSeverity): "danger" | "warning" | "default" {
  if (severity === "blocker") return "danger";
  if (severity === "major") return "warning";
  return "default";
}

export function reviewCategories(summary: McpReviewSummary): { category: McpJevCategory; count: number }[] {
  return Object.entries(summary.categories)
    .flatMap(([category, count]) => (typeof count === "number" && count > 0 ? [{ category: category as McpJevCategory, count }] : []))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
}

export function reviewedTotal(summary: McpReviewSummary): number {
  return summary.passed + summary.fixed + summary.unresolved + summary.unreviewed;
}
