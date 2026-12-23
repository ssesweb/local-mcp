import { parentPort, workerData } from "node:worker_threads";
import { scanCodexUsageAsync } from "./codex-usage-scan.js";

const cache = new Map();
parentPort.on("message", async (message) => {
  if (message !== "scan") return;
  try { parentPort.postMessage(await scanCodexUsageAsync(workerData.homeDir, workerData.env, { cache })); }
  catch { parentPort.postMessage({ available: false, complete: false }); }
});
