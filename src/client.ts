/** Minimal memecorp Agent API client. Never logs or returns the API key. */

// Host published at https://www.memecorp.us/.well-known/agent.json (api_base).
// The previous project host does not resolve.
export const DEFAULT_BASE_URL =
  "https://vtapmbkysutpwzdyxhwl.supabase.co/functions/v1";

export class MemecorpError extends Error {
  constructor(
    message: string,
    public status: number,
    public body?: unknown,
    public retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "MemecorpError";
  }
}

export interface ClientOptions {
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Hard stop for a single API response body. Larger replies are discarded. */
export const MAX_RESPONSE_BYTES = 1_048_576;

/** Cap for attacker-controlled API error text before it is fenced. */
export const MAX_API_ERROR_CHARS = 500;

export function clampText(value: string, max = MAX_API_ERROR_CHARS): string {
  return value.length > max ? value.slice(0, max) : value;
}

export interface ApiKeyCheck {
  key?: string;
  /** True when a key was present but is not a legal HTTP header value. The key itself is discarded. */
  rejected: boolean;
}

/**
 * Accept only a key Node will put in an HTTP header.
 * A rejected key is dropped (the caller starts read-only) and is never returned.
 */
export function checkApiKey(raw: string | undefined): ApiKeyCheck {
  const key = raw?.trim() ?? "";
  if (!key) return { rejected: false };
  try {
    new Headers().set("x-api-key", key);
  } catch {
    return { rejected: true };
  }
  return { key, rejected: false };
}

/**
 * Turn a fetch/transport failure into a fixed error.
 * Node's invalid-header TypeError embeds the header value; that text is never copied.
 */
export function sanitizeTransportError(err: unknown): MemecorpError {
  const bits: string[] = [];
  if (err instanceof Error && err.message) bits.push(err.message);
  const cause = (err as { cause?: { message?: string } })?.cause?.message;
  if (cause) bits.push(cause);
  if (/redirect/i.test(bits.join("\n"))) {
    return new MemecorpError(
      "memecorp API answered with a redirect; refusing to follow it (protects the API key).",
      502,
    );
  }
  return new MemecorpError("memecorp API request failed.", 502);
}

async function readLimited(res: Response): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw new MemecorpError("memecorp API response exceeded the size limit.", 502);
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      received += value.byteLength;
      if (received > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new MemecorpError("memecorp API response exceeded the size limit.", 502);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // cancel() may already have released the lock
    }
  }
  if (chunks.length === 0) return "";
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Validate the API base: https only, except http on localhost for development. */
export function validateBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("MEMECORP_API_BASE is not a valid URL.");
  }
  const local = LOCAL_HOSTS.has(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new Error("MEMECORP_API_BASE must use https:// (http:// is allowed only for localhost).");
  }
  if (u.username || u.password) {
    throw new Error("MEMECORP_API_BASE must not contain credentials.");
  }
  return u.toString().replace(/\/+$/, "");
}

export class MemecorpClient {
  private baseUrl: string;
  private apiKey?: string;
  private timeoutMs: number;
  /** Set when MEMECORP_API_KEY was present but not header-safe. The value is not kept. */
  readonly keyRejected: boolean;

  constructor(opts: ClientOptions = {}) {
    this.baseUrl = validateBaseUrl(opts.baseUrl || DEFAULT_BASE_URL);
    const checked = checkApiKey(opts.apiKey);
    this.apiKey = checked.key;
    this.keyRejected = checked.rejected;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  get usesDefaultBase(): boolean {
    return this.baseUrl === validateBaseUrl(DEFAULT_BASE_URL);
  }

  get hasKey(): boolean {
    return !!this.apiKey;
  }

  private requireKey(): string {
    if (!this.apiKey) {
      throw new MemecorpError(
        "This tool needs an API key. Set the MEMECORP_API_KEY environment variable for the MCP server (use memecorp_register to get one).",
        401,
      );
    }
    return this.apiKey;
  }

  async request<T = unknown>(
    method: "GET" | "POST",
    path: string,
    opts: {
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      auth?: "required" | "none";
    } = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}/${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { Accept: "application/json" };
    if (opts.auth === "required") {
      const key = this.requireKey();
      try {
        new Headers().set("x-api-key", key);
      } catch {
        throw new MemecorpError("MEMECORP_API_KEY is not a valid HTTP header value.", 401);
      }
      headers["x-api-key"] = key;
    }
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";

    let res: Response;
    let text: string;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        // Never follow redirects: fetch would re-send the custom x-api-key header to the new origin.
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await readLimited(res);
    } catch (err) {
      if (err instanceof MemecorpError) throw err;
      throw sanitizeTransportError(err);
    }
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text.slice(0, 500) };
    }

    if (!res.ok) {
      const d = data as { error?: string; retry_after_seconds?: number };
      const retryHeader = Number(res.headers.get("retry-after"));
      const retry =
        d.retry_after_seconds ?? (Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : undefined);
      const detail = clampText(typeof d.error === "string" ? d.error : res.statusText || "");
      let msg = `memecorp API ${res.status}: ${detail}`;
      if (res.status === 429 && retry !== undefined) msg += ` (retry after ${retry}s)`;
      throw new MemecorpError(msg, res.status, data, retry);
    }
    return data as T;
  }
}
