import { open as openFile } from "node:fs/promises";
import zlib from "node:zlib";

// RFC 8878 标准帧魔数与可跳过帧魔数区间
const ZSTD_FRAME_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MAGIC_MASK = 0xfffffff0;
const ZSTD_SKIPPABLE_MAGIC_BASE = 0x184d2a50;

let cachedNativeMultiFrameSupport = null;

/**
 * 严格按 RFC 8878 解析 Zstandard 多帧拼接缓冲区的帧边界 [start, end]。
 * - 跳过 Skippable Frames（0x184D2A50..0x184D2A5F）；
 * - 遇到末尾半帧截断（例如并发追加写入尚未落盘完成）时，保留前面已完整解析的帧；
 * - 若首帧本身非法且非 Zstd 魔数，则直接抛出错误。
 */
export function splitZstdFrames(buf) {
  if (!Buffer.isBuffer(buf)) {
    buf = Buffer.from(buf || []);
  }
  const frames = [];
  let off = 0;
  const len = buf.length;

  while (off + 4 <= len) {
    const magic = buf.readUInt32LE(off);
    // 可跳过帧：魔数后紧跟 4 字节小端负载长度
    if ((magic & ZSTD_SKIPPABLE_MAGIC_MASK) === ZSTD_SKIPPABLE_MAGIC_BASE) {
      if (off + 8 > len) break;
      const frameSize = buf.readUInt32LE(off + 4);
      if (off + 8 + frameSize > len) break;
      off += 8 + frameSize;
      continue;
    }

    if (magic !== ZSTD_FRAME_MAGIC) {
      // 前面已有完整帧时，将尾部异常字节视为未刷盘残帧并优雅截断
      if (frames.length > 0) break;
      throw new Error(`Invalid zstd frame magic 0x${magic.toString(16)} at offset ${off}`);
    }

    const start = off;
    off += 4;
    if (off >= len) {
      if (frames.length > 0) break;
      throw new Error("Truncated zstd frame header");
    }

    // 解析 Frame_Header_Descriptor：定位 Window_Descriptor、Dictionary_ID 与 Frame_Content_Size
    const fhd = buf[off++];
    const fcsFlag = (fhd >> 6) & 0x3;
    const singleSegment = Boolean((fhd >> 5) & 0x1);
    const contentChecksum = Boolean((fhd >> 2) & 0x1);
    const dictIdFlag = fhd & 0x3;

    if (!singleSegment) off += 1;
    off += dictIdFlag === 3 ? 4 : dictIdFlag;
    off += fcsFlag === 0 ? (singleSegment ? 1 : 0) : (1 << fcsFlag);

    if (off > len) {
      if (frames.length > 0) break;
      throw new Error("Truncated zstd frame header fields");
    }

    // 顺序扫描块头直至 Last_Block 为 1（RLE 块载荷固定 1 字节）
    let lastBlock = false;
    let truncated = false;
    while (!lastBlock) {
      if (off + 3 > len) {
        truncated = true;
        break;
      }
      const bh = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
      off += 3;
      lastBlock = Boolean(bh & 1);
      const blockType = (bh >> 1) & 0x3;
      const blockSize = bh >> 3;

      if (blockType === 0 || blockType === 2) {
        off += blockSize;
      } else if (blockType === 1) {
        off += 1;
      } else {
        if (frames.length > 0) {
          truncated = true;
          break;
        }
        throw new Error(`Reserved zstd block type 3 at offset ${off - 3}`);
      }

      if (off > len) {
        truncated = true;
        break;
      }
    }

    if (truncated) {
      if (frames.length > 0) break;
      throw new Error("Truncated zstd block payload");
    }

    if (contentChecksum) {
      off += 4;
      if (off > len) {
        if (frames.length > 0) break;
        throw new Error("Truncated zstd content checksum");
      }
    }

    frames.push([start, off]);
  }

  return frames;
}

/**
 * 探测当前 Node 运行时的 zlib.zstdDecompressSync 是否原生支持多帧拼接解压。
 * 某些版本（如 Node v24.11.0）仅返回第 1 帧并丢弃后续帧，需通过逐帧拆分兜底。
 */
export function supportsNativeMultiFrameZstd() {
  if (cachedNativeMultiFrameSupport !== null) return cachedNativeMultiFrameSupport;
  if (typeof zlib.zstdCompressSync !== "function" || typeof zlib.zstdDecompressSync !== "function") {
    cachedNativeMultiFrameSupport = false;
    return false;
  }
  try {
    const f1 = zlib.zstdCompressSync(Buffer.from("a"));
    const f2 = zlib.zstdCompressSync(Buffer.from("b"));
    const out = zlib.zstdDecompressSync(Buffer.concat([f1, f2]));
    cachedNativeMultiFrameSupport = out.toString("utf8") === "ab";
  } catch {
    cachedNativeMultiFrameSupport = false;
  }
  return cachedNativeMultiFrameSupport;
}

function decompressFramesSequentially(buf, frames, maxOutputLength) {
  const chunks = [];
  let total = 0;
  for (const [start, end] of frames) {
    const remaining = maxOutputLength - total;
    if (remaining <= 0) {
      throw new Error("Zstd decompressed output exceeded maxOutputLength");
    }
    const out = zlib.zstdDecompressSync(buf.subarray(start, end), { maxOutputLength: remaining });
    total += out.length;
    if (total > maxOutputLength) {
      throw new Error("Zstd decompressed output exceeded maxOutputLength");
    }
    if (out.length > 0) chunks.push(out);
  }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
}

export function isZstdMaxOutputError(err) {
  if (!err) return false;
  if (err.code === "ERR_BUFFER_TOO_LARGE" || err.code === "ERR_ZSTD_MAX_OUTPUT") return true;
  const msg = String(err.message || "");
  return /maxOutputLength|maxOutputBytes|output.*exceeded/i.test(msg);
}

function createBufferedReader(fileHandle, fileSize, chunkSize) {
  let cachedStart = -1;
  let cachedBytes = Buffer.alloc(0);

  return async (position, length) => {
    if (position < 0 || position + length > fileSize) return null;
    if (position >= cachedStart && position + length <= cachedStart + cachedBytes.length) {
      return cachedBytes.subarray(position - cachedStart, position - cachedStart + length);
    }

    const start = Math.floor(position / chunkSize) * chunkSize;
    const buffer = Buffer.alloc(Math.min(chunkSize, fileSize - start));
    const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, start);
    cachedStart = start;
    cachedBytes = buffer.subarray(0, bytesRead);
    if (position >= cachedStart && position + length <= cachedStart + cachedBytes.length) {
      return cachedBytes.subarray(position - cachedStart, position - cachedStart + length);
    }

    const exact = Buffer.alloc(length);
    const result = await fileHandle.read(exact, 0, length, position);
    return result.bytesRead === length ? exact : null;
  };
}

async function readZstdFrameBounds(readAt, offset, fileSize, hasCompleteFrame) {
  const magicBytes = await readAt(offset, 4);
  if (!magicBytes) {
    if (hasCompleteFrame) return null;
    throw new Error("Truncated zstd frame magic");
  }

  const magic = magicBytes.readUInt32LE(0);
  if ((magic & ZSTD_SKIPPABLE_MAGIC_MASK) === ZSTD_SKIPPABLE_MAGIC_BASE) {
    const skippableHeader = await readAt(offset, 8);
    if (!skippableHeader) return null;
    const frameSize = skippableHeader.readUInt32LE(4);
    const end = offset + 8 + frameSize;
    return end <= fileSize ? { end, skippable: true } : null;
  }

  if (magic !== ZSTD_FRAME_MAGIC) {
    if (hasCompleteFrame) return null;
    throw new Error(`Invalid zstd frame magic 0x${magic.toString(16)} at offset ${offset}`);
  }

  const firstHeaderBytes = await readAt(offset, 5);
  if (!firstHeaderBytes) {
    if (hasCompleteFrame) return null;
    throw new Error("Truncated zstd frame header");
  }

  const fhd = firstHeaderBytes[4];
  const fcsFlag = (fhd >> 6) & 0x3;
  const singleSegment = Boolean((fhd >> 5) & 0x1);
  const contentChecksum = Boolean((fhd >> 2) & 0x1);
  const dictIdFlag = fhd & 0x3;
  const headerSize =
    5 +
    (singleSegment ? 0 : 1) +
    (dictIdFlag === 3 ? 4 : dictIdFlag) +
    (fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag);
  const header = await readAt(offset, headerSize);
  if (!header) {
    if (hasCompleteFrame) return null;
    throw new Error("Truncated zstd frame header fields");
  }

  let frameOffset = offset + headerSize;
  while (true) {
    const blockHeader = await readAt(frameOffset, 3);
    if (!blockHeader) {
      if (hasCompleteFrame) return null;
      throw new Error("Truncated zstd block payload");
    }

    const block = blockHeader[0] | (blockHeader[1] << 8) | (blockHeader[2] << 16);
    const lastBlock = Boolean(block & 1);
    const blockType = (block >> 1) & 0x3;
    const blockSize = block >> 3;
    if (blockType === 3) {
      if (hasCompleteFrame) return null;
      throw new Error(`Reserved zstd block type 3 at offset ${frameOffset}`);
    }

    frameOffset += 3 + (blockType === 1 ? 1 : blockSize);
    if (frameOffset > fileSize) {
      if (hasCompleteFrame) return null;
      throw new Error("Truncated zstd block payload");
    }
    if (!lastBlock) continue;

    if (contentChecksum) {
      frameOffset += 4;
      if (frameOffset > fileSize) {
        if (hasCompleteFrame) return null;
        throw new Error("Truncated zstd content checksum");
      }
    }
    return { end: frameOffset, skippable: false };
  }
}

/**
 * 完整同步解压单帧或多帧拼接的 Zstandard 缓冲区。
 * - 优先在支持多帧的 Node 版本上走单次原生解压，失败时回退逐帧拆分抢救完整前缀帧；
 * - 若因超出 maxOutputLength 失败则直接抛出，避免重复拆分并二次解压同一缓冲区；
 * - 在存在多帧截断缺陷的 Node 版本上直接按 RFC 8878 边界逐帧解压并严格校验总输出上限。
 */
export function decompressZstdSync(buf, { maxOutputLength = 128 * 1024 * 1024 } = {}) {
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new Error("zlib.zstdDecompressSync is not available in this Node.js runtime");
  }
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (input.length === 0) return Buffer.alloc(0);

  if (supportsNativeMultiFrameZstd()) {
    try {
      return zlib.zstdDecompressSync(input, { maxOutputLength });
    } catch (err) {
      if (isZstdMaxOutputError(err)) throw err;
      // 并发追加写入导致末尾半帧截断时，尝试抢救前面已完整落盘的帧
      let frames = [];
      try {
        frames = splitZstdFrames(input);
      } catch {
        throw err;
      }
      if (frames.length === 0) {
        if (input.length >= 8 && (input.readUInt32LE(0) & ZSTD_SKIPPABLE_MAGIC_MASK) === ZSTD_SKIPPABLE_MAGIC_BASE) {
          return Buffer.alloc(0);
        }
        throw err;
      }
      return decompressFramesSequentially(input, frames, maxOutputLength);
    }
  }

  const frames = splitZstdFrames(input);
  if (frames.length === 0) {
    // 全部为 Skippable Frame 时合法返回空缓冲；其余情况交给原生接口抛出精确错误
    if (input.length >= 8 && (input.readUInt32LE(0) & ZSTD_SKIPPABLE_MAGIC_MASK) === ZSTD_SKIPPABLE_MAGIC_BASE) {
      return Buffer.alloc(0);
    }
    return zlib.zstdDecompressSync(input, { maxOutputLength });
  }
  return decompressFramesSequentially(input, frames, maxOutputLength);
}

/**
 * 以 O(1) 常量内存流式解压 Zstandard JSONL 文件并逐行回调（不触发整文件 readFileSync 或 512 MiB V8 字符串上限）。
 * 仅向 onLine 派发以 `\n` 完整终止的行；若 EOF 存在未换行残留，通过 hasTrailingFragment=true 返回给调用方。
 */
export async function streamZstdLines(
  filePath,
  onLine,
  { chunkSize = 256 * 1024, maxLineBytes = 16 * 1024 * 1024, maxOutputBytes = 512 * 1024 * 1024 } = {}
) {
  if (typeof zlib.createZstdDecompress !== "function") {
    throw new Error("zlib.createZstdDecompress is not available in this Node.js runtime");
  }
  let totalBytes = 0;
  let lines = 0;
  let skippedLongLines = 0;
  let skippingLongLine = false;
  let carry = Buffer.alloc(0);

  const consumeOutput = (buf) => {
    totalBytes += buf.length;
    if (maxOutputBytes > 0 && totalBytes > maxOutputBytes) {
      const err = new Error(`Zstd decompressed output exceeded maxOutputBytes (${maxOutputBytes})`);
      err.code = "ERR_ZSTD_MAX_OUTPUT";
      throw err;
    }

    const chunk = carry.length > 0 ? Buffer.concat([carry, buf]) : buf;
    let start = 0;
    if (skippingLongLine) {
      const nl = chunk.indexOf(10, 0);
      if (nl === -1) {
        carry = Buffer.alloc(0);
        return;
      }
      start = nl + 1;
      skippingLongLine = false;
    }
    while (true) {
      const nl = chunk.indexOf(10, start);
      if (nl === -1) break;
      const end = nl > start && chunk[nl - 1] === 13 ? nl - 1 : nl;
      const len = end - start;
      if (len > 0 && len <= maxLineBytes) {
        onLine(chunk.subarray(start, end));
        lines += 1;
      } else if (len > maxLineBytes) {
        skippedLongLines += 1;
      }
      start = nl + 1;
    }
    if (start < chunk.length) {
      if (chunk.length - start <= maxLineBytes) {
        carry = Buffer.from(chunk.subarray(start));
      } else {
        carry = Buffer.alloc(0);
        skippingLongLine = true;
        skippedLongLines += 1;
      }
    } else {
      carry = Buffer.alloc(0);
    }
  };

  const fileHandle = await openFile(filePath, "r");
  try {
    const { size: fileSize } = await fileHandle.stat();
    const readAt = createBufferedReader(fileHandle, fileSize, chunkSize);
    let offset = 0;
    let completeFrames = 0;
    while (offset < fileSize) {
      const frame = await readZstdFrameBounds(readAt, offset, fileSize, completeFrames > 0);
      if (!frame) break;
      if (frame.skippable) {
        offset = frame.end;
        completeFrames += 1;
        continue;
      }

      const rs = fileHandle.createReadStream({
        start: offset,
        end: frame.end - 1,
        highWaterMark: chunkSize,
        autoClose: false,
      });
      const zs = zlib.createZstdDecompress({ chunkSize });
      try {
        rs.on("error", (err) => zs.destroy(err));
        for await (const buf of rs.pipe(zs)) {
          consumeOutput(buf);
        }
      } catch (err) {
        rs.destroy();
        zs.destroy();
        throw err;
      }
      offset = frame.end;
      completeFrames += 1;
    }
  } finally {
    await fileHandle.close();
  }

  return {
    totalBytes,
    lines,
    hasTrailingFragment: skippingLongLine || carry.length > 0,
    skippedLongLines,
  };
}
