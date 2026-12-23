import { parentPort, workerData } from "node:worker_threads";
import { scanDshUsageAsync } from "./dsh-usage.js";

const cache = new Map();
parentPort.on("message", async (message) => {
  if (message !== "scan") return;
  try {
    parentPort.postMessage(await scanDshUsageAsync(workerData.homeDir, workerData.env, { cache }));
  } catch {
    parentPort.postMessage({ available: false, complete: false });
  }
});
