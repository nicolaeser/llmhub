export function supportsMlDsa(algorithm: "ML-DSA-44" | "ML-DSA-65" | "ML-DSA-87"): boolean {
  try {
    const subtle = globalThis.SubtleCrypto;
    return Boolean(subtle && "supports" in subtle && typeof subtle.supports === "function" && subtle.supports("verify", algorithm));
  } catch {
    return false;
  }
}
