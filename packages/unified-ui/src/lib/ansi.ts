export interface AnsiSegment {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

const ANSI_16: Record<number, string> = {
  30: "#1f2328",
  31: "#f85149",
  32: "#3fb950",
  33: "#d29922",
  34: "#58a6ff",
  35: "#bc8cff",
  36: "#39c5cf",
  37: "#d0d7de",
  90: "#6e7681",
  91: "#ff7b72",
  92: "#7ee787",
  93: "#e3b341",
  94: "#79c0ff",
  95: "#d2a8ff",
  96: "#56d4dd",
  97: "#ffffff",
};

const ANSI_BG_16: Record<number, string> = {
  40: "#1f2328",
  41: "#8e1519",
  42: "#196c2e",
  43: "#6e4c0b",
  44: "#0a3069",
  45: "#4c2889",
  46: "#0f4d57",
  47: "#c9d1d9",
  100: "#484f58",
  101: "#da3633",
  102: "#2ea043",
  103: "#9e6a03",
  104: "#1f6feb",
  105: "#8957e5",
  106: "#1b7c83",
  107: "#f0f6fc",
};

function xterm256ToHex(n: number): string {
  const idx = Math.max(0, Math.min(255, Math.floor(n)));
  if (idx < 16) {
    const base = [
      "#1f2328", "#cd3131", "#0dbc79", "#e5e510",
      "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
      "#666666", "#f14c4c", "#23d18b", "#f5f543",
      "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
    ];
    return base[idx] || "#e5e5e5";
  }
  if (idx >= 232) {
    const v = 8 + (idx - 232) * 10;
    const h = v.toString(16).padStart(2, "0");
    return `#${h}${h}${h}`;
  }
  const c = idx - 16;
  const r = Math.floor(c / 36);
  const g = Math.floor((c % 36) / 6);
  const b = c % 6;
  const levels = [0, 95, 135, 175, 215, 255];
  const toHex = (v: number) => v.toString(16).padStart(2, "0");
  return `#${toHex(levels[r] || 0)}${toHex(levels[g] || 0)}${toHex(levels[b] || 0)}`;
}

const ANSI_CSI_RE = /\x1b\[([0-9;?]*)([A-Za-z])/g;

export function parseAnsiSegments(rawText: string): AnsiSegment[] {
  const input = String(rawText ?? "");
  if (!input) return [];
  const out: AnsiSegment[] = [];
  let lastIndex = 0;
  let state: Omit<AnsiSegment, "text"> = {};

  let match: RegExpExecArray | null;
  ANSI_CSI_RE.lastIndex = 0;
  while ((match = ANSI_CSI_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      out.push({ text: input.slice(lastIndex, match.index), ...state });
    }
    lastIndex = ANSI_CSI_RE.lastIndex;
    const cmd = match[2];
    if (cmd !== "m") continue;
    const params = match[1]
      ? match[1].split(";").map((s) => (s === "" ? 0 : Number.parseInt(s, 10)))
      : [0];
    let i = 0;
    while (i < params.length) {
      const code = params[i] ?? 0;
      if (code === 0) {
        state = {};
      } else if (code === 1) {
        state = { ...state, bold: true };
      } else if (code === 2) {
        state = { ...state, dim: true };
      } else if (code === 3) {
        state = { ...state, italic: true };
      } else if (code === 4) {
        state = { ...state, underline: true };
      } else if (code === 22) {
        state = { ...state, bold: false, dim: false };
      } else if (code === 23) {
        state = { ...state, italic: false };
      } else if (code === 24) {
        state = { ...state, underline: false };
      } else if (code === 39) {
        const next = { ...state };
        delete next.fg;
        state = next;
      } else if (code === 49) {
        const next = { ...state };
        delete next.bg;
        state = next;
      } else if (ANSI_16[code]) {
        state = { ...state, fg: ANSI_16[code] };
      } else if (ANSI_BG_16[code]) {
        state = { ...state, bg: ANSI_BG_16[code] };
      } else if (code === 38 || code === 48) {
        const isFg = code === 38;
        const mode = params[i + 1];
        if (mode === 5 && params[i + 2] !== undefined) {
          const hex = xterm256ToHex(params[i + 2]!);
          state = isFg ? { ...state, fg: hex } : { ...state, bg: hex };
          i += 2;
        } else if (mode === 2 && params[i + 4] !== undefined) {
          const r = Math.max(0, Math.min(255, params[i + 2] || 0));
          const g = Math.max(0, Math.min(255, params[i + 3] || 0));
          const b = Math.max(0, Math.min(255, params[i + 4] || 0));
          const hex = `rgb(${r}, ${g}, ${b})`;
          state = isFg ? { ...state, fg: hex } : { ...state, bg: hex };
          i += 4;
        }
      }
      i += 1;
    }
  }
  if (lastIndex < input.length) {
    out.push({ text: input.slice(lastIndex), ...state });
  }
  return out;
}
