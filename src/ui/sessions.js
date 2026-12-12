import { foldTimelineItems } from "./sessions/io-cache.js";
import { scanAntigravitySessionIds, scanAntigravitySessions } from "./sessions/antigravity.js";
import { scanClaudeSessionIds, scanClaudeSessions } from "./sessions/claude.js";
import { scanCodexSessionIds, scanCodexSessions } from "./sessions/codex.js";
import { scanDshSessionIds, scanDshSessions } from "./sessions/dsh.js";
import { scanGeminiSessionIds, scanGeminiSessions } from "./sessions/gemini.js";
import { scanOpenCodeSessionIds, scanOpenCodeSessions } from "./sessions/opencode.js";
import { scanPiSessionIds, scanPiSessions } from "./sessions/pi.js";
import { scanWorkBuddySessionIds, scanWorkBuddySessions } from "./sessions/workbuddy.js";
import { scanZCodeSessionIds, scanZCodeSessions } from "./sessions/zcode.js";
import { createSessionController } from "./sessions/controller.js";

export {
  foldTimelineItems,
  scanAntigravitySessions,
  scanCodexSessions,
  scanClaudeSessions,
  scanDshSessions,
  scanOpenCodeSessions,
  scanPiSessions,
  scanWorkBuddySessions,
  scanGeminiSessions,
  scanZCodeSessions,
  createSessionController,
};

const SESSION_ID_SCANNERS = {
  antigravity: scanAntigravitySessionIds,
  codex: scanCodexSessionIds,
  claude: scanClaudeSessionIds,
  dsh: scanDshSessionIds,
  opencode: scanOpenCodeSessionIds,
  pi: scanPiSessionIds,
  zcode: scanZCodeSessionIds,
  workbuddy: scanWorkBuddySessionIds,
  gemini: scanGeminiSessionIds,
};

export function scanSessionIdsByEngine(engine, homeDir, { limit = 200 } = {}) {
  const cleanEngine = String(engine || "").trim().toLowerCase();
  const maxItems = Math.max(1, Math.min(Number(limit) || 200, 500));
  if (!cleanEngine || !homeDir) return [];
  const scanner = SESSION_ID_SCANNERS[cleanEngine];
  return scanner ? scanner(homeDir, maxItems) : [];
}
