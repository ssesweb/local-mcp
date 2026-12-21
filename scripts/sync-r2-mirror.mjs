import "../src/core/require-node24.js";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_REPO = "ssesweb/local-mcp";
const DEFAULT_BUCKET = "localmcp-releases";
const MULTIPART_THRESHOLD_BYTES = 48 * 1024 * 1024;
const MULTIPART_PART_BYTES = 32 * 1024 * 1024;
const MAX_UPLOAD_RETRIES = 4;

const STABLE_ARCHIVE_KEY_RE = /^releases\/download\/(v\d+\.\d+\.\d+)\/(.+)$/;
const PREVIEW_ARCHIVE_KEY_RE = /^releases\/download\/(v\d+\.\d+\.\d+-[A-Za-z0-9.-]+)\/(.+)$/;
const STABLE_LATEST_KEY_RE = /^releases\/latest\/download\/(.+)$/;
const PREVIEW_ROLLING_KEY_RE = /^releases\/download\/preview\/(.+)$/;

const IMMUTABLE_CACHE_CONTROL = "public, max-age=86400";
const MUTABLE_CACHE_CONTROL = "public, max-age=60, must-revalidate";
const DEFAULT_EDGEONE_PURGE_BASE_URL = "https://dl-cn.localmcp.quietphoenix.top";
const DEFAULT_EDGEONE_API_ENDPOINT = "https://teo.tencentcloudapi.com";
const EDGEONE_API_SERVICE = "teo";
const EDGEONE_API_ACTION = "CreatePurgeTask";
const EDGEONE_API_VERSION = "2022-09-01";

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function hmacSha256(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

async function computeFileSha256(filePath) {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const rs = fs.createReadStream(filePath);
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("end", () => resolve(hash.digest("hex").toLowerCase()));
    rs.on("error", reject);
  });
}

function encodeRfc3986(str) {
  return encodeURIComponent(String(str)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeS3KeyPath(key) {
  return String(key || "")
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatAmzDate(date = new Date()) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function guessContentType(keyOrName) {
  const lower = String(keyOrName || "").toLowerCase();
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".ps1")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".sh")) return "text/x-shellscript; charset=utf-8";
  if (lower.endsWith(".msi")) return "application/x-msi";
  if (lower.endsWith(".appimage")) return "application/octet-stream";
  if (lower.endsWith(".deb")) return "application/vnd.debian.binary-package";
  if (lower.endsWith(".dmg")) return "application/x-apple-diskimage";
  if (lower.endsWith(".apk")) return "application/vnd.android.package-archive";
  if (lower.endsWith(".zip")) return "application/zip";
  return "application/octet-stream";
}

export function resolveCacheControlForKey(key) {
  const clean = String(key || "").replace(/^\/+/, "");
  if (
    clean === "version.json" ||
    clean.startsWith("scripts/") ||
    clean.startsWith("releases/latest/") ||
    clean.startsWith("releases/download/preview/") ||
    clean.endsWith(".json") ||
    clean.endsWith(".txt")
  ) {
    return MUTABLE_CACHE_CONTROL;
  }
  return IMMUTABLE_CACHE_CONTROL;
}

export function parseS3ListObjectsXml(xmlText) {
  const xml = String(xmlText || "");
  const items = [];
  const blockRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let m;
  while ((m = blockRe.exec(xml)) !== null) {
    const block = m[1];
    const keyM = /<Key>([\s\S]*?)<\/Key>/.exec(block);
    if (!keyM) continue;
    const sizeM = /<Size>(\d+)<\/Size>/.exec(block);
    const etagM = /<ETag>([\s\S]*?)<\/ETag>/.exec(block);
    items.push({
      key: decodeXmlEntities(keyM[1]),
      size: sizeM ? Number(sizeM[1]) : 0,
      etag: etagM ? decodeXmlEntities(etagM[1]).replace(/^"|"$/g, "") : "",
    });
  }
  const truncatedM = /<IsTruncated>(true|false)<\/IsTruncated>/i.exec(xml);
  const nextTokenM = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
  return {
    items,
    isTruncated: Boolean(truncatedM && truncatedM[1].toLowerCase() === "true"),
    nextContinuationToken: nextTokenM ? decodeXmlEntities(nextTokenM[1]) : "",
  };
}

export function createR2Client({
  accountId = "",
  accessKeyId = "",
  secretAccessKey = "",
  bucket = DEFAULT_BUCKET,
  endpoint = "",
  region = "auto",
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanBucket = String(bucket || DEFAULT_BUCKET).trim();
  const baseEndpoint = String(
    endpoint || (accountId ? `https://${String(accountId).trim()}.r2.cloudflarestorage.com` : "")
  )
    .trim()
    .replace(/\/+$/, "");

  if (!baseEndpoint) {
    throw new Error("Missing R2 endpoint or R2_ACCOUNT_ID");
  }
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("Missing R2_ACCESS_KEY_ID or R2_SECRET_ACCESS_KEY");
  }

  function signRequest({ method, pathname, query = {}, headers = {}, payloadHash = "UNSIGNED-PAYLOAD", now = new Date() }) {
    const endpointUrl = new URL(baseEndpoint);
    const { amzDate, dateStamp } = formatAmzDate(now);

    const queryPairs = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
      .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

    const normalizedHeaders = new Map();
    normalizedHeaders.set("host", endpointUrl.host);
    normalizedHeaders.set("x-amz-content-sha256", payloadHash);
    normalizedHeaders.set("x-amz-date", amzDate);
    for (const [k, v] of Object.entries(headers || {})) {
      if (v === undefined || v === null || v === "") continue;
      normalizedHeaders.set(k.toLowerCase(), String(v).trim());
    }

    const sortedHeaderEntries = Array.from(normalizedHeaders.entries()).sort((a, b) =>
      a[0].localeCompare(b[0])
    );
    const canonicalHeaders = sortedHeaderEntries.map(([k, v]) => `${k}:${v}\n`).join("");
    const signedHeaders = sortedHeaderEntries.map(([k]) => k).join(";");

    const canonicalRequest = [
      method.toUpperCase(),
      pathname,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

    const authHeader = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const finalHeaders = {};
    for (const [k, v] of sortedHeaderEntries) {
      if (k === "host") continue;
      finalHeaders[k] = v;
    }
    finalHeaders.authorization = authHeader;

    const url = `${baseEndpoint}${pathname}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
    return { url, headers: finalHeaders };
  }

  async function requestWithRetry(buildReq, { retries = MAX_UPLOAD_RETRIES } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const { method, pathname, query, headers, body, payloadHash } = buildReq();
        const signed = signRequest({ method, pathname, query, headers, payloadHash });
        const res = await fetchImpl(signed.url, {
          method,
          headers: signed.headers,
          body,
        });
        if (res.status >= 500 || res.status === 429 || res.status === 408) {
          const text = await res.text().catch(() => "");
          throw new Error(`R2 HTTP ${res.status}: ${text.slice(0, 300)}`);
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt >= retries) break;
        const delayMs = Math.min(8000, 750 * (attempt + 1));
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    throw lastErr || new Error("R2 request failed");
  }

  async function listObjects(prefix = "") {
    const out = [];
    let continuationToken = "";
    while (true) {
      const query = {
        "list-type": "2",
        "max-keys": "1000",
      };
      if (prefix) query.prefix = prefix;
      if (continuationToken) query["continuation-token"] = continuationToken;

      const res = await requestWithRetry(() => ({
        method: "GET",
        pathname: `/${encodeRfc3986(cleanBucket)}`,
        query,
        payloadHash: sha256Hex(""),
      }));
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`ListObjectsV2 failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
      }
      const parsed = parseS3ListObjectsXml(text);
      out.push(...parsed.items);
      if (!parsed.isTruncated || !parsed.nextContinuationToken) break;
      continuationToken = parsed.nextContinuationToken;
    }
    return out;
  }

  async function headObject(key) {
    const pathname = `/${encodeRfc3986(cleanBucket)}/${encodeS3KeyPath(key)}`;
    const res = await requestWithRetry(() => ({
      method: "HEAD",
      pathname,
      payloadHash: sha256Hex(""),
    }));
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`HeadObject ${key} failed (HTTP ${res.status})`);
    }
    return {
      key,
      size: Number(res.headers.get("content-length") || 0),
      etag: String(res.headers.get("etag") || "").replace(/^"|"$/g, ""),
      sha256: String(res.headers.get("x-amz-meta-sha256") || "").trim().toLowerCase(),
      cacheControl: String(res.headers.get("cache-control") || "").trim(),
      contentType: String(res.headers.get("content-type") || "").trim(),
    };
  }

  async function putSmallBuffer(key, buffer, { contentType, cacheControl, sha256 }) {
    const pathname = `/${encodeRfc3986(cleanBucket)}/${encodeS3KeyPath(key)}`;
    const bodyHash = sha256 || sha256Hex(buffer);
    const res = await requestWithRetry(() => ({
      method: "PUT",
      pathname,
      headers: {
        "content-type": contentType || guessContentType(key),
        "cache-control": cacheControl || resolveCacheControlForKey(key),
        "x-amz-meta-sha256": bodyHash,
      },
      body: buffer,
      payloadHash: bodyHash,
    }));
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`PutObject ${key} failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
    }
    return { key, size: buffer.length, sha256: bodyHash, multipart: false };
  }

  async function putFileMultipart(key, filePath, fileSize, { contentType, cacheControl, sha256 }) {
    const pathname = `/${encodeRfc3986(cleanBucket)}/${encodeS3KeyPath(key)}`;
    const initRes = await requestWithRetry(() => ({
      method: "POST",
      pathname,
      query: { uploads: "" },
      headers: {
        "content-type": contentType || guessContentType(key),
        "cache-control": cacheControl || resolveCacheControlForKey(key),
        "x-amz-meta-sha256": sha256,
      },
      payloadHash: sha256Hex(""),
    }));
    const initXml = await initRes.text();
    if (!initRes.ok) {
      throw new Error(`CreateMultipartUpload ${key} failed (HTTP ${initRes.status}): ${initXml.slice(0, 400)}`);
    }
    const uploadIdM = /<UploadId>([\s\S]*?)<\/UploadId>/.exec(initXml);
    if (!uploadIdM) {
      throw new Error(`CreateMultipartUpload ${key} missing UploadId`);
    }
    const uploadId = decodeXmlEntities(uploadIdM[1]);
    const parts = [];

    const fh = await fsp.open(filePath, "r");
    try {
      let offset = 0;
      let partNumber = 1;
      while (offset < fileSize) {
        const chunkLen = Math.min(MULTIPART_PART_BYTES, fileSize - offset);
        const buf = Buffer.allocUnsafe(chunkLen);
        let filled = 0;
        while (filled < chunkLen) {
          const { bytesRead } = await fh.read(buf, filled, chunkLen - filled, offset + filled);
          if (bytesRead <= 0) break;
          filled += bytesRead;
        }
        const slice = filled === chunkLen ? buf : buf.subarray(0, filled);
        const partHash = sha256Hex(slice);
        const partRes = await requestWithRetry(() => ({
          method: "PUT",
          pathname,
          query: { partNumber: String(partNumber), uploadId },
          body: slice,
          payloadHash: partHash,
        }));
        if (!partRes.ok) {
          const errTxt = await partRes.text().catch(() => "");
          throw new Error(
            `UploadPart ${key} #${partNumber} failed (HTTP ${partRes.status}): ${errTxt.slice(0, 300)}`
          );
        }
        const etag = String(partRes.headers.get("etag") || "").trim();
        if (!etag) {
          throw new Error(`UploadPart ${key} #${partNumber} missing ETag`);
        }
        parts.push({ partNumber, etag });
        offset += filled;
        partNumber += 1;
      }

      const completeXml = [
        "<CompleteMultipartUpload>",
        ...parts.map(
          (p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`
        ),
        "</CompleteMultipartUpload>",
      ].join("");
      const completeBuf = Buffer.from(completeXml, "utf8");
      const completeRes = await requestWithRetry(() => ({
        method: "POST",
        pathname,
        query: { uploadId },
        headers: { "content-type": "application/xml" },
        body: completeBuf,
        payloadHash: sha256Hex(completeBuf),
      }));
      const completeRespTxt = await completeRes.text().catch(() => "");
      if (!completeRes.ok) {
        throw new Error(
          `CompleteMultipartUpload ${key} failed (HTTP ${completeRes.status}): ${completeRespTxt.slice(0, 400)}`
        );
      }
      return { key, size: fileSize, sha256, multipart: true, parts: parts.length };
    } catch (err) {
      try {
        await requestWithRetry(
          () => ({
            method: "DELETE",
            pathname,
            query: { uploadId },
            payloadHash: sha256Hex(""),
          }),
          { retries: 1 }
        );
      } catch {}
      throw err;
    } finally {
      await fh.close();
    }
  }

  async function putObject(key, { filePath = "", buffer = null, contentType = "", cacheControl = "", sha256 = "" }) {
    const resolvedCache = cacheControl || resolveCacheControlForKey(key);
    const resolvedType = contentType || guessContentType(key);

    if (buffer !== null) {
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      const hash = (sha256 || sha256Hex(buf)).toLowerCase();
      return await putSmallBuffer(key, buf, { contentType: resolvedType, cacheControl: resolvedCache, sha256: hash });
    }

    const stat = await fsp.stat(filePath);
    const hash = (sha256 || (await computeFileSha256(filePath))).toLowerCase();
    if (stat.size <= MULTIPART_THRESHOLD_BYTES) {
      const buf = await fsp.readFile(filePath);
      return await putSmallBuffer(key, buf, { contentType: resolvedType, cacheControl: resolvedCache, sha256: hash });
    }
    return await putFileMultipart(key, filePath, stat.size, {
      contentType: resolvedType,
      cacheControl: resolvedCache,
      sha256: hash,
    });
  }

  async function deleteObject(key) {
    const pathname = `/${encodeRfc3986(cleanBucket)}/${encodeS3KeyPath(key)}`;
    const res = await requestWithRetry(() => ({
      method: "DELETE",
      pathname,
      payloadHash: sha256Hex(""),
    }));
    if (res.status === 404 || res.ok) return true;
    const txt = await res.text().catch(() => "");
    throw new Error(`DeleteObject ${key} failed (HTTP ${res.status}): ${txt.slice(0, 300)}`);
  }

  async function copyObject(sourceKey, destKey, { contentType = "", cacheControl = "", sha256 = "" }) {
    const pathname = `/${encodeRfc3986(cleanBucket)}/${encodeS3KeyPath(destKey)}`;
    const copySource = `/${encodeRfc3986(cleanBucket)}/${encodeS3KeyPath(sourceKey)}`;
    const headers = {
      "x-amz-copy-source": copySource,
      "x-amz-metadata-directive": "REPLACE",
      "content-type": contentType || guessContentType(destKey),
      "cache-control": cacheControl || resolveCacheControlForKey(destKey),
    };
    if (sha256) {
      headers["x-amz-meta-sha256"] = sha256.toLowerCase();
    }
    const res = await requestWithRetry(() => ({
      method: "PUT",
      pathname,
      headers,
      payloadHash: sha256Hex(""),
    }));
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`CopyObject ${sourceKey} -> ${destKey} failed (HTTP ${res.status}): ${txt.slice(0, 300)}`);
    }
    return { key: destKey, copiedFrom: sourceKey, sha256 };
  }

  return {
    listObjects,
    headObject,
    putObject,
    copyObject,
    deleteObject,
  };
}

function resolveCfCliInvocation() {
  if (process.platform === "win32") {
    try {
      const found = execFileSync("where.exe", ["cf.cmd"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 4000,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && fs.existsSync(l));
      if (found) {
        const scriptPath = path.join(path.dirname(found), "node_modules", "cf", "bin", "cf");
        if (fs.existsSync(scriptPath)) {
          return { bin: process.execPath, prefixArgs: [scriptPath] };
        }
      }
    } catch {}
  }
  return { bin: "cf", prefixArgs: [] };
}

function runCfCliCommand(invocation, args, { timeoutMs = 600_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.bin, [...invocation.prefixArgs, ...args], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks = [];
    const errChunks = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    child.stdout.on("data", (d) => outChunks.push(d));
    child.stderr.on("data", (d) => errChunks.push(d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8");
      if (timedOut) {
        reject(new Error(`cf CLI timed out after ${timeoutMs}ms: ${args.slice(0, 4).join(" ")}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`cf CLI exited ${code} (${args.slice(0, 4).join(" ")}): ${(stderr || stdout).slice(0, 500)}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function computeFileMd5(filePath) {
  return await new Promise((resolve, reject) => {
    const hash = createHash("md5");
    const rs = fs.createReadStream(filePath);
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("end", () => resolve(hash.digest("hex").toLowerCase()));
    rs.on("error", reject);
  });
}

export function createCfCliR2Client({ bucket = DEFAULT_BUCKET, profile = "" } = {}) {
  const cleanBucket = String(bucket || DEFAULT_BUCKET).trim();
  const invocation = resolveCfCliInvocation();
  const profileArgs = profile ? ["--profile", String(profile).trim()] : [];
  const cachedObjects = new Map();
  let listed = false;

  async function runWithRetry(args, { retries = MAX_UPLOAD_RETRIES, timeoutMs = 600_000 } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        return await runCfCliCommand(invocation, [...args, ...profileArgs], { timeoutMs });
      } catch (err) {
        lastErr = err;
        if (attempt >= retries) break;
        await new Promise((r) => setTimeout(r, Math.min(8000, 1500 * (attempt + 1))));
      }
    }
    throw lastErr || new Error("cf CLI command failed");
  }

  async function listObjects(prefix = "") {
    const out = [];
    let cursor = "";
    while (true) {
      const args = ["r2", "objects", "list", "--bucket-name", cleanBucket, "--per-page", "1000"];
      if (prefix) args.push("--prefix", prefix);
      if (cursor) args.push("--cursor", cursor);
      const { stdout, stderr } = await runWithRetry(args, { timeoutMs: 60_000 });
      const arr = JSON.parse(stdout.replace(/^\uFEFF/, "").trim() || "[]");
      if (Array.isArray(arr)) {
        for (const item of arr) {
          const obj = {
            key: String(item.key || ""),
            size: Number(item.size || 0),
            etag: String(item.etag || "").replace(/^"|"$/g, "").toLowerCase(),
            sha256: String(item.custom_metadata?.sha256 || "").trim().toLowerCase(),
            cacheControl: String(item.http_metadata?.cacheControl || "").trim(),
          };
          out.push(obj);
          if (!prefix) cachedObjects.set(obj.key, obj);
        }
      }
      const infoM = /result_info:\s*(\{[^\n]+\})/.exec(stderr);
      let nextCursor = "";
      if (infoM) {
        try {
          const info = JSON.parse(infoM[1]);
          if (info.is_truncated && info.cursor) nextCursor = String(info.cursor);
        } catch {}
      }
      if (!nextCursor) break;
      cursor = nextCursor;
    }
    if (!prefix) listed = true;
    return out;
  }

  async function headObject(key) {
    if (!listed) {
      await listObjects("");
    }
    return cachedObjects.get(key) || null;
  }

  async function putObject(key, { filePath = "", buffer = null, contentType = "", sha256 = "" }) {
    const resolvedType = contentType || guessContentType(key);
    let uploadPath = filePath;
    let tempFile = "";
    try {
      if (!uploadPath) {
        const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
        tempFile = path.join(os.tmpdir(), `lmcp-cf-put-${Date.now()}-${Math.random().toString(16).slice(2)}`);
        await fsp.writeFile(tempFile, buf);
        uploadPath = tempFile;
      }
      const stat = await fsp.stat(uploadPath);
      const existing = cachedObjects.get(key);
      if (existing && existing.size === stat.size && /^[0-9a-f]{32}$/.test(existing.etag)) {
        const localMd5 = await computeFileMd5(uploadPath);
        if (localMd5 === existing.etag) {
          return { key, size: stat.size, sha256, skippedByMd5: true };
        }
      }
      const args = [
        "r2",
        "objects",
        "put",
        key,
        "--bucket-name",
        cleanBucket,
        "--content-type",
        resolvedType,
        "--file",
        uploadPath,
      ];
      const { stdout } = await runWithRetry(args, { timeoutMs: 600_000 });
      let etag = "";
      try {
        const parsed = JSON.parse(stdout.replace(/^\uFEFF/, "").trim() || "{}");
        etag = String(parsed.etag || "").replace(/^"|"$/g, "").toLowerCase();
      } catch {}
      cachedObjects.set(key, { key, size: stat.size, etag, sha256, cacheControl: "" });
      return { key, size: stat.size, sha256, etag, viaCfCli: true };
    } finally {
      if (tempFile) {
        await fsp.rm(tempFile, { force: true }).catch(() => {});
      }
    }
  }

  async function deleteObject(key) {
    await runWithRetry(["r2", "objects", "delete", key, "--bucket-name", cleanBucket, "--force"], {
      timeoutMs: 60_000,
    });
    cachedObjects.delete(key);
    return true;
  }

  return {
    listObjects,
    headObject,
    putObject,
    deleteObject,
    supportsMd5Skip: true,
  };
}

export function extractReleaseKeyFromUrl(rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  try {
    const u = new URL(clean);
    const p = u.pathname || "";
    const ghIdx = p.indexOf("/releases/");
    if (ghIdx >= 0) {
      return p.slice(ghIdx + 1);
    }
  } catch {}
  return "";
}

/**
 * Extract all active preview archive keys referenced by the rolling preview-version.json.
 * Preserves untouched platform artifacts during partial single-platform preview releases.
 */
export function extractReferencedPreviewKeys(previewManifest) {
  const keepKeys = new Set();
  const referencedTags = new Set();
  if (!previewManifest || typeof previewManifest !== "object") {
    return { keepKeys, referencedTags };
  }
  const archiveTag = String(previewManifest.archiveTag || "").trim();
  if (archiveTag && /^v\d+\.\d+\.\d+-[A-Za-z0-9.-]+$/.test(archiveTag)) {
    referencedTags.add(archiveTag);
  }
  const downloads = previewManifest.downloads && typeof previewManifest.downloads === "object"
    ? previewManifest.downloads
    : {};
  for (const [k, val] of Object.entries(downloads)) {
    if (k === "sha256" || typeof val !== "string") continue;
    const key = extractReleaseKeyFromUrl(val);
    if (!key) continue;
    keepKeys.add(key);
    const m = PREVIEW_ARCHIVE_KEY_RE.exec(key);
    if (m) {
      referencedTags.add(m[1]);
      keepKeys.add(`releases/download/${m[1]}/SHA256SUMS.txt`);
      keepKeys.add(`releases/download/${m[1]}/preview-version.json`);
      keepKeys.add(`releases/download/${m[1]}/android-version.json`);
    }
  }
  return { keepKeys, referencedTags };
}

/**
 * Determine which existing R2 keys should be deleted so the bucket retains ONLY:
 * - the latest stable release (+ latest aliases + version.json + install scripts)
 * - the latest preview release (+ any older preview archive artifacts still referenced by rolling preview-version.json)
 * Never deletes objects belonging to the other channel when syncing a single channel.
 */
export function computeKeysToDelete({
  channel = "all",
  existingKeys = [],
  desiredStableKeys = new Set(),
  desiredPreviewKeys = new Set(),
  previewManifest = null,
} = {}) {
  const cleanChannel = String(channel || "all").toLowerCase();
  const deleteStable = cleanChannel === "stable" || cleanChannel === "all";
  const deletePreview = cleanChannel === "preview" || cleanChannel === "all";

  const { keepKeys: referencedPreviewKeys } = extractReferencedPreviewKeys(previewManifest);
  const effectivePreviewKeep = new Set([...desiredPreviewKeys, ...referencedPreviewKeys]);

  const toDelete = [];
  for (const rawKey of existingKeys) {
    const key = String(rawKey || "").replace(/^\/+/, "");
    if (!key) continue;

    if (STABLE_ARCHIVE_KEY_RE.test(key) || STABLE_LATEST_KEY_RE.test(key)) {
      if (deleteStable && !desiredStableKeys.has(key)) {
        toDelete.push(key);
      }
      continue;
    }

    if (PREVIEW_ARCHIVE_KEY_RE.test(key) || PREVIEW_ROLLING_KEY_RE.test(key)) {
      if (deletePreview && !effectivePreviewKeep.has(key)) {
        toDelete.push(key);
      }
      continue;
    }
  }

  return toDelete.sort();
}

export function sortUploadEntriesForZeroDowntime(entries = []) {
  const rank = (key) => {
    const k = String(key || "");
    if (k === "version.json" || k.startsWith("scripts/")) return 4;
    if (k.endsWith("preview-version.json") || k.endsWith("android-version.json")) return 3;
    if (k.endsWith(".txt") || k.endsWith(".json")) return 2;
    if (k.startsWith("releases/latest/") || k.startsWith("releases/download/preview/")) return 1;
    return 0;
  };
  return [...entries].sort((a, b) => {
    const diff = rank(a.key) - rank(b.key);
    if (diff !== 0) return diff;
    return String(a.key).localeCompare(String(b.key));
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = "true";
    }
  }
  return out;
}

function isBoolFlag(val) {
  return val === true || val === "true" || val === "1";
}

function parseSha256SumsMap(text) {
  const map = new Map();
  for (const rawLine of String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const m = rawLine.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m) {
      map.set(path.basename(m[2].trim()), m[1].toLowerCase());
    }
  }
  return map;
}

function mapStableAssetToLatestAlias(name, version) {
  const cleanVer = String(version || "").replace(/^v/i, "").trim();
  const base = path.basename(String(name || ""));
  if (
    base === "SHA256SUMS.txt" ||
    base === "android-version.json" ||
    base === "LocalMCP-win-x64.msi" ||
    base === "LocalMCP-win-x64-portable.zip" ||
    base === "LocalMCP-mac-arm64.dmg" ||
    base === "LocalMCP-mac-arm64.zip" ||
    base === "LocalMCP-linux-x64.AppImage" ||
    base === "LocalMCP-linux-x64.deb" ||
    base === "LocalMCP-android.apk"
  ) {
    return base;
  }
  if (!cleanVer) return "";
  if (base === `LocalMCP-${cleanVer}-mac-arm64.zip`) return "LocalMCP-mac-arm64.zip";
  if (base === `LocalMCP-${cleanVer}-mac-arm64.dmg`) return "LocalMCP-mac-arm64.dmg";
  if (base === `LocalMCP-${cleanVer}-linux-x64.AppImage`) return "LocalMCP-linux-x64.AppImage";
  if (base === `LocalMCP-${cleanVer}-linux-x64.deb`) return "LocalMCP-linux-x64.deb";
  if (base === `LocalMCP-${cleanVer}-win-x64.msi`) return "LocalMCP-win-x64.msi";
  if (base === `LocalMCP-${cleanVer}-win-x64-portable.zip`) return "LocalMCP-win-x64-portable.zip";
  if (base === `LocalMCP-${cleanVer}-android.apk`) return "LocalMCP-android.apk";
  return "";
}

function isUnversionedLatestAliasBinary(name) {
  const base = path.basename(String(name || ""));
  return (
    base === "LocalMCP-win-x64.msi" ||
    base === "LocalMCP-win-x64-portable.zip" ||
    base === "LocalMCP-mac-arm64.dmg" ||
    base === "LocalMCP-mac-arm64.zip" ||
    base === "LocalMCP-linux-x64.AppImage" ||
    base === "LocalMCP-linux-x64.deb" ||
    base === "LocalMCP-android.apk"
  );
}

function shouldSkipLegacyStableAsset(name) {
  const base = path.basename(String(name || ""));
  return (
    base === "LocalMCP-app.zip" ||
    base === "LocalMCP-app-manifest.json" ||
    /^LocalMCP-\d+\.\d+\.\d+-app\.zip$/i.test(base)
  );
}

function resolveGitHubToken() {
  const envTok = String(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "").trim();
  if (envTok) return envTok;
  try {
    const out = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) return out;
  } catch {}
  return "";
}

async function fetchGitHubJson(url, token = "", fetchImpl = globalThis.fetch) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "LocalMCP-R2-Mirror-Sync/1.0",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchImpl(url, { headers });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`GitHub API ${url} failed (HTTP ${res.status}): ${txt.slice(0, 300)}`);
  }
  return await res.json();
}

async function downloadUrlToFile(url, destPath, { expectedSha256 = "", token = "", fetchImpl = globalThis.fetch } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    try {
      const headers = { "User-Agent": "LocalMCP-R2-Mirror-Sync/1.0" };
      if (token && /^https:\/\/(?:api\.)?github\.com\//i.test(url)) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetchImpl(url, { redirect: "follow", headers });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status} downloading ${url}`);
      }
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      const ws = fs.createWriteStream(destPath);
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of res.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buf);
        bytes += buf.length;
        if (!ws.write(buf)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => {
              ws.removeListener("error", onErr);
              resolve();
            };
            const onErr = (err) => {
              ws.removeListener("drain", onDrain);
              reject(err);
            };
            ws.once("drain", onDrain);
            ws.once("error", onErr);
          });
        }
      }
      await new Promise((resolve, reject) => {
        ws.once("finish", resolve);
        ws.once("error", reject);
        ws.end();
      });
      const actualSha = hash.digest("hex").toLowerCase();
      if (expectedSha256 && actualSha !== expectedSha256.toLowerCase()) {
        throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actualSha}`);
      }
      return { filePath: destPath, size: bytes, sha256: actualSha };
    } catch (err) {
      lastErr = err;
      try {
        fs.rmSync(destPath, { force: true });
      } catch {}
      if (attempt >= 3) break;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw lastErr || new Error(`Failed to download ${url}`);
}

async function collectLocalStableEntries({ tag, assetsDir, versionJsonPath, scriptsDir }) {
  const cleanTag = String(tag || "").trim();
  const ver = cleanTag.replace(/^v/i, "");
  if (!/^v\d+\.\d+\.\d+$/.test(cleanTag)) {
    throw new Error(`Invalid stable release tag: "${tag}" (expected vX.Y.Z)`);
  }
  const entries = new Map();
  const files = (await fsp.readdir(assetsDir, { withFileTypes: true }))
    .filter((d) => d.isFile())
    .map((d) => d.name)
    .sort();

  const sumsPath = path.join(assetsDir, "SHA256SUMS.txt");
  const sumsMap = fs.existsSync(sumsPath) ? parseSha256SumsMap(await fsp.readFile(sumsPath, "utf8")) : new Map();

  for (const name of files) {
    if (shouldSkipLegacyStableAsset(name)) continue;
    const fullPath = path.join(assetsDir, name);
    const stat = await fsp.stat(fullPath);
    const sha256 = sumsMap.get(name) || (await computeFileSha256(fullPath));

    if (!isUnversionedLatestAliasBinary(name)) {
      entries.set(`releases/download/${cleanTag}/${name}`, {
        key: `releases/download/${cleanTag}/${name}`,
        filePath: fullPath,
        size: stat.size,
        sha256,
      });
    }

    const latestAlias = mapStableAssetToLatestAlias(name, ver);
    if (latestAlias) {
      const latestKey = `releases/latest/download/${latestAlias}`;
      // Prefer explicit unversioned file if both versioned and unversioned exist in assetsDir
      if (!entries.has(latestKey) || name === latestAlias) {
        entries.set(latestKey, {
          key: latestKey,
          filePath: fullPath,
          size: stat.size,
          sha256,
        });
      }
    }
  }

  if (versionJsonPath && fs.existsSync(versionJsonPath)) {
    const buf = await fsp.readFile(versionJsonPath);
    const sha256 = sha256Hex(buf);
    for (const k of ["version.json", "releases/latest/download/version.json"]) {
      entries.set(k, { key: k, buffer: buf, size: buf.length, sha256 });
    }
  }
  if (scriptsDir) {
    for (const scriptName of ["install.ps1", "install.sh"]) {
      const fp = path.join(scriptsDir, scriptName);
      if (!fs.existsSync(fp)) continue;
      const buf = await fsp.readFile(fp);
      const k = `scripts/${scriptName}`;
      entries.set(k, { key: k, buffer: buf, size: buf.length, sha256: sha256Hex(buf) });
    }
  }

  return Array.from(entries.values());
}

async function collectLocalPreviewEntries({ archiveTag, archiveDir, rollingDir }) {
  const entries = new Map();
  let previewManifest = null;

  if (archiveTag && archiveDir && fs.existsSync(archiveDir)) {
    if (!/^v\d+\.\d+\.\d+-[A-Za-z0-9.-]+$/.test(archiveTag)) {
      throw new Error(`Invalid preview archive tag: "${archiveTag}"`);
    }
    const sumsPath = path.join(archiveDir, "SHA256SUMS.txt");
    const sumsMap = fs.existsSync(sumsPath) ? parseSha256SumsMap(await fsp.readFile(sumsPath, "utf8")) : new Map();
    const files = (await fsp.readdir(archiveDir, { withFileTypes: true }))
      .filter((d) => d.isFile())
      .map((d) => d.name)
      .sort();
    for (const name of files) {
      const fullPath = path.join(archiveDir, name);
      const stat = await fsp.stat(fullPath);
      const sha256 = sumsMap.get(name) || (await computeFileSha256(fullPath));
      const key = `releases/download/${archiveTag}/${name}`;
      entries.set(key, { key, filePath: fullPath, size: stat.size, sha256 });
    }
  }

  if (rollingDir && fs.existsSync(rollingDir)) {
    const manifestPath = path.join(rollingDir, "preview-version.json");
    if (fs.existsSync(manifestPath)) {
      previewManifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    }
    const sumsPath = path.join(rollingDir, "SHA256SUMS-preview.txt");
    const sumsMap = fs.existsSync(sumsPath) ? parseSha256SumsMap(await fsp.readFile(sumsPath, "utf8")) : new Map();
    const files = (await fsp.readdir(rollingDir, { withFileTypes: true }))
      .filter((d) => d.isFile())
      .map((d) => d.name)
      .sort();
    for (const name of files) {
      const fullPath = path.join(rollingDir, name);
      const stat = await fsp.stat(fullPath);
      const sha256 = sumsMap.get(name) || (await computeFileSha256(fullPath));
      const key = `releases/download/preview/${name}`;
      entries.set(key, { key, filePath: fullPath, size: stat.size, sha256 });
    }
  }

  return {
    entries: Array.from(entries.values()),
    previewManifest,
  };
}

function extractAssetSha256(asset) {
  const digest = String(asset?.digest || "").trim();
  if (/^sha256:[0-9a-f]{64}$/i.test(digest)) {
    return digest.slice("sha256:".length).toLowerCase();
  }
  return "";
}

async function collectGitHubReleaseEntries({
  channel,
  repo = DEFAULT_REPO,
  stableTag = "",
  token = "",
  versionJsonPath = path.join(REPO_ROOT, "version.json"),
  scriptsDir = path.join(REPO_ROOT, "scripts"),
  fetchImpl = globalThis.fetch,
}) {
  const cleanChannel = String(channel || "all").toLowerCase();
  const stableEntries = new Map();
  const previewEntries = new Map();
  let previewManifest = null;

  if (cleanChannel === "stable" || cleanChannel === "all") {
    const apiUrl = stableTag
      ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(stableTag)}`
      : `https://api.github.com/repos/${repo}/releases/latest`;
    const rel = await fetchGitHubJson(apiUrl, token, fetchImpl);
    const tag = String(rel.tag_name || "").trim();
    const ver = tag.replace(/^v/i, "");
    for (const asset of rel.assets || []) {
      const name = String(asset?.name || "").trim();
      const url = String(asset?.browser_download_url || "").trim();
      if (!name || !url || shouldSkipLegacyStableAsset(name)) continue;
      const sha256 = extractAssetSha256(asset);
      const size = Number(asset?.size || 0);
      if (!isUnversionedLatestAliasBinary(name)) {
        stableEntries.set(`releases/download/${tag}/${name}`, {
          key: `releases/download/${tag}/${name}`,
          sourceUrl: url,
          size,
          sha256,
        });
      }
      const latestAlias = mapStableAssetToLatestAlias(name, ver);
      if (latestAlias) {
        const latestKey = `releases/latest/download/${latestAlias}`;
        if (!stableEntries.has(latestKey) || name === latestAlias) {
          stableEntries.set(latestKey, {
            key: latestKey,
            sourceUrl: url,
            size,
            sha256,
          });
        }
      }
    }

    if (versionJsonPath && fs.existsSync(versionJsonPath)) {
      const buf = await fsp.readFile(versionJsonPath);
      const sha256 = sha256Hex(buf);
      for (const k of ["version.json", "releases/latest/download/version.json"]) {
        stableEntries.set(k, { key: k, buffer: buf, size: buf.length, sha256 });
      }
    }
    if (scriptsDir) {
      for (const scriptName of ["install.ps1", "install.sh", "install-linux.sh"]) {
        const fp = path.join(scriptsDir, scriptName);
        if (!fs.existsSync(fp)) continue;
        const buf = await fsp.readFile(fp);
        const k = `scripts/${scriptName}`;
        stableEntries.set(k, { key: k, buffer: buf, size: buf.length, sha256: sha256Hex(buf) });
      }
    }
  }

  if (cleanChannel === "preview" || cleanChannel === "all") {
    const previewRel = await fetchGitHubJson(
      `https://api.github.com/repos/${repo}/releases/tags/preview`,
      token,
      fetchImpl
    );
    let manifestAssetUrl = "";
    for (const asset of previewRel.assets || []) {
      const name = String(asset?.name || "").trim();
      const url = String(asset?.browser_download_url || "").trim();
      if (!name || !url) continue;
      if (name === "preview-version.json") manifestAssetUrl = url;
      const key = `releases/download/preview/${name}`;
      previewEntries.set(key, {
        key,
        sourceUrl: url,
        size: Number(asset?.size || 0),
        sha256: extractAssetSha256(asset),
      });
    }

    if (manifestAssetUrl) {
      const res = await fetchImpl(manifestAssetUrl, {
        redirect: "follow",
        headers: { "User-Agent": "LocalMCP-R2-Mirror-Sync/1.0" },
      });
      if (res.ok) {
        const text = await res.text();
        previewManifest = JSON.parse(text);
        const buf = Buffer.from(text, "utf8");
        previewEntries.set("releases/download/preview/preview-version.json", {
          key: "releases/download/preview/preview-version.json",
          buffer: buf,
          size: buf.length,
          sha256: sha256Hex(buf),
        });
      }
    }

    const { referencedTags } = extractReferencedPreviewKeys(previewManifest);
    for (const tag of referencedTags) {
      const archRel = await fetchGitHubJson(
        `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
        token,
        fetchImpl
      );
      for (const asset of archRel.assets || []) {
        const name = String(asset?.name || "").trim();
        const url = String(asset?.browser_download_url || "").trim();
        if (!name || !url) continue;
        const key = `releases/download/${tag}/${name}`;
        previewEntries.set(key, {
          key,
          sourceUrl: url,
          size: Number(asset?.size || 0),
          sha256: extractAssetSha256(asset),
        });
      }
    }
  }

  return {
    stableEntries: Array.from(stableEntries.values()),
    previewEntries: Array.from(previewEntries.values()),
    previewManifest,
  };
}

function getUploadTierRank(key) {
  const k = String(key || "");
  if (k === "version.json" || k.startsWith("scripts/")) return 4;
  if (k.endsWith("preview-version.json") || k.endsWith("android-version.json")) return 3;
  if (k.endsWith(".txt") || k.endsWith(".json")) return 2;
  if (k.startsWith("releases/latest/") || k.startsWith("releases/download/preview/")) return 1;
  return 0;
}

async function runPool(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(8, Number(concurrency) || 1));
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = idx;
      idx += 1;
      if (current >= items.length) break;
      await worker(items[current], current);
    }
  });
  await Promise.all(runners);
}

export async function runR2MirrorSync({
  channel = "all",
  client,
  stableEntries = [],
  previewEntries = [],
  previewManifest = null,
  dryRun = false,
  concurrency = 3,
  cacheDir = "",
  githubToken = "",
  fetchImpl = globalThis.fetch,
  log = console.log,
} = {}) {
  const desiredStableKeys = new Set(stableEntries.map((e) => e.key));
  const desiredPreviewKeys = new Set(previewEntries.map((e) => e.key));
  const uploadQueue = sortUploadEntriesForZeroDowntime([...stableEntries, ...previewEntries]);

  // If syncing preview locally without a complete list of rolling files (e.g. partial platform build),
  // preserve existing preview rolling files already on R2 unless explicitly replaced.
  const existingObjects = client ? await client.listObjects("") : [];
  const existingKeys = existingObjects.map((o) => o.key);

  if (channel === "preview" && previewManifest) {
    const rollingSha = previewManifest?.downloads?.sha256 || {};
    for (const fileName of Object.keys(rollingSha)) {
      if (fileName.includes("-preview-") || fileName === "LocalMCP-android-preview.apk") {
        desiredPreviewKeys.add(`releases/download/preview/${fileName}`);
      }
    }
    desiredPreviewKeys.add("releases/download/preview/preview-version.json");
    desiredPreviewKeys.add("releases/download/preview/SHA256SUMS-preview.txt");
    if (previewManifest?.downloads?.androidApk) {
      desiredPreviewKeys.add("releases/download/preview/android-version.json");
    }
  }

  const keysToDelete = computeKeysToDelete({
    channel,
    existingKeys,
    desiredStableKeys,
    desiredPreviewKeys,
    previewManifest,
  });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      channel,
      uploadCount: uploadQueue.length,
      uploaded: [],
      skipped: [],
      deleted: keysToDelete,
      uploadKeys: uploadQueue.map((e) => e.key),
    };
  }

  const uploaded = [];
  const skipped = [];
  const copied = [];
  const ownTmpDir = !cacheDir;
  const workDir = cacheDir ? path.resolve(cacheDir) : await fsp.mkdtemp(path.join(os.tmpdir(), "localmcp-r2-sync-"));
  await fsp.mkdir(workDir, { recursive: true });

  const downloadedUrlCache = new Map();
  const downloadedShaCache = new Map();
  const inFlightDownloads = new Map();
  const syncedKeyBySha = new Map();
  for (const obj of existingObjects) {
    if (obj.sha256) syncedKeyBySha.set(obj.sha256.toLowerCase(), obj.key);
  }

  async function ensureLocalSourceFile(entry) {
    const shaKey = entry.sha256 ? entry.sha256.toLowerCase() : "";
    const cached = (shaKey && downloadedShaCache.get(shaKey)) || downloadedUrlCache.get(entry.sourceUrl);
    if (cached) return cached;

    const dedupKey = shaKey ? `sha:${shaKey}` : `url:${entry.sourceUrl}`;
    if (inFlightDownloads.has(dedupKey)) {
      return await inFlightDownloads.get(dedupKey);
    }

    const promise = (async () => {
      const safeBase = path.basename(entry.key).replace(/[^A-Za-z0-9._-]/g, "_");
      const cacheName = shaKey ? `${shaKey.slice(0, 16)}-${safeBase}` : `${sha256Hex(entry.sourceUrl).slice(0, 12)}-${safeBase}`;
      const destPath = path.join(workDir, cacheName);
      if (cacheDir && fs.existsSync(destPath)) {
        const stat = await fsp.stat(destPath);
        if (!entry.size || stat.size === entry.size) {
          const existingSha = await computeFileSha256(destPath);
          if (!shaKey || existingSha === shaKey) {
            const reused = { filePath: destPath, size: stat.size, sha256: existingSha };
            downloadedUrlCache.set(entry.sourceUrl, reused);
            if (reused.sha256) downloadedShaCache.set(reused.sha256, reused);
            log(`[r2-mirror] CACHE HIT: ${safeBase}`);
            return reused;
          }
        }
      }
      log(`[r2-mirror] DOWNLOAD: ${entry.sourceUrl} (${Math.round((entry.size || 0) / 1048576)} MB)`);
      const dlStart = Date.now();
      const downloaded = await downloadUrlToFile(entry.sourceUrl, destPath, {
        expectedSha256: entry.sha256,
        token: githubToken,
        fetchImpl,
      });
      log(
        `[r2-mirror] DOWNLOADED: ${safeBase} (${Math.round(downloaded.size / 1048576)} MB in ${((Date.now() - dlStart) / 1000).toFixed(1)}s)`
      );
      downloadedUrlCache.set(entry.sourceUrl, downloaded);
      if (downloaded.sha256) downloadedShaCache.set(downloaded.sha256, downloaded);
      return downloaded;
    })().finally(() => {
      inFlightDownloads.delete(dedupKey);
    });

    inFlightDownloads.set(dedupKey, promise);
    return await promise;
  }

  try {
    // Group by zero-downtime tier so immutable binaries land before rolling aliases, checksums, and manifests.
    const byTier = new Map();
    for (const entry of uploadQueue) {
      const tier = getUploadTierRank(entry.key);
      if (!byTier.has(tier)) byTier.set(tier, []);
      byTier.get(tier).push(entry);
    }
    const orderedTiers = Array.from(byTier.keys()).sort((a, b) => a - b);

    for (const tier of orderedTiers) {
      const tierEntries = byTier.get(tier);
      const tierConcurrency = tier <= 1 ? concurrency : 1;
      await runPool(tierEntries, tierConcurrency, async (entry) => {
        const expectedCache = resolveCacheControlForKey(entry.key);
        const shaKey = entry.sha256 ? entry.sha256.toLowerCase() : "";
        const head = await client.headObject(entry.key);
        if (
          head &&
          shaKey &&
          head.sha256 === shaKey &&
          (!entry.size || head.size === entry.size) &&
          head.cacheControl === expectedCache
        ) {
          skipped.push(entry.key);
          syncedKeyBySha.set(shaKey, entry.key);
          log(`[r2-mirror] SKIP (unchanged): ${entry.key}`);
          return;
        }

        // Fast skip for immutable versioned archives already uploaded with matching size in cf-cli mode
        if (
          head &&
          client.supportsMd5Skip &&
          tier === 0 &&
          entry.size > 0 &&
          head.size === entry.size &&
          /^[0-9a-f]{32}$/.test(head.etag || "")
        ) {
          skipped.push(entry.key);
          if (shaKey) syncedKeyBySha.set(shaKey, entry.key);
          log(`[r2-mirror] SKIP (immutable existing): ${entry.key}`);
          return;
        }

        // Server-side zero-bandwidth copy if the identical SHA-256 object is already in the bucket
        if (shaKey && typeof client.copyObject === "function") {
          const existingSrcKey = syncedKeyBySha.get(shaKey);
          if (existingSrcKey && existingSrcKey !== entry.key) {
            await client.copyObject(existingSrcKey, entry.key, {
              sha256: shaKey,
              cacheControl: expectedCache,
            });
            copied.push(entry.key);
            uploaded.push(entry.key);
            log(`[r2-mirror] COPIED (in-bucket): ${existingSrcKey} -> ${entry.key}`);
            return;
          }
        }

        let putResult = null;
        if (entry.buffer !== undefined && entry.buffer !== null) {
          putResult = await client.putObject(entry.key, {
            buffer: entry.buffer,
            sha256: entry.sha256,
            cacheControl: expectedCache,
          });
        } else if (entry.filePath) {
          putResult = await client.putObject(entry.key, {
            filePath: entry.filePath,
            sha256: entry.sha256,
            cacheControl: expectedCache,
          });
        } else if (entry.sourceUrl) {
          const local = await ensureLocalSourceFile(entry);
          putResult = await client.putObject(entry.key, {
            filePath: local.filePath,
            sha256: local.sha256,
            cacheControl: expectedCache,
          });
        } else {
          throw new Error(`Upload entry missing content source: ${entry.key}`);
        }

        if (shaKey) syncedKeyBySha.set(shaKey, entry.key);
        if (putResult?.skippedByMd5) {
          skipped.push(entry.key);
          log(`[r2-mirror] SKIP (unchanged md5): ${entry.key}`);
        } else {
          uploaded.push(entry.key);
          log(`[r2-mirror] UPLOADED: ${entry.key} (${Math.round((entry.size || 0) / 1024)} KB)`);
        }
      });
    }

    const deleted = [];
    for (const delKey of keysToDelete) {
      await client.deleteObject(delKey);
      deleted.push(delKey);
      log(`[r2-mirror] PRUNED: ${delKey}`);
    }

    return {
      ok: true,
      dryRun: false,
      channel,
      uploadCount: uploadQueue.length,
      uploaded,
      copied,
      skipped,
      deleted,
    };
  } finally {
    if (ownTmpDir) {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export function buildEdgeOnePurgePlan({
  channel = "all",
  baseUrl = DEFAULT_EDGEONE_PURGE_BASE_URL,
} = {}) {
  const origin = String(baseUrl || DEFAULT_EDGEONE_PURGE_BASE_URL).trim().replace(/\/+$/, "");
  const cleanChannel = String(channel || "all").toLowerCase();
  const prefixes = [];
  const urls = [];

  if (cleanChannel === "preview" || cleanChannel === "all") {
    prefixes.push(`${origin}/releases/download/preview/`);
  }
  if (cleanChannel === "stable" || cleanChannel === "all") {
    prefixes.push(`${origin}/releases/latest/`);
    prefixes.push(`${origin}/scripts/`);
    urls.push(`${origin}/version.json`);
  }

  const tasks = [];
  if (prefixes.length > 0) {
    tasks.push({ type: "purge_prefix", targets: prefixes });
  }
  if (urls.length > 0) {
    tasks.push({ type: "purge_url", targets: urls });
  }
  return tasks;
}

export function signTencentCloudTc3Request({
  secretId,
  secretKey,
  service = EDGEONE_API_SERVICE,
  host = "teo.tencentcloudapi.com",
  action = EDGEONE_API_ACTION,
  version = EDGEONE_API_VERSION,
  payload = "{}",
  now = new Date(),
} = {}) {
  const timestamp = Math.floor(now.getTime() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = "application/json; charset=utf-8";
  const lowerHost = String(host || "teo.tencentcloudapi.com").trim().toLowerCase();
  const lowerAction = String(action || EDGEONE_API_ACTION).trim().toLowerCase();

  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${lowerHost}\n` +
    `x-tc-action:${lowerAction}\n`;
  const signedHeaders = "content-type;host;x-tc-action";
  const hashedPayload = sha256Hex(payload);
  const canonicalRequest = [
    "POST",
    "/",
    "",
    canonicalHeaders,
    signedHeaders,
    hashedPayload,
  ].join("\n");

  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = [
    "TC3-HMAC-SHA256",
    String(timestamp),
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const secretDate = hmacSha256(`TC3${secretKey}`, date);
  const secretService = hmacSha256(secretDate, service);
  const secretSigning = hmacSha256(secretService, "tc3_request");
  const signature = createHmac("sha256", secretSigning).update(stringToSign).digest("hex");
  const authorization = `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    timestamp,
    date,
    authorization,
    headers: {
      Authorization: authorization,
      "Content-Type": contentType,
      Host: lowerHost,
      "X-TC-Action": action,
      "X-TC-Timestamp": String(timestamp),
      "X-TC-Version": version,
    },
  };
}

export async function purgeEdgeOneCache({
  zoneId = "",
  secretId = "",
  secretKey = "",
  channel = "all",
  baseUrl = DEFAULT_EDGEONE_PURGE_BASE_URL,
  endpoint = DEFAULT_EDGEONE_API_ENDPOINT,
  fetchImpl = globalThis.fetch,
  now = new Date(),
  log = (msg) => console.log(msg),
} = {}) {
  const cleanZoneId = String(zoneId || "").trim();
  const cleanSecretId = String(secretId || "").trim();
  const cleanSecretKey = String(secretKey || "").trim();
  if (!cleanZoneId || !cleanSecretId || !cleanSecretKey) {
    log("[r2-mirror] EdgeOne purge skipped (credentials not configured)");
    return { ok: true, skipped: true, reason: "missing_credentials", tasks: [] };
  }

  const plan = buildEdgeOnePurgePlan({ channel, baseUrl });
  const endpointUrl = new URL(String(endpoint || DEFAULT_EDGEONE_API_ENDPOINT).trim());
  const results = [];

  for (const step of plan) {
    const bodyObj = {
      ZoneId: cleanZoneId,
      Type: step.type,
      Targets: step.targets,
    };
    const payload = JSON.stringify(bodyObj);
    const signed = signTencentCloudTc3Request({
      secretId: cleanSecretId,
      secretKey: cleanSecretKey,
      host: endpointUrl.host,
      action: EDGEONE_API_ACTION,
      version: EDGEONE_API_VERSION,
      payload,
      now,
    });

    try {
      const res = await fetchImpl(endpointUrl.toString(), {
        method: "POST",
        headers: signed.headers,
        body: payload,
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      const apiError = parsed?.Response?.Error || null;
      if (!res.ok || apiError) {
        const errMsg = apiError
          ? `${apiError.Code || "EdgeOneError"}: ${apiError.Message || "unknown"}`
          : `HTTP ${res.status}`;
        log(`[r2-mirror] WARN: EdgeOne ${step.type} purge failed (${errMsg})`);
        results.push({ type: step.type, targets: step.targets, ok: false, error: errMsg });
      } else {
        const jobId = String(parsed?.Response?.JobId || "").trim();
        log(`[r2-mirror] EdgeOne purged (${step.type}, job=${jobId || "ok"}): ${step.targets.join(", ")}`);
        results.push({ type: step.type, targets: step.targets, ok: true, jobId });
      }
    } catch (err) {
      const errMsg = err?.message || String(err);
      log(`[r2-mirror] WARN: EdgeOne ${step.type} purge request error (${errMsg})`);
      results.push({ type: step.type, targets: step.targets, ok: false, error: errMsg });
    }
  }

  return {
    ok: results.every((r) => r.ok),
    skipped: false,
    tasks: results,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const channel = String(args.channel || "all").toLowerCase();
  if (!["stable", "preview", "all"].includes(channel)) {
    throw new Error(`Invalid --channel "${channel}"; expected stable, preview, or all`);
  }

  const dryRun = isBoolFlag(args["dry-run"]);
  const fromGitHub = isBoolFlag(args["from-github"]);
  const useCfCli = isBoolFlag(args["use-cf-cli"]);
  const concurrency = Math.max(1, Math.min(8, Number(args.concurrency || 3) || 3));
  const cacheDir = String(args["cache-dir"] || "").trim();
  const repo = String(args.repo || process.env.GITHUB_REPOSITORY || DEFAULT_REPO).trim();
  const githubToken = resolveGitHubToken();

  const accountId = String(args["account-id"] || process.env.R2_ACCOUNT_ID || "").trim();
  const accessKeyId = String(args["access-key-id"] || process.env.R2_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = String(args["secret-access-key"] || process.env.R2_SECRET_ACCESS_KEY || "").trim();
  const bucket = String(args.bucket || process.env.R2_BUCKET || DEFAULT_BUCKET).trim();
  const endpoint = String(args.endpoint || process.env.R2_ENDPOINT || "").trim();
  const cfProfile = String(args["cf-profile"] || "").trim();

  let stableEntries = [];
  let previewEntries = [];
  let previewManifest = null;

  if (fromGitHub) {
    const collected = await collectGitHubReleaseEntries({
      channel,
      repo,
      stableTag: String(args["stable-tag"] || "").trim(),
      token: githubToken,
      versionJsonPath: args["version-json"] || path.join(REPO_ROOT, "version.json"),
      scriptsDir: args["scripts-dir"] || path.join(REPO_ROOT, "scripts"),
    });
    stableEntries = collected.stableEntries;
    previewEntries = collected.previewEntries;
    previewManifest = collected.previewManifest;
  } else {
    if (channel === "stable" || channel === "all") {
      if (!args.tag || !args["assets-dir"]) {
        throw new Error("Local stable sync requires --tag <vX.Y.Z> and --assets-dir <dir>");
      }
      stableEntries = await collectLocalStableEntries({
        tag: args.tag,
        assetsDir: path.resolve(args["assets-dir"]),
        versionJsonPath: args["version-json"] ? path.resolve(args["version-json"]) : path.join(REPO_ROOT, "version.json"),
        scriptsDir: args["scripts-dir"] ? path.resolve(args["scripts-dir"]) : path.join(REPO_ROOT, "scripts"),
      });
    }
    if (channel === "preview" || channel === "all") {
      if (!args["rolling-dir"] && !args["archive-dir"]) {
        throw new Error("Local preview sync requires --archive-dir <dir> and/or --rolling-dir <dir>");
      }
      const collected = await collectLocalPreviewEntries({
        archiveTag: String(args["archive-tag"] || "").trim(),
        archiveDir: args["archive-dir"] ? path.resolve(args["archive-dir"]) : "",
        rollingDir: args["rolling-dir"] ? path.resolve(args["rolling-dir"]) : "",
      });
      previewEntries = collected.entries;
      previewManifest = collected.previewManifest;
    }
  }

  let client = null;
  if (useCfCli) {
    client = createCfCliR2Client({ bucket, profile: cfProfile });
  } else if (!dryRun || (accessKeyId && secretAccessKey && (accountId || endpoint))) {
    client = createR2Client({
      accountId,
      accessKeyId,
      secretAccessKey,
      bucket,
      endpoint,
    });
  }

  const summary = await runR2MirrorSync({
    channel,
    client,
    stableEntries,
    previewEntries,
    previewManifest,
    dryRun,
    concurrency,
    cacheDir,
    githubToken,
  });

  if (!dryRun) {
    const edgeOnePurge = await purgeEdgeOneCache({
      zoneId: String(args["edgeone-zone-id"] || process.env.EDGEONE_ZONE_ID || "").trim(),
      secretId: String(args["tencentcloud-secret-id"] || process.env.TENCENTCLOUD_SECRET_ID || "").trim(),
      secretKey: String(args["tencentcloud-secret-key"] || process.env.TENCENTCLOUD_SECRET_KEY || "").trim(),
      channel,
      baseUrl: String(args["edgeone-base-url"] || process.env.EDGEONE_PURGE_BASE_URL || DEFAULT_EDGEONE_PURGE_BASE_URL).trim(),
    });
    summary.edgeOnePurge = edgeOnePurge;
  }

  console.log(JSON.stringify(summary, null, 2));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(`[r2-mirror] ERROR: ${err?.stack || err?.message || err}`);
    process.exit(1);
  });
}
