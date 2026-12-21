import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function resolveBotDataDir({ botDataDir = "", config = null, homeDir = "", env = process.env } = {}) {
  const envPath = String(config?.state?.envFilePath || "");
  const desktopDataDir = path.basename(envPath) === "quick-session.env" && path.basename(path.dirname(envPath)) === ".mcp-artifacts"
    ? path.dirname(path.dirname(envPath)) : "";
  return botDataDir || env.LOCAL_MCP_DATA_DIR || env.LOCALMCP_RUNTIME_DIR || desktopDataDir || path.join(homeDir || os.homedir(), ".local-mcp");
}

export async function readBotCatalog(dataDir, { query = "", engine = "", project = "" } = {}) {
  if (project) return [];
  const root = path.join(dataDir, "bots");
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const tokens = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  const wantedEngine = String(engine || "").trim().toLowerCase();
  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-zA-Z0-9_-]{1,100}$/.test(entry.name)) continue;
    let bot;
    try { bot = JSON.parse(await readFile(path.join(root, entry.name, "bot.json"), "utf8")); }
    catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) continue; throw error; }
    if (!bot || bot.botId !== entry.name || typeof bot.name !== "string") continue;
    const botEngine = typeof bot.defaultEngine === "string" ? bot.defaultEngine : "";
    if (wantedEngine && botEngine.toLowerCase() !== wantedEngine) continue;
    const haystack = `${bot.botId} ${bot.name} ${typeof bot.description === "string" ? bot.description : ""} ${botEngine}`.toLowerCase();
    if (!tokens.every((token) => haystack.includes(token))) continue;
    results.push({ kind: "bot", botId: bot.botId, ownerId: typeof bot.ownerId === "string" ? bot.ownerId : "", name: bot.name, avatar: typeof bot.avatar === "string" ? bot.avatar : "", description: typeof bot.description === "string" ? bot.description : "", engine: botEngine, enabled: Boolean(bot.enabled), online: null });
  }
  return results.sort((a, b) => a.name.localeCompare(b.name) || a.botId.localeCompare(b.botId));
}
