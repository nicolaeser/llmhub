# LLM Hub Connect

Load when changing hub-to-hub account sharing: `src/lib/connect/`, `/api/connect/v1`, mirrored subscription accounts, the Connect tab of `/providers`, or the `connect_links` sweep job.

## Why it exists

Operators share subscription accounts with another LLM Hub (a friend, a second team) without handing over the sign-in. A plain API-key provider pointed at the other hub would hide the accounts behind one opaque upstream: no per-account limits, no account switching at a limit, no per-account statistics on either side. Connect therefore mirrors each shared account as its own subscription account on the connected hub and meters it separately on the sharing hub.

## Terms

- Sharing hub: owns the sign-in and talks to the vendor. One `ConnectShare` per invite, with its accounts in `ConnectShareAccount`.
- Connected hub: uses the accounts. One `ConnectLink` per joined invite and one `ProviderConnection` of the original kind per shared account, marked by a `ConnectAccount` row (`linkId`, `remoteId`, masked `account`, `plan`, `status`). Such a provider is a mirrored account.
- Reserve: `ConnectShare.usageCeiling` (10 to 100, `CONNECT_MIN_CEILING` / `CONNECT_MAX_CEILING` in `src/lib/connect/protocol.ts`) is the percentage of every limit window the connected hub may use; the console shows `100 - usageCeiling` as the reserve.

## Decisions

- A mirrored account has a `ConnectAccount` and never a `ProviderLogin`. Everything that needs a vendor token (sign-in, relink, token refresh, model discovery, limit reads, banked resets, kickoffs) must branch on `provider.connect` or `viaConnect(dep)` (`src/lib/gateway/upstreams/connect.ts`) and leave the account to the sharing hub.
- The connected hub sends upstream model ids, not aliases. The sharing hub maps the id to one of its own aliases that serves this model on this account and pins both, so its catalog names never leak into the protocol and its routing cannot move the request to another account.
- The sharing hub meters every share on an ownerless `VirtualKey` (`LLM Hub Connect: <label>`, no user, project, or member, `logContent: false`). Budgets, rate limits, model lists, expiry, and request logs of a share are that key's, so no second metering path exists. Key management may set those and pause the key, but `rotateKey`, `revokeKey`, and binding the key to a project or person answer `CONNECT_SHARE_KEY` (`src/lib/keys/manage.ts`): a rotated key would be a second secret next to the invite, a deleted key would cascade the share away without its audit entry, and a bound key no longer loads in `shareKeyPrincipal`.
- The owner sees what a connected hub used, but never live: requests on `/api/connect/v1` are not tracked as running (`trackRequest` skips `principal.connect`), announce no live row, and are left out of the Logs live stream and the Live tab pulse (`OUTSIDE_CONNECT`, `src/lib/gateway/request-logs/request-log-query.ts`). They still appear in the request list after a reload, in usage, and in the share's statistics.
- Deleting a share deletes everything metered on its key: request logs with their content and attachment references, spend events, `UsageDaily` and `UsageLabelDaily` rows, budget holds, and temporary budgets (`purgeShareActivity`, `src/lib/connect/share-purge.ts`). Requests still in flight can write after the key is gone, so the maintenance sweep step `connect_share_purge` (`purgeLateShareActivity`) purges the keys of shares deleted in the last hour again, found through their `connect_share.delete` audit entries. The audit log itself and request logs already copied to the S3 log archive stay.
- An invite works once. The connected hub exchanges it at `POST claim` for a secret of its own (`claimConnectShare`, `src/lib/connect/share-claim.ts`), and only that secret opens the other routes. The sharing hub stores both as `digest` only (`ConnectShare.tokenHash` for the invite, `secretHash` for the secret); the connected hub keeps the secret sealed in `ConnectLink.token` and the invite only as `inviteHash`, for `CONNECT_DUPLICATE`. The first request with the secret sets `confirmedAt` (`authenticateConnect`). Until then a repeated claim replaces the secret, so a join whose answer got lost can be retried; afterwards every claim answers 409 `invite_already_used` and records the caller as `refusedAt` / `refusedPeer`, at most once a minute per caller, with the audit action `connect_share.claim_refused`. A leaked invite therefore opens nothing once the intended hub has joined, and a hub that came first is visible on the share. Renewing the invite clears the secret and the claim, which cuts off the connected hub until it joins with the new invite.
- Shared limits never carry credits, reset credits, or extra usage (`sharedLimits` in `src/lib/connect/share-state.ts`, dropped again on receipt in `stateOf`, `src/lib/connect/link-client.ts`); a connected hub cannot spend the owner's banked resets.

## Wire protocol (version 1)

- Mount `src/app/api/connect/v1/`: `POST claim` (invite in, `{ protocol, secret }` out, `cache-control: no-store`), `GET state`, `POST chat/completions`, `POST messages`, `POST messages/count_tokens`. Handlers come from `src/lib/gateway/endpoints/connect-routes.ts`.
- Bearer `lhc_` plus 43 URL-safe characters (`isConnectToken`). Headers: `x-llmhub-connect-account` (the sharing hub's provider id, required on model calls), `x-llmhub-connect-hub` and `x-llmhub-connect-version` (shown to the owner as the peer, printable ASCII only).
- Invite: `<NEXT_PUBLIC_APP_URL>/#connect=<token>` (`connectInvite`, `parseConnectInvite`). The token sits in the fragment so it never reaches a server log when the link is opened.
- `state` answers `connectStateSchema` (`src/schemas/connect.ts`): protocol, hub name and version, share `enabled` and `usageCeiling`, and per account the kind, masked account, plan, status (`active`, `paused`, `expired`), limits scaled to the ceiling (`sharedWindow`), and the discovered models that an enabled group routes on that account and the share key permits. A connected hub refuses a higher `protocol` with `CONNECT_INCOMPATIBLE`; add fields compatibly and raise `CONNECT_PROTOCOL` only for breaking changes.

## Sharing hub request path

1. `gateConnectRequest` (`src/lib/gateway/access/connect-gate.ts`) resolves the share by the hash of its secret (cached 5 s, `forgetConnectShares`), loads the key with `shareKeyPrincipal` (only ownerless keys), refuses a paused share (403 `key_paused`) and an account outside the share (403 `account_not_assigned`), sets `principal.connect` (`ConnectScope`), and continues with `admitRequest(…, "subscription")`, the part `gateRequest` shares with it.
2. `connectRequest` (`connect-routes.ts`, the `prepare` step of `ScreenOptions`) picks the serving alias (`servingAliases`, cached 15 s per account and model, misses not cached, expiry only, `forgetConnectRoutes` for tests; plain strategies before `fast` and `priority`), checks it against the key (`modelPermitted`), enforces the reserve (`allowWithinCeiling` with `ceilingReset`, `src/lib/gateway/routing/quota.ts`: 429 `rate_limit_exceeded` with the reset time), and removes caller `fallbacks`.
3. Routing then allows only `principal.connect.accountId` (`sharedAccountId`, `src/lib/gateway/routing/account-access.ts`) and only deployments of the requested upstream model (`sharedModel` in `src/lib/gateway/dispatch/chat.ts`). A connect principal never spills to the API pool and never gets MCP tools.

## Connected hub request path

- `loadGroup` (`src/lib/gateway/routing/runtime.ts`) does not join `ConnectAccount`. `attachConnectAccounts` (`src/lib/gateway/routing/connect-accounts.ts`) fills `provider.connect` from a process-wide index of all mirrored accounts (5 s, one shared load for parallel requests, `forgetConnectAccounts`), and only for sign-in providers without a login, so hubs without Connect pay nothing. An invalidation while a load is in flight discards that load's result, so a pause or unshare written by a sync is never cached over.
- `deploymentAuth` returns `connectAuth` (link token cached 10 s, `forgetConnectLink`). `src/lib/gateway/dispatch/upstream.ts` sends hub requests through `connectUrl` / `connectHeaders`, leaves the body and the answer in the client wire format, forwards the service mode of the request or group as `service_tier` (`withHubServiceMode`), and sets `redirect: "error"`.
- A paused or expired mirrored account counts as not signed in. When every allowed deployment is such an account, `acquireGroup` throws `ERR_WITHHELD` (503 `no_provider_key`, "the hub that shares this account has paused it or no longer shares it") instead of the sign-in message.
- A connection failure cools a mirrored deployment at once for `COOLDOWN_MS` (`markConnectionFailure`), because an unreachable hub fails every account behind it. Rotating failures and connection failures also call `nudgeConnectLink` (at most every 30 s per link), which syncs the link outside the request.
- An error chunk inside a relayed stream from a hub becomes `GateError(502)`.

## Sync

- Sweep job `connect_links` (`src/worker/jobs.ts`) runs `syncDueConnectLinks`: links not checked for `CONNECT_SYNC_MS` (50 s), revoked ones every 15 minutes, 20 per sweep, four at a time, each under the lease `connect_link_sync:<id>`. The console's Sync now, the limits refresh of a mirrored account, and Refresh all run the same sync.
- Joining (`joinConnectLink`) checks the URL, `CONNECT_SELF`, and `CONNECT_DUPLICATE` before it claims (`claimConnectInvite`, `src/lib/connect/link-client.ts`), then reads the state with the new secret, which confirms the claim, and only then creates the link. `readConnectState` and `claimConnectInvite` use `guardedFetch` (the MCP URL guard: HTTPS and public addresses unless the link is `internal`) and a 20 s timeout; the state is capped at 8 MB. 401 marks the link `revoked` and its accounts `expired`; other failures mark it `error` and keep the accounts.
- `applyConnectState` creates, updates, and removes mirrored accounts from `connectSyncPlan`, stores limits with `storeSharedLimits`, and schedules catalog tasks. New accounts get `newModels: "active"`, because a connected hub usually has no model groups yet. Status, limits, and removals apply on every sync; a changed model list is written at most every `CONNECT_MODELS_GAP_MS` (10 minutes) per account, so a flapping list cannot keep the catalog rebuilding.
- Removing a link or an unshared account goes through `removeProviderConnection`, like deleting a provider.

## Trust

- The sharing hub exposes only the shared accounts and the models they already route, and only to the hub that claimed the invite first. Connect tokens are refused on `/api/v1` and `/api/subscription/v1` (`authenticateBearer`), no other mount knows them, and API keys are refused on `/api/connect/v1`.
- The connected hub trusts the sharing hub like a provider: it sends prompts and takes answers, limits, and the model list from it. The model list could name another vendor's model. For kinds with one vendor the catalog refuses that join (`groupMatch` with `vendorsCompatible`, `src/lib/gateway/catalog/model-catalog.ts`). Kinds that serve several vendors (`antigravity`, `devin`) and operator-made groups without a vendor have no such check, by design; the README tells operators to join only hubs they trust.
- State and request URLs come from the invite, so every fetch stays behind the URL guard or `redirect: "error"`.

## Console

- Connect tab of `/providers` (`src/app/(app)/providers/_components/connect-tab.tsx`, dialogs `connect-share-dialog.tsx`, `connect-join-dialog.tsx`, `connect-invite-dialog.tsx`, pure view helpers in `connect-view.ts`), services in `src/lib/connect/shares.ts` and `src/lib/connect/links.ts`, page data `loadConnectPage`. Reading needs `providers:read`, every change `providers:manage`; creating a share and renewing its token also need a step-up code. A share reads as waiting until its claim is confirmed (`shareState`), and a refused claim shows on its card with the caller's hub name and time. The tab keeps shares and links in local state, updates them from each action's returned view, and calls `onAccountsChanged` so the page reloads its provider list after a join, sync, or removal changed the mirrored accounts.
- Mirrored accounts appear among the subscription accounts with their link label. Their menu offers details, refresh, edit, access, pause or resume, and import; sign-in, relink, and delete are refused with `CONNECT_ACCOUNT`, and the edit dialog shows a notice instead of the sign-in panel.
- Usage covers `CONNECT_USAGE_DAYS` (7) and is grouped from `RequestLog` (`src/lib/connect/usage.ts`): per share key and account on the sharing hub, per mirrored account on the connected hub.
- Audit actions: `connect_share.create`, `.update`, `.token_renew`, `.claim`, `.claim_refused`, `.delete`, `connect_link.create`, `.update`, `.delete`, `.account_added`, `.account_removed`.

## Limits

- Only chat completions, Messages, and token counting cross hubs. Responses on the connected hub still works, because `src/lib/gateway/endpoints/responses-route.ts` runs on `dispatchChat` / `streamChat`; any other upstream path on a mirrored account answers 400 `unsupported_endpoint` (`connectUrl`).
- The caches are per process. A change on another replica is seen after at most 5 s (share, mirrored-account index), 10 s (link token), or 15 s (serving aliases).
- A hub cannot join its own invite (`CONNECT_SELF`) or the same invite twice (`CONNECT_DUPLICATE`), and an invite another hub already used answers `CONNECT_INVITE_USED`.

## Validation

`src/tests/connect-protocol.test.ts` (tokens, invites, masking), `src/tests/connect-gateway.test.ts` (both request paths against each other, reserve, pause, revoke, isolation, caches), `src/tests/connect-view.test.ts`, `src/tests/integration/connect.test.ts` (sync, claim, and renewal against the real database), and the vendor rule in `src/tests/model-catalog.test.ts`.
