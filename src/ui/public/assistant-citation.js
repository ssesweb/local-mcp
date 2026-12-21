const OPEN = "<oai-mem-citation>";
const CLOSE = "</oai-mem-citation>";
const FOOTER_RE = /^<oai-mem-citation>\s*<citation_entries>\s*([\s\S]*?)\s*<\/citation_entries>\s*<rollout_ids>\s*([\s\S]*?)\s*<\/rollout_ids>\s*<\/oai-mem-citation>\s*$/;
const ENTRY_RE = /^[^\r\n<>]+:\d+(?:-\d+)?\|note=\[[^\r\n<>]*\]$/;
const ROLLOUT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isInsideFence(text, index) {
  let fenceChar = "";
  let fenceLength = 0;
  for (const line of text.slice(0, index).split(/\r?\n/)) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (!match) continue;
    const run = match[1];
    if (!fenceChar) {
      fenceChar = run[0];
      fenceLength = run.length;
    } else if (run[0] === fenceChar && run.length >= fenceLength && /^\s*$/.test(line.slice(match[0].length))) {
      fenceChar = "";
      fenceLength = 0;
    }
  }
  return Boolean(fenceChar);
}

function isBlockStart(text, index) {
  return (index === 0 || text[index - 1] === "\n") && !isInsideFence(text, index);
}

/** Separate only a complete, valid terminal Codex memory citation from assistant prose. */
export function splitAssistantMemoryCitation(raw, { isStreaming = false } = {}) {
  const text = String(raw || "");
  const open = text.lastIndexOf(OPEN);
  if (open >= 0 && isBlockStart(text, open)) {
    const suffix = text.slice(open);
    const match = suffix.match(FOOTER_RE);
    if (match) {
      const entries = match[1].split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const rolloutIds = match[2].split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (entries.length > 0 && entries.every((entry) => ENTRY_RE.test(entry)) && rolloutIds.every((id) => ROLLOUT_RE.test(id))) {
        return { text: text.slice(0, open).trimEnd(), citation: { entries, rolloutIds }, pending: false };
      }
    }
    // A valid opening line can arrive before its closing block in a live stream.
    // On completion malformed or ordinary text is rendered unchanged.
    if (isStreaming && !suffix.includes(CLOSE)) {
      return { text: text.slice(0, open).trimEnd(), citation: null, pending: true };
    }
  }
  if (isStreaming) {
    const lineStart = text.lastIndexOf("\n") + 1;
    const partial = text.slice(lineStart);
    if (partial && OPEN.startsWith(partial) && isBlockStart(text, lineStart)) {
      return { text: text.slice(0, lineStart).trimEnd(), citation: null, pending: true };
    }
  }
  return { text, citation: null, pending: false };
}
