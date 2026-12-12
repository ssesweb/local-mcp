import { annotateSessionsWithProjects } from "../session-index.js";
import { stripTimelineStepPayloads } from "../step-details.js";
import {
  attachReplyCapabilities,
  buildAcpRawItems,
  buildDetailVersion,
  extractCollabSummaryFromTimeline,
  getTasksGroupedBySession,
  isFallbackSessionTitle,
  loadFullParsedDetailByEngine,
  mergeCollabSummaries,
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

export function createDetailLoader({
  agentHub,
  homeDir,
  uiDb,
  stepDetailStore,
  followUpQueues,
  discoveredCollabHints,
  snapshotStore,
  scheduleTaskInspectReconcile,
}) {
  // Maps sessionId -> Map<tailSeq, { sig, fromEnd }> so paging upward from partial tail resolves exact full seq.
  const tailAnchorStore = new Map();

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
    const cleanId = String(id || "").trim();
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
        const mergedLive = {
          ...existing,
          ...(cal
            ? {
                status: cal.effStatus,
                activeTaskId: task.taskId,
                canStop: cal.canStop,
                pendingPermission: cal.pendingPermission,
                pendingQuestion: cal.effStatus === "waiting" ? existing.pendingQuestion ?? null : null,
              }
            : {}),
          queuedCount: q.length,
          queuedItems: q,
        };
        attachReplyCapabilities([mergedLive], snap.probeMap, snap.registered);
        let liveTimeline = null;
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
          }
        }
        if (
          (!liveTimeline || liveTimeline.length === 0) &&
          (mergedLive.status === "running" || mergedLive.status === "waiting")
        ) {
          const out = agentHub.store.readTaskOutput(task.taskId, { cursor: null, maxChars: 8000 });
          const items = [];
          if (task.prompt) items.push({ kind: "user", text: task.prompt, time: task.createdAt });
          const rawOut = sanitizeTaskTimelineOutput(out?.text || out?.chunk || task.result?.summary || "");
          const headTruncated = Boolean(rawOut && out?.truncated && Number(out?.cursor || 0) > 0);
          const outText = headTruncated ? `... (earlier output omitted; showing latest)\n\n${rawOut}` : rawOut;
          if (outText) items.push({ kind: "assistant", text: outText, time: task.lastUpdatedAt || "" });
          liveTimeline = foldTimelineItems(items, {
            maxItems: 0,
            sessionStatus: mergedLive.status,
            cwd: task.cwd || mergedLive.cwd || "",
            collabCtx,
            currentSessionId: cleanId,
          });
        }
        if (Array.isArray(liveTimeline) && liveTimeline.length > 0) {
          const { timeline: slimLive, detailsByStepId } = stripTimelineStepPayloads(liveTimeline);
          const liveVer = buildDetailVersion(
            mergedLive,
            liveTimeline.length,
            Date.parse(task.lastUpdatedAt || "") || mergedLive.mtimeMs,
            liveTimeline.length
          );
          stepDetailStore.saveSessionSteps(cleanId, liveVer, detailsByStepId);
          if (!includeStepDetails && version && !before && version === liveVer) {
            return { unchanged: true, version: liveVer, id: cleanId, session: null };
          }
          const page = sliceTurnsPageInMemory(includeStepDetails ? liveTimeline : slimLive, { before, limit });
          return {
            unchanged: false,
            session: {
              ...stripInternalSession(mergedLive),
              ...page,
              hasMore: Boolean(page.hasOlder),
              version: liveVer,
            },
          };
        }
      }
    }

    // 2. Fast SQLite turn cache check by (source_mtime_ms, source_size)
    const fp = resolveSourceFingerprint(homeDir, engine, sid, existing);
    if (
      !includeStepDetails &&
      !bypassTurnCache &&
      !forceFullParse &&
      uiDb &&
      existing &&
      uiDb.hasValidTurns(cleanId, fp.mtimeMs, fp.size, TURNS_PARSER_VERSION)
    ) {
      const dbRow = uiDb.getSession(cleanId) || existing;
      const mergedStatus = existing.status || dbRow.status;
      const merged = {
        ...existing,
        ...dbRow,
        status: mergedStatus,
        activeTaskId: existing.activeTaskId || dbRow.activeTaskId,
        pendingPermission: existing.pendingPermission ?? dbRow.pendingPermission ?? null,
        pendingQuestion: mergedStatus === "waiting" ? existing.pendingQuestion ?? dbRow.pendingQuestion ?? null : null,
        canStop: Boolean(
          (mergedStatus === "running" || (mergedStatus === "waiting" && engine === "antigravity")) &&
            (existing.canStop || dbRow.canStop || (mergedStatus === "waiting" && engine === "antigravity"))
        ),
        queuedCount: q.length,
        queuedItems: q,
      };
      attachReplyCapabilities([merged], snap.probeMap, snap.registered);
      const curVer = buildDetailVersion(merged, dbRow.totalTurns || 0, fp.mtimeMs, fp.size);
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
      return {
        unchanged: false,
        session: {
          ...stripInternalSession(merged),
          ...page,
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
          pendingPermission: existing.pendingPermission ?? detailed.pendingPermission ?? null,
          pendingQuestion: detailed.status === "waiting" ? detailed.pendingQuestion ?? existing.pendingQuestion ?? null : null,
          canStop: Boolean(detailed.canStop || (detailed.status === "running" && existing.canStop)),
        }
      : detailed || (existing ? { ...existing } : null);

    if (!merged) return { session: null, unchanged: false };
    const isPartialTail = Boolean(detailed?._partialTail);
    const tasksForDetail = getTasksGroupedBySession(agentHub).get(cleanId);
    if (tasksForDetail?.length) {
      const cal = resolveSessionTaskCalibration(agentHub, scheduleTaskInspectReconcile, tasksForDetail, snap.probeMap.get(engine), merged);
      if (cal) {
        merged.status = cal.effStatus;
        merged.activeTaskId = cal.authTask.taskId;
        merged.canStop = cal.canStop;
        merged.pendingPermission = cal.pendingPermission;
        if (cal.effStatus !== "waiting") {
          merged.pendingQuestion = null;
        }
      }
    }
    attachReplyCapabilities([merged], snap.probeMap, snap.registered);
    merged.queuedCount = q.length;
    merged.queuedItems = q;

    const fullTimeline = Array.isArray(merged.timeline) ? merged.timeline : [];
    const effLimit = Math.max(1, Math.min(200, Number(limit) || DEFAULT_DETAIL_PAGE_LIMIT));
    const timelineForSlim = isPartialTail ? fullTimeline.slice(-effLimit) : fullTimeline;
    const { timeline: slimTimeline, detailsByStepId } = stripTimelineStepPayloads(timelineForSlim);
    const effMtime = Number(merged.sourceMtimeMs || fp.mtimeMs || merged.mtimeMs) || 0;
    const effSize = Number(merged.sourceSize ?? fp.size) || 0;
    const curVer = buildDetailVersion(merged, timelineForSlim.length, effMtime, effSize);
    stepDetailStore.saveSessionSteps(cleanId, curVer, detailsByStepId);

    const hintCollab = extractCollabSummaryFromTimeline(slimTimeline);
    if (hintCollab) {
      discoveredCollabHints.set(cleanId, hintCollab);
      merged.collabSummary = mergeCollabSummaries(merged.collabSummary, hintCollab);
      if (existing) existing.collabSummary = merged.collabSummary;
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
      return {
        unchanged: false,
        session: {
          ...stripInternalSession(merged),
          ...page,
          version: curVer,
        },
      };
    }

    if (uiDb) {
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
      });
      if (!includeStepDetails && version && !cursorBefore && version === curVer) {
        return { unchanged: true, version: curVer, id: cleanId, session: null };
      }
      const resolvedBefore =
        cursorBefore >= TAIL_SEQ_BASE
          ? resolveBeforeSeqFromTailAnchor(cleanId, cursorBefore, slimTimeline, limit)
          : cursorBefore;
      const page = includeStepDetails
        ? sliceTurnsPageInMemory(fullTimeline, { before: resolvedBefore, limit })
        : uiDb.getSessionTurnsPage(cleanId, { before: resolvedBefore, limit });
      return {
        unchanged: false,
        session: {
          ...stripInternalSession(merged),
          ...page,
          hasMore: Boolean(page.hasOlder),
          version: curVer,
        },
      };
    }

    const resolvedBefore =
      cursorBefore >= TAIL_SEQ_BASE
        ? resolveBeforeSeqFromTailAnchor(cleanId, cursorBefore, slimTimeline, limit)
        : cursorBefore;
    const page = sliceTurnsPageInMemory(includeStepDetails ? fullTimeline : slimTimeline, {
      before: resolvedBefore,
      limit,
    });
    return {
      unchanged: false,
      session: {
        ...stripInternalSession(merged),
        ...page,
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
    return after ? { sessionId: cleanId, step: after } : null;
  }

  return {
    loadSingleSessionDetail,
    getSessionStepDetail,
  };
}
