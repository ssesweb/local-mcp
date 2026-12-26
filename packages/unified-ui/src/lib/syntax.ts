export interface SyntaxToken {
  text: string;
  cls: string;
}

const KW_SET = new Set([
  "import", "export", "from", "default", "const", "let", "var", "function",
  "return", "if", "else", "for", "while", "do", "switch", "case", "break",
  "continue", "try", "catch", "finally", "throw", "new", "class", "extends",
  "implements", "interface", "type", "enum", "async", "await", "yield",
  "typeof", "keyof", "in", "of", "as", "is", "void", "null", "undefined",
  "true", "false", "this", "super", "readonly", "public", "private",
  "protected", "static", "declare", "module", "namespace", "def", "None",
  "True", "False", "lambda", "with", "pass", "elif", "and", "or", "not",
  "fn", "pub", "mut", "match", "impl", "struct", "use", "mod", "crate",
  "go", "defer", "chan", "select", "func", "package", "map", "range",
  "SELECT", "FROM", "WHERE", "INSERT", "UPDATE", "DELETE", "CREATE", "TABLE",
  "INDEX", "JOIN", "ON", "ORDER", "BY", "LIMIT", "VALUES", "SET", "INTO",
]);

const TOKEN_RE =
  /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[A-Za-z_][A-Za-z0-9_]*\b(?=\s*\()|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

export function inferLanguageFromPath(filePath: string): string {
  const lower = String(filePath || "").toLowerCase();
  const ext = lower.includes(".") ? lower.split(".").pop() || "" : "";
  if (ext === "ts" || ext === "tsx" || ext === "mts" || ext === "cts") return "ts";
  if (ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") return "js";
  if (ext === "css" || ext === "scss" || ext === "less") return "css";
  if (ext === "json" || ext === "jsonc") return "json";
  if (ext === "md" || ext === "mdx") return "markdown";
  if (ext === "py") return "python";
  if (ext === "rs") return "rust";
  if (ext === "go") return "go";
  if (ext === "sql") return "sql";
  if (ext === "sh" || ext === "bash" || ext === "zsh" || ext === "ps1") return "shell";
  if (ext === "html" || ext === "htm" || ext === "svg" || ext === "xml") return "html";
  if (ext === "yaml" || ext === "yml" || ext === "toml") return "yaml";
  if (ext === "diff" || ext === "patch") return "diff";
  if (ext === "csv") return "csv";
  return "text";
}

export function tokenizeCodeLine(line: string, lang = "text"): SyntaxToken[] {
  const src = String(line ?? "");
  if (!src) return [{ text: "", cls: "" }];
  const lower = String(lang || "").toLowerCase();

  if (lower === "diff" || lower === "patch") {
    if (src.startsWith("+") && !src.startsWith("+++")) return [{ text: src, cls: "text-status-success" }];
    if (src.startsWith("-") && !src.startsWith("---")) return [{ text: src, cls: "text-destructive" }];
    if (src.startsWith("@@")) return [{ text: src, cls: "text-callout-note" }];
    return [{ text: src, cls: "" }];
  }

  if (lower === "json" || lower === "jsonc") {
    const out: SyntaxToken[] = [];
    let last = 0;
    const jsonRe = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|\b-?\d+(?:\.\d+)?\b/g;
    let m: RegExpExecArray | null;
    while ((m = jsonRe.exec(src)) !== null) {
      if (m.index > last) out.push({ text: src.slice(last, m.index), cls: "" });
      if (m[1]) {
        out.push({ text: m[1], cls: m[2] ? "syn-attr" : "syn-string" });
        if (m[2]) out.push({ text: m[2], cls: "" });
      } else if (m[3]) {
        out.push({ text: m[3], cls: "syn-keyword" });
      } else {
        out.push({ text: m[0], cls: "syn-number" });
      }
      last = jsonRe.lastIndex;
    }
    if (last < src.length) out.push({ text: src.slice(last), cls: "" });
    return out;
  }

  const out: SyntaxToken[] = [];
  let last = 0;
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(src)) !== null) {
    if (m.index > last) {
      out.push({ text: src.slice(last, m.index), cls: "" });
    }
    const tok = m[0];
    let cls = "";
    if (tok.startsWith("//") || tok.startsWith("/*")) {
      cls = "syn-comment";
    } else if (tok.startsWith("#")) {
      cls = lower === "python" || lower === "shell" || lower === "sh" || lower === "bash" || lower === "yaml" || lower === "toml"
        ? "syn-comment"
        : "syn-attr";
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) {
      cls = "syn-string";
    } else if (/^\d/.test(tok)) {
      cls = "syn-number";
    } else if (KW_SET.has(tok)) {
      cls = "syn-keyword";
    } else if (/^[A-Z]/.test(tok) && tok.length > 1) {
      cls = "syn-type";
    } else if (src.slice(TOKEN_RE.lastIndex).trimStart().startsWith("(")) {
      cls = "syn-func";
    }
    out.push({ text: tok, cls });
    last = TOKEN_RE.lastIndex;
  }
  if (last < src.length) {
    out.push({ text: src.slice(last), cls: "" });
  }
  return out;
}
