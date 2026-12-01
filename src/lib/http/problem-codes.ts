import type { ProblemCode, ProblemSpec } from "@/types/errors";

export const PROBLEMS = {
  BAD_REQUEST: { status: 400, title: "Bad request" },
  INVALID_JSON: { status: 400, title: "Request body must be valid JSON" },
  INVALID_PARAMETER: { status: 400, title: "Invalid query or path parameter" },
  MISSING_ID: { status: 400, title: "Missing identifier" },
  MISSING_PARAM: { status: 400, title: "Missing path parameter" },
  INVALID_PATH: { status: 400, title: "Invalid request path" },
  INVALID_TOKEN: { status: 400, title: "Invalid or expired token" },
  UNKNOWN_ENTITY_TYPE: { status: 400, title: "Unknown budget entity type" },
  ENTITY_REQUIRED: { status: 400, title: "Budget entity required" },
  UNAUTHORIZED: { status: 401, title: "Authentication required" },
  INVALID_API_KEY: { status: 401, title: "Invalid API key" },
  FORBIDDEN: { status: 403, title: "Permission denied" },
  PLATFORM_ONLY: { status: 403, title: "Only platform users can change this" },
  INVALID_SCOPE: { status: 403, title: "Requested permissions exceed your own" },
  SIGN_IN_DENIED: { status: 403, title: "Provider sign-in was declined" },
  SETUP_REQUIRED: { status: 403, title: "First administrator setup required" },
  REGISTRATION_DISABLED: { status: 403, title: "Registration is disabled" },
  NOT_FOUND: { status: 404, title: "Resource not found" },
  MARKUP_TARGET_NOT_FOUND: { status: 404, title: "Markup target not found" },
  USER_NOT_FOUND: { status: 404, title: "User not found" },
  UNKNOWN_ENDPOINT: { status: 404, title: "Unknown endpoint" },
  RESET_DISABLED: { status: 404, title: "Password reset is disabled" },
  CONFLICT: { status: 409, title: "Conflict with current state" },
  SIGN_IN_EXPIRED: { status: 409, title: "Provider sign-in expired; sign in again in the console" },
  SIGN_IN_OTHER_ACCOUNT: { status: 409, title: "The sign-in belongs to a different account than the one being relinked" },
  CONNECT_ACCOUNT: { status: 409, title: "This account is shared by another hub and managed there" },
  CONNECT_DUPLICATE: { status: 409, title: "This hub is already connected with that invite" },
  CONNECT_INVITE_USED: { status: 409, title: "The invite was already used by another hub" },
  CONNECT_SHARE_KEY: { status: 409, title: "This key meters a Connect share and is managed with that share" },
  CONNECT_REJECTED: { status: 409, title: "The other hub did not accept the connect invite" },
  ALIAS_EXISTS: { status: 409, title: "Alias already exists" },
  VARIANT_TAKEN: { status: 409, title: "A model already uses this variant alias" },
  EXTRA_NAME_TAKEN: { status: 409, title: "Another model already uses this name" },
  TEMPLATE_IN_USE: { status: 409, title: "Model template is used by API keys" },
  NAME_EXISTS: { status: 409, title: "Name already exists" },
  MARKUP_EXISTS: { status: 409, title: "A markup for this scope and model already exists" },
  HAS_CHILDREN: { status: 409, title: "Remove or move nested items first" },
  USER_EXISTS: { status: 409, title: "User already exists" },
  MEMBER_EXISTS: { status: 409, title: "A person with this email already exists in the company" },
  PAYLOAD_TOO_LARGE: { status: 413, title: "Request body is too large" },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, title: "Unsupported media type" },
  VALIDATION: { status: 422, title: "Validation failed" },
  ALIAS_REQUIRED: { status: 422, title: "Alias required" },
  ALIAS_RESERVED: { status: 422, title: "Alias is reserved" },
  EXTRA_NAME_INVALID: { status: 422, title: "Additional model names are invalid" },
  PRICE_WINDOWS_OVERLAP: { status: 422, title: "Price windows overlap" },
  TEAM_NOT_FOUND: { status: 422, title: "Referenced department not found" },
  ORG_NOT_FOUND: { status: 422, title: "Referenced company not found" },
  PROJECT_NOT_FOUND: { status: 422, title: "Referenced project not found" },
  MEMBER_NOT_FOUND: { status: 422, title: "Referenced person not found" },
  TEAM_NOT_IN_ORG: { status: 422, title: "Department belongs to another company" },
  ORG_REQUIRED: { status: 422, title: "Company required" },
  ORG_LOCKED: { status: 422, title: "The company of an existing department, project, or person cannot change" },
  KEY_BINDING_CONFLICT: { status: 422, title: "Bind a key to one project or one person" },
  TEMPLATE_NOT_FOUND: { status: 422, title: "Referenced model template not found" },
  ACCOUNT_NOT_FOUND: { status: 422, title: "Referenced subscription account not found" },
  TEMPLATE_EMPTY: { status: 422, title: "Model template needs a rule or model" },
  BUDGET_EXCEEDS_PARENT: { status: 422, title: "Budget exceeds a parent budget" },
  BUDGET_NOT_CAPPED: { status: 422, title: "Set a budget before adding a temporary boost" },
  UNKNOWN_PROVIDER_KIND: { status: 422, title: "Unknown provider kind" },
  INVALID_URL: { status: 422, title: "Invalid URL" },
  CONNECT_INVITE_INVALID: { status: 422, title: "Invalid connect invite" },
  CONNECT_URL_BLOCKED: { status: 422, title: "The hub address of the invite is not allowed" },
  CONNECT_SELF: { status: 422, title: "The invite was created on this hub" },
  CRAWL_URL_INVALID: { status: 422, title: "Invalid crawl address" },
  CRAWL_URL_BLOCKED: { status: 422, title: "The crawl address is not a public web address" },
  CRAWL_CONFIG_INVALID: { status: 422, title: "Invalid web crawl settings" },
  CRAWL_ROBOTS_DISALLOWED: { status: 422, title: "robots.txt does not allow crawling this address" },
  CRAWL_SITEMAP_NOT_FOUND: { status: 422, title: "No sitemap was found for this address" },
  VERTEX_CREDENTIAL_REQUIRED: { status: 422, title: "Vertex AI needs a service account key or an express mode API key" },
  VERTEX_SERVICE_ACCOUNT_INVALID: { status: 422, title: "Invalid Vertex AI service account key or API key" },
  VERTEX_PROJECT_INVALID: { status: 422, title: "Invalid or missing Google Cloud project for Vertex AI" },
  VERTEX_LOCATION_INVALID: { status: 422, title: "Invalid Vertex AI location" },
  SIGN_IN_REQUIRED: { status: 422, title: "This provider connects by signing in from the console" },
  INTERNAL_SIGN_IN: { status: 422, title: "Subscription providers cannot be internal only" },
  WEAK_PASSWORD: { status: 422, title: "Password is too weak" },
  PASSWORD_GUESSABLE: { status: 422, title: "Password is too easy to guess" },
  PASSWORD_REUSED: { status: 422, title: "Password was used before" },
  RECIPIENTS_REQUIRED: { status: 422, title: "At least one report recipient is required" },
  RECIPIENTS_INVALID: { status: 422, title: "Report recipients must be valid email addresses" },
  RATE_LIMITED: { status: 429, title: "Too many requests" },
  INTERNAL_ERROR: { status: 500, title: "Internal server error" },
  UPSTREAM_FAILED: { status: 502, title: "Upstream request failed" },
  UPSTREAM_EMPTY: { status: 502, title: "Upstream returned no models" },
  SIGN_IN_FAILED: { status: 502, title: "Provider sign-in failed" },
  CONNECT_UNREACHABLE: { status: 502, title: "The other hub did not answer" },
  CONNECT_INCOMPATIBLE: { status: 502, title: "The other hub answered in an unknown format" },
  CRAWL_UNREACHABLE: { status: 502, title: "The website could not be reached" },
  CRAWL_SITEMAP_FAILED: { status: 502, title: "The sitemap could not be loaded" },
  CRAWL_START_FAILED: { status: 502, title: "The start page of the web crawl could not be loaded" },
  ANTIGRAVITY_NO_PROJECT: { status: 502, title: "Google assigned no Cloud Code project to the account" },
  ANTIGRAVITY_NOT_CONFIGURED: { status: 409, title: "Google OAuth client secret is not configured" },
  SERVICE_UNAVAILABLE: { status: 503, title: "Service unavailable" },
  MAIL_DISABLED: { status: 503, title: "Email delivery is not configured" },
  KNOWLEDGE_DISABLED: { status: 403, title: "Knowledge bases are not enabled for this company or user" },
  STORAGE_LIMIT_REACHED: { status: 422, title: "The knowledge base storage limit is reached" },
  FOLDER_NOT_FOUND: { status: 422, title: "Referenced folder not found" },
  FOLDER_EXISTS: { status: 409, title: "A folder with this name already exists here" },
  FOLDER_CYCLE: { status: 422, title: "A folder cannot move into itself" },
  FOLDER_TOO_DEEP: { status: 422, title: "Folders are nested too deeply" },
  FOLDER_LIMIT_REACHED: { status: 422, title: "The knowledge base has too many folders" },
  SOURCE_NOT_FOUND: { status: 404, title: "Knowledge source not found" },
  SOURCE_BUSY: { status: 409, title: "The knowledge source is already running" },
  SOURCE_LIMIT_REACHED: { status: 422, title: "The knowledge base has too many sources" },
  NOT_TEXT_DOCUMENT: { status: 422, title: "Only text documents can be edited" },
  USERS_REQUIRED: { status: 422, title: "Choose at least one user" },
} as const satisfies Record<string, ProblemSpec>;

const STATUS_TITLES: Record<number, string> = {
  400: "Bad request",
  401: "Authentication required",
  402: "Payment required",
  403: "Permission denied",
  404: "Resource not found",
  405: "Method not allowed",
  409: "Conflict with current state",
  413: "Request body is too large",
  415: "Unsupported media type",
  422: "Validation failed",
  429: "Too many requests",
  500: "Internal server error",
  502: "Upstream request failed",
  503: "Service unavailable",
  504: "Upstream timed out",
};

const ACTION_ALIASES: Record<string, ProblemCode> = {
  Unauthorized: "UNAUTHORIZED",
  Forbidden: "FORBIDDEN",
  REQUEST_FAILED: "INTERNAL_ERROR",
};

export function isProblemCode(code: string): code is ProblemCode {
  return Object.hasOwn(PROBLEMS, code);
}

export function normalizeProblemCode(code: string): string {
  return ACTION_ALIASES[code] ?? code;
}

export function statusTitle(status: number): string {
  return STATUS_TITLES[status] ?? (status >= 500 ? "Internal server error" : "Bad request");
}

export function problemSpec(code: string, status?: number): ProblemSpec {
  if (isProblemCode(code)) {
    const spec = PROBLEMS[code];
    return status && status !== spec.status ? { status, title: statusTitle(status) } : spec;
  }
  const resolved = status ?? 400;
  return { status: resolved, title: statusTitle(resolved) };
}
