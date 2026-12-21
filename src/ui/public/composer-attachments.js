export const COMPRESS_THRESHOLD_BYTES = 250 * 1024;
export const COMPRESS_MAX_LONG_EDGE = 1920;
export const COMPRESS_QUALITY = 0.82;
export const UPLOAD_CONCURRENCY = 4;
export const SNIPPET_AUTO_COLLAPSE_CHARS = 3000;
export const MAX_CLIENT_ATTACHMENT_BYTES = 2 * 1024 * 1024 * 1024;
export const LARGE_UPLOAD_CONFIRM_BYTES = 50 * 1024 * 1024;
export const CHUNKED_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const CHUNK_SIZE_NORMAL = 2 * 1024 * 1024;
export const CHUNK_SIZE_WEAK_NET = 512 * 1024;
export const VIDEO_COMPRESS_THRESHOLD_BYTES = 1 * 1024 * 1024;
const VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm|mkv|3gp|avi)$/i;

export function isVideoAttachmentFile(file) {
  if (!file || typeof file !== "object") return false;
  const mime = String(file.type || "").split(";")[0].trim().toLowerCase();
  if (mime.startsWith("video/")) return true;
  if (!mime || mime === "application/octet-stream") {
    return VIDEO_EXT_RE.test(String(file.name || "").trim());
  }
  return false;
}

export async function videoPoster(file) {
  const video = document.createElement("video");
  const url = URL.createObjectURL(file);
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(reject, 5000);
      video.onloadeddata = resolve;
      video.onerror = reject;
      video.muted = true;
      video.playsInline = true;
      video.preload = "auto";
      video.src = url;
      video.load();
    });
    const canvas = document.createElement("canvas");
    const size = computeScaledDimensions(video.videoWidth, video.videoHeight, 192);
    canvas.width = size.width;
    canvas.height = size.height;
    canvas.getContext("2d").drawImage(video, 0, 0, size.width, size.height);
    return canvas.toDataURL("image/jpeg", 0.8);
  } finally {
    clearTimeout(timer);
    video.onloadeddata = video.onerror = null;
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

// Some encoders finish with a non-empty audio-only file when video startup lags.
async function verifyRecordedVideo(blob, duration, needsAudio) {
  if (!blob.size) return false;
  const probe = document.createElement("video");
  const url = URL.createObjectURL(blob);
  let timer;
  let stream;
  try {
    const loaded = await new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), 5000);
      probe.onloadeddata = () => resolve(true);
      probe.onerror = () => resolve(false);
      probe.preload = "auto";
      probe.muted = true;
      probe.src = url;
      probe.load();
    });
    if (!loaded || !probe.videoWidth || !probe.videoHeight) return false;
    // Live WebM recordings may report infinite duration until the first seek.
    if (Number.isFinite(probe.duration) && probe.duration < duration * 0.95) return false;
    if (!needsAudio) return true;
    stream = probe.captureStream();
    return stream.getAudioTracks().length > 0;
  } finally {
    clearTimeout(timer);
    probe.onloadeddata = probe.onerror = null;
    for (const track of stream?.getTracks() || []) track.stop();
    probe.removeAttribute("src");
    probe.load();
    URL.revokeObjectURL(url);
  }
}

// A cold video encoder can miss the entire first pass of a short clip.
export async function compressVideoFileForUpload(file, { timeoutMs = 0, onProgress, signal } = {}) {
  const result = await recordVideoForUpload(file, timeoutMs, true, onProgress, signal);
  return result ?? recordVideoForUpload(file, timeoutMs, false, onProgress, signal);
}

async function recordVideoForUpload(file, timeoutMs, canRetry, onProgress, signal) {
  const originalSize = Number(file?.size || 0);
  const original = { file, compressed: false, originalSize, finalSize: originalSize };
  if (signal?.aborted || !isVideoAttachmentFile(file) || originalSize <= VIDEO_COMPRESS_THRESHOLD_BYTES ||
      typeof document === "undefined" || typeof MediaRecorder === "undefined" || typeof MediaStream === "undefined" ||
      typeof MediaRecorder.isTypeSupported !== "function") return original;
  let mime;
  try {
    mime = [
      "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
      "video/mp4;codecs=avc1",
      "video/mp4",
      "video/webm;codecs=vp9,opus",
      "video/webm;codecs=vp8,opus",
      "video/webm;codecs=vp8",
      "video/webm",
    ].find((candidate) => MediaRecorder.isTypeSupported(candidate));
  } catch { return original; }
  if (!mime) return original;

  const video = document.createElement("video");
  const canvas = document.createElement("canvas");
  let url = "";
  let inputStream;
  let outputStream;
  let recorder;
  let timer;
  let drawTimer;
  let visibilityHandler;
  let abortHandler;
  try {
    video.preload = "auto";
    video.muted = true;
    video.playsInline = true;
    url = URL.createObjectURL(file);
    video.src = url;
    const blob = await new Promise((resolve, reject) => {
      let settled = false;
      const fail = () => { if (!settled) { settled = true; reject(new Error("video compression unavailable")); } };
      abortHandler = fail;
      signal?.addEventListener("abort", fail, { once: true });
      const resetTimer = (ms) => {
        clearTimeout(timer);
        timer = setTimeout(fail, ms);
      };
      resetTimer(timeoutMs || 180000);
      visibilityHandler = () => { if (document.hidden) fail(); };
      document.addEventListener("visibilitychange", visibilityHandler);
      if (document.hidden) return fail();
      video.onerror = fail;
      video.onloadedmetadata = async () => {
        try {
          if (!Number.isFinite(video.duration) || video.duration <= 0 || !video.videoWidth || !video.videoHeight ||
              typeof video.captureStream !== "function" || typeof canvas.captureStream !== "function") return fail();
          if (!timeoutMs) {
            resetTimer(Math.max(180000, Math.ceil(video.duration * 3000) + 30000));
          }
          const size = computeScaledDimensions(video.videoWidth, video.videoHeight, 1280);
          canvas.width = Math.max(2, Math.floor(size.width / 2) * 2);
          canvas.height = Math.max(2, Math.floor(size.height / 2) * 2);
          const context = canvas.getContext("2d", { alpha: false });
          if (!context) return fail();
          inputStream = video.captureStream();
          const audio = typeof inputStream.getAudioTracks === "function" ? inputStream.getAudioTracks() : [];
          const canvasStream = canvas.captureStream(24);
          outputStream = new MediaStream(audio.length ? [...canvasStream.getVideoTracks(), ...audio] : [...canvasStream.getVideoTracks()]);
          const originalBitsPerSec = (originalSize * 8) / Math.max(0.5, video.duration);
          const targetVideoBps = Math.max(250000, Math.min(1200000, Math.round(originalBitsPerSec * 0.55)));
          const recorderOpts = { mimeType: mime, videoBitsPerSecond: targetVideoBps };
          if (audio.length) recorderOpts.audioBitsPerSecond = Math.min(96000, Math.max(64000, Math.round(targetVideoBps * 0.12)));
          const chunks = [];
          let bytes = 0;
          recorder = new MediaRecorder(outputStream, recorderOpts);
          recorder.onerror = fail;
          recorder.ondataavailable = (event) => {
            if (event.data?.size) { chunks.push(event.data); bytes += event.data.size; }
            if (bytes >= originalSize) fail();
          };
          recorder.onstop = () => {
            if (!settled) { settled = true; resolve(new Blob(chunks, { type: mime.split(";")[0] })); }
          };
          video.onended = () => { if (recorder?.state === "recording") recorder.stop(); else fail(); };
          recorder.start(1000);
          onProgress?.(0);
          video.ontimeupdate = () => onProgress?.(Math.min(99, Math.floor(video.currentTime * 100 / video.duration)));
          const draw = () => { try { context.drawImage(video, 0, 0, canvas.width, canvas.height); } catch { fail(); } };
          draw();
          drawTimer = setInterval(draw, 1000 / 24);
          await video.play();
          if (settled) return;
        } catch { fail(); }
      };
      video.load();
    });
    clearInterval(drawTimer);
    if (blob.size >= originalSize) return original;
    const needsAudio = outputStream.getAudioTracks().length > 0;
    if (!(await verifyRecordedVideo(blob, video.duration, needsAudio))) {
      return canRetry && !timeoutMs && !document.hidden && video.duration <= 8 ? null : original;
    }
    const ext = blob.type === "video/mp4" ? ".mp4" : ".webm";
    const name = String(file.name || "video").replace(/\.[a-z0-9]{1,8}$/i, "") + ext;
    const result = new File([blob], name, { type: blob.type, lastModified: file.lastModified || Date.now() });
    return { file: result, compressed: true, originalSize, finalSize: result.size };
  } catch {
    return original;
  } finally {
    clearTimeout(timer);
    clearInterval(drawTimer);
    if (visibilityHandler) document.removeEventListener("visibilitychange", visibilityHandler);
    if (abortHandler) signal?.removeEventListener("abort", abortHandler);
    video.ontimeupdate = video.onloadedmetadata = video.onended = video.onerror = null;
    if (recorder?.state === "recording") { try { recorder.stop(); } catch {} }
    for (const track of [...(inputStream?.getTracks() || []), ...(outputStream?.getTracks() || [])]) track.stop();
    video.pause();
    video.removeAttribute("src");
    video.load();
    if (url) URL.revokeObjectURL(url);
  }
}

const STATIC_COMPRESSIBLE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg"]);
const STATIC_COMPRESSIBLE_EXTS = /\.(png|jpe?g)$/i;
const EXCLUDED_MIMES = new Set(["image/gif", "image/svg+xml", "image/webp"]);
const EXCLUDED_EXTS = /\.(gif|svg|webp)$/i;

export function shouldCompressStaticImage(file) {
  if (!file || typeof file !== "object") return false;
  const size = Number(file.size || 0);
  if (!Number.isFinite(size) || size <= COMPRESS_THRESHOLD_BYTES) return false;
  const mime = String(file.type || "").split(";")[0].trim().toLowerCase();
  const name = String(file.name || "").trim();
  if (EXCLUDED_MIMES.has(mime) || EXCLUDED_EXTS.test(name)) return false;
  if (STATIC_COMPRESSIBLE_MIMES.has(mime)) return true;
  if ((!mime || mime === "application/octet-stream") && STATIC_COMPRESSIBLE_EXTS.test(name)) {
    return true;
  }
  return false;
}

export function computeScaledDimensions(width, height, maxEdge = COMPRESS_MAX_LONG_EDGE) {
  const w = Number(width);
  const h = Number(height);
  const cap = Math.max(1, Number(maxEdge) || COMPRESS_MAX_LONG_EDGE);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { width: 1, height: 1, scaled: false };
  }
  const longSide = Math.max(w, h);
  if (longSide <= cap) {
    return { width: Math.round(w), height: Math.round(h), scaled: false };
  }
  const ratio = cap / longSide;
  return {
    width: Math.max(1, Math.round(w * ratio)),
    height: Math.max(1, Math.round(h * ratio)),
    scaled: true,
  };
}

export function buildCompressedFileName(originalName, outputMime = "image/webp") {
  const raw = String(originalName || "image").trim() || "image";
  const ext = outputMime === "image/jpeg" ? ".jpg" : ".webp";
  if (/\.[a-z0-9]{1,8}$/i.test(raw)) {
    return raw.replace(/\.[a-z0-9]{1,8}$/i, ext);
  }
  return `${raw}${ext}`;
}

export function shouldCollapsePastedText(text, threshold = SNIPPET_AUTO_COLLAPSE_CHARS) {
  return typeof text === "string" && text.length > threshold;
}

export function buildPastedSnippet(text, index = 1) {
  const content = String(text || "");
  const lines = content.split(/\r?\n/);
  const firstNonEmpty = lines.find((l) => l.trim().length > 0)?.trim() || "";
  const title = firstNonEmpty
    ? firstNonEmpty.length > 34
      ? `${firstNonEmpty.slice(0, 34)}...`
      : firstNonEmpty
    : `Snippet ${index}`;
  return {
    id: `snip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    title,
    content,
    charCount: content.length,
    lineCount: lines.length,
    expanded: false,
  };
}

export function extractClipboardFiles(clipboardData) {
  const files = [];
  if (!clipboardData) return files;
  const items = clipboardData.items ? Array.from(clipboardData.items) : [];
  for (const item of items) {
    if (item && item.kind === "file" && typeof item.getAsFile === "function") {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length === 0 && clipboardData.files) {
    for (const f of Array.from(clipboardData.files)) {
      if (f) files.push(f);
    }
  }
  return files.map((f, idx) => {
    if (f.name) return f;
    const ext = f.type === "image/jpeg" ? "jpg" : f.type === "image/webp" ? "webp" : "png";
    try {
      return new File([f], `pasted-${Date.now()}-${idx + 1}.${ext}`, {
        type: f.type || "image/png",
        lastModified: Date.now(),
      });
    } catch {
      return f;
    }
  });
}

function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob || null), mime, quality);
    } catch {
      resolve(null);
    }
  });
}

async function decodeImageElement(file) {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file);
      return {
        width: bmp.width,
        height: bmp.height,
        draw: (ctx, w, h) => ctx.drawImage(bmp, 0, 0, w, h),
        close: () => bmp.close?.(),
      };
    } catch {}
  }
  if (typeof Image === "undefined" || typeof URL === "undefined") return null;
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image decode failed"));
      el.src = url;
    });
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
      close: () => URL.revokeObjectURL(url),
    };
  } catch {
    URL.revokeObjectURL(url);
    return null;
  }
}

export async function runWithConcurrency(items, concurrency = UPLOAD_CONCURRENCY, worker) {
  const list = Array.isArray(items) ? items : Array.from(items || []);
  if (list.length === 0 || typeof worker !== "function") return [];
  const limit = Math.max(1, Math.min(Number(concurrency) || UPLOAD_CONCURRENCY, list.length));
  const results = new Array(list.length);
  let cursor = 0;

  async function runWorker() {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = { status: "fulfilled", value: await worker(list[index], index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function createRenderSurface(width, height) {
  if (typeof OffscreenCanvas === "function") {
    try {
      const oc = new OffscreenCanvas(width, height);
      const ctx = oc.getContext("2d", { alpha: true });
      if (ctx) {
        return {
          ctx,
          encode: (mime, quality) =>
            typeof oc.convertToBlob === "function"
              ? oc.convertToBlob({ type: mime, quality }).catch(() => null)
              : Promise.resolve(null),
        };
      }
    } catch {}
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      return {
        ctx,
        encode: (mime, quality) => canvasToBlob(canvas, mime, quality),
      };
    }
  }
  return null;
}

export async function compressImageFileForUpload(
  file,
  {
    maxEdge = COMPRESS_MAX_LONG_EDGE,
    quality = COMPRESS_QUALITY,
  } = {}
) {
  const origSize = Number(file?.size || 0);
  if (!shouldCompressStaticImage(file)) {
    return { file, compressed: false, originalSize: origSize, finalSize: origSize };
  }
  if (typeof OffscreenCanvas === "undefined" && typeof document === "undefined") {
    return { file, compressed: false, originalSize: origSize, finalSize: origSize };
  }
  const decoded = await decodeImageElement(file);
  if (!decoded) {
    return { file, compressed: false, originalSize: origSize, finalSize: origSize };
  }
  try {
    const dims = computeScaledDimensions(decoded.width, decoded.height, maxEdge);
    const surface = createRenderSurface(dims.width, dims.height);
    if (!surface) {
      return { file, compressed: false, originalSize: origSize, finalSize: origSize };
    }
    const { ctx } = surface;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    decoded.draw(ctx, dims.width, dims.height);

    let blob = await surface.encode("image/webp", quality);
    let outMime = "image/webp";
    if (!blob || blob.type !== "image/webp") {
      ctx.save();
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, dims.width, dims.height);
      ctx.restore();
      blob = await surface.encode("image/jpeg", quality);
      outMime = "image/jpeg";
    }

    if (!blob || blob.size === 0 || blob.size >= origSize) {
      return {
        file,
        compressed: false,
        originalSize: origSize,
        finalSize: origSize,
        width: decoded.width,
        height: decoded.height,
      };
    }

    const outName = buildCompressedFileName(file.name, outMime);
    const outFile = new File([blob], outName, {
      type: outMime,
      lastModified: Date.now(),
    });
    return {
      file: outFile,
      compressed: true,
      originalSize: origSize,
      finalSize: outFile.size,
      width: dims.width,
      height: dims.height,
    };
  } finally {
    decoded.close?.();
  }
}

export function shouldConfirmLargeUpload(file, thresholdBytes = LARGE_UPLOAD_CONFIRM_BYTES) {
  const size = Number(file?.size || 0);
  return Number.isFinite(size) && size > thresholdBytes;
}

export function buildUploadFingerprint(file) {
  const name = String(file?.name || "attachment");
  const size = Number(file?.size || 0);
  const mtime = Number(file?.lastModified || 0);
  const mime = String(file?.type || "");
  return `${name}:${size}:${mtime}:${mime}`;
}

function isNonRetryableUploadStatus(status) {
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 413;
}

export async function uploadFileWithChunks({
  file,
  sessionId = "",
  cwd = "",
  weakNet = false,
  toUrl = (p) => p,
  fetchFn = fetch,
  onProgress = null,
  signal = undefined,
  chunkSizeOverride = 0,
  maxChunkRetries = 3,
} = {}) {
  if (!file || typeof file.slice !== "function") {
    throw new Error("Invalid file for chunked upload");
  }
  const totalSize = Number(file.size || 0);
  const chunkSize =
    Number(chunkSizeOverride) > 0
      ? Number(chunkSizeOverride)
      : weakNet
        ? CHUNK_SIZE_WEAK_NET
        : CHUNK_SIZE_NORMAL;
  const nextName = file.name || "attachment";
  const nextMime = file.type || "application/octet-stream";

  const initResp = await fetchFn(toUrl("/api/ui/attachments/upload/init"), {
    method: "POST",
    signal,
    body: JSON.stringify({
      sessionId,
      cwd,
      name: nextName,
      mimeType: nextMime,
      totalSize,
      chunkSize,
      fingerprint: buildUploadFingerprint(file),
    }),
  });
  const initData = await initResp.json().catch(() => ({}));
  if (!initResp.ok || !initData?.ok || !initData?.uploadId) {
    const err = new Error(initData?.error || "Chunk upload init failed");
    err.statusCode = initResp.status;
    throw err;
  }

  const uploadId = initData.uploadId;
  const effectiveChunkSize = Number(initData.chunkSize || chunkSize);
  const totalChunks = Number(initData.totalChunks || Math.ceil(totalSize / effectiveChunkSize));
  const receivedSet = new Set(Array.isArray(initData.receivedChunks) ? initData.receivedChunks : []);

  const chunkBytes = (idx) => {
    const start = idx * effectiveChunkSize;
    const end = Math.min(totalSize, start + effectiveChunkSize);
    return Math.max(0, end - start);
  };

  let uploadedBytes = 0;
  for (const idx of receivedSet) {
    uploadedBytes += chunkBytes(idx);
  }
  const inFlight = new Map();
  const reportProgress = () => {
    if (typeof onProgress !== "function") return;
    let loaded = uploadedBytes;
    for (const bytes of inFlight.values()) loaded += bytes;
    const percent = totalSize > 0 ? Math.min(99, Math.floor((loaded / totalSize) * 100)) : 0;
    onProgress({ loaded, total: totalSize, percent, totalChunks });
  };
  reportProgress();

  const missingIndices = [];
  for (let i = 0; i < totalChunks; i += 1) {
    if (!receivedSet.has(i)) missingIndices.push(i);
  }

  const concurrency = weakNet ? 1 : 2;
  const results = await runWithConcurrency(missingIndices, concurrency, async (idx) => {
    const start = idx * effectiveChunkSize;
    const end = Math.min(totalSize, start + effectiveChunkSize);
    const sliceBlob = file.slice(start, end);
    const qs = new URLSearchParams({
      uploadId,
      chunkIndex: String(idx),
    });

    let lastErr = null;
    for (let attempt = 0; attempt <= maxChunkRetries; attempt += 1) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      try {
        const chunkResp = await fetchFn(toUrl(`/api/ui/attachments/upload/chunk?${qs.toString()}`), {
          method: "POST",
          signal,
          headers: { "Content-Type": "application/octet-stream" },
          body: sliceBlob,
          onUploadProgress: (loaded) => {
            inFlight.set(idx, Math.min(end - start, loaded));
            reportProgress();
          },
          skipDefaultJsonContentType: true,
        });
        const chunkData = await chunkResp.json().catch(() => ({}));
        if (!chunkResp.ok || !chunkData?.ok) {
          const err = new Error(chunkData?.error || `Chunk ${idx} upload failed`);
          err.statusCode = chunkResp.status;
          if (isNonRetryableUploadStatus(chunkResp.status)) {
            err.noRetry = true;
          }
          throw err;
        }
        inFlight.delete(idx);
        uploadedBytes += end - start;
        reportProgress();
        return;
      } catch (err) {
        inFlight.delete(idx);
        lastErr = err;
        if (err?.noRetry || err?.name === "AbortError" || attempt >= maxChunkRetries) {
          throw err;
        }
        const delayMs = 400 * (2 ** attempt);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    throw lastErr || new Error(`Chunk ${idx} upload failed`);
  });

  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;

  const completeResp = await fetchFn(toUrl("/api/ui/attachments/upload/complete"), {
    method: "POST",
    signal,
    body: JSON.stringify({
      uploadId,
      sessionId,
      cwd,
    }),
  });
  const completeData = await completeResp.json().catch(() => ({}));
  if (!completeResp.ok || !completeData?.ok || !completeData?.attachment?.id) {
    const err = new Error(completeData?.error || "Chunk upload complete failed");
    err.statusCode = completeResp.status;
    throw err;
  }
  if (typeof onProgress === "function") {
    onProgress({ loaded: totalSize, total: totalSize, percent: 100, totalChunks });
  }
  return completeData.attachment;
}
