/**
 * One-time pairing code + bearer token store for the Web Planner extension.
 *
 * Flow (skeleton):
 *   1. LocalMCP UI shows a 6-digit code issued by issueCode().
 *   2. Extension popup redeems it with redeem(code) and stores the token.
 *   3. Every WebSocket upgrade calls verify(token).
 *
 * The store is in-memory for now; persistence belongs to ui-db in a later
 * step. Callers can pass `now` for deterministic tests.
 */

import { randomBytes, randomInt } from "node:crypto";

export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
export const PAIR_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function createPairingStore({
  now = () => Date.now(),
  codeTtlMs = PAIR_CODE_TTL_MS,
  tokenTtlMs = PAIR_TOKEN_TTL_MS,
} = {}) {
  const codes = new Map();
  const tokens = new Map();

  function prune() {
    const current = now();
    for (const [code, expiresAt] of codes) if (expiresAt <= current) codes.delete(code);
    for (const [token, expiresAt] of tokens) if (expiresAt <= current) tokens.delete(token);
  }

  return {
    issueCode() {
      prune();
      let code = "";
      do {
        code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      } while (codes.has(code));
      codes.set(code, now() + codeTtlMs);
      return code;
    },

    redeem(code) {
      prune();
      const key = String(code ?? "").trim();
      const expiresAt = codes.get(key);
      if (!expiresAt || expiresAt <= now()) return null;
      codes.delete(key);
      const token = randomBytes(32).toString("hex");
      tokens.set(token, now() + tokenTtlMs);
      return token;
    },

    verify(token) {
      prune();
      const expiresAt = tokens.get(String(token ?? ""));
      return Boolean(expiresAt && expiresAt > now());
    },

    revoke(token) {
      tokens.delete(String(token ?? ""));
    },

    cleanup() {
      prune();
    },
  };
}
