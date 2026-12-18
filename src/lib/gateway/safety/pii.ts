import type { PiiEntity, PiiRule, PiiSpan } from "@/types/guardrails";
import { activeVault, PiiVault, withActiveVault } from "@/lib/gateway/safety/pii-vault";
import { SizedLru } from "@/lib/utils/sized-lru";

export const PII_DETECTORS = ["patterns", "model", "both"] as const;
export const PII_FAILURES = ["patterns", "block"] as const;

function mark(id: string, value: string): string {
  return activeVault()?.placeholder(id, value) ?? `[${id}]`;
}

export const PII_CATALOG: PiiEntity[] = [
  { id: "CREDIT_CARD", label: "Credit card", category: "Finance", example: "4111 1111 1111 1111", default: true },
  { id: "CRYPTO", label: "Crypto wallet", category: "Finance", example: "bc1q…", default: true },
  { id: "EMAIL_ADDRESS", label: "Email", category: "General", example: "ada@acme.com", default: true },
  { id: "PERSON", label: "Person name", category: "General", example: "Ada Lovelace", default: true, modelOnly: true },
  { id: "ADDRESS", label: "Postal address", category: "General", example: "12 Main St, Springfield", default: true, modelOnly: true },
  { id: "IBAN_CODE", label: "IBAN", category: "Finance", example: "DE89 3704 0044 0532 0130 00", default: true },
  { id: "ACCOUNT_NUMBER", label: "Account or customer number", category: "Finance", example: "Account 0012345678", default: true, modelOnly: true },
  { id: "IP_ADDRESS", label: "Public IP address", category: "General", example: "2001:db8::1", default: true },
  { id: "PRIVATE_IP_ADDRESS", label: "Internal IP address", category: "General", example: "10.0.0.5", default: false },
  { id: "PHONE_NUMBER", label: "Phone", category: "General", example: "+1 415 555 2671", default: true },
  { id: "URL", label: "URL", category: "General", example: "https://example.com/secret", default: false },
  { id: "DATE_TIME", label: "Date / time", category: "General", example: "2026-08-21", default: false },
  { id: "OTHER_PII", label: "Other personal data", category: "General", example: "Diagnosed with asthma", default: false, modelOnly: true },
  { id: "MEDICAL_LICENSE", label: "Medical license", category: "Health", example: "AB1234567", default: false },
  { id: "US_SSN", label: "US SSN", category: "USA", example: "123-45-6789", default: true },
  { id: "US_ITIN", label: "US ITIN", category: "USA", example: "912-70-1234", default: true },
  { id: "US_PASSPORT", label: "US passport", category: "USA", example: "A12345678", default: false },
  { id: "US_BANK_NUMBER", label: "US bank account", category: "USA", example: "021000021 123456789", default: false },
  { id: "US_DRIVER_LICENSE", label: "US driver license", category: "USA", example: "D123-4567-8901", default: false },
  { id: "UK_NHS", label: "UK NHS number", category: "UK", example: "943 476 5919", default: false },
  { id: "UK_NINO", label: "UK National Insurance", category: "UK", example: "QQ123456C", default: false },
  { id: "ES_NIF", label: "Spanish NIF", category: "Spain", example: "12345678Z", default: false },
  { id: "ES_NIE", label: "Spanish NIE", category: "Spain", example: "X1234567L", default: false },
  { id: "IT_FISCAL_CODE", label: "Italian fiscal code", category: "Italy", example: "RSSMRA80A01H501U", default: false },
  { id: "IT_VAT_CODE", label: "Italian VAT", category: "Italy", example: "IT12345678901", default: false },
  { id: "PL_PESEL", label: "Polish PESEL", category: "Poland", example: "44051401359", default: false },
  { id: "SG_NRIC_FIN", label: "Singapore NRIC/FIN", category: "Singapore", example: "S1234567D", default: false },
  { id: "AU_ABN", label: "Australian ABN", category: "Australia", example: "51 824 753 556", default: false },
  { id: "AU_ACN", label: "Australian ACN", category: "Australia", example: "000 000 019", default: false },
  { id: "AU_TFN", label: "Australian TFN", category: "Australia", example: "123 456 782", default: false },
  { id: "AU_MEDICARE", label: "Australian Medicare", category: "Australia", example: "2123 45670 1", default: false },
  { id: "IN_PAN", label: "Indian PAN", category: "India", example: "ABCDE1234F", default: false },
  { id: "IN_AADHAAR", label: "Indian Aadhaar", category: "India", example: "1234 5678 9012", default: false },
  { id: "IN_PASSPORT", label: "Indian passport", category: "India", example: "A1234567", default: false },
  { id: "FI_PERSONAL_IDENTITY_CODE", label: "Finnish personal ID", category: "Finland", example: "131052-308T", default: false },
  { id: "DE_TAX_ID", label: "German tax ID", category: "Germany", example: "12 345 678 995", default: false },
  { id: "DE_TAX_NUMBER", label: "German tax number", category: "Germany", example: "12/345/67890", default: false },
  { id: "DE_VAT_ID", label: "German VAT ID", category: "Germany", example: "DE123456788", default: false },
  { id: "DE_SOCIAL_SECURITY", label: "German pension insurance number", category: "Germany", example: "12 010180 M 013", default: false },
  { id: "DE_HEALTH_INSURANCE", label: "German health insurance number", category: "Germany", example: "A123456780", default: false },
  { id: "DE_ID_CARD", label: "German ID card", category: "Germany", example: "T220001293", default: false },
  { id: "DE_PASSPORT", label: "German passport", category: "Germany", example: "C01X00T478", default: false },
  { id: "AT_SOCIAL_SECURITY", label: "Austrian social insurance number", category: "Austria", example: "1237 010180", default: false },
  { id: "AT_VAT_ID", label: "Austrian VAT ID", category: "Austria", example: "ATU12345675", default: false },
  { id: "CH_AHV", label: "Swiss AHV number", category: "Switzerland", example: "756.1234.5678.97", default: false },
  { id: "CH_UID", label: "Swiss business ID", category: "Switzerland", example: "CHE-123.456.788", default: false },
  { id: "JWT", label: "JWT", category: "Credentials", example: "eyJ…", default: true },
  { id: "SECRET", label: "API keys / secrets", category: "Credentials", example: "sk-…", default: true },
  { id: "PRIVATE_KEY", label: "Private key", category: "Credentials", example: "-----BEGIN PRIVATE KEY-----", default: true },
  { id: "CONNECTION_STRING", label: "Connection string / DB URL", category: "Credentials", example: "postgres://user:pass@db/app", default: true },
  { id: "ENV_SECRET", label: "Env / config secret", category: "Credentials", example: "DB_PASSWORD=…", default: true },
];

const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const SECRET_TOKENS = [
  "sk-(?=[\\w.-]{8,})[\\w-]+(?:\\.[\\w-]+)*",
  "(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}",
  "whsec_[A-Za-z0-9+/=]{20,}",
  "(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}",
  "gh[pousr]_[A-Za-z0-9]{20,}",
  "github_pat_[A-Za-z0-9_]{22,}",
  "glpat-[A-Za-z0-9_-]{20,}",
  "xox[abeprs]-[A-Za-z0-9-]{10,}",
  "xapp-[A-Za-z0-9-]{10,}",
  "AIza[0-9A-Za-z_-]{35}",
  "GOCSPX-[A-Za-z0-9_-]{20,}",
  "ya29\\.[A-Za-z0-9_-]{20,}",
  "hf_[A-Za-z0-9]{30,}",
  "npm_[A-Za-z0-9]{36}",
  "pypi-[A-Za-z0-9_-]{50,}",
  "SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}",
  "SK[0-9a-f]{32}",
  "key-[0-9a-f]{32}",
  "[0-9a-f]{32}-us\\d{1,2}",
  "shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}",
  "dop_v1_[a-f0-9]{64}",
  "dapi[0-9a-f]{32}",
  "gsk_[A-Za-z0-9]{40,}",
  "xai-[A-Za-z0-9]{40,}",
  "pplx-[A-Za-z0-9]{40,}",
  "r8_[A-Za-z0-9]{30,}",
  "ntn_[A-Za-z0-9]{40,}",
  "secret_[A-Za-z0-9]{43}",
  "lin_api_[A-Za-z0-9]{40}",
  "hv[sb]\\.[A-Za-z0-9_-]{20,}",
  "dp\\.pt\\.[A-Za-z0-9]{40,}",
  "PMAK-[a-f0-9]{24}-[a-f0-9]{34}",
  "ATATT3[A-Za-z0-9_=-]{100,}",
  "sntrys_[A-Za-z0-9+/=_-]{50,}",
  "sbp_[a-f0-9]{40}",
  "\\d{8,10}:AA[A-Za-z0-9_-]{33}",
  "https://hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9/_-]+",
  "https://(?:ptb\\.|canary\\.)?discord(?:app)?\\.com/api/webhooks/\\d+/[A-Za-z0-9_-]+",
];
const SECRET = new RegExp(`(?<![\\w-])(?:${SECRET_TOKENS.join("|")})(?![\\w-])`, "g");
const BEARER = /\bBearer[ \t]+([A-Za-z0-9._~+/-]{16,}=*)/g;
const BASIC_AUTH = /\b(Authorization:[ \t]*Basic[ \t]+)[A-Za-z0-9+/]{8,}={0,2}/gi;
const PRIVATE_KEY =
  /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|(?=["'`]|$))/g;
const CREDENTIAL_URL =
  /(?<![\w.+\-/:])(?:jdbc:)?[a-z][a-z0-9+.-]*:\/\/[^\s:/?#@"'<>]*:[^\s/?#@"'<>]+@[^\s"'<>]+/gi;
const QUERY_CREDENTIAL_URL =
  /(?<![\w.+\-/:])(?:jdbc:)?[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]{0,2048}?[?&;](?:password|passwd|pwd|pass|sslpassword|secret|client_secret|token|access_token|auth_token|api_key|api-key|apikey|sig)=[^\s"'<>&;]+[^\s"'<>]*/gi;
const ORACLE_URL = /\bjdbc:oracle:[a-z]+:[^\s/@"'<>]+\/[^\s@"'<>]+@[^\s"'<>]+/gi;
const KEY_VALUE_CONNECTION =
  /(?<![\w-])[A-Za-z]\w{0,63}[ \t]*=[^;\r\n"']{0,256}(?:;[ \t]*[A-Za-z]\w{0,63}(?: [A-Z]\w{0,63}){0,3}[ \t]*=[^;\r\n"']{0,256})+;?/g;
const KEY_VALUE_CREDENTIAL =
  /(?:^|;)[ \t]*(?:password|pwd|accountkey|sharedaccesskey|sharedaccesssignature)[ \t]*=[ \t]*[^;\s]/i;
const ASSIGNMENT =
  /(?<![\w.])([A-Za-z_][\w.-]{0,63})(["']?[ \t]*(?::=|[:=])(?![=>:])[ \t]*)("[^"\n]*"|'[^'\n]*'|[^\s"',;}\]]+)/g;
const SECRET_NAME_WORDS = new Set([
  "password",
  "passwd",
  "pass",
  "pwd",
  "secret",
  "token",
  "passphrase",
  "credential",
  "credentials",
  "apikey",
]);
const SECRET_KEY_QUALIFIERS = new Set([
  "api",
  "access",
  "secret",
  "private",
  "auth",
  "client",
  "encryption",
  "signing",
  "master",
  "service",
  "account",
  "license",
  "app",
  "webhook",
  "session",
  "hmac",
  "jwt",
  "ssh",
  "deploy",
]);
const VALUE_REFERENCE = /^(?:\$|<|%|\[|\{\{)|\$\{/;
const TRIVIAL_VALUE = /^(?:\*+|x+|\.+|-+|true|false|null|none|nil|undefined|yes|no|on|off|\d{1,5})$/i;
const TYPE_WORD =
  /^(?:string|str|number|int|integer|float|bool|boolean|bytes|any|unknown|object|optional|required|text|varchar|secretstr)$/i;
const CODE_VALUE = /[()[\]{}<>]|^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;
const LINE_INDENT = /[ \t]*(?:-[ \t]+)?["']?$/;
const LINE_END = /[ \t]*(?:\r?\n|$)/y;
const SSN = /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;
const ITIN = /\b9\d{2}-(?:7\d|8\d|9[0-4])-\d{4}\b/g;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const IPV4 =
  /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
const IPV6 =
  /(?<![\w:.])(?:[A-F0-9]{0,4}:){2,7}(?:\d{1,3}(?:\.\d{1,3}){3}|[A-F0-9]{0,4})(?:%[\w.-]+)?(?![\w:])/gi;
const INTERNAL_IPV4_RANGES = [
  "0.0.0.0/32",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
];
const PHONE_SEP = "[ \\t\\u00A0\\u2000-\\u200D\\u202F\\u205F\\u2060\\u3000\\uFEFF\\-\\u2010-\\u2015./]";
const PHONE = new RegExp(
  `(?<![\\w+])(?:(?:\\+|00)${PHONE_SEP}{0,3})?(?:\\(\\+?\\d{1,5}\\)|\\d+)` +
    `(?:${PHONE_SEP}{1,3}\\d+|${PHONE_SEP}{0,3}\\(\\d{1,5}\\)|(?<=\\))\\d+)*`,
  "g",
);
const NANP = /^(?:1[ .-]?)?(?:\([2-9]\d{2}\)|[2-9]\d{2})[ .-]?[2-9]\d{2}[ .-]?\d{4}$/;
const IBAN =
  /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}\b/g;
const BTC = /\b(?:bc1|[13])[a-zA-HJ-NP-Z0-9]{25,62}\b/g;
const EVM_ADDRESS = /\b0x[a-fA-F0-9]{40}\b/g;
const BECH32_ADDRESS =
  /\b(?:(?:ltc1|cosmos1)[02-9ac-hj-np-z]{38,60}|addr1[02-9ac-hj-np-z]{50,110}|bitcoincash:[qp][02-9ac-hj-np-z]{41})\b/g;
const BASE58_ADDRESS =
  /\b(?:[LM][1-9A-HJ-NP-Za-km-z]{26,33}|D[5-9A-HJ-NP-U][1-9A-HJ-NP-Za-km-z]{32}|T[1-9A-HJ-NP-Za-km-z]{33}|r[1-9A-HJ-NP-Za-km-z]{24,34}|[48][0-9AB][1-9A-HJ-NP-Za-km-z]{93})\b/g;
const CARD = /\b(?:\d[ -]*?){13,19}\b/g;
const URL =
  /\bhttps?:\/\/[^\s<>"']+/gi;
const ISO_DATE =
  /\b(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)\b/g;
const US_PASSPORT = /\b[A-Z]\d{8}\b/g;
const US_BANK = /\b\d{9}[ \t]+\d{6,17}\b/g;
const US_DL = /\b[A-Z]{1,2}\d{3,6}[- ]?\d{3,5}[- ]?\d{0,5}\b/g;
const MEDICAL = /\b[A-Z]{2}\d{7}\b/g;
const UK_NHS = /\b\d{3} \d{3} \d{4}\b/g;
const UK_NINO = /\b[A-CEGHJ-PR-TW-Z]{2}\d{6}[A-D]\b/gi;
const ES_NIF = /\b\d{8}[A-Z]\b/g;
const ES_NIE = /\b[XYZ]\d{7}[A-Z]\b/g;
const IT_CF = /\b[A-Z]{6}\d{2}[A-EHLMPRST]\d{2}[A-Z]\d{3}[A-Z]\b/gi;
const IT_VAT = /\bIT\d{11}\b/g;
const PESEL = /\b\d{11}\b/g;
const SG_NRIC = /\b[STFGM]\d{7}[A-Z]\b/g;
const AU_ABN = /\b\d{2} \d{3} \d{3} \d{3}\b/g;
const AU_ACN = /\b\d{3} \d{3} \d{3}\b/g;
const AU_TFN = /\b\d{3} \d{3} \d{3}\b/g;
const AU_MEDICARE = /\b\d{4} \d{5} \d\b/g;
const IN_PAN = /\b[A-Z]{5}\d{4}[A-Z]\b/g;
const IN_AADHAAR = /\b\d{4} \d{4} \d{4}\b/g;
const IN_PASS = /\b[A-Z]\d{7}\b/g;
const FI_HETU = /\b\d{6}[-+A]\d{3}[0-9A-Y]\b/gi;
const DE_TAX_ID = /(?<![\w+]|\+[\d ]{0,20})[1-9]\d(?:[ ]?\d{3}){3}(?!\w)/g;
const DE_TAX_NUMBER = /(?<![\w/])\d{2,3}\/\d{3,4}\/\d{4,5}(?![\w/])/g;
const DE_VAT = /\bDE[ ]?\d{3}[ ]?\d{3}[ ]?\d{3}\b/g;
const DE_PENSION =
  /\b\d{2}[ ]?(?:0[1-9]|[12]\d|3[01])(?:0[1-9]|1[0-2])\d{2}[ ]?[A-Z][ ]?\d{2}[ ]?\d\b/g;
const DE_HEALTH = /\b[A-Z]\d{9}\b/g;
const DE_ID_CARD = /\b[LMNPRTVWXY][CFGHJKLMNPRTVWXYZ\d]{8}\d?\b/g;
const DE_PASSPORT = /\b[CFGHJK][CFGHJKLMNPRTVWXYZ\d]{8}\d?\b/g;
const AT_SVNR = /\b[1-9]\d{3}[ ]?(?:0[1-9]|[12]\d|3[01])(?:0[1-9]|1[0-2])\d{2}\b/g;
const AT_VAT = /\bATU[ ]?\d{8}\b/g;
const CH_AHV = /\b756[. ]?\d{4}[. ]?\d{4}[. ]?\d{2}\b/g;
const CH_UID = /\bCHE[- ]?\d{3}[. ]?\d{3}[. ]?\d{3}\b/g;

function luhnOk(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

function isIpv6(raw: string): boolean {
  const addr = raw.split("%")[0] ?? "";
  if (!/\d/.test(addr)) return false;
  const v4 = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(addr);
  if (v4 && v4[1]!.split(".").some((octet) => Number(octet) > 255)) return false;
  const head = v4 ? addr.slice(0, -v4[1]!.length) : addr;
  const halves = head.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((half) =>
    half.replace(/^:|:$/g, "") ? half.replace(/^:|:$/g, "").split(":") : [],
  );
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return false;
  const total = groups.length + (v4 ? 2 : 0);
  return halves.length === 2 ? total >= 1 && total <= 7 : total === 8;
}

function ipv4Number(address: string): number {
  return address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

const INTERNAL_IPV4 = INTERNAL_IPV4_RANGES.map((range) => {
  const [base = "", bits = "32"] = range.split("/");
  const start = ipv4Number(base);
  return { start, end: start + 2 ** (32 - Number(bits)) };
});

function isInternalIpv4Number(value: number): boolean {
  return INTERNAL_IPV4.some((range) => value >= range.start && value < range.end);
}

function ipv6Groups(raw: string): number[] {
  const address = (raw.split("%")[0] ?? "").toLowerCase();
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address)?.[1];
  const head = v4 ? address.slice(0, -v4.length) : address;
  const embedded = v4 ? [Math.floor(ipv4Number(v4) / 65_536), ipv4Number(v4) % 65_536] : [];
  const groups = (part: string) => part.split(":").filter(Boolean).map((group) => parseInt(group, 16));
  const halves = head.split("::");
  const front = groups(halves[0] ?? "");
  const back = [...(halves.length > 1 ? groups(halves[1] ?? "") : []), ...embedded];
  const gap = halves.length > 1 ? Array<number>(Math.max(0, 8 - front.length - back.length)).fill(0) : [];
  return [...front, ...gap, ...back];
}

function isInternalIpv6(raw: string): boolean {
  const groups = ipv6Groups(raw);
  if (groups.length !== 8) return false;
  const [first = 0, , , , , sixth = 0, seventh = 0, last = 0] = groups;
  const zeroUntil = (end: number) => groups.slice(0, end).every((group) => group === 0);
  if (zeroUntil(7) && (last === 0 || last === 1)) return true;
  if ((first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00) return true;
  return zeroUntil(5) && sixth === 0xffff && isInternalIpv4Number(seventh * 65_536 + last);
}

type IpMatch = { start: number; end: number; internal: boolean };

function ipMatches(text: string): IpMatch[] {
  const v6: IpMatch[] = [];
  for (const match of text.matchAll(IPV6)) {
    if (!isIpv6(match[0])) continue;
    const start = match.index ?? 0;
    v6.push({ start, end: start + match[0].length, internal: isInternalIpv6(match[0]) });
  }
  const all = [...v6];
  let cursor = 0;
  for (const match of text.matchAll(IPV4)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    while (cursor < v6.length && v6[cursor]!.end <= start) cursor++;
    if (cursor < v6.length && v6[cursor]!.start < end) continue;
    all.push({ start, end, internal: isInternalIpv4Number(ipv4Number(match[0])) });
  }
  return all.sort((a, b) => a.start - b.start);
}

function replaceIps(text: string, id: "IP_ADDRESS" | "PRIVATE_IP_ADDRESS"): string {
  const internal = id === "PRIVATE_IP_ADDRESS";
  let out = "";
  let last = 0;
  for (const ip of ipMatches(text)) {
    if (ip.internal !== internal) continue;
    out += text.slice(last, ip.start) + mark(id, text.slice(ip.start, ip.end));
    last = ip.end;
  }
  return last ? out + text.slice(last) : text;
}

function isPhone(raw: string): boolean {
  const digits = raw.replace(/\(0\)/g, "").replace(/\D/g, "");
  if (/^\(?\+/.test(raw)) return digits.length >= 7 && digits.length <= 15 && digits[0] !== "0";
  if (raw.startsWith("00")) return digits.length >= 9 && digits.length <= 17 && digits[2] !== "0";
  if (/^\(?0[1-9]/.test(raw)) return digits.length >= 9 && digits.length <= 13;
  return NANP.test(raw);
}

function replacePhones(text: string): string {
  return text.replace(PHONE, (match, offset: number) =>
    /\w/.test(text[offset + match.length] ?? "") || !isPhone(match) ? match : mark("PHONE_NUMBER", match),
  );
}

function replaceCards(text: string): string {
  return text.replace(CARD, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length < 13 || digits.length > 19) return match;
    return luhnOk(digits) ? mark("CREDIT_CARD", match) : match;
  });
}

function replaceValid(text: string, pattern: RegExp, id: string, valid: (match: string) => boolean): string {
  return text.replace(pattern, (match) => (valid(match) ? mark(id, match) : match));
}

function keepTrailingPunctuation(match: string, id: string): string {
  const trail = /[.,;:!?)\]}]+$/.exec(match)?.[0] ?? "";
  return `[${id}]${trail}`;
}

function replaceSecrets(text: string): string {
  return text
    .replace(SECRET, "[SECRET]")
    .replace(BEARER, (match, token: string) =>
      /\d/.test(token) || token.length >= 32 ? match.replace(token, "[SECRET]") : match,
    )
    .replace(BASIC_AUTH, "$1[SECRET]");
}

function replaceConnections(text: string): string {
  return text
    .replace(ORACLE_URL, (match) => keepTrailingPunctuation(match, "CONNECTION_STRING"))
    .replace(CREDENTIAL_URL, (match) => keepTrailingPunctuation(match, "CONNECTION_STRING"))
    .replace(QUERY_CREDENTIAL_URL, (match) => keepTrailingPunctuation(match, "CONNECTION_STRING"))
    .replace(KEY_VALUE_CONNECTION, (match) =>
      KEY_VALUE_CREDENTIAL.test(match) ? keepTrailingPunctuation(match, "CONNECTION_STRING") : match,
    );
}

function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isTokenLike(value: string): boolean {
  return value.length >= 20 && /^[\w-]+$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value);
}

function isSecretName(name: string, value: string): boolean {
  if (/^PWD$/i.test(name)) return false;
  const words = nameWords(name);
  const last = words.at(-1) ?? "";
  if (SECRET_NAME_WORDS.has(last)) return true;
  return last === "key" && (SECRET_KEY_QUALIFIERS.has(words.at(-2) ?? "") || isTokenLike(value));
}

function looksLikeSecret(value: string): boolean {
  return value.length >= 6 && /[\d\W_]/.test(value);
}

function isLineStart(text: string, offset: number): boolean {
  const indent = LINE_INDENT.exec(text.slice(Math.max(0, offset - 64), offset))?.[0] ?? "";
  const start = offset - indent.length;
  return start === 0 || text[start - 1] === "\n";
}

function isLineEnd(text: string, end: number): boolean {
  LINE_END.lastIndex = end;
  return LINE_END.test(text);
}

function replaceAssignments(text: string): string {
  return text.replace(
    ASSIGNMENT,
    (match, name: string, assign: string, value: string, offset: number) => {
      const quote = /^["']/.test(value) ? value[0]! : "";
      const trail = quote ? "" : (/[.!?:]+$/.exec(value)?.[0] ?? "");
      const inner = quote ? value.slice(1, -1) : value.slice(0, value.length - trail.length);
      if (!inner || VALUE_REFERENCE.test(inner) || TRIVIAL_VALUE.test(inner)) return match;
      if (!isSecretName(name, inner) || TYPE_WORD.test(inner)) return match;
      if (!quote && CODE_VALUE.test(inner)) return match;
      const envStyle = assign === "=";
      const yamlStyle =
        assign.trim() === ":" && isLineStart(text, offset) && isLineEnd(text, offset + match.length);
      if (!quote && !envStyle && !yamlStyle && !looksLikeSecret(inner)) return match;
      return `${name}${assign}${quote}[ENV_SECRET]${quote}${trail}`;
    },
  );
}

function hasBase58Mix(value: string): boolean {
  return /\d/.test(value) && /[A-Z]/.test(value) && /[a-z]/.test(value);
}

function replaceCrypto(text: string): string {
  return text
    .replace(BTC, (match) => mark("CRYPTO", match))
    .replace(EVM_ADDRESS, (match) => mark("CRYPTO", match))
    .replace(BECH32_ADDRESS, (match) => mark("CRYPTO", match))
    .replace(BASE58_ADDRESS, (match) => (hasBase58Mix(match) ? mark("CRYPTO", match) : match));
}

function digitsOf(value: string): string {
  return value.replace(/\D/g, "");
}

function digitSum(value: number): number {
  return Math.floor(value / 10) + (value % 10);
}

function mod11x10(digits: string): number {
  let product = 10;
  for (const char of digits) {
    const sum = (Number(char) + product) % 10 || 10;
    product = (sum * 2) % 11;
  }
  return (11 - product) % 10;
}

function isDeTaxId(raw: string): boolean {
  const digits = digitsOf(raw);
  if (digits.length !== 11) return false;
  const head = digits.slice(0, 10);
  const counts = new Map<string, number>();
  for (const char of head) counts.set(char, (counts.get(char) ?? 0) + 1);
  const repeated = [...counts.values()].filter((count) => count > 1);
  if (repeated.length !== 1 || repeated[0]! > 3 || /(\d)\1\1/.test(head)) return false;
  return mod11x10(head) === Number(digits[10]);
}

function isDeTaxNumber(raw: string): boolean {
  const length = digitsOf(raw).length;
  return length === 10 || length === 11;
}

function isDeVatId(raw: string): boolean {
  const digits = digitsOf(raw);
  return mod11x10(digits.slice(0, 8)) === Number(digits[8]);
}

function isDePensionNumber(raw: string): boolean {
  const compact = raw.replace(/ /g, "");
  const letter = String(compact.charCodeAt(8) - 64).padStart(2, "0");
  const digits = `${compact.slice(0, 8)}${letter}${compact.slice(9, 11)}`;
  const weights = [2, 1, 2, 5, 7, 1, 2, 1, 2, 1, 2, 1];
  const sum = weights.reduce((acc, weight, i) => acc + digitSum(weight * Number(digits[i])), 0);
  return sum % 10 === Number(compact[11]);
}

function isDeHealthInsuranceNumber(raw: string): boolean {
  const digits = `${String(raw.charCodeAt(0) - 64).padStart(2, "0")}${raw.slice(1, 9)}`;
  const sum = [...digits].reduce((acc, char, i) => acc + digitSum(Number(char) * (i % 2 ? 2 : 1)), 0);
  return sum % 10 === Number(raw[9]);
}

function icaoCheckDigit(value: string): number {
  const weights = [7, 3, 1];
  let sum = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    sum += (/\d/.test(char) ? Number(char) : char.charCodeAt(0) - 55) * weights[i % 3]!;
  }
  return sum % 10;
}

function isDeDocumentNumber(raw: string): boolean {
  if (!/\d/.test(raw)) return false;
  return raw.length === 9 || icaoCheckDigit(raw.slice(0, 9)) === Number(raw[9]);
}

function isAtSocialSecurityNumber(raw: string): boolean {
  const digits = digitsOf(raw);
  const weights = [3, 7, 9, 0, 5, 8, 4, 2, 1, 6];
  const check = weights.reduce((acc, weight, i) => acc + weight * Number(digits[i]), 0) % 11;
  return check !== 10 && check === Number(digits[3]);
}

function isAtVatId(raw: string): boolean {
  const digits = digitsOf(raw);
  let sum = 0;
  for (let i = 0; i < 7; i++) sum += digitSum(Number(digits[i]) * (i % 2 ? 2 : 1));
  return (10 - ((sum + 4) % 10)) % 10 === Number(digits[7]);
}

function isChAhv(raw: string): boolean {
  const digits = digitsOf(raw);
  const sum = [...digits.slice(0, 12)].reduce((acc, char, i) => acc + Number(char) * (i % 2 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === Number(digits[12]);
}

function isChUid(raw: string): boolean {
  const digits = digitsOf(raw);
  const weights = [5, 4, 3, 2, 7, 6, 5, 4];
  const rest = weights.reduce((acc, weight, i) => acc + weight * Number(digits[i]), 0) % 11;
  const check = rest === 0 ? 0 : 11 - rest;
  return check !== 10 && check === Number(digits[8]);
}

const RULES: PiiRule[] = [
  { id: "PRIVATE_KEY", apply: (t) => t.replace(PRIVATE_KEY, "[PRIVATE_KEY]") },
  { id: "CONNECTION_STRING", apply: replaceConnections },
  { id: "JWT", apply: (t) => t.replace(JWT, "[JWT]") },
  { id: "SECRET", apply: replaceSecrets },
  { id: "ENV_SECRET", apply: replaceAssignments },
  { id: "EMAIL_ADDRESS", apply: (t) => t.replace(EMAIL, (match) => mark("EMAIL_ADDRESS", match)) },
  { id: "DE_TAX_ID", apply: (t) => replaceValid(t, DE_TAX_ID, "DE_TAX_ID", isDeTaxId) },
  { id: "DE_TAX_NUMBER", apply: (t) => replaceValid(t, DE_TAX_NUMBER, "DE_TAX_NUMBER", isDeTaxNumber) },
  { id: "DE_VAT_ID", apply: (t) => replaceValid(t, DE_VAT, "DE_VAT_ID", isDeVatId) },
  { id: "DE_SOCIAL_SECURITY", apply: (t) => replaceValid(t, DE_PENSION, "DE_SOCIAL_SECURITY", isDePensionNumber) },
  {
    id: "DE_HEALTH_INSURANCE",
    apply: (t) => replaceValid(t, DE_HEALTH, "DE_HEALTH_INSURANCE", isDeHealthInsuranceNumber),
  },
  { id: "DE_ID_CARD", apply: (t) => replaceValid(t, DE_ID_CARD, "DE_ID_CARD", isDeDocumentNumber) },
  { id: "DE_PASSPORT", apply: (t) => replaceValid(t, DE_PASSPORT, "DE_PASSPORT", isDeDocumentNumber) },
  {
    id: "AT_SOCIAL_SECURITY",
    apply: (t) => replaceValid(t, AT_SVNR, "AT_SOCIAL_SECURITY", isAtSocialSecurityNumber),
  },
  { id: "AT_VAT_ID", apply: (t) => replaceValid(t, AT_VAT, "AT_VAT_ID", isAtVatId) },
  { id: "CH_AHV", apply: (t) => replaceValid(t, CH_AHV, "CH_AHV", isChAhv) },
  { id: "CH_UID", apply: (t) => replaceValid(t, CH_UID, "CH_UID", isChUid) },
  { id: "CREDIT_CARD", apply: replaceCards },
  { id: "IBAN_CODE", apply: (t) => t.replace(IBAN, (match) => mark("IBAN_CODE", match)) },
  { id: "CRYPTO", apply: replaceCrypto },
  { id: "IP_ADDRESS", apply: (t) => replaceIps(t, "IP_ADDRESS") },
  { id: "PRIVATE_IP_ADDRESS", apply: (t) => replaceIps(t, "PRIVATE_IP_ADDRESS") },
  { id: "PHONE_NUMBER", apply: replacePhones },
  { id: "US_SSN", apply: (t) => t.replace(SSN, (match) => mark("US_SSN", match)) },
  { id: "US_ITIN", apply: (t) => t.replace(ITIN, (match) => mark("US_ITIN", match)) },
  { id: "US_PASSPORT", apply: (t) => t.replace(US_PASSPORT, (match) => mark("US_PASSPORT", match)) },
  { id: "US_BANK_NUMBER", apply: (t) => t.replace(US_BANK, (match) => mark("US_BANK_NUMBER", match)) },
  { id: "US_DRIVER_LICENSE", apply: (t) => t.replace(US_DL, (match) => mark("US_DRIVER_LICENSE", match)) },
  { id: "MEDICAL_LICENSE", apply: (t) => t.replace(MEDICAL, (match) => mark("MEDICAL_LICENSE", match)) },
  { id: "UK_NHS", apply: (t) => t.replace(UK_NHS, (match) => mark("UK_NHS", match)) },
  { id: "UK_NINO", apply: (t) => t.replace(UK_NINO, (match) => mark("UK_NINO", match)) },
  { id: "ES_NIF", apply: (t) => t.replace(ES_NIF, (match) => mark("ES_NIF", match)) },
  { id: "ES_NIE", apply: (t) => t.replace(ES_NIE, (match) => mark("ES_NIE", match)) },
  { id: "IT_FISCAL_CODE", apply: (t) => t.replace(IT_CF, (match) => mark("IT_FISCAL_CODE", match)) },
  { id: "IT_VAT_CODE", apply: (t) => t.replace(IT_VAT, (match) => mark("IT_VAT_CODE", match)) },
  { id: "PL_PESEL", apply: (t) => t.replace(PESEL, (match) => mark("PL_PESEL", match)) },
  { id: "SG_NRIC_FIN", apply: (t) => t.replace(SG_NRIC, (match) => mark("SG_NRIC_FIN", match)) },
  { id: "AU_ABN", apply: (t) => t.replace(AU_ABN, (match) => mark("AU_ABN", match)) },
  { id: "AU_ACN", apply: (t) => t.replace(AU_ACN, (match) => mark("AU_ACN", match)) },
  { id: "AU_TFN", apply: (t) => t.replace(AU_TFN, (match) => mark("AU_TFN", match)) },
  { id: "AU_MEDICARE", apply: (t) => t.replace(AU_MEDICARE, (match) => mark("AU_MEDICARE", match)) },
  { id: "IN_PAN", apply: (t) => t.replace(IN_PAN, (match) => mark("IN_PAN", match)) },
  { id: "IN_AADHAAR", apply: (t) => t.replace(IN_AADHAAR, (match) => mark("IN_AADHAAR", match)) },
  { id: "IN_PASSPORT", apply: (t) => t.replace(IN_PASS, (match) => mark("IN_PASSPORT", match)) },
  { id: "FI_PERSONAL_IDENTITY_CODE", apply: (t) => t.replace(FI_HETU, (match) => mark("FI_PERSONAL_IDENTITY_CODE", match)) },
  { id: "URL", apply: (t) => t.replace(URL, (match) => mark("URL", match)) },
  { id: "DATE_TIME", apply: (t) => t.replace(ISO_DATE, (match) => mark("DATE_TIME", match)) },
];

export const CREDENTIAL_ENTITIES: ReadonlySet<string> = new Set(
  PII_CATALOG.filter((e) => e.category === "Credentials").map((e) => e.id),
);

export function defaultEntityIds(): string[] {
  return PII_CATALOG.filter((e) => e.default).map((e) => e.id);
}

function runRules(text: string, entities: string[] | undefined, keep: (id: string) => boolean, found?: Set<string>): string {
  const enabled = new Set(entities?.length ? entities : defaultEntityIds());
  let out = text;
  for (const rule of RULES) {
    if (!enabled.has(rule.id) || !keep(rule.id)) continue;
    const next = rule.apply(out);
    if (found && next !== out) found.add(rule.id);
    out = next;
  }
  return out;
}

const REMEMBERED_MIN_CHARS = 64;
const REMEMBERED_MAX_CHARS = 32_000_000;

type TextScan = { text: string; rules: string[] };

const rememberedScans = new SizedLru<TextScan & { entities: string }>(REMEMBERED_MAX_CHARS);

function scanText(text: string, entities: string[] | undefined): TextScan {
  const rules = new Set<string>();
  return { text: runRules(text, entities, () => true, rules), rules: [...rules] };
}

function rememberedScan(text: string, entities: string[] | undefined): TextScan {
  if (text.length < REMEMBERED_MIN_CHARS || activeVault()) return scanText(text, entities);
  const key = entities?.length ? entities.join(",") : "";
  const known = rememberedScans.get(text);
  if (known?.entities === key) return known;
  const scanned = scanText(text, entities);
  rememberedScans.set(text, { ...scanned, entities: key }, text.length + (scanned.text === text ? 0 : scanned.text.length));
  return scanned;
}

export function redactPii(text: string, entities?: string[], found?: Set<string>, vault?: PiiVault | null): string {
  const run = () => {
    const scanned = rememberedScan(text, entities);
    if (found) for (const id of scanned.rules) found.add(id);
    return scanned.text;
  };
  return vault === undefined ? run() : withActiveVault(vault, run);
}

export function redactCredentials(text: string, entities?: string[], found?: Set<string>): string {
  return runRules(text, entities, (id) => CREDENTIAL_ENTITIES.has(id), found);
}

const SPAN_OPEN = "\uFDD0";
const SPAN_CLOSE = "\uFDD1";
const SPAN_DIGIT = 0xfde0;
const SPAN_MARK = /\uFDD0([\uFDE0-\uFDEF]+)\uFDD1/g;
const SPAN_RESERVED = /[\uFDD0-\uFDEF]/;

class SpanRecorder extends PiiVault {
  readonly matches: { id: string; value: string }[] = [];

  placeholder(id: string, value: string): string {
    const index = this.matches.push({ id, value }) - 1;
    const digits = [...index.toString(16)].map((digit) => String.fromCharCode(SPAN_DIGIT + parseInt(digit, 16))).join("");
    return `${SPAN_OPEN}${digits}${SPAN_CLOSE}`;
  }

  match(code: string): { id: string; value: string } | undefined {
    const index = parseInt([...code].map((char) => (char.charCodeAt(0) - SPAN_DIGIT).toString(16)).join(""), 16);
    return this.matches[index];
  }
}

export function piiPatternSpans(text: string, entities?: string[]): PiiSpan[] | null {
  if (SPAN_RESERVED.test(text)) return null;
  const recorder = new SpanRecorder();
  const marked = withActiveVault(recorder, () => runRules(text, entities, (id) => !CREDENTIAL_ENTITIES.has(id)));
  const expand = (value: string): string =>
    value.replace(SPAN_MARK, (_token, code: string) => expand(recorder.match(code)?.value ?? ""));
  if (expand(marked) !== text) return null;
  const spans: PiiSpan[] = [];
  let cursor = 0;
  let last = 0;
  for (const token of marked.matchAll(SPAN_MARK)) {
    const at = token.index ?? 0;
    cursor += at - last;
    const match = recorder.match(token[1] ?? "");
    const length = expand(match?.value ?? "").length;
    if (match && length) spans.push({ entity: match.id, start: cursor, end: cursor + length, score: 1, source: "pattern" });
    cursor += length;
    last = at + token[0].length;
  }
  return spans;
}

export function applyPiiSpans(text: string, spans: readonly PiiSpan[], found?: Set<string>): string {
  let out = "";
  let last = 0;
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    if (span.start < last || span.end <= span.start || span.end > text.length) continue;
    out += text.slice(last, span.start) + mark(span.entity, text.slice(span.start, span.end));
    found?.add(span.entity);
    last = span.end;
  }
  return last ? out + text.slice(last) : text;
}

const PLACEHOLDER = new RegExp(`\\[(${PII_CATALOG.map((e) => e.id).join("|")})(?:_(\\d+))?\\]`, "g");

export type PiiTextPart = { text: string; entity: string | null; number: number | null };

export function splitPiiPlaceholders(text: string): PiiTextPart[] {
  const parts: PiiTextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(PLACEHOLDER)) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ text: text.slice(last, start), entity: null, number: null });
    parts.push({ text: match[0], entity: match[1] ?? null, number: match[2] ? Number(match[2]) : null });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), entity: null, number: null });
  return parts;
}

export function piiPlaceholderGroups(tokens: string[]): { entity: string; tokens: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const token of tokens) {
    const entity = splitPiiPlaceholders(token).find((part) => part.entity)?.entity;
    if (!entity) continue;
    groups.set(entity, [...(groups.get(entity) ?? []), token]);
  }
  return [...groups.entries()].map(([entity, list]) => ({ entity, tokens: list }));
}

const STRUCTURAL_KEYS = new Set([
  "model",
  "role",
  "type",
  "id",
  "tool_call_id",
  "tool_use_id",
  "call_id",
  "file_id",
  "previous_response_id",
  "signature",
  "thinking",
  "encrypted_content",
  "name",
  "object",
  "url",
  "detail",
  "voice",
  "response_format",
  "encoding_format",
]);

export function isOpaqueText(value: string): boolean {
  return value.startsWith("data:") || (value.length > 512 && /^[A-Za-z0-9+/=\r\n_-]+$/.test(value));
}

export function skipsScan(key: string, value: string): boolean {
  return STRUCTURAL_KEYS.has(key) || isOpaqueText(value);
}

export function mapScannedStrings(value: unknown, map: (text: string) => string, key = ""): unknown {
  if (typeof value === "string") return skipsScan(key, value) ? value : map(value);
  if (Array.isArray(value)) return value.map((item) => mapScannedStrings(item, map, key));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = mapScannedStrings(v, map, k);
    return out;
  }
  return value;
}

export function redactJSON(value: unknown, entities?: string[], key = "", found?: Set<string>, vault?: PiiVault | null): unknown {
  if (vault !== undefined) return withActiveVault(vault, () => redactJSON(value, entities, key, found));
  return mapScannedStrings(value, (text) => redactPii(text, entities, found), key);
}

export const SAFEGUARDS_FIELD = "safeguards";

type JsonObject = Record<string, unknown>;

export type SafeguardsSplit = { rest: JsonObject; safeguards: unknown };

export function splitSafeguards(body: JsonObject): SafeguardsSplit | null {
  if (!Object.hasOwn(body, SAFEGUARDS_FIELD)) return null;
  const { [SAFEGUARDS_FIELD]: safeguards, ...rest } = body;
  return { rest, safeguards };
}

export function joinSafeguards(original: JsonObject, rest: JsonObject, safeguards: unknown): JsonObject {
  const out: JsonObject = {};
  for (const key of Object.keys(original)) out[key] = key === SAFEGUARDS_FIELD ? safeguards : rest[key];
  return out;
}

export function mapSessionStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === "string") return isOpaqueText(value) ? value : map(value);
  if (Array.isArray(value)) return value.map((item) => mapSessionStrings(item, map));
  if (value && typeof value === "object") {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) out[k] = mapSessionStrings(v, map);
    return out;
  }
  return value;
}
