/** Strip credentials from a URL before it can reach an error message, log, or DB row. */
export function redactUrl(url: string): string {
  return url.replace(/([?&](?:app_id|app_key|api_key|apikey|key|token|access_token|secret)=)[^&#]*/gi, "$1REDACTED");
}

export class HttpError extends Error {
  public url: string;
  constructor(public status: number, url: string, message?: string) {
    const safe = redactUrl(url);
    super(message ?? `HTTP ${status} for ${safe}`);
    this.url = safe;
  }
}

/** Rate-limit families: every *.myworkdayjobs.com tenant shares one throttle group (they 429 together when the runner IP is hot). */
export function hostGroup(hostname: string): string { return /\.myworkdayjobs\.com$/i.test(hostname) ? "myworkdayjobs.com" : hostname.toLowerCase(); }
/** Seconds or HTTP-date in a Retry-After header -> ms (null when absent/garbled). */
export function parseRetryAfter(v: string | null | undefined, now = Date.now()): number | null {
  if (!v) return null;
  if (/^\s*\d+(\.\d+)?\s*$/.test(v)) return Math.round(Number(v) * 1000);
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - now);
}

/**
 * Shared by every Http in one ingest run: requests to the same host go ONE AT A TIME with a gap between them, and a 429 puts the host's
 * whole family (see hostGroup) on cooldown, so concurrent sources of the same vendor slow down together instead of hammering a throttled IP.
 */
/** 429s tolerated per Workday request before the source fails for this pass (runIngest still gives it one more pass after a cooldown). */
export const WORKDAY_RL_RETRIES = 2;

export class HostGate {
  private lanes = new Map<string, Promise<void>>();
  private nextAt = new Map<string, number>();
  private cooldownUntil = new Map<string, number>();
  constructor(private now: () => number = () => Date.now()) {}
  /** Put the host's family on cooldown for `ms`; returns the cooldown end (a caller that sleeps it out itself passes it to run() as `ownCooldown`). */
  penalize(host: string, ms: number): number {
    const g = hostGroup(host);
    const until = Math.max(this.cooldownUntil.get(g) ?? 0, this.now() + ms);
    this.cooldownUntil.set(g, until);
    return until;
  }
  async run<T>(host: string, gapMs: number, sleep: (ms: number) => Promise<void>, fn: () => Promise<T>, ownCooldown = 0): Promise<T> {
    const prev = this.lanes.get(host) ?? Promise.resolve();
    let release!: () => void;
    this.lanes.set(host, new Promise<void>((r) => (release = r)));
    await prev;
    try {
      const cd = this.cooldownUntil.get(hostGroup(host)) ?? 0;
      const wait = Math.max(this.nextAt.get(host) ?? 0, cd <= ownCooldown ? 0 : cd) - this.now();
      if (wait > 0) await sleep(wait);
      return await fn();
    } finally {
      this.nextAt.set(host, this.now() + gapMs);
      release();
    }
  }
}

export interface HttpOptions {
  fetchImpl?: typeof fetch;
  userAgent?: string;
  delayMs?: number;                                  // politeness gap between requests to one host
  retries?: number;                                  // attempts after the first for 5xx / network errors
  rateLimitRetries?: number;                         // 429s tolerated per request (exponential backoff, honors Retry-After); default 5
  sleep?: (ms: number) => Promise<void>;
  gate?: HostGate;                                   // share one across Http instances to serialize per host
  workdayRateLimitRetries?: number;                  // 429s tolerated per Workday request; default WORKDAY_RL_RETRIES
  rateLimitBaseMs?: number;                          // first 429 backoff, doubled each time (Retry-After still wins if longer); default 2000
}

/** Polite fetch wrapper: identifiable UA, per-host serialization with a gap, exponential backoff on 429 (Retry-After honored) and on 5xx/network errors. */
export class Http {
  private fetchImpl: typeof fetch;
  private sleep: (ms: number) => Promise<void>;
  private delayMs: number;
  private retries: number;
  private rlRetries: number;
  private ua: string;
  private gate: HostGate;
  /** attempts sent (retries included) and attempts the vendor throttled (429, or an HTML block page where JSON was asked for) */
  readonly counts = { requests: 0, throttled: 0 };

  constructor(opts: HttpOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.delayMs = opts.delayMs ?? 1000;
    this.retries = opts.retries ?? 3;
    this.rlRetries = opts.rateLimitRetries ?? 5;
    this.ua = opts.userAgent ?? "job-radar/2.0";
    this.gate = opts.gate ?? new HostGate();
    this.workdayRlRetries = opts.workdayRateLimitRetries ?? WORKDAY_RL_RETRIES;
    this.rlBaseMs = opts.rateLimitBaseMs ?? 2000;
  }
  private workdayRlRetries: number;
  private rlBaseMs: number;

  /** Sleep with this client's clock (a fetcher's cooldown before a second pass). */
  pause(ms: number): Promise<void> { return this.sleep(ms); }

  private async request(url: string, init: RequestInit, expectJson = false): Promise<Response> {
    const host = new URL(url).hostname.toLowerCase();
    const gap = hostGroup(host) === "myworkdayjobs.com" ? Math.max(this.delayMs, 1500) : this.delayMs;
    let attempt = 0, n429 = 0, own = 0;
    for (;;) {
      let lastErr: unknown;
      try {
        const res = await this.gate.run(host, gap, this.sleep, () => this.fetchImpl(url, {
          ...init,
          headers: { "User-Agent": this.ua, Accept: "application/json, text/html;q=0.9", ...(init.headers as Record<string, string>) },
          signal: AbortSignal.timeout(30_000),
        }), own);
        this.counts.requests++;
        // an HTML page where JSON was asked for is a vendor block / interstitial (Workday serves one to throttled IPs with a 200): back off like a 429
        const blocked = res.ok && expectJson && /text\/html/i.test(res.headers.get("content-type") ?? "");
        if (res.ok && !blocked) return res;
        if (res.status === 429 || blocked) {
          this.counts.throttled++;
          const err = new HttpError(429, url);
          // Workday throttles by IP: a tenant that refuses a runner keeps refusing, so give up after WORKDAY_RL_RETRIES instead of burning minutes on backoff
          if (++n429 > (hostGroup(host) === "myworkdayjobs.com" ? Math.min(this.rlRetries, this.workdayRlRetries) : this.rlRetries)) throw err;
          const wait = Math.min(120_000, Math.max(parseRetryAfter(res.headers.get("retry-after")) ?? 0, this.rlBaseMs * 2 ** (n429 - 1)));
          own = this.gate.penalize(host, wait);                // the whole vendor family waits, not just this request
          await this.sleep(wait);
          continue;
        }
        if (res.status >= 500) lastErr = new HttpError(res.status, url);
        else throw new HttpError(res.status, url);              // 4xx: not retryable
      } catch (e) {
        if (e instanceof HttpError) { if (e.status < 500) throw e; lastErr = e; }
        else lastErr = e;                                       // network error: retry
      }
      if (attempt >= this.retries) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      await this.sleep(1000 * 2 ** attempt++);
    }
  }

  async getJson<T = unknown>(url: string): Promise<T> {
    return (await this.request(url, { method: "GET" }, true)).json() as Promise<T>;
  }
  async getText(url: string): Promise<string> {
    return (await this.request(url, { method: "GET" })).text();
  }
  async postJson<T = unknown>(url: string, body: unknown): Promise<T> {
    const res = await this.request(url, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }, true);
    return res.json() as Promise<T>;
  }
}
