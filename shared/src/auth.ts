import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Operator access control for the HTTP services.
 *
 * Three modes, chosen from the environment at startup:
 *
 *  - "open"  (default, local use): operator endpoints are open to anyone who
 *            can reach the port. The service logs a warning at startup.
 *  - "token" (OPERATOR_TOKEN set): operator endpoints need the token, either
 *            as `Authorization: Bearer <token>` (scripts, curl) or as a signed
 *            session cookie that `POST /auth/login` sets (the dashboard).
 *  - "off"   (DASHBOARD_ENABLED=false): operator endpoints do not exist (404).
 *
 * Customer endpoints (place an order, track an order, health) never go
 * through this module's gate.
 *
 * Sessions are stateless: the cookie is `<expiry>.<HMAC-SHA256(token, expiry)>`.
 * Rotating OPERATOR_TOKEN therefore signs everybody out at once, and there is
 * no session table to keep in sync across replicas.
 */

export type AccessMode = "open" | "token" | "off";

export const SESSION_COOKIE = "edop_operator";
export const MIN_TOKEN_LENGTH = 16;
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** The parts of an Express request this module reads. */
export interface AuthRequest {
  method: string;
  ip?: string;
  secure?: boolean;
  body?: unknown;
  get(name: string): string | undefined;
}

/** The parts of an Express response this module writes. */
export interface AuthResponse {
  status(code: number): AuthResponse;
  json(body: unknown): unknown;
  setHeader(name: string, value: string | string[]): unknown;
  end(): unknown;
}

export type Next = () => void;

export interface OperatorAuthOptions {
  mode: AccessMode;
  token?: string;
  sessionTtlMs?: number;
  /** Failed credentials allowed per client IP per window before 429. */
  maxFailures?: number;
  failureWindowMs?: number;
  /** Force the Secure cookie flag (also set automatically on HTTPS requests). */
  cookieSecure?: boolean;
  now?: () => number;
}

/** Read the access mode from the environment. Throws on a token too short to be safe. */
export function operatorAuthFromEnv(env: NodeJS.ProcessEnv = process.env): OperatorAuth {
  const token = env.OPERATOR_TOKEN ?? "";
  const mode: AccessMode = env.DASHBOARD_ENABLED === "false" ? "off" : token !== "" ? "token" : "open";
  return new OperatorAuth({
    mode,
    token: mode === "token" ? token : undefined,
    cookieSecure: env.COOKIE_SECURE === "true",
    sessionTtlMs: env.OPERATOR_SESSION_HOURS ? Number(env.OPERATOR_SESSION_HOURS) * 3_600_000 : undefined,
  });
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest();

/** Constant-time string comparison. Hashing first makes both sides the same length. */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (name && !(name in out)) out[name] = value;
  }
  return out;
}

/**
 * Counts failed credentials per client and blocks a client that keeps
 * guessing. Fixed windows, in memory (per replica), pruned as it grows.
 */
export class FailureLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now
  ) {}

  /** Seconds until this client may try again, or 0 if it is not blocked. */
  blockedFor(key: string): number {
    const h = this.hits.get(key);
    if (!h) return 0;
    const t = this.now();
    if (t >= h.resetAt) {
      this.hits.delete(key);
      return 0;
    }
    return h.count >= this.max ? Math.ceil((h.resetAt - t) / 1000) : 0;
  }

  fail(key: string): void {
    const t = this.now();
    const h = this.hits.get(key);
    if (!h || t >= h.resetAt) this.hits.set(key, { count: 1, resetAt: t + this.windowMs });
    else h.count += 1;
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (t >= v.resetAt) this.hits.delete(k);
    }
  }

  reset(key: string): void {
    this.hits.delete(key);
  }
}

type Credential = "bearer" | "cookie" | "none" | "bad";

export class OperatorAuth {
  readonly mode: AccessMode;
  private readonly token: string;
  private readonly ttlMs: number;
  private readonly cookieSecure: boolean;
  private readonly now: () => number;
  readonly limiter: FailureLimiter;

  constructor(opts: OperatorAuthOptions) {
    this.mode = opts.mode;
    this.token = opts.token ?? "";
    if (this.mode === "token" && this.token.length < MIN_TOKEN_LENGTH) {
      throw new Error(
        `OPERATOR_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters; generate one with: openssl rand -hex 32`
      );
    }
    const ttl = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.ttlMs = Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_SESSION_TTL_MS;
    this.cookieSecure = opts.cookieSecure ?? false;
    this.now = opts.now ?? Date.now;
    this.limiter = new FailureLimiter(opts.maxFailures ?? 10, opts.failureWindowMs ?? 60_000, this.now);
  }

  /** One line for the startup log. */
  describe(): string {
    if (this.mode === "token") return "operator endpoints need OPERATOR_TOKEN (Bearer header or /login)";
    if (this.mode === "off") return "operator endpoints are off (DASHBOARD_ENABLED=false)";
    return "WARNING: operator endpoints are open to anyone who can reach this port; set OPERATOR_TOKEN before exposing it";
  }

  // --- sessions --------------------------------------------------------------

  private sign(expiry: number): string {
    return createHmac("sha256", this.token).update(`operator-session:${expiry}`).digest("base64url");
  }

  issueSession(): { value: string; expiresAt: number } {
    const expiresAt = this.now() + this.ttlMs;
    return { value: `${expiresAt}.${this.sign(expiresAt)}`, expiresAt };
  }

  verifySession(value: string | undefined): boolean {
    if (this.mode !== "token" || !value) return false;
    const dot = value.indexOf(".");
    if (dot < 1) return false;
    const expiry = Number(value.slice(0, dot));
    if (!Number.isSafeInteger(expiry) || expiry <= this.now()) return false;
    return safeEqual(value.slice(dot + 1), this.sign(expiry));
  }

  private credential(req: AuthRequest): Credential {
    const header = req.get("authorization");
    if (header !== undefined) {
      const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
      return m && safeEqual(m[1], this.token) ? "bearer" : "bad";
    }
    const cookie = parseCookies(req.get("cookie"))[SESSION_COOKIE];
    if (cookie !== undefined) return this.verifySession(cookie) ? "cookie" : "bad";
    return "none";
  }

  /** True when this request may use operator features (always in open mode, never when off). */
  isOperator(req: AuthRequest): boolean {
    if (this.mode === "open") return true;
    if (this.mode === "off") return false;
    const c = this.credential(req);
    return c === "bearer" || (c === "cookie" && (isSafeMethod(req.method) || isSameOrigin(req)));
  }

  private clientKey(req: AuthRequest): string {
    return req.ip ?? "unknown";
  }

  private tooMany(req: AuthRequest, res: AuthResponse): boolean {
    const wait = this.limiter.blockedFor(this.clientKey(req));
    if (wait === 0) return false;
    res.setHeader("Retry-After", String(wait));
    res.status(429).json({ error: `too many failed sign-in attempts; try again in ${wait}s` });
    return true;
  }

  // --- middleware --------------------------------------------------------------

  /**
   * Gate for operator API endpoints. 404 when off, pass-through when open,
   * 401 without valid credentials, 403 for a cookie-authenticated write that
   * did not come from this origin (CSRF), 429 after repeated bad credentials.
   * With `{ page: "<login url>" }` it redirects browsers there instead of a 401.
   */
  require(opts: { page?: string } = {}) {
    return (req: AuthRequest, res: AuthResponse, next: Next): void => {
      if (this.mode === "off") {
        res.status(404).json({ error: "not found" });
        return;
      }
      if (this.mode === "open") return next();
      if (this.tooMany(req, res)) return;

      const c = this.credential(req);
      if (c === "bearer") return next();
      if (c === "cookie") {
        if (isSafeMethod(req.method) || isSameOrigin(req)) return next();
        res.status(403).json({ error: "cross-site request refused; send the request from this page or use a Bearer token" });
        return;
      }
      if (c === "bad") this.limiter.fail(this.clientKey(req));
      if (opts.page && isSafeMethod(req.method)) {
        res.setHeader("Location", opts.page);
        res.status(302).end();
        return;
      }
      res.setHeader("WWW-Authenticate", 'Bearer realm="operator"');
      res.status(401).json({ error: c === "bad" ? "invalid or expired operator credentials" : "operator sign-in required" });
    };
  }

  /** GET /auth/session: lets a page know whether to show a sign-in or sign-out control. */
  sessionHandler() {
    return (req: AuthRequest, res: AuthResponse): void => {
      res.setHeader("Cache-Control", "no-store");
      const c = this.mode === "token" ? this.credential(req) : "none";
      res.json({
        mode: this.mode,
        authenticated: this.mode === "open" || c === "bearer" || c === "cookie",
      });
    };
  }

  /** POST /auth/login with {"token": "..."}: sets the session cookie. */
  loginHandler() {
    return (req: AuthRequest, res: AuthResponse): void => {
      res.setHeader("Cache-Control", "no-store");
      if (this.mode !== "token") {
        res.status(404).json({ error: "sign-in is only used when OPERATOR_TOKEN is set" });
        return;
      }
      if (!isSameOrigin(req)) {
        res.status(403).json({ error: "cross-site sign-in refused" });
        return;
      }
      if (this.tooMany(req, res)) return;
      const token = (req.body as Record<string, unknown> | undefined)?.token;
      if (typeof token !== "string" || token.length === 0 || token.length > 512) {
        res.status(400).json({ error: 'send {"token": "<OPERATOR_TOKEN>"}' });
        return;
      }
      if (!safeEqual(token, this.token)) {
        this.limiter.fail(this.clientKey(req));
        res.status(401).json({ error: "wrong operator token" });
        return;
      }
      this.limiter.reset(this.clientKey(req));
      const session = this.issueSession();
      res.setHeader("Set-Cookie", this.cookie(session.value, Math.floor(this.ttlMs / 1000), req));
      res.json({ ok: true, expiresAt: new Date(session.expiresAt).toISOString() });
    };
  }

  /** POST /auth/logout: clears the cookie in this browser. */
  logoutHandler() {
    return (req: AuthRequest, res: AuthResponse): void => {
      if (!isSameOrigin(req)) {
        res.status(403).json({ error: "cross-site sign-out refused" });
        return;
      }
      res.setHeader("Set-Cookie", this.cookie("", 0, req));
      res.json({ ok: true });
    };
  }

  private cookie(value: string, maxAgeSeconds: number, req: AuthRequest): string {
    const secure = this.cookieSecure || req.secure === true ? "; Secure" : "";
    return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
  }
}

function isSafeMethod(method: string): boolean {
  return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

/**
 * CSRF check for cookie-authenticated writes (OWASP: verify Fetch Metadata
 * and the Origin header). Browsers send Sec-Fetch-Site and/or Origin on every
 * cross-site POST, so a request with neither came from a non-browser client,
 * which cannot ride on a victim's cookie.
 */
export function isSameOrigin(req: AuthRequest): boolean {
  const site = req.get("sec-fetch-site");
  if (site !== undefined) return site === "same-origin" || site === "none";
  const origin = req.get("origin");
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.get("host");
  } catch {
    return false;
  }
}
