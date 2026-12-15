export const SYSTEM_ONE_OPT_INS: readonly string[] = [
  "typesafe-danger-zone-images",
  "typesafe-danger-zone-long-context",
];

export function systemOneHeaders(headers: Headers): Record<string, string> {
  const allowed: Record<string, string> = {};
  for (const header of SYSTEM_ONE_OPT_INS) {
    if (headers.get(header) === "true") allowed[header] = "true";
  }
  return allowed;
}
