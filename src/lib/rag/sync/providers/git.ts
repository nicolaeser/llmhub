import { contentTypeFor, listOf, numberOf, pathSegments, recordOf, relativeTo, textOf, trimSlashes, urlSegment } from "@/lib/rag/sync/files";
import { SyncError, jsonOf } from "@/lib/rag/sync/http";
import type { BrowseEntry, ConnectorContext, JsonState, SyncConnector, SyncItem } from "@/types/knowledge-sync";

const BROWSE_LIMIT = 100;
const TREES_PER_PAGE = 20;
const GITLAB_PAGE = 100;
const MAX_TREE_QUEUE = 5000;

type Flavor = "github" | "gitlab";

function flavorOf(ctx: ConnectorContext): Flavor {
  return textOf(ctx.connection.config.flavor) === "gitlab" ? "gitlab" : "github";
}

export function gitApiBase(config: Record<string, unknown>): string {
  const base = textOf(config.baseUrl).trim().replace(/\/+$/, "");
  if (textOf(config.flavor) === "gitlab") return base ? (base.endsWith("/api/v4") ? base : `${base}/api/v4`) : "https://gitlab.com/api/v4";
  return base ? (base.endsWith("/api/v3") ? base : `${base}/api/v3`) : "https://api.github.com";
}

async function headers(ctx: ConnectorContext, accept?: string): Promise<Record<string, string>> {
  const token = ctx.connection.authType === "oauth" ? await ctx.accessToken() : (ctx.connection.secret.token ?? "");
  if (flavorOf(ctx) === "gitlab") return { authorization: `Bearer ${token}`, accept: accept ?? "application/json" };
  return {
    authorization: `Bearer ${token}`,
    accept: accept ?? "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "llmhub-knowledge-sync",
  };
}

function repoPath(repo: string): string {
  const parts = repo.split("/");
  if (parts.length < 2) throw new SyncError("SYNC_NOT_FOUND");
  return parts.map(urlSegment).join("/");
}

function projectPath(repo: string): string {
  repoPath(repo);
  return encodeURIComponent(repo);
}

async function getJson(ctx: ConnectorContext, url: string): Promise<unknown> {
  const response = await ctx.http.request(url, { headers: await headers(ctx) });
  const parsed = response.json();
  if (parsed === null) throw new SyncError("CONNECTION_RESPONSE_INVALID", response.status);
  return parsed;
}

async function githubCommit(ctx: ConnectorContext, repo: string, ref: string): Promise<{ sha: string; tree: string }> {
  const base = gitApiBase(ctx.connection.config);
  let branch = ref;
  if (!branch) branch = textOf(recordOf(await getJson(ctx, `${base}/repos/${repoPath(repo)}`)).default_branch);
  const url = new URL(`${base}/repos/${repoPath(repo)}/commits`);
  url.searchParams.set("sha", branch);
  url.searchParams.set("per_page", "1");
  const [commit] = listOf(await getJson(ctx, url.toString()));
  const tree = textOf(recordOf(recordOf(commit?.commit).tree).sha);
  if (!commit || !tree) throw new SyncError("SYNC_NOT_FOUND");
  return { sha: textOf(commit.sha), tree };
}

function githubItem(entry: Record<string, unknown>, fullPath: string, prefix: string): SyncItem | null {
  if (textOf(entry.type) !== "blob") return null;
  const base = trimSlashes(prefix);
  if (base && fullPath !== base && !fullPath.startsWith(`${base}/`)) return null;
  const name = fullPath.split("/").pop() ?? fullPath;
  return {
    externalId: fullPath,
    path: relativeTo(base, fullPath) || name,
    name,
    version: textOf(entry.sha),
    size: numberOf(entry.size),
    contentType: contentTypeFor(name),
    title: name,
    ref: { sha: textOf(entry.sha) },
  };
}

async function githubPage(ctx: ConnectorContext, source: Record<string, unknown>, state: JsonState) {
  const base = gitApiBase(ctx.connection.config);
  const repo = textOf(source.repo);
  const prefix = textOf(source.path);
  const saved = recordOf(state);
  const items: SyncItem[] = [];
  if (state === null) {
    const commit = await githubCommit(ctx, repo, textOf(source.ref));
    const tree = jsonOf(
      await ctx.http.request(`${base}/repos/${repoPath(repo)}/git/trees/${urlSegment(commit.tree)}?recursive=1`, {
        headers: await headers(ctx),
        maxBytes: 64 * 1024 * 1024,
      }),
    );
    if (tree.truncated !== true) {
      for (const entry of listOf(tree.tree)) {
        const item = githubItem(entry, textOf(entry.path), prefix);
        if (item) items.push(item);
      }
      return { items, next: null };
    }
    return { items, next: { queue: [{ sha: commit.tree, path: "" }] } };
  }
  const queue = listOf(saved.queue).map((entry) => ({ sha: textOf(entry.sha), path: textOf(entry.path) }));
  const scope = trimSlashes(prefix);
  for (let n = 0; n < TREES_PER_PAGE && queue.length; n++) {
    const next = queue.shift()!;
    const tree = jsonOf(
      await ctx.http.request(`${base}/repos/${repoPath(repo)}/git/trees/${urlSegment(next.sha)}`, { headers: await headers(ctx) }),
    );
    for (const entry of listOf(tree.tree)) {
      const fullPath = next.path ? `${next.path}/${textOf(entry.path)}` : textOf(entry.path);
      if (textOf(entry.type) === "tree") {
        const relevant = !scope || scope === fullPath || scope.startsWith(`${fullPath}/`) || fullPath.startsWith(`${scope}/`);
        if (relevant && queue.length < MAX_TREE_QUEUE) queue.push({ sha: textOf(entry.sha), path: fullPath });
        continue;
      }
      const item = githubItem(entry, fullPath, prefix);
      if (item) items.push(item);
    }
  }
  return { items, next: queue.length ? { queue } : null };
}

async function gitlabProject(ctx: ConnectorContext, repo: string): Promise<{ id: string; branch: string }> {
  const base = gitApiBase(ctx.connection.config);
  const project = recordOf(await getJson(ctx, `${base}/projects/${projectPath(repo)}`));
  return { id: projectPath(repo), branch: textOf(project.default_branch) };
}

async function gitlabPage(ctx: ConnectorContext, source: Record<string, unknown>, state: JsonState) {
  const base = gitApiBase(ctx.connection.config);
  const repo = textOf(source.repo);
  const prefix = trimSlashes(textOf(source.path));
  const saved = recordOf(state);
  const page = typeof saved.page === "number" ? saved.page : 1;
  const ref = textOf(saved.ref) || textOf(source.ref) || (await gitlabProject(ctx, repo)).branch;
  const url = new URL(`${base}/projects/${projectPath(repo)}/repository/tree`);
  url.searchParams.set("recursive", "true");
  url.searchParams.set("per_page", String(GITLAB_PAGE));
  url.searchParams.set("page", String(page));
  url.searchParams.set("ref", ref);
  if (prefix) url.searchParams.set("path", prefix);
  const response = await ctx.http.request(url.toString(), { headers: await headers(ctx) });
  const entries = listOf(response.json());
  const items = entries
    .filter((entry) => textOf(entry.type) === "blob")
    .map((entry): SyncItem => {
      const fullPath = textOf(entry.path);
      const name = textOf(entry.name) || (fullPath.split("/").pop() ?? fullPath);
      return {
        externalId: fullPath,
        path: relativeTo(prefix, fullPath) || name,
        name,
        version: textOf(entry.id),
        size: null,
        contentType: contentTypeFor(name),
        title: name,
        ref: { sha: textOf(entry.id) },
      };
    });
  const nextPage = Number(response.headers.get("x-next-page") ?? "");
  const more = Number.isInteger(nextPage) && nextPage > page ? nextPage : entries.length === GITLAB_PAGE ? page + 1 : 0;
  return { items, next: more ? { page: more, ref } : null };
}

export const gitConnector: SyncConnector = {
  provider: "git",
  delta: false,
  minIntervalMs: 0,

  async test(ctx) {
    const user = recordOf(await getJson(ctx, `${gitApiBase(ctx.connection.config)}/user`));
    const account = textOf(user.login) || textOf(user.username);
    if (!account) throw new SyncError("CONNECTION_RESPONSE_INVALID");
    return { account, detail: flavorOf(ctx) };
  },

  async browse(ctx, location) {
    const base = gitApiBase(ctx.connection.config);
    const gitlab = flavorOf(ctx) === "gitlab";
    const repo = location.repo ?? "";
    if (!repo) {
      const url = gitlab
        ? `${base}/projects?membership=true&simple=true&order_by=last_activity_at&per_page=${BROWSE_LIMIT}`
        : `${base}/user/repos?sort=updated&per_page=${BROWSE_LIMIT}`;
      return listOf(await getJson(ctx, url)).map((entry): BrowseEntry => {
        const name = gitlab ? textOf(entry.path_with_namespace) : textOf(entry.full_name);
        const ref = textOf(entry.default_branch);
        return { id: name, name, kind: "repo", hint: ref, config: { repo: name, ref, path: "" }, browsable: true };
      });
    }
    const path = trimSlashes(location.path ?? "");
    const ref = location.ref ?? "";
    let entries: Record<string, unknown>[];
    if (gitlab) {
      const url = new URL(`${base}/projects/${projectPath(repo)}/repository/tree`);
      url.searchParams.set("per_page", String(BROWSE_LIMIT));
      if (path) url.searchParams.set("path", path);
      if (ref) url.searchParams.set("ref", ref);
      entries = listOf(await getJson(ctx, url.toString())).filter((entry) => textOf(entry.type) === "tree");
    } else {
      const url = new URL(`${base}/repos/${repoPath(repo)}/contents/${pathSegments(path).map(encodeURIComponent).join("/")}`);
      if (ref) url.searchParams.set("ref", ref);
      entries = listOf(await getJson(ctx, url.toString())).filter((entry) => textOf(entry.type) === "dir");
    }
    return entries.slice(0, BROWSE_LIMIT).map((entry): BrowseEntry => {
      const full = textOf(entry.path);
      return { id: full, name: textOf(entry.name) || full, kind: "folder", hint: full, config: { repo, ref, path: full }, browsable: true };
    });
  },

  async listPage(ctx, source, state) {
    return flavorOf(ctx) === "gitlab" ? gitlabPage(ctx, source, state) : githubPage(ctx, source, state);
  },

  async fetch(ctx, source, item) {
    const base = gitApiBase(ctx.connection.config);
    const repo = textOf(source.repo);
    const sha = urlSegment(item.ref.sha ?? item.version);
    const url =
      flavorOf(ctx) === "gitlab"
        ? `${base}/projects/${projectPath(repo)}/repository/blobs/${sha}/raw`
        : `${base}/repos/${repoPath(repo)}/git/blobs/${sha}`;
    const response = await ctx.http.request(url, {
      headers: await headers(ctx, flavorOf(ctx) === "gitlab" ? "*/*" : "application/vnd.github.raw+json"),
      maxBytes: ctx.fileBytes,
    });
    return { payload: response.bytes, filename: item.name, contentType: item.contentType, title: item.title };
  },
};
