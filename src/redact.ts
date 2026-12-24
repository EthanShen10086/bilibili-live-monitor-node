const REDACTED = "[REDACTED]";
const MIN_SECRET_LENGTH = 8;
const SECRET_NAME =
  /(?:secret|token|webhook|cookie|password|passwd|authorization|api[_-]?key|access[_-]?key|private[_-]?key|credential)/i;
const KNOWN_ENV = [
  "FEISHU_WEBHOOK",
  "FEISHU_WEBHOOK_SECRET",
  "FEISHU_APP_ID",
  "FEISHU_APP_SECRET",
  "FEISHU_RECEIVE_ID",
  "BILI_APP_ID",
  "BILI_ACCESS_KEY_ID",
  "BILI_ACCESS_KEY_SECRET",
  "BILI_ANCHOR_CODE",
];

const TEXT_PATTERNS: Array<[RegExp, string]> = [
  [
    /https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[^\s"'\\]+/gi,
    `https://open.feishu.cn/open-apis/bot/v2/hook/${REDACTED}`,
  ],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`],
  [
    /\b(Authorization|Cookie|Set-Cookie)\s*[:=]\s*[^\n]+/gi,
    `$1: ${REDACTED}`,
  ],
  [
    /\b(tenant_access_token|access_token|refresh_token|app_secret|webhook_secret|access_key_secret)\b(\s*[:=]\s*["']?)[^"',\s}]+/gi,
    `$1$2${REDACTED}`,
  ],
  [
    /\b(SESSDATA|bili_jct|DedeUserID(?:__ckMd5)?|buvid3|sid)=([^;\s]+)/gi,
    `$1=${REDACTED}`,
  ],
];

function secretValues(): string[] {
  const values = new Set<string>();
  for (const name of KNOWN_ENV) {
    const value = process.env[name]?.trim();
    if (value && value.length >= MIN_SECRET_LENGTH) values.add(value);
  }
  for (const [name, raw] of Object.entries(process.env)) {
    const value = raw?.trim();
    if (!value || value.length < MIN_SECRET_LENGTH) continue;
    if (SECRET_NAME.test(name) || KNOWN_ENV.includes(name)) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

export function redactText(input: string): string {
  let out = input;
  for (const value of secretValues()) out = out.split(value).join(REDACTED);
  for (const [pattern, replacement] of TEXT_PATTERNS)
    out = out.replace(pattern, replacement);
  return out;
}

export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      out[key] =
        SECRET_NAME.test(key) && typeof nested === "string"
          ? REDACTED
          : redactValue(nested);
    }
    return out;
  }
  return value;
}

export function redactError(error: unknown): string {
  if (error instanceof Error) return redactText(error.message);
  return "Operation failed";
}
