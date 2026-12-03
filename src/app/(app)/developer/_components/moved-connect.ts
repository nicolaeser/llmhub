const VECTOR_STORE_ID = /^vs_[A-Za-z0-9_-]{1,64}$/;

export function movedConnectTarget(params: URLSearchParams): string | null {
  const tab = params.get("tab");
  if (tab !== null && tab !== "connect") return null;
  const mode = params.get("mode");
  if (mode === "mcp") return "/mcp";
  if (mode !== "knowledge") return null;
  const store = params.get("store");
  const target = new URLSearchParams({ connect: "kb" });
  if (store && VECTOR_STORE_ID.test(store)) target.set("store", store);
  return `/mcp?${target.toString()}`;
}
