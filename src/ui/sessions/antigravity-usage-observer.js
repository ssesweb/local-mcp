import { Worker } from "node:worker_threads";

const REFRESH_INTERVAL_MS = 60_000;

export function createAntigravityUsageObserver({
  homeDir,
  env = process.env,
  onUpdate = () => {},
  retryIntervalMs = 5000,
  maxAutoRetries = 4,
} = {}) {
  let worker = null;
  let snapshot = null;
  let pending = false;
  let lastRequested = 0;
  let closed = false;
  let retryTimer = null;
  let failures = 0;
  let autoRetryScan = false;
  const maxRetries = Math.max(0, Number.isFinite(Number(maxAutoRetries)) ? Math.floor(Number(maxAutoRetries)) : 4);

  function retryLater() {
    if (closed || retryTimer || failures >= maxRetries) return;
    const delay = Math.min(60_000, Math.max(1, retryIntervalMs) * (2 ** Math.min(failures, 4)));
    failures += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      lastRequested = 0;
      requestScan(true);
    }, delay);
    retryTimer.unref();
  }

  function requestScan(fromRetry = false) {
    if (closed) return null;
    if (!pending && Date.now() - lastRequested >= REFRESH_INTERVAL_MS) {
      lastRequested = Date.now();
      autoRetryScan = fromRetry;
      try {
        if (!worker) {
          worker = new Worker(new URL("./antigravity-usage-worker.js", import.meta.url), {
            workerData: { homeDir, env: { T3CODE_HOME: env?.T3CODE_HOME || "" } },
          });
          worker.unref();
          worker.on("message", (result) => {
            if (closed) return;
            pending = false;
            const wasAutoRetry = autoRetryScan;
            autoRetryScan = false;
            snapshot = result?.complete ? result : null;
            if (snapshot) {
              failures = 0;
            } else {
              const noFilesChanged = wasAutoRetry && Number(result?.scannedFiles) === 0;
              if (!wasAutoRetry && Number(result?.scannedFiles) > 0) failures = 0;
              if (!noFilesChanged) retryLater();
            }
            onUpdate(snapshot);
          });
          worker.on("error", () => { pending = false; autoRetryScan = false; snapshot = null; worker = null; if (!closed) { retryLater(); onUpdate(null); } });
          worker.on("exit", () => {
            pending = false;
            autoRetryScan = false;
            worker = null;
            if (!closed && !retryTimer) { snapshot = null; retryLater(); onUpdate(null); }
          });
        }
        pending = true;
        worker.postMessage("scan");
      } catch {
        pending = false;
        autoRetryScan = false;
        snapshot = null;
        retryLater();
      }
    }
    return snapshot;
  }

  function getSnapshot() {
    return requestScan(false);
  }

  function close() {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    const terminating = worker?.terminate();
    worker = null;
    snapshot = null;
    return terminating;
  }

  return { getSnapshot, close };
}
