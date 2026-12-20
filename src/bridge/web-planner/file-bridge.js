/**
 * LocalMCP Web Planner - file bridge.
 *
 * The file path of the Web Planner bridge: read a local text file, slice it
 * into attachment-sized chunks (Google AI 模式 truncates a single message's
 * attachment text at about 1.59M chars and accepts at most 10 attachments),
 * push a file prompt to the extension, then write the full reply text back
 * to a local output file.
 */

export const FILE_BRIDGE_LIMITS = Object.freeze({
  chunkChars: 400_000,
  maxChunks: 3,
  maxPromptChars: 30_000,
  maxReplyChars: 500_000,
  maxAttempts: 2,
});

/**
 * Split a text into chunks no longer than chunkChars. Prefers newline
 * boundaries and never cuts a UTF-16 surrogate pair in half.
 */
export function splitTextIntoChunks(text, chunkChars = FILE_BRIDGE_LIMITS.chunkChars) {
  const source = String(text ?? "");
  if (!source) return [];
  const limit = Math.max(1, Math.floor(Number(chunkChars) || FILE_BRIDGE_LIMITS.chunkChars));
  const chunks = [];
  let start = 0;
  while (start < source.length) {
    let end = Math.min(source.length, start + limit);
    if (end < source.length) {
      const newline = source.lastIndexOf("\n", end - 1);
      if (newline >= start + Math.floor(limit / 2)) end = newline + 1;
      const code = source.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= start) end = Math.min(source.length, start + limit);
    chunks.push(source.slice(start, end));
    start = end;
  }
  return chunks;
}

export function chunkFileName(name, index, total) {
  const clean = String(name || "attachment.txt").replace(/[\\/]/g, "_").trim() || "attachment.txt";
  if (total <= 1) return clean;
  const dot = clean.lastIndexOf(".");
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : "";
  return `${stem}.part${index + 1}of${total}${ext}`;
}

export function buildFilePrompt({ prompt = "", inputName = "", chunkCount = 1 } = {}) {
  const base = String(prompt || "").trim();
  if (chunkCount > 1) {
    return `附件是本地文件《${inputName}》按顺序切成的 ${chunkCount} 个切片，请把它们当成同一份完整文件来阅读。\n\n${base}`;
  }
  return base;
}

/**
 * Cut a reply that exceeds maxReplyChars without splitting a UTF-16 surrogate
 * pair. Returns { text, truncated, originalChars }.
 */
export function truncateReplyText(text, maxChars = FILE_BRIDGE_LIMITS.maxReplyChars) {
  const source = String(text ?? "");
  const limit = Math.max(1, Math.floor(Number(maxChars) || FILE_BRIDGE_LIMITS.maxReplyChars));
  if (source.length <= limit) return { text: source, truncated: false, originalChars: source.length };
  let end = limit;
  const code = source.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: source.slice(0, end), truncated: true, originalChars: source.length };
}

function fail(errorCode, error, extra = {}) {
  return { ok: false, errorCode, error, ...extra };
}

export function createWebPlannerFileBridge({
  readTextFile,
  writeTextFile,
  broadcast = () => {},
  now = () => Date.now(),
  idFactory = null,
  limits = FILE_BRIDGE_LIMITS,
} = {}) {
  if (typeof readTextFile !== "function") {
    throw new TypeError("createWebPlannerFileBridge requires readTextFile");
  }
  if (typeof writeTextFile !== "function") {
    throw new TypeError("createWebPlannerFileBridge requires writeTextFile");
  }

  const runs = new Map();
  let localSeq = 0;
  const effectiveLimits = { ...FILE_BRIDGE_LIMITS, ...(limits || {}) };
  const maxAttempts = Math.max(1, Math.floor(Number(effectiveLimits.maxAttempts) || 1));

  function nextId() {
    localSeq += 1;
    if (typeof idFactory === "function") return String(idFactory(localSeq));
    return `wpf-${localSeq}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function snapshot(run) {
    return {
      runId: run.id,
      status: run.status,
      prompt: run.prompt,
      inputName: run.inputName || "",
      inputPath: run.inputPath || "",
      inputChars: run.inputChars || 0,
      chunkCount: run.chunkCount || 0,
      outputPath: run.outputPath || "",
      replyChars: run.replyChars || 0,
      replyRawChars: run.replyRawChars || 0,
      truncated: Boolean(run.truncated),
      attempt: run.attempt || 1,
      maxAttempts: run.maxAttempts || maxAttempts,
      error: run.error || "",
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  function filePromptMessage(run) {
    return {
      type: "web-planner:file-prompt",
      runId: run.id,
      prompt: run.modelPrompt,
      attachments: run.attachments,
      attempt: run.attempt || 1,
      retry: (run.attempt || 1) > 1,
    };
  }

  function fileStateMessage(run) {
    return {
      type: "web-planner:file-state",
      runId: run.id,
      status: run.status,
      error: run.error || "",
      outputPath: run.outputPath || "",
      replyChars: run.replyChars || 0,
      replyRawChars: run.replyRawChars || 0,
      truncated: Boolean(run.truncated),
      attempt: run.attempt || 1,
    };
  }

  async function createRun({ prompt = "", inputPath = "", outputPath = "" } = {}) {
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) return fail("PROMPT_REQUIRED", "prompt is required");
    const cleanInput = String(inputPath || "").trim();
    const cleanOutput = String(outputPath || "").trim();

    let input = null;
    if (cleanInput) {
      try {
        input = await readTextFile(cleanInput);
      } catch (error) {
        return fail("INPUT_READ_FAILED", String(error?.message || error));
      }
    }

    const text = input ? String(input.text ?? "") : "";
    if (text.includes("\u0000")) return fail("INPUT_NOT_TEXT", "input file is not a text file");

    const chunks = text ? splitTextIntoChunks(text, effectiveLimits.chunkChars) : [];
    if (chunks.length > effectiveLimits.maxChunks) {
      return fail(
        "FILE_TOO_LARGE",
        `file needs ${chunks.length} chunks (max ${effectiveLimits.maxChunks} chunks x ${effectiveLimits.chunkChars} chars)`
      );
    }

    const inputName = String(input?.name || "");
    const chunkCount = chunks.length;
    const modelPrompt = buildFilePrompt({ prompt: cleanPrompt, inputName, chunkCount });
    if (modelPrompt.length > effectiveLimits.maxPromptChars) {
      return fail("PROMPT_TOO_LONG", `prompt is ${modelPrompt.length} chars (max ${effectiveLimits.maxPromptChars})`);
    }

    const createdAt = now();
    const run = {
      id: nextId(),
      status: "awaiting_reply",
      prompt: cleanPrompt,
      modelPrompt,
      inputPath: input?.path || cleanInput,
      inputName,
      inputChars: text.length,
      chunkCount,
      attachments: chunks.map((chunk, index) => ({
        name: chunkFileName(inputName, index, chunkCount),
        text: chunk,
      })),
      outputPath: cleanOutput,
      replyChars: 0,
      replyRawChars: 0,
      truncated: false,
      attempt: 1,
      maxAttempts,
      error: "",
      createdAt,
      updatedAt: createdAt,
    };
    runs.set(run.id, run);
    broadcast(filePromptMessage(run));
    return { ok: true, runId: run.id, state: snapshot(run) };
  }

  async function handleReply(runId, reply = {}) {
    const run = runs.get(String(runId || ""));
    if (!run) return fail("RUN_NOT_FOUND", "run not found");
    if (run.status !== "awaiting_reply") {
      return fail("RUN_NOT_AWAITING_REPLY", `run is ${run.status}`, { state: snapshot(run) });
    }

    const ok = reply?.ok !== false;
    if (!ok) {
      return failReply(run, "REPLY_FAILED", String(reply?.error || "reply_failed"));
    }

    const rawText = String(reply?.text ?? "").trim();
    if (!rawText) {
      return failReply(run, "EMPTY_REPLY", "empty_reply");
    }

    const cut = truncateReplyText(rawText, effectiveLimits.maxReplyChars);
    const text = cut.text;

    if (run.outputPath) {
      try {
        await writeTextFile(run.outputPath, text);
      } catch (error) {
        run.status = "failed";
        run.error = `output_write_failed: ${String(error?.message || error)}`;
        run.updatedAt = now();
        broadcast(fileStateMessage(run));
        return fail("OUTPUT_WRITE_FAILED", run.error, { state: snapshot(run) });
      }
    }

    run.status = "done";
    run.replyChars = text.length;
    run.replyRawChars = cut.originalChars;
    run.truncated = cut.truncated;
    run.error = "";
    run.updatedAt = now();
    broadcast(fileStateMessage(run));
    return { ok: true, state: snapshot(run) };
  }

  function failReply(run, errorCode, error) {
    const attempt = Number(run.attempt) || 1;
    if (attempt < (Number(run.maxAttempts) || maxAttempts)) {
      run.attempt = attempt + 1;
      run.updatedAt = now();
      broadcast(filePromptMessage(run));
      return fail(errorCode, error, { retryScheduled: true, state: snapshot(run) });
    }
    run.status = "failed";
    run.error = String(error || errorCode);
    run.updatedAt = now();
    broadcast(fileStateMessage(run));
    return fail(errorCode, run.error, { state: snapshot(run) });
  }

  function stop(runId, reason = "user_stop") {
    const run = runs.get(String(runId || ""));
    if (!run) return fail("RUN_NOT_FOUND", "run not found");
    if (run.status === "awaiting_reply") {
      run.status = "stopped";
      run.error = String(reason || "user_stop");
      run.updatedAt = now();
      broadcast(fileStateMessage(run));
    }
    return { ok: true, state: snapshot(run) };
  }

  function stopAll(reason = "user_stop") {
    const stopped = [];
    for (const run of runs.values()) {
      if (run.status !== "awaiting_reply") continue;
      stop(run.id, reason);
      stopped.push(run.id);
    }
    return { ok: true, stopped };
  }

  function retry(runId) {
    const run = runs.get(String(runId || ""));
    if (!run) return fail("RUN_NOT_FOUND", "run not found");
    if (run.status !== "failed" && run.status !== "stopped") {
      return fail("RUN_NOT_RETRYABLE", `run is ${run.status}`, { state: snapshot(run) });
    }
    run.status = "awaiting_reply";
    run.error = "";
    run.attempt = Math.max(1, Number(run.attempt) || 1) + 1;
    run.maxAttempts = Math.max(Number(run.maxAttempts) || maxAttempts, run.attempt);
    run.updatedAt = now();
    broadcast(filePromptMessage(run));
    return { ok: true, state: snapshot(run) };
  }

  function listRuns() {
    return [...runs.values()].map(snapshot);
  }

  function getRun(runId) {
    const run = runs.get(String(runId || ""));
    return run ? snapshot(run) : null;
  }

  function pendingPromptMessages() {
    return [...runs.values()].filter(run => run.status === "awaiting_reply").map(filePromptMessage);
  }

  return {
    createRun,
    handleReply,
    stop,
    stopAll,
    retry,
    listRuns,
    getRun,
    pendingPromptMessages,
  };
}
