import { closeSync, existsSync, lstatSync, openSync, realpathSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { platformLabel } from "./config.js";
import { resolveRuntimeLocale } from "./locale.js";
import { MCP_SERVER_ISSUES_URL, MCP_SERVER_WEBSITE_URL } from "./protocol.js";
import { resolveActiveShellInfo } from "./shell-resolve.js";
import { TOOL_CATALOG, resolveCatalogSkillDir } from "./tool-catalog.js";
import { scanAgentEcosystem } from "../agents/ecosystem-discovery.js";

const SKILLS_CACHE_TTL_MS = 15000;
const SKILL_MD_HEAD_BYTES = 4096;
const MAX_SKILL_MD_META_CACHE = 2000;
const MAX_SKILLS_CACHE = 64;
const MAX_GUIDE_CACHE = 128;
const skillsCache = new Map();
const guideCache = new Map();
const skillMdMetaCache = new Map();

function setBoundedMapEntry(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function invalidateDiscoveryCache() {
  skillsCache.clear();
  guideCache.clear();
  skillMdMetaCache.clear();
}

function readSkillFrontmatterHead(filePath) {
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(SKILL_MD_HEAD_BYTES);
    const bytesRead = readSync(fd, buf, 0, SKILL_MD_HEAD_BYTES, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8");
    if (bytesRead < SKILL_MD_HEAD_BYTES) {
      return head;
    }
    const clean = head.replace(/^\uFEFF/, "");
    if (!clean.startsWith("---")) {
      return "";
    }
    if (/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.test(clean)) {
      return head;
    }
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  return readFileSync(filePath, "utf8");
}

function allDirMtimesMatch(dirMtimes) {
  if (!Array.isArray(dirMtimes)) return false;
  for (const [dirPath, expectedMs] of dirMtimes) {
    if (safeMtimeMs(dirPath) !== expectedMs) return false;
  }
  return true;
}

export function getStandardSkillCandidates(homedir = os.homedir()) {
  const candidates = TOOL_CATALOG.map((entry) => ({
    id: entry.id,
    label: entry.label,
    dir: resolveCatalogSkillDir(entry, homedir),
  }));
  const seenDirs = new Set(
    candidates.map((c) => (process.platform === "win32" ? path.resolve(c.dir).toLowerCase() : path.resolve(c.dir)))
  );
  const usedIds = new Set(candidates.map((c) => c.id));
  try {
    const eco = scanAgentEcosystem({ home: homedir });
    for (const sk of eco.dynamicSkills || []) {
      const resolved = path.resolve(sk.dir);
      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      let candId = sk.engine;
      let idx = 2;
      while (usedIds.has(candId)) {
        candId = `${sk.engine}-${idx}`;
        idx += 1;
      }
      usedIds.add(candId);
      candidates.push({ id: candId, label: sk.label, dir: sk.dir });
    }
  } catch {}
  return candidates;
}

function meshPointsToPrimary(dir, primary) {
  const link = path.join(dir, "localmcp-mesh");
  try {
    return (
      lstatSync(link).isSymbolicLink() &&
      path.relative(realpathSync(link), realpathSync(path.join(primary, "localmcp-mesh"))) === ""
    );
  } catch {
    return false;
  }
}

function safeMtimeMs(targetPath) {
  try {
    return statSync(targetPath).mtimeMs || 0;
  } catch {
    return 0;
  }
}

function cleanSkillDescription(raw) {
  const trimmed = String(raw || "").trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

const CJK_CHAR_OR_PUNCT_RE = /[\u3000-\u303F\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

function smartJoinYamlLines(lines) {
  let acc = "";
  for (const rawLine of lines) {
    const part = String(rawLine || "").trim();
    if (!part) continue;
    if (!acc) {
      acc = part;
      continue;
    }
    const prevChar = acc[acc.length - 1];
    const nextChar = part[0];
    const noSpace = CJK_CHAR_OR_PUNCT_RE.test(prevChar) && CJK_CHAR_OR_PUNCT_RE.test(nextChar);
    acc += noSpace ? part : ` ${part}`;
  }
  return acc.replace(/[ \t]+/g, " ").trim();
}

function unescapeDoubleQuotedYaml(inner) {
  return String(inner || "")
    .replace(/\\([\\/"nrt])/g, (_m, ch) => {
      if (ch === "n" || ch === "r" || ch === "t") return " ";
      return ch;
    })
    .replace(/[ \t]+/g, " ")
    .trim();
}

export function extractSkillDescription(rawMarkdown) {
  const text = String(rawMarkdown ?? "").replace(/^\uFEFF/, "");
  const fmMatch = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!fmMatch) return "";
  const lines = fmMatch[1].split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^description:[ \t]*(.*)$/);
    if (!m) continue;
    const inline = m[1].trim();

    if (!inline || /^([>|])(?:[+-]|\d+[+-]?|[+-]\d+)?(?:[ \t]+#.*)?$/.test(inline)) {
      const blockLines = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j];
        if (next.trim() === "") continue;
        if (/^[ \t]+/.test(next)) {
          blockLines.push(next);
        } else {
          break;
        }
      }
      return cleanSkillDescription(smartJoinYamlLines(blockLines));
    }

    if (inline.startsWith('"')) {
      const findClosingDoubleQuote = (s) => {
        for (let k = 0; k < s.length; k += 1) {
          if (s[k] === "\\") {
            k += 1;
            continue;
          }
          if (s[k] === '"') return k;
        }
        return -1;
      };
      const firstBody = inline.slice(1);
      const closeIdx = findClosingDoubleQuote(firstBody);
      if (closeIdx >= 0) {
        return unescapeDoubleQuotedYaml(firstBody.slice(0, closeIdx));
      }
      const parts = [firstBody];
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextTrim = lines[j].trim();
        const idx = findClosingDoubleQuote(nextTrim);
        if (idx >= 0) {
          parts.push(nextTrim.slice(0, idx));
          break;
        }
        parts.push(nextTrim);
      }
      return unescapeDoubleQuotedYaml(smartJoinYamlLines(parts));
    }

    if (inline.startsWith("'")) {
      const findClosingSingleQuote = (s) => {
        for (let k = 0; k < s.length; k += 1) {
          if (s[k] === "'") {
            if (s[k + 1] === "'") {
              k += 1;
              continue;
            }
            return k;
          }
        }
        return -1;
      };
      const firstBody = inline.slice(1);
      const closeIdx = findClosingSingleQuote(firstBody);
      if (closeIdx >= 0) {
        return firstBody.slice(0, closeIdx).replace(/''/g, "'").replace(/[ \t]+/g, " ").trim();
      }
      const parts = [firstBody];
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextTrim = lines[j].trim();
        const idx = findClosingSingleQuote(nextTrim);
        if (idx >= 0) {
          parts.push(nextTrim.slice(0, idx));
          break;
        }
        parts.push(nextTrim);
      }
      return smartJoinYamlLines(parts).replace(/''/g, "'").trim();
    }

    const plainLines = [inline];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next.trim()) break;
      if (/^[ \t]+\S/.test(next)) {
        plainLines.push(next);
      } else {
        break;
      }
    }
    return cleanSkillDescription(smartJoinYamlLines(plainLines));
  }

  return "";
}

export const MAX_PINNED_SKILLS = 10;
export const MAX_INSTRUCTIONS_SKILLS = 100;
export const MAX_INSTRUCTIONS_SKILL_DESC_CHARS = 60;
export const MAX_INSTRUCTIONS_SKILLS_CHARS = 8000;

export function truncateSkillDescription(description, maxChars = MAX_INSTRUCTIONS_SKILL_DESC_CHARS) {
  const clean = String(description || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const limit = Math.max(0, Number(maxChars) || 0);
  if (limit === 0) return "";
  if (clean.length <= limit) return clean;
  if (limit <= 3) return clean.slice(0, limit);
  return `${clean.slice(0, limit - 3).trimEnd()}...`;
}

export function formatInstructionsSkillsSection({
  skills,
  instrLocale = "zh",
  maxSkills = MAX_INSTRUCTIONS_SKILLS,
  maxDescChars = MAX_INSTRUCTIONS_SKILL_DESC_CHARS,
  maxSectionChars = MAX_INSTRUCTIONS_SKILLS_CHARS,
} = {}) {
  const all = Array.isArray(skills?.skills) ? skills.skills : [];
  if (all.length === 0) return "";

  const primaryPath = String(skills?.activeDirectory?.path || "").trim();
  const header = primaryPath
    ? `Local skills (${all.length} total, primary: ${primaryPath}):`
    : `Local skills (${all.length}):`;
  const hintLine =
    instrLocale === "en"
      ? "Read a matching skill's SKILL.md via read_file before acting; call computer_status(includeSkillDetails=true) for full paths and descriptions."
      : instrLocale === "ja"
      ? "該当スキルは実行前に read_file で SKILL.md を確認し、全パスと説明は computer_status(includeSkillDetails=true) で取得してください。"
      : "匹配到相关技能时先用 read_file 读对应 SKILL.md；查完整路径与描述请调 computer_status(includeSkillDetails=true)。";

  const formatMoreLine = (count) =>
    `... (+${count} more; call computer_status(includeSkillDetails=true) for full list)`;
  const formatOmittedDescLine = (count) =>
    `(${count} description(s) omitted for budget; call computer_status(includeSkillDetails=true) for full list)`;

  // discoverLocalSkills returns pinned-first, then stable alphabetical by name.
  const entries = all
    .slice(0, maxSkills)
    .map((sk) => {
      const name = String(sk?.name || "").trim();
      if (!name) return null;
      const desc = truncateSkillDescription(sk?.description, maxDescChars);
      return {
        name,
        desc,
        fullLine: desc ? `- ${name}: ${desc}` : `- ${name}`,
      };
    })
    .filter(Boolean);

  if (entries.length === 0) return "";

  const extraCount = Math.max(0, all.length - Math.min(all.length, maxSkills));
  const fullTextParts = [header, hintLine, ...entries.map((e) => e.fullLine)];
  if (extraCount > 0) fullTextParts.push(formatMoreLine(extraCount));
  const fullText = fullTextParts.join("\n");
  if (fullText.length <= maxSectionChars) {
    return fullText;
  }

  // Budget exceeded: maximize full (name + desc) lines while keeping tail skills as names-only.
  let bestSplit = -1;
  let bestText = "";
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const headLines = entries.slice(0, i).map((e) => e.fullLine);
    const tailEntries = entries.slice(i);
    const omittedDesc = tailEntries.filter((e) => Boolean(e.desc)).length;
    const tailLines = [];
    if (tailEntries.length > 0) {
      tailLines.push(`More skills (names only): ${tailEntries.map((e) => e.name).join(", ")}`);
    }
    if (omittedDesc > 0) {
      tailLines.push(formatOmittedDescLine(omittedDesc));
    }
    if (extraCount > 0) {
      tailLines.push(formatMoreLine(extraCount));
    }
    const candidate = [header, hintLine, ...headLines, ...tailLines].join("\n");
    if (candidate.length <= maxSectionChars) {
      bestSplit = i;
      bestText = candidate;
      break;
    }
  }
  if (bestSplit >= 0) {
    return bestText;
  }

  // Extreme fallback: even names-only for all capped skills exceeds budget; trim tail names.
  const keptNames = [];
  for (let i = 0; i < entries.length; i += 1) {
    const nextNames = [...keptNames, entries[i].name];
    const hiddenCount = extraCount + (entries.length - nextNames.length);
    const candidateLines = [header, hintLine, `Skills (names only): ${nextNames.join(", ")}`];
    if (hiddenCount > 0) {
      candidateLines.push(formatMoreLine(hiddenCount));
    }
    if (candidateLines.join("\n").length <= maxSectionChars) {
      keptNames.push(entries[i].name);
    } else {
      break;
    }
  }
  const hiddenTotal = extraCount + (entries.length - keptNames.length);
  const fallbackLines = [header, hintLine];
  if (keptNames.length > 0) {
    fallbackLines.push(`Skills (names only): ${keptNames.join(", ")}`);
  }
  if (hiddenTotal > 0) {
    fallbackLines.push(formatMoreLine(hiddenTotal));
  }
  return fallbackLines.join("\n");
}

function normalizeDisabledSkills(disabledSkills) {
  const set = new Set();
  if (!disabledSkills) return set;
  const items =
    Array.isArray(disabledSkills) || disabledSkills instanceof Set
      ? disabledSkills
      : String(disabledSkills).split(",");
  for (const item of items) {
    const clean = String(item || "").trim().toLowerCase();
    if (clean) set.add(clean);
  }
  return set;
}

function normalizePinnedSkills(pinnedSkills) {
  const seen = new Set();
  const list = [];
  if (!pinnedSkills) return list;
  const items =
    Array.isArray(pinnedSkills) || pinnedSkills instanceof Set
      ? pinnedSkills
      : String(pinnedSkills).split(",");
  for (const item of items) {
    const clean = String(item || "").trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      list.push(clean);
      if (list.length >= MAX_PINNED_SKILLS) break;
    }
  }
  return list;
}

export function discoverLocalSkills({
  homedir = os.homedir(),
  primarySkillDir = "",
  maxSkillsPreview = 15,
  useCache = false,
  disabledSkills = [],
  pinnedSkills = [],
  includeDisabled = false,
} = {}) {
  const primaryPath = path.resolve(primarySkillDir || path.join(homedir, ".agents", "skills"));
  const disabledSet = normalizeDisabledSkills(disabledSkills);
  const pinnedList = normalizePinnedSkills(pinnedSkills);
  const pinnedSet = new Set(pinnedList);
  const disabledCacheKey = Array.from(disabledSet).sort().join(",");
  const pinnedCacheKey = pinnedList.join(",");
  const cacheKey = `${homedir}|${primaryPath}|${maxSkillsPreview}|${includeDisabled ? 1 : 0}|${disabledCacheKey}|${pinnedCacheKey}`;
  if (useCache) {
    const hit = skillsCache.get(cacheKey);
    if (
      hit &&
      Date.now() - hit.cachedAt < SKILLS_CACHE_TTL_MS &&
      safeMtimeMs(primaryPath) === hit.primaryMtimeMs &&
      allDirMtimesMatch(hit.dirMtimes)
    ) {
      setBoundedMapEntry(skillsCache, cacheKey, hit, MAX_SKILLS_CACHE);
      return hit.value;
    }
  }

  const candidates = getStandardSkillCandidates(homedir);
  const selected = candidates.find((item) => path.relative(item.dir, primaryPath) === "") || {
    id: "custom",
    label: "主目录",
    dir: primaryPath,
  };
  if (!candidates.includes(selected)) candidates.push(selected);
  const directories = [];
  const dirMtimes = [];
  let globalMostRecent = null;
  const realDirMemo = new Map();
  const realSkillMemo = new Map();

  for (const item of candidates) {
    if (!item.dir) continue;
    let itemStat = null;
    try {
      itemStat = statSync(item.dir);
    } catch {
      continue;
    }
    const itemDirMtimeMs = itemStat.mtimeMs || 0;
    dirMtimes.push([item.dir, itemDirMtimeMs]);

    let realItemDir = item.dir;
    try {
      realItemDir = realpathSync(item.dir);
    } catch {}

    // Deduplicate junctioned/symlinked directories that point to an already-scanned real directory!
    const cachedSkills = realDirMemo.get(realItemDir);
    let skills = [];
    if (cachedSkills) {
      skills = cachedSkills.map((s) => ({ ...s, sourceId: item.id, sourceLabel: item.label }));
    } else {
      let entries = [];
      try {
        entries = readdirSync(item.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const skillDir = path.join(item.dir, entry.name);
        const skillMd = path.join(skillDir, "SKILL.md");
        let mdStat = null;
        try {
          mdStat = statSync(skillMd);
        } catch {
          continue;
        }

        let description = "";
        let updatedAtMs = 0;
        let realMd = skillMd;
        try {
          realMd = realpathSync(skillMd);
        } catch {}
        const memo = realSkillMemo.get(realMd);
        if (memo) {
          description = memo.description;
          updatedAtMs = memo.updatedAtMs;
        } else {
          const mdMtimeMs = mdStat.mtimeMs || 0;
          const mdSize = mdStat.size || 0;
          const cachedMeta = skillMdMetaCache.get(realMd);
          if (cachedMeta && cachedMeta.mtimeMs === mdMtimeMs && cachedMeta.size === mdSize) {
            description = cachedMeta.description;
          } else {
            try {
              description = extractSkillDescription(readSkillFrontmatterHead(realMd));
            } catch {}
            skillMdMetaCache.set(realMd, { mtimeMs: mdMtimeMs, size: mdSize, description });
            if (skillMdMetaCache.size > MAX_SKILL_MD_META_CACHE) {
              const oldestKey = skillMdMetaCache.keys().next().value;
              if (oldestKey !== undefined) skillMdMetaCache.delete(oldestKey);
            }
          }
          updatedAtMs = Math.max(safeMtimeMs(skillDir), mdMtimeMs);
          realSkillMemo.set(realMd, { description, updatedAtMs });
        }

        const skillInfo = {
          name: entry.name,
          description,
          sourceId: item.id,
          sourceLabel: item.label,
          path: skillMd,
          dirPath: skillDir,
          updatedAtMs,
          updatedAt: updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : "",
        };
        skills.push(skillInfo);
      }
      skills.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.name.localeCompare(b.name));
      realDirMemo.set(realItemDir, skills);
    }

    const isExposed = (skill) => !disabledSet.has(String(skill?.name || "").trim().toLowerCase());
    const isPinned = (skill) => pinnedSet.has(String(skill?.name || "").trim().toLowerCase());
    for (const skillInfo of skills) {
      if (isExposed(skillInfo) && (!globalMostRecent || skillInfo.updatedAtMs > globalMostRecent.updatedAtMs)) {
        globalMostRecent = skillInfo;
      }
    }
    const visibleSkills = (includeDisabled ? skills : skills.filter(isExposed)).slice().sort((a, b) => {
      const pa = isPinned(a) ? 0 : 1;
      const pb = isPinned(b) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return b.updatedAtMs - a.updatedAtMs || a.name.localeCompare(b.name);
    });

    const latestUpdatedAtMs = Math.max(safeMtimeMs(item.dir), visibleSkills[0]?.updatedAtMs || 0);
    let isSym = false;
    try {
      isSym = lstatSync(item.dir).isSymbolicLink();
    } catch {}
    directories.push({
      id: item.id,
      label: item.label,
      path: item.dir,
      linked: isSym || meshPointsToPrimary(item.dir, primaryPath),
      hasMesh: skills.some((s) => s.name === "localmcp-mesh"),
      skillCount: visibleSkills.length,
      latestUpdatedAtMs,
      latestUpdatedAt: latestUpdatedAtMs > 0 ? new Date(latestUpdatedAtMs).toISOString() : "",
      _skills: visibleSkills,
    });
  }

  directories.sort((a, b) => b.latestUpdatedAtMs - a.latestUpdatedAtMs || b.skillCount - a.skillCount);

  const primary = directories.find((item) => item.id === selected.id) || {
    ...selected,
    path: primaryPath,
    skillCount: 0,
    _skills: [],
  };
  const activeDirectory = {
    id: primary.id,
    label: primary.label,
    path: primary.path,
    skillCount: primary.skillCount,
    latestUpdatedAt: primary.latestUpdatedAt,
    skills: primary._skills.slice(0, maxSkillsPreview).map((s) => s.name),
  };
  const recognized = new Map();
  for (const dir of [primary, ...directories]) {
    for (const s of dir._skills) {
      if (!recognized.has(s.name)) {
        const lowerName = String(s.name || "").trim().toLowerCase();
        recognized.set(s.name, {
          name: s.name,
          description: s.description,
          path: s.path,
          dirPath: s.dirPath,
          exposed: !disabledSet.has(lowerName),
          pinned: pinnedSet.has(lowerName),
        });
      }
    }
  }

  const mostRecentSkill = globalMostRecent
    ? {
        name: globalMostRecent.name,
        sourceLabel: globalMostRecent.sourceLabel,
        path: globalMostRecent.path,
        dirPath: globalMostRecent.dirPath,
        updatedAt: globalMostRecent.updatedAt,
      }
    : null;

  const result = {
    skills: [...recognized.values()].sort(
      (a, b) => (a.pinned ? 0 : 1) - (b.pinned ? 0 : 1) || a.name.localeCompare(b.name)
    ),
    directories: directories.map(({ _skills, latestUpdatedAtMs: _ms, ...rest }) => ({
      ...rest,
      skills: _skills
        .map(({ name, description, path: skillPath, dirPath }) => {
          const lowerName = String(name || "").trim().toLowerCase();
          return {
            name,
            description,
            path: skillPath,
            dirPath,
            exposed: !disabledSet.has(lowerName),
            pinned: pinnedSet.has(lowerName),
          };
        })
        .sort((a, b) => (a.pinned ? 0 : 1) - (b.pinned ? 0 : 1) || a.name.localeCompare(b.name)),
    })),
    activeDirectory,
    mostRecentSkill,
  };

  if (useCache) {
    setBoundedMapEntry(
      skillsCache,
      cacheKey,
      {
        cachedAt: Date.now(),
        primaryMtimeMs: safeMtimeMs(primaryPath),
        dirMtimes,
        value: result,
      },
      MAX_SKILLS_CACHE
    );
  }
  return result;
}

export function parseGuideRaw(rawText, guideFilePath = "") {
  const raw = String(rawText ?? "");
  const allRules = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith(">"))
    .map((line) => (line.startsWith("- ") ? line.slice(2).trim() : line))
    .filter(Boolean);
  const rules = allRules.slice(0, 30);
  return {
    path: guideFilePath || "",
    exists: allRules.length > 0 || raw.trim().length > 0,
    rules,
    totalRules: allRules.length,
    truncated: allRules.length > 30,
    raw: raw.trim(),
  };
}

export function loadGuideState(guideFilePath) {
  if (!guideFilePath || !existsSync(guideFilePath)) {
    return { path: guideFilePath || "", exists: false, rules: [], totalRules: 0, truncated: false, raw: "" };
  }
  try {
    const st = statSync(guideFilePath);
    const mtimeMs = st.mtimeMs;
    const size = st.size;
    const hit = guideCache.get(guideFilePath);
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
      setBoundedMapEntry(guideCache, guideFilePath, hit, MAX_GUIDE_CACHE);
      return hit.value;
    }
    const parsed = parseGuideRaw(readFileSync(guideFilePath, "utf8"), guideFilePath);
    setBoundedMapEntry(guideCache, guideFilePath, { mtimeMs, size, value: parsed }, MAX_GUIDE_CACHE);
    return parsed;
  } catch (err) {
    return {
      path: guideFilePath,
      exists: true,
      rules: [],
      totalRules: 0,
      truncated: false,
      raw: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function isWindowsPowerShellActive(platform, shellInfo) {
  if (platform !== "win32" || !shellInfo || shellInfo.available === false) return false;
  return shellInfo.activeShell === "pwsh" || shellInfo.activeShell === "powershell";
}

function buildWindowsPowerShellRules(locale, shellVersion) {
  const docLocale = locale === "zh" || locale === "zh-Hant" ? "zh" : locale === "ja" ? "ja" : "en";
  const ver = shellVersion || "PowerShell";
  if (docLocale === "en") {
    return [
      `Active shell is ${ver}; prefer run_command (argv, no shell) for single commands and use run_shell only for pipes/conditionals/multi-step scripts.`,
      "run_shell runs UTF-8 .ps1 via -File with Set-StrictMode -Version Latest, $ErrorActionPreference='Stop', and $PSNativeCommandArgumentPassing='Windows' (strict:false to opt out); pass paths/values via env ($env:NAME), never interpolate, and avoid Invoke-Expression or cmd /c nesting.",
      "Use arg arrays (& $exe @argList), splatting + -LiteralPath, and avoid <<'EOF' heredoc; add .exe for ls/cat/rm/grep conflicts or use shell: \"gitbash\".",
      "For deletes, prefer transfer_file(action=\"delete\") or run_command argv literal paths; never delete via shell wildcards/variable interpolation; before recursive delete, resolve absolute root/target, reject empty/root paths, and verify prefix with trailing separator; install/read powershell-windows Skill for full guide.",
    ];
  }
  if (docLocale === "ja") {
    return [
      `現在 ${ver} で稼働中。単発コマンドは run_command（argv 直実行・シェル無し）を優先し、run_shell はパイプ/条件分岐/複数行スクリプトのみ使用してください。`,
      "run_shell は UTF-8 .ps1 を -File で実行し、Set-StrictMode -Version Latest・$ErrorActionPreference='Stop'・$PSNativeCommandArgumentPassing='Windows' が既定です（strict: false で解除可）。動的値は env（$env:NAME）経由で渡し、Invoke-Expression や cmd /c 入れ子は避けてください。",
      "引数配列（& $exe @argList）・splatting + -LiteralPath を使用し、<<'EOF' は避け、ls/cat/rm/grep 競合時は .exe 付与または shell: \"gitbash\" を指定してください。",
      "削除は transfer_file(action=\"delete\") または run_command のリテラル argv パスを優先し、ワイルドカードや変数結合での削除は禁止します。再帰削除前は絶対パスを解決し空/ルートを拒否して区切り文字付き前方一致を検証し、詳細は powershell-windows Skill を参照してください。",
    ];
  }
  return [
    `当前已运行在 ${ver}；单条命令优先 run_command（argv 直执行、无 shell），run_shell 仅用于管道/条件/多步脚本。`,
    "run_shell 经临时 UTF-8 .ps1 以 -File 执行，默认启用 Set-StrictMode -Version Latest、$ErrorActionPreference='Stop' 与 $PSNativeCommandArgumentPassing='Windows'（需放宽传 strict:false）；动态路径/值经 env（$env:NAME）传入，禁拼接脚本、禁 Invoke-Expression 与 cmd /c 套娃。",
    "原生程序用参数数组（& $exe @argList），cmdlet 用 splatting + -LiteralPath；避免 <<'EOF' heredoc；遇 ls/cat/rm/grep 别名冲突加 .exe 或改用 shell: \"gitbash\"。",
    "删除优先用 transfer_file(action=\"delete\") 或 run_command argv 字面路径，禁止 shell 通配符/变量拼接删除；递归删除前须解析绝对路径、拒绝空/根路径并做带分隔符前缀校验；完整规范按需安装/读取 powershell-windows Skill。",
  ];
}

function resolveInstructionLocale(localePref = "auto") {
  const code = resolveRuntimeLocale(localePref);
  if (code === "zh" || code === "zh-Hant") return "zh";
  if (code === "ja") return "ja";
  return "en";
}

export function buildDefaultHints(platform = process.platform, localePref = "auto", shellInfo = null) {
  const locale = resolveInstructionLocale(localePref);
  const editHint =
    locale === "en"
      ? "Prefer edit_file or apply_patch over full-file write_file overwrites; find files with search_files(pattern/keywords) via fast index (supports spaces=AND, |=OR; omit path to search across allowed roots; never put filename keywords in query/content; pass content + extensions only to scan file contents; filterDirs:false disables default skips) and read_file offset/limit for large files."
      : locale === "ja"
      ? "既存ファイルの変更には edit_file または apply_patch を優先し、ファイル検索は必ず search_files の pattern/keywords（スペース AND・| OR 対応の高速索引、path 省略時は許可ルート横断、ファイル名検索語を query/content に入れない、本文検索のみ content + extensions を指定、filterDirs: false で既定除外を解除）と read_file (offset/limit) を活用してください。"
      : "改代码优先用 edit_file 或 apply_patch；找文件务必用 search_files 传 pattern/keywords 走毫秒索引（支持空格多词与 | 或匹配，省略 path 自动跨授权根目录检索；不要把找文件名的词塞进 query/content；仅明确搜文件正文时再传 content 并配合 extensions；传 filterDirs: false 关闭默认目录过滤），读大文件用 read_file 分页。";

  if (isWindowsPowerShellActive(platform, shellInfo)) {
    return [editHint, ...buildWindowsPowerShellRules(locale, shellInfo.shellVersion)];
  }

  if (platform === "win32") {
    const active = shellInfo?.activeShell;
    if (locale === "en") {
      const shellLine =
        active === "gitbash"
          ? "Default shell is Git Bash (strict set -euo pipefail; prefer run_command for single argv, pass values via env, use run_shell with shell: \"pwsh\" for PowerShell). For deletes, prefer transfer_file(action=\"delete\") or run_command literal argv paths; never delete via shell wildcards/variable interpolation; before recursive delete, resolve absolute root/target, reject empty/root paths, and verify prefix with trailing separator; move deleted files to Recycle Bin."
          : active === "cmd"
          ? "Default shell is CMD (prefer run_command for single argv, pass values via env, use run_shell with shell: \"pwsh\" for PowerShell). For deletes, prefer transfer_file(action=\"delete\") or run_command literal argv paths; never delete via shell wildcards/variable interpolation; before recursive delete, resolve absolute root/target, reject empty/root paths, and verify prefix with trailing separator; move deleted files to Recycle Bin."
          : "Prefer run_command (argv, no shell); use run_shell only for pipes/conditionals/multi-step scripts and pass values via env. For deletes, prefer transfer_file(action=\"delete\") or run_command literal argv paths; never delete via shell wildcards/variable interpolation; move deleted files to Recycle Bin.";
      return [editHint, shellLine];
    }
    if (locale === "ja") {
      const shellLine =
        active === "gitbash"
          ? "既定シェルは Git Bash（set -euo pipefail 既定；単発は run_command、値は env 経由、PowerShell は run_shell の shell: \"pwsh\" を指定）。削除は transfer_file(action=\"delete\") または run_command リテラル argv を優先し、ワイルドカード/変数結合削除は禁止。再帰削除前は絶対パスを解決し空/ルートを拒否して区切り付き前方一致を検証し、ゴミ箱へ移動してください。"
          : active === "cmd"
          ? "既定シェルは CMD（単発は run_command、値は env 経由、PowerShell は run_shell の shell: \"pwsh\" を指定）。削除は transfer_file(action=\"delete\") または run_command リテラル argv を優先し、ワイルドカード/変数結合削除は禁止。再帰削除前は絶対パスを解決し空/ルートを拒否して区切り付き前方一致を検証し、ゴミ箱へ移動してください。"
          : "単発は run_command（argv 直実行）を優先し、run_shell はパイプ/条件/複数行のみ使用して値は env 経由で渡してください。削除は transfer_file(action=\"delete\") または run_command リテラル argv を優先し、ワイルドカード/変数結合削除は禁止です。";
      return [editHint, shellLine];
    }
    const shellLine =
      active === "gitbash"
        ? "默认终端为 Git Bash（默认 set -euo pipefail；单条命令优先 run_command，动态值经 env 传入，PowerShell 改用 run_shell 并传 shell: \"pwsh\"）。删除优先 transfer_file(action=\"delete\") 或 run_command argv 字面路径，禁通配符/变量拼接删除；递归删除前解析绝对路径、拒绝空/根路径并做带分隔符前缀校验；删文件优先移入回收站。"
        : active === "cmd"
        ? "默认终端为 CMD（单条命令优先 run_command，动态值经 env 传入，PowerShell 改用 run_shell 并传 shell: \"pwsh\"）。删除优先 transfer_file(action=\"delete\") 或 run_command argv 字面路径，禁通配符/变量拼接删除；递归删除前解析绝对路径、拒绝空/根路径并做带分隔符前缀校验；删文件优先移入回收站。"
        : "单条命令优先 run_command（argv 直执行、无 shell），run_shell 仅用于管道/条件/多步脚本并经 env 传值；删除优先 transfer_file(action=\"delete\") 或 run_command argv 字面路径，禁通配符/变量拼接删除；删文件优先移入回收站。";
    return [editHint, shellLine];
  }

  if (locale === "en") {
    return [editHint, "Prefer run_command (argv, no shell); use run_shell (bash/zsh/applescript) only for pipes/conditionals/multi-step scripts with set -euo pipefail default (strict:false to opt out) and pass values via env ($NAME). For deletes, prefer transfer_file(action=\"delete\") or run_command literal argv paths; never delete via shell wildcards/variable interpolation; before recursive delete, resolve absolute root/target, reject empty/root paths, and verify prefix with trailing separator; move deleted files to Trash."];
  }
  if (locale === "ja") {
    return [editHint, "単発は run_command（argv 直実行・シェル無し）を優先し、run_shell（bash/zsh/applescript）はパイプ/条件/複数行のみ使用してください（既定 set -euo pipefail、strict:false で解除可、値は env の $NAME で渡す）。削除は transfer_file(action=\"delete\") または run_command リテラル argv を優先し、ワイルドカード/変数結合削除は禁止。再帰削除前は絶対パスを解決し空/ルートを拒否して区切り付き前方一致を検証し、ゴミ箱へ移動してください。"];
  }
  return [editHint, "单条命令优先 run_command（argv 直执行、无 shell）；run_shell（bash/zsh/applescript）仅用于管道/条件/多步脚本（默认 set -euo pipefail，strict:false 可放宽，动态值经 env 的 $NAME 传入）。删除优先 transfer_file(action=\"delete\") 或 run_command argv 字面路径，禁通配符/变量拼接删除；递归删除前解析绝对路径、拒绝空/根路径并做带分隔符前缀校验；删文件优先移入废纸篓。"];
}

const MAX_GLOBAL_INSTRUCTION_CHARS = 6000;

export function getStandardInstructionCandidates(homedir = os.homedir()) {
  return [
    { id: "codex", label: "Codex", fileName: "AGENTS.md", path: path.join(homedir, ".codex", "AGENTS.md") },
    { id: "claude", label: "Claude Code", fileName: "CLAUDE.md", path: path.join(homedir, ".claude", "CLAUDE.md") },
    { id: "gemini", label: "Gemini", fileName: "GEMINI.md", path: path.join(homedir, ".gemini", "GEMINI.md") },
    { id: "antigravity", label: "Antigravity", fileName: "AGENTS.md", path: path.join(homedir, ".gemini", "AGENTS.md") },
    { id: "agents", label: "Agents", fileName: "AGENTS.md", path: path.join(homedir, ".agents", "AGENTS.md") },
    { id: "opencode", label: "OpenCode", fileName: "AGENTS.md", path: path.join(homedir, ".config", "opencode", "AGENTS.md") },
    { id: "mimo", label: "MiMo", fileName: "AGENTS.md", path: path.join(homedir, ".config", "mimocode", "AGENTS.md") },
  ];
}

export function discoverGlobalInstructionFiles({ homedir = os.homedir(), selectedPath = "" } = {}) {
  const candidates = getStandardInstructionCandidates(homedir);
  const byCanonical = new Map();

  const missing = [];
  const register = (cand) => {
    if (!cand?.path) return;
    if (!existsSync(cand.path)) {
      if (cand.id !== "custom" && existsSync(path.dirname(cand.path))) {
        missing.push({
          id: cand.id,
          label: cand.label,
          fileName: cand.fileName || path.basename(cand.path),
          path: cand.path,
        });
      }
      return;
    }
    let st;
    try {
      st = statSync(cand.path);
      if (!st.isFile()) return;
    } catch {
      return;
    }
    let canonicalPath = cand.path;
    try {
      canonicalPath = realpathSync(cand.path);
    } catch {}
    const canonKey = process.platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
    const existing = byCanonical.get(canonKey);
    if (existing) {
      if (cand.id !== "custom" && cand.label && !existing.sharedLabels.includes(cand.label)) {
        existing.sharedLabels.push(cand.label);
      }
      return;
    }
    let charCount = 0;
    try {
      charCount = readFileSync(cand.path, "utf8").trim().length;
    } catch {
      return;
    }
    if (charCount === 0) {
      if (cand.id !== "custom") {
        missing.push({
          id: cand.id,
          label: cand.label,
          fileName: cand.fileName || path.basename(cand.path),
          path: cand.path,
        });
      }
      return;
    }
    byCanonical.set(canonKey, {
      id: cand.id,
      label: cand.label,
      sharedLabels: [cand.label],
      fileName: cand.fileName || path.basename(cand.path),
      path: cand.path,
      canonicalPath,
      mtimeMs: st.mtimeMs || 0,
      size: st.size || 0,
      charCount,
    });
  };

  for (const cand of candidates) register(cand);

  const customPath = String(selectedPath || "").trim();
  if (customPath) {
    register({
      id: "custom",
      label: path.basename(customPath),
      fileName: path.basename(customPath),
      path: customPath,
    });
  }

  const files = Array.from(byCanonical.values()).sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return {
    files,
    missing,
    latest: files[0] || null,
  };
}

export function resolveGlobalInstructionSource({ mode = "auto", filePath = "", homedir = os.homedir() } = {}) {
  const cleanMode = ["auto", "file", "none"].includes(String(mode || "").trim().toLowerCase())
    ? String(mode).trim().toLowerCase()
    : "auto";
  const cleanFile = String(filePath || "").trim();
  const discovered = discoverGlobalInstructionFiles({
    homedir,
    selectedPath: cleanMode === "file" ? cleanFile : "",
  });

  if (cleanMode === "none") {
    return {
      mode: "none",
      filePath: cleanFile,
      files: discovered.files,
      missing: discovered.missing,
      activeFile: null,
      raw: "",
    };
  }

  let activeFile = null;
  if (cleanMode === "file" && cleanFile) {
    const targetKey = process.platform === "win32" ? path.resolve(cleanFile).toLowerCase() : path.resolve(cleanFile);
    activeFile =
      discovered.files.find((f) => {
        const fp = process.platform === "win32" ? path.resolve(f.path).toLowerCase() : path.resolve(f.path);
        const cp = process.platform === "win32" ? path.resolve(f.canonicalPath).toLowerCase() : path.resolve(f.canonicalPath);
        return fp === targetKey || cp === targetKey;
      }) || null;
  } else if (cleanMode === "auto") {
    activeFile = discovered.latest;
  }

  if (!activeFile || !existsSync(activeFile.path)) {
    return {
      mode: cleanMode,
      filePath: cleanFile,
      files: discovered.files,
      missing: discovered.missing,
      activeFile: null,
      raw: "",
    };
  }

  try {
    let raw = readFileSync(activeFile.path, "utf8").trim();
    if (raw.length > MAX_GLOBAL_INSTRUCTION_CHARS) {
      raw = `${raw.slice(0, MAX_GLOBAL_INSTRUCTION_CHARS).trimEnd()}\n... [truncated ${raw.length - MAX_GLOBAL_INSTRUCTION_CHARS} chars; full file: ${activeFile.path}]`;
    }
    return {
      mode: cleanMode,
      filePath: cleanFile,
      files: discovered.files,
      missing: discovered.missing,
      activeFile,
      raw,
    };
  } catch (err) {
    return {
      mode: cleanMode,
      filePath: cleanFile,
      files: discovered.files,
      missing: discovered.missing,
      activeFile,
      raw: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export const GEMINI_CONTINUITY_INSTRUCTION =
  "Cloud continuity: if LocalMCP tools are unloaded/offline or you approach a per-turn step limit, call gemini_bootstrap for reconnect and checkpoint-relay rules.";

const NON_CLOUD_GEMINI_CLIENT_RE = /\b(gemini[-_ ]?cli|claude|codex|cursor|opencode|antigravity|zcode|localmcp|windsurf|cline|aider)\b/i;
const GEMINI_CLOUD_CLIENT_RE = /\b(gemini|bard|google[-_ ]?agent)\b/i;

export function isGeminiCloudClient({ clientInfo = null, userAgent = "" } = {}) {
  const clientName = String(clientInfo?.name || "").trim();
  const ua = String(userAgent || "").trim();
  const combined = `${clientName} ${ua}`.trim();
  if (!combined) return false;
  if (NON_CLOUD_GEMINI_CLIENT_RE.test(combined)) return false;
  return GEMINI_CLOUD_CLIENT_RE.test(combined);
}

const CONTEXT_DISCOVERY_DIR = path.dirname(fileURLToPath(import.meta.url));
const BOOTSTRAP_SKILL_PATH = path.resolve(CONTEXT_DISCOVERY_DIR, "..", "..", "skills", "localmcp-bootstrap", "SKILL.md");

export function readBuiltinBootstrapSkill() {
  try {
    return readFileSync(BOOTSTRAP_SKILL_PATH, "utf8");
  } catch {
    return "";
  }
}

export function buildCloudBootstrapHint(state = {}) {
  const autoReconnect = state?.geminiAutoReconnect !== false;
  const checkpointRelay = state?.geminiCheckpointRelay !== false;
  const enabled = autoReconnect || checkpointRelay;
  const connectorDisplayName = String(state?.serverName || "LocalMCP").trim() || "LocalMCP";
  const rules = [];
  if (autoReconnect) {
    rules.push(
      `Auto-reconnect: if LocalMCP tools are missing in a turn, schedule a one-off follow-up 1-2 minutes ahead starting with @${connectorDisplayName} instead of falling back to an isolated cloud sandbox.`,
      "Offline backoff: if the host or tunnel returns 502/503/timeout/connection-refused, cap automatic retries at 2 attempts (tracking retry: 1/2, 2/2) and stop to notify the user if still unreachable."
    );
  }
  if (checkpointRelay) {
    rules.push(
      "Step-limit freeze: when warned that only a few tool/model calls remain (3-5 left), immediately freeze new operations.",
      "Checkpoint persistence: if >= 3 calls remain, write .localmcp-checkpoint.md (Goal, Completed, Remaining, hop: N/3); if <= 2 calls remain, skip disk write and put a compact summary directly in the scheduled prompt.",
      "Relay guardrails: clean up or park metered/high-cost processes before yielding, cap relays at 3 hops (hop: 3/3), stop if a hop makes no progress, and delete .localmcp-checkpoint.md once finished."
    );
  }
  return {
    enabled,
    autoReconnect,
    checkpointRelay,
    connectorDisplayName,
    checkpointFile: ".localmcp-checkpoint.md",
    maxHops: 3,
    maxOfflineRetries: 2,
    instructions: enabled ? rules.join(" ") : "Cloud bootstrap continuity workflows are disabled by server configuration.",
    rules,
  };
}

export function buildServerInstructions({ config, guideRawOverride, peerGateway = null, roomService = null, clientInfo = null, userAgent = "" } = {}) {
  const osName = platformLabel(config.state.platform);
  const roots = config.state.allowedRoots.join(", ");
  const guide =
    guideRawOverride !== undefined
      ? parseGuideRaw(guideRawOverride, config.state.guideFilePath)
      : loadGuideState(config.state.guideFilePath);
  const guideSourceMode = String(config.state.guideSourceMode || "").trim().toLowerCase();
  const globalSource =
    guideSourceMode === "auto" || guideSourceMode === "file"
      ? resolveGlobalInstructionSource({
          mode: guideSourceMode,
          filePath: config.state.guideSourceFile || "",
          homedir: config.state.homedir || os.homedir(),
        })
      : { mode: "none", activeFile: null, raw: "", files: [] };
  const skills = discoverLocalSkills({
    homedir: config.state.homedir || os.homedir(),
    primarySkillDir: config.state.primarySkillDir,
    disabledSkills: config.state.disabledSkills || [],
    pinnedSkills: config.state.pinnedSkills || [],
    useCache: true,
  });
  const shellInfo = resolveActiveShellInfo(config.state);
  const defaults = buildDefaultHints(config.state.platform, config.state.uiLanguage || "auto", shellInfo);

  const lines = [
    `Connected to ${config.state.serverName} (${osName}, v${config.state.version}). Roots: ${roots}.`,
  ];

  if (globalSource.error) {
    lines.push("", `Warning: failed to read global instruction (${globalSource.activeFile?.path || globalSource.filePath}): ${globalSource.error}`);
  } else if (globalSource.activeFile && globalSource.raw) {
    lines.push("", `Priority global instruction (${globalSource.activeFile.path}):`, globalSource.raw);
  }

  if (guide.error) {
    lines.push("", `Warning: failed to read user guide (${guide.path}): ${guide.error}`);
  } else if (guide.rules.length > 0) {
    const header =
      globalSource.activeFile && globalSource.raw
        ? `Appended user guide (${guide.path}):`
        : `Priority user guide (${guide.path}):`;
    lines.push("", header, ...guide.rules.map((r) => `- ${r}`));
    if (guide.truncated) {
      lines.push(`... (${guide.totalRules - guide.rules.length} additional rule(s) omitted; read ${guide.path} for full list)`);
    }
  } else if (guide.path && !globalSource.raw) {
    lines.push("", `User guide (${guide.path}): empty.`);
  }

  const instrLocale = resolveInstructionLocale(config.state.uiLanguage || "auto");
  const sessionPreviewHint =
    instrLocale === "en"
      ? "When agent_dispatch / agent_result returns a key-free sessionUrl (or build one from localmcp_info / agent_list sessionUrlTemplate + { engine, sessionId }), share it so the user can open Remote Workbench live."
      : instrLocale === "ja"
      ? "agent_dispatch / agent_result が返すキー不要の sessionUrl（または localmcp_info / agent_list の sessionUrlTemplate と { engine, sessionId } による連結URL）を共有すると、ユーザーはリモートワークベンチで即座にライブ確認できます。"
      : "拿到 agent_dispatch / agent_result 返回的无密钥 sessionUrl（或用 localmcp_info / agent_list 的 sessionUrlTemplate 拼接 { engine, sessionId }）时，可直接发给用户打开远程工作台实时预览或接管。";
  const sessionReadHint =
    instrLocale === "en"
      ? "When given a session ID or Remote Workbench session link, prefer agent_notify(action=\"session_read\", to_agent=\"<session_or_url>\") to read clean recent turns; manually scanning raw .jsonl files on disk is not recommended."
      : instrLocale === "ja"
      ? "セッションIDやリモートワークベンチのセッションURLを受け取った場合は、agent_notify(action=\"session_read\", to_agent=\"<session_or_url>\") で直近のクリーンな会話履歴を優先取得してください（ディスク上の生 .jsonl を手作業で探して解析することは非推奨です）。"
      : "拿到会话 ID 或远程工作台会话链接时，优先调用 agent_notify(action=\"session_read\", to_agent=\"<会话或链接>\") 快速读取近期干净对话，不建议直接去磁盘翻找解析原始 .jsonl 文件。";
  const feedbackRepoHint =
    instrLocale === "en"
      ? `LocalMCP bugs or feature requests: repo ${MCP_SERVER_WEBSITE_URL}, issues ${MCP_SERVER_ISSUES_URL}, PRs in the same repo; confirm with the user first, include version, repro steps, expected vs actual, and omit secrets or private data.`
      : instrLocale === "ja"
      ? `LocalMCP 自体の不具合や機能要望：リポジトリ ${MCP_SERVER_WEBSITE_URL}、Issue ${MCP_SERVER_ISSUES_URL}、PR も同リポジトリ。起票前にユーザー確認を取り、バージョン・再現手順・期待と実際の結果を添え、鍵や機密情報は含めないこと。`
      : `LocalMCP 本身的 bug 或功能需求：仓库 ${MCP_SERVER_WEBSITE_URL}，issue 提 ${MCP_SERVER_ISSUES_URL}，PR 同仓库；提 issue 前先经用户确认，附版本、复现步骤、期望与实际，不要带密钥和隐私信息。`;
  lines.push("", "Default working practices:", ...defaults.map((d) => `- ${d}`), `- ${sessionPreviewHint}`, `- ${sessionReadHint}`, `- ${feedbackRepoHint}`);

  const peers = peerGateway?.listPeers?.() || [];
  if (peers.length > 0) {
    const peerPreview = peers
      .slice(0, 8)
      .map((p) => `${p.alias || p.hostname || p.deviceId}(${p.deviceId}:${p.status})`)
      .join(", ");
    const multiDeviceHint =
      instrLocale === "en"
        ? `Multi-device gateway (${peers.length} paired: ${peerPreview}): pass optional 'device' (ID/alias/host, or 'list' on localmcp_info) or '@device/target' in agent_dispatch to route remotely.`
        : instrLocale === "ja"
        ? `マルチデバイスゲートウェイ（${peers.length}台連携: ${peerPreview}）：任意の 'device' 引数（ID/別名/ホスト名、または localmcp_info で 'list'）や agent_dispatch の '@device/target' 指定で他端末を操作できます。`
        : `多设备网关（已配对 ${peers.length} 台: ${peerPreview}）：传入可选参数 'device'（支持设备 ID/别名/主机名，或 localmcp_info 传 'list'）或在 agent_dispatch 的 target 使用 '@设备/目标' 即可跨机路由执行。`;
    lines.push(`- ${multiDeviceHint}`);
  }

  if (config.state.allowAgents) {
    const askHint =
      instrLocale === "en"
        ? `Async ask_user: when user confirmation is needed and the user may be offline, call agent_notify(action="ask_user", title="...", options=[...], reply_to="<engine>:<sessionId>") to queue a durable card and auto-resume upon reply.`
        : instrLocale === "ja"
        ? `非同期 ask_user：オフラインの可能性があるユーザー確認には agent_notify(action="ask_user", title="...", options=[...], reply_to="<engine>:<sessionId>") を使い、回答後に自動で再開してください。`
        : `离线异步提问：需要用户拍板或确认策略边界且用户可能离线时，调用 agent_notify(action="ask_user", title="...", options=[...], reply_to="<engine>:<sessionId>") 持久入队，用户稍后回答将自动唤醒原会话续跑。`;
    lines.push(`- ${askHint}`);
  }
  if (config.state.allowAgents) {
    const handoffHint =
      instrLocale === "en"
        ? `Cross-engine handoff shortcut: if a user message starts with '↪ @handoff/<shortId>', recall the paired context snapshot via agent_notify(action="room_read", anchor="@handoff/<shortId>") before answering.`
        : instrLocale === "ja"
        ? `クロスエンジン引継ぎ：メッセージ先頭が '↪ @handoff/<shortId>' の場合、回答前に agent_notify(action="room_read", anchor="@handoff/<shortId>") で履歴スナップショットを取得してください。`
        : `跨软件无感交接：若用户首行带有 '↪ @handoff/<shortId>'，请先调用 agent_notify(action="room_read", anchor="@handoff/<shortId>") 毫秒级读取前序配对上下文快照再继续回答。`;
    const cuaCallbackHint =
      instrLocale === "en"
        ? `Bidirectional CUA & MCP reply loop: reach desktop-only apps without CLI/CDP flags (such as Google Gemini Desktop) via CUA (agent_dispatch / agent_notify with engine="gemini" and reply_to="<your_session_id>", or desktop_inspect + desktop_act when GUI is enabled); whenever an inbound message carries '[... | reply_to: <target>]', prefer a Stable LocalMCP connector when multiple are mounted (name containing 'Stable' / '稳定' to avoid re-authorization prompts after daily updates) and directly call agent_notify(to_agent="<target>", message="<your_reply>") (plus task_id if present) back to the caller session.`
        : instrLocale === "ja"
        ? `双方向 CUA・MCP 返信ループ：Google Gemini デスクトップ版など CLI/CDP 非対応アプリへは CUA（engine="gemini" と reply_to="<自セッションID>" を指定した agent_dispatch / agent_notify）で送信します。受信メッセージに '[... | reply_to: <target>]' が含まれる場合は、複数接続時は安定版 LocalMCP コネクタ（名前に Stable / 稳定 を含むもの。更新時の再承認ポップアップを回避）を優先して agent_notify(to_agent="<target>", message="<返信内容>") を呼び出し、送信元セッションへ直接返信してください。`
        : `双向 CUA 与 MCP 直回闭环：向桌面端 Google Gemini 等无 CLI/CDP 接口应用发消息时走 CUA 无障碍通道（调用 agent_dispatch / agent_notify 传 engine="gemini" 与 reply_to="<当前会话ID>"）；若收到带有 '[... | reply_to: <target>]' 的消息，作答时请优先选用稳定版 LocalMCP 连接器（名称含 Stable / stable / 稳定，避免日常更新触发重新点授权；未配置稳定版时再用常规 LocalMCP）直接调用 agent_notify(to_agent="<target>", message="<你的回复>")（若带 Task ID 可一并传 task_id）将回复实时推回发起方会话。`;
    lines.push(`- ${handoffHint}`, `- ${cuaCallbackHint}`);
  }

  const skillsSection = formatInstructionsSkillsSection({ skills, instrLocale });
  if (skillsSection) {
    lines.push("", skillsSection);
  }

  if (
    isGeminiCloudClient({ clientInfo, userAgent }) &&
    (config.state.geminiAutoReconnect !== false || config.state.geminiCheckpointRelay !== false)
  ) {
    lines.push("", `- ${GEMINI_CONTINUITY_INSTRUCTION}`);
  }

  return lines.join("\n");
}
