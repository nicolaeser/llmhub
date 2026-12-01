# Knowledge bases

Load when changing knowledge bases: `src/lib/rag/`, `src/lib/mcp/knowledge-tools.ts`, the `/knowledge` console, `/api/v1/vector_stores`, `file_search`, the vector database, web crawl or sync sources, or the knowledge sweep jobs.

## Model

- A knowledge base is a `VectorStore` (`vs_…`). Documents are `VectorStoreFile` rows over a `StoredObject`; `origin` is `file`, `text`, `url`, or `sync`, `folderId` places it in a nested `KnowledgeFolder`, `sourceId` ties it to the `KnowledgeSource` (crawl or sync) that keeps it current. Chunks with float32 embeddings and term bags live in `VectorChunk` in the main database; that copy is authoritative.
- Storage use is `VectorStoreFile.bytes` (raw document) plus `usageBytes` (index). Limits apply globally, per company (`KnowledgePolicy`), per knowledge base (`VectorStore.storageLimitMb`, platform default), and per user by `createdBy` (`src/lib/rag/limits.ts`). Checks are soft: parallel uploads can overshoot slightly.
- Ingest runs as the store, not the uploader (`storePrincipal`, `ingestBy.kind: "store"`): project stores book spend to the project, company stores to the company, and a blocked uploader no longer stalls ingest.
- Ingest generations: `VectorStoreFile.generation` starts random and increments on every re-attach. A drain checks its generation on claim, every lease renewal, the chunk write, and finish, so a superseded drain never writes or deletes chunks (`src/lib/rag/ingest.ts`). The vector mirror is written only after the chunk transaction commits, because the mirror re-reads committed rows.
- Changing expiry counts from now; attach, completed ingest, removal, and folder changes count as activity.

## Access

- Console: `knowledge:read` / `knowledge:manage` through `requireKnowledge` (`src/lib/rag/access.ts`). `adoptKnowledgePermissions` (`src/lib/bootstrap/knowledge-permissions.ts`) gave roles holding `tenancy:*` the matching permission once (marker `KNOWLEDGE_PERMISSIONS_ADOPTED`).
- Feature access: enterprise setting `knowledge.access` (`all` default or `selected`) plus per-company `KnowledgePolicy` (enable switch, limits, optional user list). A policy overrides the platform mode; the user list applies to console users (console pages, playground, connect guide). API keys, `file_search`, and MCP tools pass `assertKnowledgeEnabled(orgId)`.
- Governing access needs platform scope plus `knowledge:manage` and `settings:manage` (`canGovernKnowledge`).
- API keys own project, person, or user stores and read company-wide stores of their company; company stores are read-only for keys.

## Agent access

- OpenAI: `/api/v1/vector_stores/**` and the Responses `file_search` hosted tool. With MCP tools in the same request, `file_search` runs as a virtual tool (`llmhub:file_search`) inside the MCP loop; `file_search`-only Responses keep their own loop. Chat Completions accepts the same tool as a hub extension (not with `n > 1`).
- MCP: `McpServer.kind = "knowledge"` (url `llmhub:knowledge`, spec `{ storeIds | "all", maxResults ≤ 20, allowRead }`), assigned like any MCP server. Tools `search_knowledge`, `list_knowledge_bases`, and, with `allowRead`, `list_documents` and `read_document`. The usable set is spec ∩ `readableStores(principal)` ∩ unexpired ∩ the caller's company; unknown and foreign ids answer the same "not found". Calls need the key's `/v1/vector_stores` endpoint and bill under `mcp:knowledge`. Only platform admins create knowledge servers; they are never templates. `/api/v1/mcp` sends `structuredContent` only for protocol 2025-06-18 or newer.
- Playground: a standard `file_search` tool with up to 10 own-company stores; sources stream as `llmhub.playground.sources` events and are stripped from upstream requests.

## Vector database

- Optional `VECTOR_DATABASE_URL`, the compose `vector` service (`pgvector/pgvector:pg18`, `./vector-data`, reuses the `POSTGRES_*` values, `VECTOR_MEMORY_LIMIT`). It is a rebuildable mirror and needs no backup. The app manages it through its own `pg` pool (`src/lib/rag/vector-db/`), never Prisma: `kb_chunks_<dims>` with `halfvec` and HNSW up to 4000 dimensions, `kb_lexical` (GIN), `kb_files`, `kb_meta` (schema version 1), `kb_dims`; pgvector 0.8 or newer.
- Search uses the vector database per store only when every allowed file matches the main database (`indexedAt`, `chunkCount`); otherwise it falls back to the in-process search (`src/lib/rag/search.ts`, 256 MB index cache) and flags the store for repair. Breaker: one fatal or three failed queries open it for 30 s.
- Health (`ready`, `unconfigured`, `unreachable`, `extension_missing`, `backfilling`) drives the red dot on the Knowledge nav item and `vector-banner.tsx`.

## Sources

- Web crawl (`src/lib/rag/crawl/`): modes `single`, `sitemap`, `site`; config `{ mode, url, maxUrls ≤ 10000, maxDepth, include[], exclude[], respectRobots, includeSubdomains }`, schedule and auto remove/discover on the `KnowledgeSource` columns. User patterns are glob or regex; regex runs only on the linear-time NFA in `src/lib/rag/crawl/patterns.ts` and must never reach `RegExp`. Fetches go through `crawlTransport`: public addresses only, pinned DNS, every redirect re-checked, no cookies or credentials, user agent token `llmhubbot`, robots.txt per RFC 9309. Pages are removed automatically only after a complete, healthy run, or on 404/410.
- Sync (`src/lib/rag/sync/`): providers `s3`, `webdav`, `git`, `google_drive`, `onedrive`, `confluence`, `notion`, `wikijs`, all through `src/lib/rag/sync/http.ts` (SSRF guard per hop, credentials dropped on cross-origin redirects, budgets per run). A `KnowledgeConnection` belongs to one company and serves only that company's stores. It is listed, created, and signed in only from a knowledge base page, takes that store's company (`storeId` on list, create, and OAuth start), and the overview has no connection list; its secret is sealed (`sealedSecret`) and never appears in views or audit. Changing a secret-bound field (address, provider, user, client id, tenant) requires the secret again. `config.internal` (private addresses) is settable only by platform admins. OAuth state, PKCE verifier, user, session, company, and the starting store live inside the sealed secret for 10 minutes and are consumed once; the redirect URI is `NEXT_PUBLIC_APP_URL` + `/internal-api/knowledge/connections/oauth/callback`, which returns to `/knowledge/<storeId>?connection=…` of that store (`/knowledge` when the state does not match).
- Sources run from the maintenance sweep with leases (`src/lib/rag/sources.ts`); runs checkpoint their cursor when a time budget ends. A failed run on a `manual` schedule does not retry by itself.
