export const API_PREFIX = "/api";
export const SUBSCRIPTION_PREFIX = `${API_PREFIX}/subscription`;
export const MANAGEMENT_PREFIX = `${API_PREFIX}/mgmt`;
export const APP_API_PREFIX = `${API_PREFIX}/app/v1`;

export const CONNECT_PREFIX = `${API_PREFIX}/connect`;

const GATEWAY_ROOTS = [SUBSCRIPTION_PREFIX, CONNECT_PREFIX, "/subscription", API_PREFIX] as const;

export function gatewayPath(pathname: string): string {
  const root = GATEWAY_ROOTS.find((prefix) => pathname.startsWith(`${prefix}/v1/`));
  return root ? pathname.slice(root.length) : pathname;
}
