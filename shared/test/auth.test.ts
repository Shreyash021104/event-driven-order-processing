import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FailureLimiter,
  OperatorAuth,
  SESSION_COOKIE,
  isSameOrigin,
  operatorAuthFromEnv,
  parseCookies,
  safeEqual,
  type AuthRequest,
} from "../src/auth.js";

const TOKEN = "0123456789abcdef0123456789abcdef";

function req(opts: { method?: string; headers?: Record<string, string>; body?: unknown; ip?: string; secure?: boolean } = {}): AuthRequest {
  const headers = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    method: opts.method ?? "GET",
    ip: opts.ip ?? "10.0.0.1",
    secure: opts.secure ?? false,
    body: opts.body,
    get: (name: string) => headers[name.toLowerCase()],
  };
}

class FakeRes {
  code = 200;
  body: any = undefined;
  headers: Record<string, string> = {};
  ended = false;
  status(c: number) {
    this.code = c;
    return this;
  }
  json(b: unknown) {
    this.body = b;
    this.ended = true;
    return this;
  }
  setHeader(n: string, v: string | string[]) {
    this.headers[n.toLowerCase()] = String(v);
    return this;
  }
  end() {
    this.ended = true;
    return this;
  }
}

/** Run the gate and report whether it called next() and what it answered. */
function gate(auth: OperatorAuth, r: AuthRequest, opts?: { page?: string }) {
  const res = new FakeRes();
  let passed = false;
  auth.require(opts)(r, res, () => {
    passed = true;
  });
  return { passed, res };
}

function login(auth: OperatorAuth, token: string, headers: Record<string, string> = {}) {
  const res = new FakeRes();
  auth.loginHandler()(req({ method: "POST", body: { token }, headers }), res);
  return res;
}

const cookieOf = (res: FakeRes) => `${SESSION_COOKIE}=${res.headers["set-cookie"].split(";")[0].split("=")[1]}`;

test("safeEqual compares by value, including different lengths", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", ""), true);
});

test("parseCookies reads name=value pairs and keeps the first duplicate", () => {
  assert.deepEqual(parseCookies("a=1; b=two;c=3=3; a=9"), { a: "1", b: "two", c: "3=3" });
  assert.deepEqual(parseCookies(undefined), {});
  assert.deepEqual(parseCookies("junk; =x"), {});
});

test("mode comes from the environment", () => {
  assert.equal(operatorAuthFromEnv({}).mode, "open");
  assert.equal(operatorAuthFromEnv({ OPERATOR_TOKEN: TOKEN }).mode, "token");
  assert.equal(operatorAuthFromEnv({ OPERATOR_TOKEN: TOKEN, DASHBOARD_ENABLED: "false" }).mode, "off");
  assert.equal(operatorAuthFromEnv({ DASHBOARD_ENABLED: "false" }).mode, "off");
  assert.throws(() => operatorAuthFromEnv({ OPERATOR_TOKEN: "short" }), /at least 16 characters/);
});

test("open mode lets everything through; off mode answers 404", () => {
  const open = new OperatorAuth({ mode: "open" });
  assert.equal(gate(open, req()).passed, true);
  assert.equal(open.isOperator(req()), true);
  const off = new OperatorAuth({ mode: "off" });
  const r = gate(off, req({ headers: { authorization: `Bearer ${TOKEN}` } }));
  assert.equal(r.passed, false);
  assert.equal(r.res.code, 404);
  assert.equal(off.isOperator(req({ headers: { authorization: `Bearer ${TOKEN}` } })), false);
});

test("token mode: no credentials is 401 with a Bearer challenge", () => {
  const auth = new OperatorAuth({ mode: "token", token: TOKEN });
  const r = gate(auth, req());
  assert.equal(r.passed, false);
  assert.equal(r.res.code, 401);
  assert.equal(r.res.headers["www-authenticate"], 'Bearer realm="operator"');
  assert.equal(auth.isOperator(req()), false);
});

test("token mode: the right Bearer token passes, a wrong one is 401", () => {
  const auth = new OperatorAuth({ mode: "token", token: TOKEN });
  assert.equal(gate(auth, req({ headers: { authorization: `Bearer ${TOKEN}` } })).passed, true);
  assert.equal(gate(auth, req({ headers: { authorization: `bearer  ${TOKEN} ` } })).passed, true);
  assert.equal(gate(auth, req({ method: "POST", headers: { authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" } })).passed, true);
  for (const h of [`Bearer ${TOKEN}x`, `Basic ${TOKEN}`, "Bearer", `Bearer ${TOKEN} extra`]) {
    const r = gate(auth, req({ headers: { authorization: h } }));
    assert.equal(r.passed, false, h);
    assert.equal(r.res.code, 401, h);
  }
});

test("repeated bad credentials from one client get 429, other clients do not", () => {
  let now = 1_000_000;
  const auth = new OperatorAuth({ mode: "token", token: TOKEN, maxFailures: 3, failureWindowMs: 60_000, now: () => now });
  for (let i = 0; i < 3; i++) assert.equal(gate(auth, req({ headers: { authorization: "Bearer nope" } })).res.code, 401);
  const blocked = gate(auth, req({ headers: { authorization: `Bearer ${TOKEN}` } }));
  assert.equal(blocked.passed, false, "even the right token waits out the block");
  assert.equal(blocked.res.code, 429);
  assert.equal(blocked.res.headers["retry-after"], "60");
  assert.equal(gate(auth, req({ ip: "10.0.0.2", headers: { authorization: `Bearer ${TOKEN}` } })).passed, true);
  // Missing credentials are not failures (a dashboard loading before sign-in).
  assert.equal(gate(auth, req({ ip: "10.0.0.3" })).res.code, 401);
  assert.equal(auth.limiter.blockedFor("10.0.0.3"), 0);
  now += 60_000;
  assert.equal(gate(auth, req({ headers: { authorization: `Bearer ${TOKEN}` } })).passed, true);
});

test("FailureLimiter windows reset and prune", () => {
  let now = 0;
  const l = new FailureLimiter(2, 1000, () => now);
  l.fail("a");
  assert.equal(l.blockedFor("a"), 0);
  l.fail("a");
  assert.equal(l.blockedFor("a"), 1);
  now = 999;
  assert.equal(l.blockedFor("a"), 1);
  now = 1000;
  assert.equal(l.blockedFor("a"), 0);
  l.fail("a");
  l.reset("a");
  assert.equal(l.blockedFor("a"), 0);
});

test("sign-in sets a signed HttpOnly SameSite=Strict cookie that opens the gate", () => {
  const auth = new OperatorAuth({ mode: "token", token: TOKEN });
  const res = login(auth, TOKEN);
  assert.equal(res.code, 200);
  const sc = res.headers["set-cookie"];
  assert.match(sc, /^edop_operator=\d+\.[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200$/);
  assert.ok(!sc.includes(TOKEN), "the cookie never contains the token itself");
  const cookie = cookieOf(res);
  assert.equal(gate(auth, req({ headers: { cookie } })).passed, true);
  assert.equal(auth.isOperator(req({ headers: { cookie } })), true);
});

test("sign-in over HTTPS or with COOKIE_SECURE adds the Secure flag", () => {
  const auth = new OperatorAuth({ mode: "token", token: TOKEN });
  const res = new FakeRes();
  auth.loginHandler()(req({ method: "POST", body: { token: TOKEN }, secure: true }), res);
  assert.match(res.headers["set-cookie"], /; Secure$/);
  assert.match(login(new OperatorAuth({ mode: "token", token: TOKEN, cookieSecure: true }), TOKEN).headers["set-cookie"], /; Secure$/);
});

test("sign-in rejects a wrong token, a bad body, a cross-site form and non-token modes", () => {
  const auth = new OperatorAuth({ mode: "token", token: TOKEN });
  assert.equal(login(auth, "wrong-token-0000000").code, 401);
  assert.equal(login(auth, "").code, 400);
  assert.equal(login(auth, TOKEN, { "sec-fetch-site": "cross-site" }).code, 403);
  assert.equal(login(auth, TOKEN, { origin: "https://evil.example", host: "localhost:4000" }).code, 403);
  assert.equal(login(new OperatorAuth({ mode: "open" }), TOKEN).code, 404);
});

test("cookie-authenticated writes must come from the same origin (CSRF)", () => {
  const auth = new OperatorAuth({ mode: "token", token: TOKEN });
  const cookie = cookieOf(login(auth, TOKEN));
  const post = (headers: Record<string, string>) => gate(auth, req({ method: "POST", headers: { cookie, host: "localhost:4000", ...headers } }));
  assert.equal(post({ "sec-fetch-site": "cross-site" }).res.code, 403);
  assert.equal(post({ "sec-fetch-site": "same-site" }).res.code, 403, "another port on the same host is another origin");
  assert.equal(post({ origin: "https://evil.example" }).res.code, 403);
  assert.equal(post({ origin: "null" }).res.code, 403);
  assert.equal(post({ "sec-fetch-site": "same-origin" }).passed, true);
  assert.equal(post({ origin: "http://localhost:4000" }).passed, true);
  assert.equal(post({}).passed, true, "non-browser clients send neither header and cannot ride a victim's cookie");
  // Reads with the cookie are fine from anywhere the browser sends it.
  assert.equal(gate(auth, req({ headers: { cookie, "sec-fetch-site": "cross-site" } })).passed, true);
  assert.equal(auth.isOperator(req({ method: "POST", headers: { cookie, "sec-fetch-site": "cross-site" } })), false);
});

test("expired, tampered and other-token cookies are rejected", () => {
  let now = 5_000_000;
  const auth = new OperatorAuth({ mode: "token", token: TOKEN, sessionTtlMs: 1000, now: () => now });
  const cookie = cookieOf(login(auth, TOKEN));
  assert.equal(gate(auth, req({ headers: { cookie } })).passed, true);
  const [exp, sig] = cookie.split("=")[1].split(".");
  assert.equal(auth.verifySession(`${Number(exp) + 100000}.${sig}`), false, "a later expiry breaks the signature");
  assert.equal(auth.verifySession(`${exp}.${sig.slice(0, -1)}x`), false);
  assert.equal(auth.verifySession("garbage"), false);
  assert.equal(auth.verifySession(""), false);
  const rotated = new OperatorAuth({ mode: "token", token: TOKEN.replace("0", "9"), now: () => now });
  assert.equal(rotated.verifySession(cookie.split("=")[1]), false, "rotating the token signs everyone out");
  now += 1000;
  const r = gate(auth, req({ headers: { cookie } }));
  assert.equal(r.res.code, 401);
  assert.match(r.res.body.error, /invalid or expired/);
});

test("the page gate redirects browsers to sign-in instead of a 401", () => {
  const auth = new OperatorAuth({ mode: "token", token: TOKEN });
  const r = gate(auth, req(), { page: "/login/" });
  assert.equal(r.res.code, 302);
  assert.equal(r.res.headers.location, "/login/");
  const cookie = cookieOf(login(auth, TOKEN));
  assert.equal(gate(auth, req({ headers: { cookie } }), { page: "/login/" }).passed, true);
});

test("session status and sign-out", () => {
  const auth = new OperatorAuth({ mode: "token", token: TOKEN });
  const cookie = cookieOf(login(auth, TOKEN));
  const status = (r: AuthRequest, a = auth) => {
    const res = new FakeRes();
    a.sessionHandler()(r, res);
    return res.body;
  };
  assert.deepEqual(status(req()), { mode: "token", authenticated: false });
  assert.deepEqual(status(req({ headers: { cookie } })), { mode: "token", authenticated: true });
  assert.deepEqual(status(req(), new OperatorAuth({ mode: "open" })), { mode: "open", authenticated: true });
  const out = new FakeRes();
  auth.logoutHandler()(req({ method: "POST", headers: { cookie } }), out);
  assert.match(out.headers["set-cookie"], /^edop_operator=; .*Max-Age=0/);
  const csrfOut = new FakeRes();
  auth.logoutHandler()(req({ method: "POST", headers: { "sec-fetch-site": "cross-site" } }), csrfOut);
  assert.equal(csrfOut.code, 403);
});

test("isSameOrigin follows Sec-Fetch-Site first, then Origin vs Host", () => {
  assert.equal(isSameOrigin(req({ headers: { "sec-fetch-site": "none" } })), true);
  assert.equal(isSameOrigin(req({ headers: { "sec-fetch-site": "same-origin", origin: "https://evil.example" } })), true);
  assert.equal(isSameOrigin(req({ headers: { origin: "http://a:1", host: "a:1" } })), true);
  assert.equal(isSameOrigin(req({ headers: { origin: "http://a:1", host: "a:2" } })), false);
  assert.equal(isSameOrigin(req({ headers: { origin: "not a url", host: "a" } })), false);
});
