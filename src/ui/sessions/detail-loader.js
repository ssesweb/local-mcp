import { existsSync } from "node:fs";
import path from "node:path";

import { isPidAlive } from "../../agents/process-utils.js";
import { hydrateTimelineCollabNodes } from "../collab-nodes.js";
import { annotateSessionsWithProjects } from "../session-index.js";
import { stripTimelineStepPayloads } from "../step-details.js";
import {
  applyActiveRuntimeStatusToTimeline,
  attachReplyCapabilities,
  buildAcpRawItems,
  buildDetailVersion,
  extractCollabSummaryFromTimeline,
  getTasksGroupedBySession,
  isFallbackSessionTitle,
  loadFullParsedDetailByEngine,
  mergeCollabSummaries,
  normalizeSessionLookupId,
  resolveSessionStopCapability,
  resolveSessionTaskCalibration,
  resolveSourceFingerprint,
  sanitizeTaskTimelineOutput,
  stripInternalSession,
} from "./controller-helpers.js";
import {
  DEFAULT_DETAIL_PAGE_LIMIT,
  TAIL_FAST_PATH_MIN_BYTES,
  TAIL_SEQ_BASE,
  TURNS_PARSER_VERSION,
  computeTurnAnchorSig,
  foldTimelineItems,
  sliceTurnsPageInMemory,
} from "./io-cache.js";

const JSONL_TAIL_ENGINES = new Set(["antigravity", "codex", "claude"]);
const MAX_TAIL_ANCHOR_SESSIONS = 200;
const ACTIVE_SQLITE_WRITE_COALESCE_MS = 15_000;
const DOUBAO_EXPORT_COOLDOWN_MS = 15_000;
const MAX_DOUBAO_EXPORT_CACHE = 64;

function isDoubaoWithoutLocalTranscript(engine, fp) {
  if (engine !== "doubao") return false;
  const sp = String(fp?.sourcePath || "").trim();
  if (!sp) return true;
  if (path.basename(sp).toLowerCase() === "db_storage.json") return true;
  return !existsSync(sp);
}

function getLatestNonRunningTaskMs(tasksForKey) {
  if (!Array.isArray(tasksForKey) || tasksForKey.length === 0) return 0;
  let maxMs = 0;
  for (const t of tasksForKey) {
    if (!t) continue;
    if (t.status === "working" || t.status === "input_required" || t.status === "queued") continue;
    const ts = Date.parse(t.lastUpdatedAt || t.createdAt || "") || 0;
    if (ts > maxMs) maxMs = ts;
  }
  return maxMs;
}

export function createDetailLoader({
  agentHub,
  homeDir,
  uiDb,
  stepDetailStore,
  followUpQueues,
  discoveredCollabHints,
  snapshotStore,
  scheduleTaskInspectReconcile,
  events = null,
  now = () => Date.now(),
}) {
  // Maps sessionId -> Map<tailSeq, { sig, fromEnd }> so paging upward from partial tail resolves exact full seq.
  const tailAnchorStore = new Map();
  const lastActiveTurnsFlushAt = new Map();
  const doubaoExportInflight = new Map();
  const doubaoExportCooldown = new Map();
  const doubaoExportCache = new Map();

  function getPriorCachedTimeline(cleanId) {
    const cachedExport = doubaoExportCache.get(cleanId);
    if (Array.isArray(cachedExport?.timeline) && cachedExport.timeline.length > 0) {
      return cachedExport.timeline;
    }
    if (uiDb) {
      try {
        const dbPage = uiDb.getSessionTurnsPage(cleanId, { before: 0, limit: 200 });
        if (Array.isArray(dbPage?.timeline) && dbPage.timeline.length > 0) {
          return dbPage.timeline;
        }
      } catch {}
    }
    return [];
  }

  function mergePriorWithLiveTurns(priorTurns, liveTurns) {
    if (!Array.isArray(priorTurns) || priorTurns.length === 0) return liveTurns;
    if (!Array.isArray(liveTurns) || liveTurns.length === 0) return priorTurns;
    const combined = [...priorTurns, ...liveTurns];
    return combined.map((item, idx) => ({ ...item, seq: idx + 1 }));
  }

  function scheduleDoubaoAsyncExport(cleanId, sid, sessionObj, { snap, latestFinishedTaskMs = 0 } = {}) {
    const doubaoProvider = agentHub?.providers?.get?.("doubao");
    if (!sid || typeof doubaoProvider?.exportSession !== "function") return false;
    if (doubaoExportInflight.has(cleanId)) return false;
    const nowMs = now();
    const lastAttemptAt = doubaoExportCooldown.get(cleanId) || 0;
    const bypassedForNewTask = Boolean(latestFinishedTaskMs > 0 && latestFinishedTaskMs > lastAttemptAt);
    if (!bypassedForNewTask && nowMs - lastAttemptAt < DOUBAO_EXPORT_COOLDOWN_MS) {
      return false;
    }
    doubaoExportCooldown.set(cleanId, nowMs);
    doubaoExportInflight.set(cleanId, true);
    let exportPromise;
    try {
      exportPromise = Promise.resolve(doubaoProvider.exportSession(sid, { cwd: sessionObj?.cwd || "" }));
    } catch {
      doubaoExportInflight.delete(cleanId);
      return false;
    }
    const job = exportPromise
      .then((exported) => {
        const exportedTimeline = Array.isArray(exported?.timeline) ? exported.timeline : [];
        if (exportedTimeline.length === 0) return;
        const { timeline: slimTimeline, detailsByStepId } = stripTimelineStepPayloads(exportedTimeline);
        const exportedAtMs = Math.max(now(), latestFinishedTaskMs, Number(sessionObj?.mtimeMs || 0));
        const exportedSize =
          slimTimeline.reduce(
            (sum, it) => sum + String(it?.text || "").length + String(it?.output || "").length,
            0
          ) || slimTimeline.length;
        const updatedSession = {
          ...(sessionObj || {}),
          ...(exported || {}),
          id: cleanId,
          engine: "doubao",
          sessionId: sid,
          title:
            exported?.title && (!isFallbackSessionTitle(exported.title) || !sessionObj?.title)
              ? exported.title
              : sessionObj?.title || exported?.title || "",
          preview: exported?.preview || sessionObj?.preview || "",
          cwd: sessionObj?.cwd || exported?.cwd || "",
          source: sessionObj?.source || exported?.source || "doubao_cli",
          status: sessionObj?.status || exported?.status || "ready",
          mtimeMs: Math.max(Number(sessionObj?.mtimeMs || 0), Number(exported?.mtimeMs || 0)),
          turnsMtimeMs: exportedAtMs,
          totalTurns: slimTimeline.length,
        };
        if (doubaoExportCache.has(cleanId)) doubaoExportCache.delete(cleanId);
        doubaoExportCache.set(cleanId, {
          timeline: slimTimeline,
          rawTimeline: exportedTimeline,
          exportedAtMs,
          exportedSize,
          title: updatedSession.title,
          preview: updatedSession.preview,
          cwd: updatedSession.cwd,
        });
        while (doubaoExportCache.size > MAX_DOUBAO_EXPORT_CACHE) {
          const oldest = doubaoExportCache.keys().next().value;
          if (oldest === undefined) break;
          doubaoExportCache.delete(oldest);
        }
        const exportVer = buildDetailVersion(updatedSession, slimTimeline.length, exportedAtMs, exportedSize);
        stepDetailStore?.saveSessionSteps?.(cleanId, exportVer, detailsByStepId, { coalesceMs: 0 });
        if (uiDb) {
          const projectsRaw = snapshotStore?.getCachedProjects?.(snap?.sortedList || []) || [];
          const [annotated] = annotateSessionsWithProjects([updatedSession], projectsRaw);
          uiDb.saveSessionTurns(cleanId, {
            sessionObj: annotated || updatedSession,
            turns: slimTimeline,
            sourceMtimeMs: exportedAtMs,
            sourceSize: exportedSize,
            parserVer: TURNS_PARSER_VERSION,
            usage: updatedSession.usage,
            title: updatedSession.title,
            preview: updatedSession.preview,
            status: updatedSession.status,
            syncSourceFingerprint: false,
          });
        }
        events?.emit?.("change", {
          type: "session_detail_updated",
          sessionId: cleanId,
          source: "doubao_export",
          time: new Date().toISOString(),
        });
      })
      .catch(() => {})
      .finally(() => {
        doubaoExportInflight.delete(cleanId);
      });
    doubaoExportInflight.set(cleanId, job);
    return true;
  }

  function recordTailAnchors(sessionId, tailItems) {
    if (!sessionId || !Array.isArray(tailItems) || tailItems.length === 0) return;
    const m = new Map();
    const len = tailItems.length;
    for (let i = 0; i < len; i += 1) {
      const it = tailItems[i];
      if (!it || !Number.isFinite(Number(it.seq))) continue;
      m.set(Number(it.seq), { sig: computeTurnAnchorSig(it), fromEnd: len - i });
    }
    if (tailAnchorStore.has(sessionId)) tailAnchorStore.delete(sessionId);
    tailAnchorStore.set(sessionId, m);
    while (tailAnchorStore.size > MAX_TAIL_ANCHOR_SESSIONS) {
      const oldest = tailAnchorStore.keys().next().value;
      if (oldest === undefined) break;
      tailAnchorStore.delete(oldest);
    }
  }

  function resolveBeforeSeqFromTailAnchor(sessionId, cursorBefore, fullTimeline, limit) {
    if (cursorBefore < TAIL_SEQ_BASE) return cursorBefore;
    const total = Array.isArray(fullTimeline) ? fullTimeline.length : 0;
    if (total === 0) return 0;
    const anchor = tailAnchorStore.get(sessionId)?.get(cursorBefore);
    if (anchor?.sig) {
      const approxIdx = Math.max(0, Math.min(total - 1, total - anchor.fromEnd));
      // Scan outward from approxIdx first so duplicate short messages pick the exact tail occurrence
      for (let d = 0; d < total; d += 1) {
        const right = approxIdx + d;
        if (right < total && computeTurnAnchorSig(fullTimeline[right]) === anchor.sig) {
          return right + 1;
        }
        if (d > 0) {
          const left = approxIdx - d;
          if (left >= 0 && computeTurnAnchorSig(fullTimeline[left]) === anchor.sig) {
            return left + 1;
          }
        }
      }
    }
    if (anchor?.fromEnd > 0) {
      return Math.max(1, total - anchor.fromEnd + 1);
    }
    return Math.max(1, total - Math.max(1, Number(limit) || DEFAULT_DETAIL_PAGE_LIMIT) + 1);
  }

  function loadSingleSessionDetail(
    id,
    snap,
    {
      before = 0,
      limit = DEFAULT_DETAIL_PAGE_LIMIT,
      version = "",
      includeStepDetails = false,
      bypassTurnCache = false,
      forceFullParse = false,
    } = {}
  ) {
    const cleanId = normalizeSessionLookupId(id);
    if (!cleanId) return { session: null, unchanged: false };
    const existing = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    const colonIdx = cleanId.indexOf(":");
    const engine = existing?.engine || (colonIdx > 0 ? cleanId.slice(0, colonIdx) : "");
    const sid = existing?.sessionId || (colonIdx > 0 ? cleanId.slice(colonIdx + 1) : cleanId);
    const collabCtx = snap.collabCtx || null;
    const q = followUpQueues.get(cleanId) || [];

    // 1. Live active task (ACP or streaming task output), calibrated consistently with list overlay
    if (existing?.activeTaskId) {
      const grouped = getTasksGroupedBySession(agentHub);
      const tasksForKey = grouped.get(cleanId) || [];
      const cal = tasksForKey.length
        ? resolveSessionTaskCalibration(agentHub, scheduleTaskInspectReconcile, tasksForKey, snap.probeMap.get(engine), existing)
        : null;
      const task = cal?.authTask || agentHub.store.getTask(existing.activeTaskId);
      if (task) {
        const effStatus = cal ? cal.effStatus : existing.status;
        const stopCap = resolveSessionStopCapability({
          engine,
          status: effStatus,
          transport: task.transport || existing.transport || "",
          activeTask: task,
          probe: snap.probeMap.get(engine),
          hasAlivePid: Boolean(cal?.hasAlivePid),
          isLiveAcp: Boolean(cal?.isLiveAcp),
          queuedCount: q.length,
        });
        const mergedLive = {
          ...existing,
          ...(cal
            ? {
                status: effStatus,
                activeTaskId: task.taskId,
                pendingPermission: effStatus === "waiting" ? cal.pendingPermission ?? null : null,
                pendingQuestion: effStatus === "waiting" ? cal.pendingQuestion ?? existing.pendingQuestion ?? null : null,
                lastError: effStatus === "error" ? cal.lastError || "" : "",
                lastErrorTaskId: effStatus === "error" ? cal.lastErrorTaskId || "" : "",
                lastErrorAt: effStatus === "error" ? cal.lastErrorAt || "" : "",
              }
            : {}),
          canStop: stopCap.canStop,
          stopMode: stopCap.stopMode,
          remoteStopSupported: stopCap.remoteStopSupported,
          queuedCount: q.length,
          queuedItems: q,
        };
        attachReplyCapabilities([mergedLive], snap.probeMap, snap.registered);
        let liveTimeline = null;
        let liveSourceSize = 0;
        let liveSourceMtimeMs = Date.parse(task.lastUpdatedAt || "") || mergedLive.mtimeMs || 0;
        const acpTimeline = agentHub.acpManager?.readTaskTimeline?.(task.taskId);
        if (acpTimeline?.items?.length) {
          const acpRaw = buildAcpRawItems(acpTimeline, task.cwd || mergedLive.cwd || "");
          if (acpRaw) {
            liveTimeline = foldTimelineItems(acpRaw, {
              maxItems: 0,
              sessionStatus: mergedLive.status,
              cwd: task.cwd || mergedLive.cwd || "",
              collabCtx,
              currentSessionId: cleanId,
            });
            for (const rawItem of acpRaw) {
              liveSourceSize +=
                String(rawItem?.text || "").length +
                String(rawItem?.output || "").length +
                String(rawItem?.arguments || "").length;
            }
            if (Number(acpTimeline.updatedAtMs) > liveSourceMtimeMs) {
              liveSourceMtimeMs = Number(acpTimeline.updatedAtMs);
            }
          }
        }
        const liveFp = resolveSourceFingerprint(homeDir, engine, sid, existing, { env: agentHub?.env });
        const hasDiskTranscript = Boolean(
          liveFp?.sourcePath &&
            Number(liveFp.size || 0) > 0 &&
            !isDoubaoWithoutLocalTranscript(engine, liveFp)
        );
        if (
          (!liveTimeline || liveTimeline.length === 0) &&
          !hasDiskTranscript &&
          (mergedLive.status === "running" || mergedLive.status === "waiting")
        ) {
          const out = agentHub.store.readTaskOutput(task.taskId, { cursor: null, maxChars: 8000 });
          const items = [];
          const livePrompt = task.prompt || agentHub.store.getTaskPrompt?.(task.taskId) || "";
          if (livePrompt) items.push({ kind: "user", text: livePrompt, time: task.createdAt });
          const rawOut = sanitizeTaskTimelineOutput(out?.text || out?.chunk || task.result?.summary || "");
          const headTruncated = Boolean(rawOut && out?.truncated && Number(out?.cursor || 0) > 0);
          const outText = headTruncated ? `... (earlier output omitted; showing latest)\n\n${rawOut}` : rawOut;
          if (outText) items.push({ kind: "assistant", text: outText, time: task.lastUpdatedAt || "" });
          if (Number(out?.mtimeMs) > liveSourceMtimeMs) {
            liveSourceMtimeMs = Number(out.mtimeMs);
          }
          const liveFolded = foldTimelineItems(items, {
            maxItems: 0,
            sessionStatus: mergedLive.status,
            cwd: task.cwd || mergedLive.cwd || "",
            collabCtx,
            currentSessionId: cleanId,
          });
          const priorHistory = getPriorCachedTimeline(cleanId);
          liveTimeline = mergePriorWithLiveTurns(priorHistory, liveFolded);
          liveSourceSize = (Number(out?.totalChars || 0) || outText.length) + priorHistory.length;
        }
        if (Array.isArray(liveTimeline) && liveTimeline.length > 0) {
          const { timeline: slimLive, detailsByStepId } = stripTimelineStepPayloads(liveTimeline);
          const liveVer = buildDetailVersion(
            mergedLive,
            liveTimeline.length,
            liveSourceMtimeMs || mergedLive.mtimeMs,
            liveSourceSize || liveTimeline.length
          );
          const isStreamingActive = mergedLive.status === "running" || mergedLive.status === "waiting";
          stepDetailStore.saveSessionSteps(cleanId, liveVer, detailsByStepId, {
            coalesceMs: isStreamingActive ? ACTIVE_SQLITE_WRITE_COALESCE_MS : 0,
          });
          if (!includeStepDetails && version && !before && version === liveVer) {
            return { unchanged: true, version: liveVer, id: cleanId, session: null };
          }
          const page = sliceTurnsPageInMemory(includeStepDetails ? liveTimeline : slimLive, { before, limit });
          const activeBackgroundTasks = Array.isArray(mergedLive.activeBackgroundTasks) ? mergedLive.activeBackgroundTasks : [];
          const activeSubagents = Array.isArray(mergedLive.activeSubagents) ? mergedLive.activeSubagents : [];
          return {
            unchanged: false,
            session: {
              ...stripInternalSession(mergedLive),
              activeBackgroundTasks,
              activeSubagents,
              ...page,
              hasMore: Boolean(page.hasOlder),
              version: liveVer,
            },
          };
        }
      }
    }

    // 2. Fast SQLite turn cache check by (source_mtime_ms, source_size)
    const fp = resolveSourceFingerprint(homeDir, engine, sid, existing, { env: agentHub?.env });
    const isDoubaoNoTranscript = isDoubaoWithoutLocalTranscript(engine, fp);
    const doubaoTasksForKey = isDoubaoNoTranscript ? getTasksGroupedBySession(agentHub).get(cleanId) || [] : [];
    const doubaoLatestFinishedTaskMs = isDoubaoNoTranscript ? getLatestNonRunningTaskMs(doubaoTasksForKey) : 0;
    const cacheCheckMtime = isDoubaoNoTranscript
      ? 0
      : fp.isSqlite && Number(existing?.sourceMtimeMs) > 0 && existing?.status !== "running" && existing?.status !== "waiting"
        ? Number(existing.sourceMtimeMs)
        : fp.mtimeMs;
    const cacheCheckSize = isDoubaoNoTranscript
      ? 0
      : fp.isSqlite && Number(existing?.sourceMtimeMs) > 0 && existing?.status !== "running" && existing?.status !== "waiting"
        ? Number(existing.sourceSize || 0)
        : fp.size;
    if (
      !includeStepDetails &&
      !bypassTurnCache &&
      !forceFullParse &&
      uiDb &&
      existing &&
      uiDb.hasValidTurns(cleanId, cacheCheckMtime, cacheCheckSize, TURNS_PARSER_VERSION)
    ) {
      const dbRow = uiDb.getSession(cleanId) || existing;
      const activeTaskId = existing.activeTaskId || dbRow.activeTaskId || "";
      const activeTaskObj = activeTaskId ? agentHub.store.getTask?.(activeTaskId) || null : null;
      const acpTerminalReady = Boolean(
        activeTaskObj?.transport === "acp" &&
          (activeTaskObj.status === "completed" || activeTaskObj.status === "cancelled")
      );
      const rawCachedStatus = existing.status || dbRow.status;
      const mergedStatus = acpTerminalReady
        ? "ready"
        : rawCachedStatus === "idle"
          ? "ready"
          : rawCachedStatus;
      const cachedStopCap = resolveSessionStopCapability({
        engine,
        status: mergedStatus,
        transport: activeTaskObj?.transport || existing.transport || dbRow.transport || "",
        activeTask: activeTaskObj,
        probe: snap.probeMap.get(engine),
        hasAlivePid: Boolean(activeTaskObj?.pid && isPidAlive(activeTaskObj.pid)),
        isLiveAcp: Boolean(activeTaskObj && agentHub.acpManager?.hasTask?.(activeTaskObj.taskId)),
        queuedCount: q.length,
      });
      const cachedLastError =
        mergedStatus === "error"
          ? String(
              existing.lastError ||
                activeTaskObj?.error?.message ||
                activeTaskObj?.statusMessage ||
                ""
            ).slice(0, 500)
          : "";
      const cachedLastErrorTaskId =
        mergedStatus === "error"
          ? String(existing.lastErrorTaskId || activeTaskObj?.taskId || "")
          : "";
      const merged = {
        ...existing,
        ...dbRow,
        status: mergedStatus,
        activeTaskId,
        pendingPermission:
          acpTerminalReady || mergedStatus !== "waiting"
            ? null
            : existing.pendingPermission ?? dbRow.pendingPermission ?? null,
        pendingQuestion: mergedStatus === "waiting" ? existing.pendingQuestion ?? dbRow.pendingQuestion ?? null : null,
        lastError: cachedLastError,
        lastErrorTaskId: cachedLastErrorTaskId,
        lastErrorAt: mergedStatus === "error" ? String(existing.lastErrorAt || activeTaskObj?.lastUpdatedAt || "") : "",
        canStop: cachedStopCap.canStop,
        stopMode: cachedStopCap.stopMode,
        remoteStopSupported: cachedStopCap.remoteStopSupported,
        queuedCount: q.length,
        queuedItems: q,
      };
      attachReplyCapabilities([merged], snap.probeMap, snap.registered);
      const hubCollab = snap.collabCtx?.collabSummaryBySession?.get(cleanId) || null;
      if (hubCollab) {
        merged.collabSummary = mergeCollabSummaries(hubCollab, merged.collabSummary);
      }
      const parentInfo = snap.collabCtx?.subagentParentByChild?.get(cleanId) || null;
      if (parentInfo && !merged._nativeTopLevel) {
        merged.isSubagent = true;
        merged.parentSessionId = parentInfo.parentId;
        merged.parentTitle = parentInfo.parentTitle;
        merged.parentEngine = parentInfo.parentEngine;
      } else {
        merged.isSubagent = false;
        delete merged.parentSessionId;
        delete merged.parentTitle;
        delete merged.parentEngine;
      }
      if (isDoubaoNoTranscript && mergedStatus !== "running" && mergedStatus !== "waiting") {
        const cachedTurnsMtimeMs = Math.max(
          Number(dbRow.turnsMtimeMs || 0),
          Number(doubaoExportCache.get(cleanId)?.exportedAtMs || 0)
        );
        if (Number(dbRow.totalTurns || 0) === 0 || doubaoLatestFinishedTaskMs > cachedTurnsMtimeMs) {
          scheduleDoubaoAsyncExport(cleanId, sid, merged, {
            snap,
            latestFinishedTaskMs: doubaoLatestFinishedTaskMs,
          });
        }
      }
      const verMtime = isDoubaoNoTranscript
        ? Math.max(Number(fp.mtimeMs || 0), Number(dbRow.turnsMtimeMs || 0))
        : fp.mtimeMs;
      const verSize = isDoubaoNoTranscript
        ? Math.max(Number(fp.size || 0), Number(dbRow.totalTurns || 0))
        : fp.size;
      const curVer = buildDetailVersion(merged, dbRow.totalTurns || 0, verMtime, verSize);
      if (version && !before && version === curVer) {
        return { unchanged: true, version: curVer, id: cleanId, session: null };
      }
      let effectiveBefore = Number(before) || 0;
      if (effectiveBefore >= TAIL_SEQ_BASE) {
        const allDbTurns = uiDb.getSessionTurnsPage(cleanId, { before: 0, limit: 200 }).timeline;
        const totalInDb = Number(dbRow.totalTurns || allDbTurns.length || 0);
        const tailBaseOffset = Math.max(0, totalInDb - allDbTurns.length);
        const resolvedLocal = resolveBeforeSeqFromTailAnchor(cleanId, effectiveBefore, allDbTurns, limit);
        effectiveBefore = tailBaseOffset + resolvedLocal;
      }
      const page = uiDb.getSessionTurnsPage(cleanId, { before: effectiveBefore, limit });
      const activeBackgroundTasks = Array.isArray(merged.activeBackgroundTasks) ? merged.activeBackgroundTasks : [];
      const activeSubagents = Array.isArray(merged.activeSubagents) ? merged.activeSubagents : [];
      const hydratedTimeline = applyActiveRuntimeStatusToTimeline(
        hydrateTimelineCollabNodes(page.timeline, snap.collabCtx, {
          currentSessionId: cleanId,
        }),
        activeBackgroundTasks,
        activeSubagents
      );
      return {
        unchanged: false,
        session: {
          ...stripInternalSession(merged),
          activeBackgroundTasks,
          activeSubagents,
          ...page,
          timeline: hydratedTimeline,
          hasMore: Boolean(page.hasOlder),
          version: curVer,
        },
      };
    }

    // 3. Cache miss or source updated -> tail fast-path / byte-offset incremental / full streaming parse
    const cursorBefore = Number(before) || 0;
    const isJsonlEngine = JSONL_TAIL_ENGINES.has(engine);
    const canTailFastPath =
      isJsonlEngine &&
      cursorBefore === 0 &&
      !includeStepDetails &&
      !forceFullParse &&
      fp.size > TAIL_FAST_PATH_MIN_BYTES;

    const detailed = loadFullParsedDetailByEngine(homeDir, engine, sid, existing, {
      collabCtx,
      tailOnly: canTailFastPath,
      tailLimit: limit,
      allowIncremental: !forceFullParse,
      env: agentHub?.env,
    });
    const merged = detailed && existing
      ? {
          ...existing,
          ...detailed,
          title:
            detailed.title && (!isFallbackSessionTitle(detailed.title) || !existing.title)
              ? detailed.title
              : existing.title || detailed.title,
          cwd: detailed.cwd || existing.cwd,
          projectName: detailed.projectName || existing.projectName,
          usage: detailed.usage || existing.usage,
          activeTaskId: existing.activeTaskId || detailed.activeTaskId,
          transport: existing.transport || detailed.transport,
          pendingPermission:
            detailed.status === "waiting" ? existing.pendingPermission ?? detailed.pendingPermission ?? null : null,
          pendingQuestion: detailed.status === "waiting" ? detailed.pendingQuestion ?? existing.pendingQuestion ?? null : null,
          canStop: Boolean(detailed.canStop || (detailed.status === "running" && existing.canStop)),
        }
      : detailed || (existing ? { ...existing } : null);

    if (!merged) return { session: null, unchanged: false };
    const isPartialTail = Boolean(detailed?._partialTail);
    const tasksForDetail = getTasksGroupedBySession(agentHub).get(cleanId);
    let resolvedCal = null;
    if (tasksForDetail?.length) {
      resolvedCal = resolveSessionTaskCalibration(agentHub, scheduleTaskInspectReconcile, tasksForDetail, snap.probeMap.get(engine), merged);
      if (resolvedCal) {
        merged.status = resolvedCal.effStatus;
        merged.activeTaskId = resolvedCal.authTask.taskId;
        merged.pendingPermission =
          resolvedCal.effStatus === "waiting" ? resolvedCal.pendingPermission ?? merged.pendingPermission ?? null : null;
        merged.lastError = resolvedCal.effStatus === "error" ? resolvedCal.lastError || "" : "";
        merged.lastErrorTaskId = resolvedCal.effStatus === "error" ? resolvedCal.lastErrorTaskId || "" : "";
        merged.lastErrorAt = resolvedCal.effStatus === "error" ? resolvedCal.lastErrorAt || "" : "";
        if (resolvedCal.effStatus === "waiting") {
          merged.pendingQuestion = resolvedCal.pendingQuestion ?? merged.pendingQuestion ?? null;
        } else {
          merged.pendingQuestion = null;
        }
      }
    }
    attachReplyCapabilities([merged], snap.probeMap, snap.registered);
    merged.queuedCount = q.length;
    merged.queuedItems = q;
    const finalStopCap = resolveSessionStopCapability({
      engine: merged.engine || engine,
      status: merged.status,
      transport: resolvedCal?.authTask?.transport || merged.transport || "",
      activeTask: resolvedCal?.authTask || null,
      probe: snap.probeMap.get(engine),
      hasAlivePid: Boolean(resolvedCal?.hasAlivePid),
      isLiveAcp: Boolean(resolvedCal?.isLiveAcp),
      queuedCount: q.length,
    });
    merged.canStop = finalStopCap.canStop;
    merged.stopMode = finalStopCap.stopMode;
    merged.remoteStopSupported = finalStopCap.remoteStopSupported;

    let fullTimeline = Array.isArray(merged.timeline) ? merged.timeline : [];
    const isStreamingActive = merged.status === "running" || merged.status === "waiting";
    let usedLiveTaskFallback = false;
    let liveFallbackMtimeMs = 0;
    let liveFallbackSize = 0;
    if (isDoubaoNoTranscript && fullTimeline.length === 0 && !isStreamingActive) {
      const cachedExport = doubaoExportCache.get(cleanId);
      if (Array.isArray(cachedExport?.timeline) && cachedExport.timeline.length > 0) {
        fullTimeline = cachedExport.timeline;
        liveFallbackMtimeMs = Math.max(liveFallbackMtimeMs, Number(cachedExport.exportedAtMs || 0));
        liveFallbackSize = Math.max(liveFallbackSize, Number(cachedExport.exportedSize || 0));
        if (doubaoLatestFinishedTaskMs > Number(cachedExport.exportedAtMs || 0)) {
          scheduleDoubaoAsyncExport(cleanId, sid, merged, {
            snap,
            latestFinishedTaskMs: doubaoLatestFinishedTaskMs,
          });
        }
      } else {
        scheduleDoubaoAsyncExport(cleanId, sid, merged, {
          snap,
          latestFinishedTaskMs: doubaoLatestFinishedTaskMs,
        });
      }
    }
    if (fullTimeline.length === 0 && isStreamingActive) {
      const fallbackTask =
        resolvedCal?.authTask || (merged.activeTaskId ? agentHub.store.getTask?.(merged.activeTaskId) : null);
      if (fallbackTask) {
        const out = agentHub.store.readTaskOutput(fallbackTask.taskId, { cursor: null, maxChars: 8000 });
        const fallbackItems = [];
        const fallbackPrompt = fallbackTask.prompt || agentHub.store.getTaskPrompt?.(fallbackTask.taskId) || "";
        if (fallbackPrompt) {
          fallbackItems.push({ kind: "user", text: fallbackPrompt, time: fallbackTask.createdAt });
        }
        const rawOut = sanitizeTaskTimelineOutput(out?.text || out?.chunk || fallbackTask.result?.summary || "");
        const headTruncated = Boolean(rawOut && out?.truncated && Number(out?.cursor || 0) > 0);
        const outText = headTruncated ? `... (earlier output omitted; showing latest)\n\n${rawOut}` : rawOut;
        if (outText) {
          fallbackItems.push({ kind: "assistant", text: outText, time: fallbackTask.lastUpdatedAt || "" });
        }
        if (fallbackItems.length > 0) {
          const liveFolded = foldTimelineItems(fallbackItems, {
            maxItems: 0,
            sessionStatus: merged.status,
            cwd: fallbackTask.cwd || merged.cwd || "",
            collabCtx,
            currentSessionId: cleanId,
          });
          const priorHistory = getPriorCachedTimeline(cleanId);
          fullTimeline = mergePriorWithLiveTurns(priorHistory, liveFolded);
          usedLiveTaskFallback = true;
          liveFallbackMtimeMs = Math.max(
            Date.parse(fallbackTask.lastUpdatedAt || "") || 0,
            Number(out?.mtimeMs || 0)
          );
          liveFallbackSize = (Number(out?.totalChars || 0) || outText.length || fullTimeline.length) + priorHistory.length;
        }
      }
    }
    const effLimit = Math.max(1, Math.min(200, Number(limit) || DEFAULT_DETAIL_PAGE_LIMIT));
    const timelineForSlim = isPartialTail ? fullTimeline.slice(-effLimit) : fullTimeline;
    const { timeline: slimTimeline, detailsByStepId } = stripTimelineStepPayloads(timelineForSlim);
    const effMtime = fp.isSqlite
      ? Math.max(
          Number(existing?.sourceMtimeMs || merged.sourceMtimeMs) > 0
            ? Number(existing?.sourceMtimeMs || merged.sourceMtimeMs)
            : Math.max(Number(fp.mtimeMs || 0), Number(merged.mtimeMs || 0)),
          liveFallbackMtimeMs
        )
      : Math.max(Number(merged.sourceMtimeMs || fp.mtimeMs || merged.mtimeMs) || 0, liveFallbackMtimeMs);
    const effSize = fp.isSqlite
      ? Math.max(Number(existing?.sourceSize ?? merged.sourceSize ?? 0) || 0, liveFallbackSize)
      : Math.max(Number(merged.sourceSize ?? fp.size) || 0, liveFallbackSize);
    const curVer = buildDetailVersion(merged, timelineForSlim.length, effMtime, effSize);
    stepDetailStore.saveSessionSteps(cleanId, curVer, detailsByStepId, {
      coalesceMs: isStreamingActive ? ACTIVE_SQLITE_WRITE_COALESCE_MS : 0,
    });

    const hubCollab = snap.collabCtx?.collabSummaryBySession?.get(cleanId) || null;
    const hintCollab = extractCollabSummaryFromTimeline(slimTimeline);
    if (hintCollab) {
      discoveredCollabHints.set(cleanId, hintCollab);
    }
    const baseCollab = hubCollab ? mergeCollabSummaries(hubCollab, merged.collabSummary) : merged.collabSummary;
    if (baseCollab || hintCollab) {
      merged.collabSummary = mergeCollabSummaries(baseCollab, hintCollab);
      if (existing) existing.collabSummary = merged.collabSummary;
    }
    const parentInfo = snap.collabCtx?.subagentParentByChild?.get(cleanId) || null;
    if (parentInfo && !merged._nativeTopLevel) {
      merged.isSubagent = true;
      merged.parentSessionId = parentInfo.parentId;
      merged.parentTitle = parentInfo.parentTitle;
      merged.parentEngine = parentInfo.parentEngine;
    } else {
      merged.isSubagent = false;
      delete merged.parentSessionId;
      delete merged.parentTitle;
      delete merged.parentEngine;
    }

    if (isPartialTail) {
      recordTailAnchors(cleanId, slimTimeline);
      if (!includeStepDetails && version && !cursorBefore && version === curVer) {
        return { unchanged: true, version: curVer, id: cleanId, session: null };
      }
      const rawTailPage = sliceTurnsPageInMemory(slimTimeline, { before: 0, limit: effLimit });
      const page = {
        ...rawTailPage,
        totalTurns: rawTailPage.timeline.length,
        hasOlder: true,
        hasMore: true,
        olderCount: 0,
        partialTail: true,
      };
      const activeBackgroundTasks = Array.isArray(merged.activeBackgroundTasks) ? merged.activeBackgroundTasks : [];
      const activeSubagents = Array.isArray(merged.activeSubagents) ? merged.activeSubagents : [];
      return {
        unchanged: false,
        session: {
          ...stripInternalSession(merged),
          activeBackgroundTasks,
          activeSubagents,
          ...page,
          timeline: applyActiveRuntimeStatusToTimeline(page.timeline, activeBackgroundTasks, activeSubagents),
          version: curVer,
        },
      };
    }

    const skipEmptyDoubaoCacheWrite = isDoubaoNoTranscript && slimTimeline.length === 0;
    if (uiDb && !usedLiveTaskFallback && !skipEmptyDoubaoCacheWrite) {
      const nowMs = Date.now();
      const lastFlushAt = lastActiveTurnsFlushAt.get(cleanId) || 0;
      const shouldSkipStreamingWrite = isStreamingActive && nowMs - lastFlushAt < ACTIVE_SQLITE_WRITE_COALESCE_MS;
      let wroteToDb = false;
      if (!shouldSkipStreamingWrite) {
        const projectsRaw = snapshotStore.getCachedProjects(snap.sortedList);
        const [annotated] = annotateSessionsWithProjects([merged], projectsRaw);
        uiDb.saveSessionTurns(cleanId, {
          sessionObj: annotated || merged,
          turns: slimTimeline,
          sourceMtimeMs: effMtime,
          sourceSize: effSize,
          parserVer: TURNS_PARSER_VERSION,
          usage: merged.usage,
          title: merged.title,
          preview: merged.preview,
          status: merged.status,
          syncSourceFingerprint: !fp.isSqlite && effMtime > 0,
        });
        wroteToDb = true;
        if (isStreamingActive) {
          if (lastActiveTurnsFlushAt.size >= 256) {
            const oldestKey = lastActiveTurnsFlushAt.keys().next().value;
            if (oldestKey !== undefined) lastActiveTurnsFlushAt.delete(oldestKey);
          }
          lastActiveTurnsFlushAt.set(cleanId, nowMs);
        } else {
          lastActiveTurnsFlushAt.delete(cleanId);
        }
      }
      if (!includeStepDetails && version && !cursorBefore && version === curVer) {
        return { unchanged: true, version: curVer, id: cleanId, session: null };
      }
      const resolvedBefore =
        cursorBefore >= TAIL_SEQ_BASE
          ? resolveBeforeSeqFromTailAnchor(cleanId, cursorBefore, slimTimeline, limit)
          : cursorBefore;
      // Slice directly from the just-built in-memory timeline instead of re-reading and JSON.parse-ing from SQLite.
      const page = sliceTurnsPageInMemory(includeStepDetails ? fullTimeline : slimTimeline, {
        before: resolvedBefore,
        limit,
      });
      const activeBackgroundTasks = Array.isArray(merged.activeBackgroundTasks) ? merged.activeBackgroundTasks : [];
      const activeSubagents = Array.isArray(merged.activeSubagents) ? merged.activeSubagents : [];
      const hydratedTimeline = applyActiveRuntimeStatusToTimeline(
        hydrateTimelineCollabNodes(page.timeline, snap.collabCtx, {
          currentSessionId: cleanId,
        }),
        activeBackgroundTasks,
        activeSubagents
      );
      return {
        unchanged: false,
        session: {
          ...stripInternalSession(merged),
          activeBackgroundTasks,
          activeSubagents,
          ...page,
          timeline: hydratedTimeline,
          hasMore: Boolean(page.hasOlder),
          version: curVer,
        },
      };
    }

    if (!includeStepDetails && version && !cursorBefore && version === curVer) {
      return { unchanged: true, version: curVer, id: cleanId, session: null };
    }
    const resolvedBefore =
      cursorBefore >= TAIL_SEQ_BASE
        ? resolveBeforeSeqFromTailAnchor(cleanId, cursorBefore, slimTimeline, limit)
        : cursorBefore;
    const page = sliceTurnsPageInMemory(includeStepDetails ? fullTimeline : slimTimeline, {
      before: resolvedBefore,
      limit,
    });
    const activeBackgroundTasks = Array.isArray(merged.activeBackgroundTasks) ? merged.activeBackgroundTasks : [];
    const activeSubagents = Array.isArray(merged.activeSubagents) ? merged.activeSubagents : [];
    const hydratedTimeline = applyActiveRuntimeStatusToTimeline(
      hydrateTimelineCollabNodes(page.timeline, snap.collabCtx, {
        currentSessionId: cleanId,
      }),
      activeBackgroundTasks,
      activeSubagents
    );
    return {
      unchanged: false,
      session: {
        ...stripInternalSession(merged),
        activeBackgroundTasks,
        activeSubagents,
        ...page,
        timeline: hydratedTimeline,
        hasMore: Boolean(page.hasOlder),
        version: curVer,
      },
    };
  }

  function getSessionStepDetail(id, stepId) {
    const cleanId = String(id || "").trim();
    const cleanStepId = String(stepId || "").trim();
    if (!cleanId || !cleanStepId) return null;
    const snap = snapshotStore.getSnapshot();
    const existing = snap.byKey.get(cleanId) || uiDb?.getSession(cleanId) || null;
    const colonIdx = cleanId.indexOf(":");
    const engine = existing?.engine || (colonIdx > 0 ? cleanId.slice(0, colonIdx) : "");
    const sid = existing?.sessionId || (colonIdx > 0 ? cleanId.slice(colonIdx + 1) : cleanId);
    const canTrustCached = Boolean(existing && existing.status !== "running" && existing.status !== "waiting");
    if (canTrustCached) {
      const fp = resolveSourceFingerprint(homeDir, engine, sid, existing);
      const effMtime = Math.round(Number(fp.mtimeMs || existing.sourceMtimeMs || existing.mtimeMs || 0));
      const effSize = Number(fp.size ?? existing.sourceSize ?? 0);
      const expectedPrefix = `${effMtime}:${effSize}:`;
      const cachedVer = stepDetailStore.getSessionVersion(cleanId);
      if (cachedVer && cachedVer.startsWith(expectedPrefix)) {
        const hit = stepDetailStore.getStepDetail(cleanId, cleanStepId, cachedVer);
        if (hit) {
          return { sessionId: cleanId, step: hit };
        }
      }
    }
    const loaded = loadSingleSessionDetail(cleanId, snap, { bypassTurnCache: true });
    let ver = loaded?.session?.version || loaded?.version || "";
    let after = ver ? stepDetailStore.getStepDetail(cleanId, cleanStepId, ver) : null;
    if (!after && loaded?.session?.partialTail) {
      const fullLoaded = loadSingleSessionDetail(cleanId, snap, { bypassTurnCache: true, forceFullParse: true });
      ver = fullLoaded?.session?.version || fullLoaded?.version || ver;
      if (ver) after = stepDetailStore.getStepDetail(cleanId, cleanStepId, ver);
    }
    if (!after) {
      // Fallback for immutable steps already stored from an earlier snapshot (e.g. shifted outside latest 48-step window).
      after = stepDetailStore.getStepDetail(cleanId, cleanStepId, "");
    }
    return after ? { sessionId: cleanId, step: after } : null;
  }

  return {
    loadSingleSessionDetail,
    getSessionStepDetail,
  };
}
