// Scripts (test:saga, bench, demo) talk to operator endpoints. When the
// services run with OPERATOR_TOKEN set, send it as a Bearer token; otherwise
// this is plain fetch. Import as `fetch` so call sites stay unchanged:
//   import { authFetch as fetch } from "./_auth.js";

export const operatorToken = process.env.OPERATOR_TOKEN ?? "";

export function authFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  if (!operatorToken) return globalThis.fetch(input, init);
  const headers = new Headers(init.headers);
  if (!headers.has("authorization")) headers.set("Authorization", `Bearer ${operatorToken}`);
  return globalThis.fetch(input, { ...init, headers });
}
