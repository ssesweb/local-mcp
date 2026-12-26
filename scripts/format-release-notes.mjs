import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const RELEASE_LOCALE_ORDER = ["en", "zh", "zh-Hant", "ja", "es", "ko", "fr", "de", "pt"];

const STABLE_RELEASE_SECTION_TITLES = {
  en: "English — Release Notes",
  zh: "简体中文 — 更新说明",
  "zh-Hant": "繁體中文 — 更新說明",
  ja: "日本語 — 更新内容",
  es: "Español — Notas de la versión",
  ko: "한국어 — 릴리스 노트",
  fr: "Français — Notes de version",
  de: "Deutsch — Versionshinweise",
  pt: "Português — Notas da versão",
};

const CORE_RELEASE_LOCALES = new Set(["en", "zh", "ja"]);

export function buildReleaseNotesMarkdown({
  tagName,
  repoUrl = "https://github.com/ssesweb/local-mcp",
  versionMeta = {},
  checksumLines = [],
} = {}) {
  const cleanRepo = String(repoUrl || "https://github.com/ssesweb/local-mcp")
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  const tag = String(tagName || `v${versionMeta.version || "0.1.0"}`).trim();
  const ver = tag.replace(/^v/i, "");
  const dlBase = `${cleanRepo}/releases/download/${tag}`;

  const winMsiName = `LocalMCP-${ver}-win-x64.msi`;
  const macDmgName = `LocalMCP-${ver}-mac-arm64.dmg`;
  const winZipName = `LocalMCP-${ver}-win-x64-portable.zip`;
  const androidApkName = `LocalMCP-${ver}-android.apk`;

  const winMsiUrl = `${dlBase}/${winMsiName}`;
  const macDmgUrl = `${dlBase}/${macDmgName}`;
  const winZipUrl = `${dlBase}/${winZipName}`;
  const androidApkUrl = `${dlBase}/${androidApkName}`;

  const notesI18n = versionMeta?.notesI18n && typeof versionMeta.notesI18n === "object"
    ? versionMeta.notesI18n
    : {};
  const zhNotes = Array.isArray(notesI18n.zh) && notesI18n.zh.length > 0
    ? notesI18n.zh
    : Array.isArray(versionMeta?.notes)
      ? versionMeta.notes
      : [];
  const enNotes = Array.isArray(notesI18n.en) && notesI18n.en.length > 0
    ? notesI18n.en
    : zhNotes;
  const jaNotes = Array.isArray(notesI18n.ja) && notesI18n.ja.length > 0
    ? notesI18n.ja
    : enNotes;

  const lines = [];

  // Top: Language-neutral direct downloads + 1-line install
  lines.push("| Platform | Download | Notes |");
  lines.push("| :--- | :--- | :--- |");
  lines.push(`| **Windows** | [**${winMsiName}**](${winMsiUrl}) | Windows 10/11 (x64) |`);
  lines.push(`| **macOS** | [**${macDmgName}**](${macDmgUrl}) | Apple Silicon (arm64) |`);
  lines.push(`| **Linux x64 (AppImage)** | [**LocalMCP-${ver}-linux-x64.AppImage**](${dlBase}/LocalMCP-${ver}-linux-x64.AppImage) | AppImage |`);
  lines.push(`| **Linux x64 (deb)** | [**LocalMCP-${ver}-linux-x64.deb**](${dlBase}/LocalMCP-${ver}-linux-x64.deb) | Debian / Ubuntu |`);
  lines.push(`| **Windows Portable** | [**${winZipName}**](${winZipUrl}) | Portable ZIP |`);
  lines.push(`| **Android** | [**${androidApkName}**](${androidApkUrl}) | Android 8.0+ (APK) |`);
  lines.push("");
  lines.push("**macOS**");
  lines.push("```bash");
  lines.push("curl -fsSL https://raw.githubusercontent.com/ssesweb/local-mcp/main/scripts/install.sh | bash");
  lines.push("```");
  lines.push("");
  lines.push("**Windows (PowerShell)**");
  lines.push("```powershell");
  lines.push("irm https://raw.githubusercontent.com/ssesweb/local-mcp/main/scripts/install.ps1 | iex");
  lines.push("```");
  lines.push("");

  const sections = [];
  for (const loc of RELEASE_LOCALE_ORDER) {
    let items = null;
    if (loc === "en") items = enNotes;
    else if (loc === "zh") items = zhNotes;
    else if (loc === "ja") items = jaNotes;
    else if (Array.isArray(notesI18n[loc]) && notesI18n[loc].length > 0) items = notesI18n[loc];
    if (!items) continue;
    sections.push({ title: STABLE_RELEASE_SECTION_TITLES[loc], items });
  }

  sections.forEach((sec, idx) => {
    if (idx > 0) lines.push("");
    lines.push("<details>");
    lines.push(`<summary><b>${sec.title}</b></summary>`);
    lines.push("");
    for (const item of sec.items) {
      lines.push(`- ${String(item).trim()}`);
    }
    lines.push("");
    lines.push("</details>");
  });

  const cleanSums = (Array.isArray(checksumLines) ? checksumLines : [])
    .map((l) => String(l || "").trim())
    .filter(Boolean);
  if (cleanSums.length > 0) {
    lines.push("");
    lines.push("<details>");
    lines.push("<summary><b>SHA-256 Checksums</b></summary>");
    lines.push("");
    lines.push("```text");
    for (const s of cleanSums) {
      lines.push(s);
    }
    lines.push("```");
    lines.push("");
    lines.push("</details>");
  }

  return lines.join("\n") + "\n";
}

const COMMIT_TYPE_LABELS = {
  feat: { zh: "新增", "zh-Hant": "新增", en: "Feat", ja: "新機能", es: "Nuevo", ko: "기능", fr: "Ajout", de: "Neu", pt: "Novo" },
  fix: { zh: "修复", "zh-Hant": "修復", en: "Fix", ja: "修正", es: "Corrección", ko: "수정", fr: "Correctif", de: "Fix", pt: "Correção" },
  perf: { zh: "性能", "zh-Hant": "效能", en: "Perf", ja: "高速化", es: "Rendimiento", ko: "성능", fr: "Perf", de: "Leistung", pt: "Desempenho" },
  refactor: { zh: "重构", "zh-Hant": "重構", en: "Refactor", ja: "改善", es: "Mejora", ko: "개선", fr: "Refonte", de: "Refactor", pt: "Refatoração" },
  docs: { zh: "文档", "zh-Hant": "文件", en: "Docs", ja: "文書", es: "Docs", ko: "문서", fr: "Docs", de: "Doku", pt: "Docs" },
  chore: { zh: "维护", "zh-Hant": "維護", en: "Chore", ja: "保守", es: "Mantenimiento", ko: "유지보수", fr: "Maintenance", de: "Wartung", pt: "Manutenção" },
  test: { zh: "测试", "zh-Hant": "測試", en: "Test", ja: "テスト", es: "Pruebas", ko: "테스트", fr: "Tests", de: "Test", pt: "Testes" },
  style: { zh: "样式", "zh-Hant": "樣式", en: "Style", ja: "UI", es: "UI", ko: "UI", fr: "UI", de: "UI", pt: "UI" },
};

const FALLBACK_CHANGE_LABELS = {
  zh: "更新",
  "zh-Hant": "更新",
  en: "Change",
  ja: "変更",
  es: "Cambio",
  ko: "변경",
  fr: "Changement",
  de: "Änderung",
  pt: "Alteração",
};

const PREVIEW_DOMAIN_ORDER = ["ui", "connectivity", "bots", "platform", "other"];
const TECHNICAL_DETAILS_SUMMARY = "完整提交明细 (Technical Details)";

const PREVIEW_SECTION_LABELS = {
  zh: {
    highlights: "本版亮点",
    changes: "修复与优化",
    upgradeNotes: "更新提示",
    domains: {
      ui: "界面与交互",
      connectivity: "连接与跨设备",
      bots: "外部 Bot 与自动化",
      platform: "桌面与安卓",
      other: "其它改进",
    },
  },
  "zh-Hant": {
    highlights: "本版亮點",
    changes: "修復與優化",
    upgradeNotes: "更新提示",
    domains: {
      ui: "介面與互動",
      connectivity: "連線與跨裝置",
      bots: "外部 Bot 與自動化",
      platform: "桌面與安卓",
      other: "其他改進",
    },
  },
  en: {
    highlights: "Highlights",
    changes: "Changes",
    upgradeNotes: "Upgrade Notes",
    domains: {
      ui: "UI & Interaction",
      connectivity: "Connectivity & Multi-Device",
      bots: "External Bots & Automation",
      platform: "Desktop & Android",
      other: "Other Improvements",
    },
  },
  ja: {
    highlights: "主な変更点",
    changes: "修正と改善",
    upgradeNotes: "アップデート案内",
    domains: {
      ui: "UI・操作性",
      connectivity: "接続・マルチデバイス",
      bots: "外部 Bot・自動化",
      platform: "デスクトップ・Android",
      other: "その他の改善",
    },
  },
  es: {
    highlights: "Destacados",
    changes: "Cambios y mejoras",
    upgradeNotes: "Notas de actualización",
    domains: {
      ui: "Interfaz e interacción",
      connectivity: "Conectividad y multidispositivo",
      bots: "Bots externos y automatización",
      platform: "Escritorio y Android",
      other: "Otras mejoras",
    },
  },
  ko: {
    highlights: "주요 변경",
    changes: "수정 및 개선",
    upgradeNotes: "업데이트 안내",
    domains: {
      ui: "UI 및 상호작용",
      connectivity: "연결 및 멀티 디바이스",
      bots: "외부 봇 및 자동화",
      platform: "데스크톱 및 Android",
      other: "기타 개선",
    },
  },
  fr: {
    highlights: "Points forts",
    changes: "Correctifs et améliorations",
    upgradeNotes: "Notes de mise à jour",
    domains: {
      ui: "Interface et interaction",
      connectivity: "Connectivité et multi-appareils",
      bots: "Bots externes et automatisation",
      platform: "Bureau et Android",
      other: "Autres améliorations",
    },
  },
  de: {
    highlights: "Highlights",
    changes: "Änderungen und Korrekturen",
    upgradeNotes: "Upgrade-Hinweise",
    domains: {
      ui: "UI & Interaktion",
      connectivity: "Verbindung & Multi-Gerät",
      bots: "Externe Bots & Automatisierung",
      platform: "Desktop & Android",
      other: "Weitere Verbesserungen",
    },
  },
  pt: {
    highlights: "Destaques",
    changes: "Correções e melhorias",
    upgradeNotes: "Notas de atualização",
    domains: {
      ui: "Interface e interação",
      connectivity: "Conectividade e multidispositivo",
      bots: "Bots externos e automação",
      platform: "Desktop e Android",
      other: "Outras melhorias",
    },
  },
};

const UPGRADE_HINT_TEMPLATES = {
  zh: {
    apkRequired: "检测到 Android 原生代码变动，手机端请下载安装最新 APK（覆盖安装可保留登录态与数据）。",
    hotDelta: "本次改动以界面与脚本为主，桌面端支持通过热增量更新平滑升级。",
    desktopRestart: "包含桌面主进程或构建配置变动，桌面端更新后可能需要重启或使用安装包升级。",
  },
  "zh-Hant": {
    apkRequired: "偵測到 Android 原生程式碼變動，手機端請下載安裝最新 APK（覆蓋安裝可保留登入狀態與資料）。",
    hotDelta: "本次改動以介面與腳本為主，桌面端支援透過熱增量更新平滑升級。",
    desktopRestart: "包含桌面主程序或建置設定變動，桌面端更新後可能需要重啟或使用安裝程式升級。",
  },
  en: {
    apkRequired: "Native Android changes detected: mobile users should install the latest APK (in-place install keeps your sign-in and data).",
    hotDelta: "Changes are JS/UI only; desktop clients are eligible for hot delta update.",
    desktopRestart: "Includes desktop main-process or build changes; desktop clients may need a restart or full installer.",
  },
  ja: {
    apkRequired: "Android ネイティブコードの変更が含まれます。モバイル版は最新 APK を上書きインストールしてください（ログイン状態とデータは保持されます）。",
    hotDelta: "変更は JS/UI 中心のため、デスクトップ版はホット差分更新に対応しています。",
    desktopRestart: "デスクトップのメインプロセスまたはビルド設定の変更を含むため、再起動またはインストーラーでの更新が必要になる場合があります。",
  },
  es: {
    apkRequired: "Se detectaron cambios nativos de Android: instala el APK más reciente (la instalación encima conserva sesión y datos).",
    hotDelta: "Los cambios son solo de JS/UI; escritorio es elegible para actualización delta en caliente.",
    desktopRestart: "Incluye cambios del proceso principal o compilación de escritorio; puede requerir reinicio o instalador completo.",
  },
  ko: {
    apkRequired: "Android 네이티브 코드 변경이 포함되었습니다. 모바일 사용자는 최신 APK를 덮어쓰기 설치하세요(로그인 및 데이터 유지).",
    hotDelta: "JS/UI 중심 변경 사항이므로 데스크톱에서 핫 델타 업데이트를 지원합니다.",
    desktopRestart: "데스크톱 메인 프로세스 또는 빌드 변경이 포함되어 재시작이나 전체 설치 프로그램이 필요할 수 있습니다.",
  },
  fr: {
    apkRequired: "Modifications Android natives détectées : installez le dernier APK (la mise à jour conserve session et données).",
    hotDelta: "Modifications JS/UI uniquement ; le bureau est éligible à la mise à jour delta à chaud.",
    desktopRestart: "Inclut des modifications du processus principal ou du build bureau ; un redémarrage ou l'installeur complet peut être requis.",
  },
  de: {
    apkRequired: "Native Android-Änderungen erkannt: Mobilnutzer sollten die neueste APK installieren (Daten und Anmeldung bleiben erhalten).",
    hotDelta: "Nur JS/UI-Änderungen; Desktop-Clients sind für ein Hot-Delta-Update geeignet.",
    desktopRestart: "Enthält Änderungen am Desktop-Hauptprozess oder Build; ein Neustart oder Voll-Installer kann nötig sein.",
  },
  pt: {
    apkRequired: "Alterações nativas do Android detectadas: instale o APK mais recente (a instalação mantém login e dados).",
    hotDelta: "As alterações são apenas de JS/UI; clientes desktop são elegíveis para atualização delta a quente.",
    desktopRestart: "Inclui alterações no processo principal ou build desktop; pode exigir reinício ou instalador completo.",
  },
};

function stripBomAndTrim(raw) {
  return String(raw || "").replace(/^\uFEFF+/, "").trim();
}

function cleanUserFacingNoteText(rawText) {
  let text = stripBomAndTrim(rawText);
  if (!text) return "";
  text = text.replace(/^[-*]\s+/, "");
  text = text.replace(/^\[[^\]]+\]\s*/, "");
  text = text.replace(/^(?:feat|fix|perf|refactor|docs|chore|test|style|build|ci)(?:\([^)]*\))?!?:\s*/i, "");
  text = text.replace(/\s*\[(?:skip ci|ci skip|wip|dev|no-release|chore|internal)\]\s*/gi, " ");
  text = text.replace(/\s*\(\[`?[0-9a-f]{7,40}`?\]\([^)]+\)\)\s*$/i, "");
  text = text.replace(/\s*\([0-9a-f]{7,40}\)\s*$/i, "");
  text = text.replace(/\s*\[[0-9a-f]{7,40}\]\s*$/i, "");
  text = text.replace(/\s+/g, " ").trim();
  return text;
}

function classifyPreviewDomain(scope = "", text = "", type = "") {
  const s = String(scope || "").trim().toLowerCase();
  const t = `${s} ${String(text || "")}`.toLowerCase();
  if (/^(?:ci|docs|readme|build|chore|test)$/.test(s)) {
    return "other";
  }
  if (
    /^(?:remote-desktop|peers|tunnel|p2p|network|relay|webrtc|mirror|cdn)$/.test(s) ||
    /\b(?:p2p|webrtc|tailscale|tailremote|frp|cloudflare|tunnel|fake-ip|keepalive|heartbeat|etag|304|mirror|edgeone|r2|lan)\b|直连|跨设备|心跳|隧道|固定域名|镜像|配对|弱网|重连|远端/.test(t)
  ) {
    return "connectivity";
  }
  if (
    /^(?:bots?|agents?|mcp|handoff|skills?|acp|protocol)$/.test(s) ||
    /\b(?:bot|bots|agent|agents|mcp|webhook|wake|handoff|reply-ticket|session_read|mesh|dispatch|subagent|skill|skills|acp|codex|claude|dsh|gemini|hermes|orca)\b|外部\s*bot|智能体|自动化|回执|唤醒|群聊|子代理|斜杠技能|额度|审批|会话链/.test(t)
  ) {
    return "bots";
  }
  if (
    /^(?:android|desktop|electron|installer|updater|update|hot-updater|release|cli|search|packaging|windows|macos|linux)$/.test(s) &&
    !/拖拽|横滑|手势|布局|字体|图标|灯箱|底栏|底部栏|侧栏|弹窗|抽屉|置顶|浏览器的|浏览器标签|刷新|界面|交互|颜色|底色|复选框|截断|行高|跳变|右栏/.test(String(text || ""))
  ) {
    return "platform";
  }
  if (
    /^(?:ui|ux|style|css|layout|theme|i18n|mobile|mobile-rn|client-core|unified-ui)$/.test(s) ||
    /\b(?:ui|ux|css|markdown|lightbox|indexeddb|service worker|sw\.js|pull-to-refresh|swipe|drag|toast|modal|drawer|tab|icon|font|browser-pane|right-pane|viewport|unified-ui)\b|界面|交互|拖拽|聚光|横滑|手势|列表|卡片|滚动|动效|灯箱|图标|字体|布局|弹窗|抽屉|置顶|浏览器标签|刷新|底色|复选框|截断|行高|跳变|右栏|缓存/.test(t)
  ) {
    return "ui";
  }
  if (
    /\b(?:android|apk|mobile-rn|client-core|react\s*native|desktop|electron|msi|dmg|appimage|deb|linux|windows|win32|macos|darwin|installer|updater|webcontentsview|everything|ipc|node 24)\b|桌面|安卓|手机端|安装包|热更新|预登录|打包|压缩/.test(t)
  ) {
    return "platform";
  }
  if (type === "style") return "ui";
  return "other";
}

function detectUpgradeFlags({ changedFiles = [], androidChanged = null, hotDeltaEligible = null, commits = [] } = {}) {
  const normFiles = (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) => String(f || "").replace(/\\/g, "/").replace(/^\.\//, "").trim())
    .filter(Boolean);
  const resolvedAndroid =
    typeof androidChanged === "boolean"
      ? androidChanged
      : normFiles.length > 0
        ? normFiles.some(
            (f) =>
              f.startsWith("android/") ||
              f.startsWith("mobile/") ||
              f.startsWith("mobile-rn/") ||
              f.startsWith("packages/client-core/") ||
              f.startsWith("packages/unified-ui/")
          )
        : (Array.isArray(commits) ? commits : []).some((c) => {
            const scope = typeof c === "string" ? "" : String(c?.scope || "");
            const subj = typeof c === "string" ? c : String(c?.subject || "");
            return (
              /^(?:android|apk|mobile|mobile-rn|client-core|unified-ui)$/i.test(scope) ||
              /\b(?:android|apk|flutter|mobile-rn|react\s*native|client-core|unified-ui|MainActivity\.kt|AppUpdater\.kt|LmcpNativeModule\.kt|LmcpWorkspaceHost\.kt)\b/i.test(subj)
            );
          });
  let resolvedHot = false;
  if (typeof hotDeltaEligible === "boolean") {
    resolvedHot = hotDeltaEligible;
  } else if (normFiles.length > 0) {
    const hasNativeOrMain = normFiles.some(
      (f) =>
        f.startsWith("android/") ||
        f.startsWith("mobile/") ||
        f.startsWith("mobile-rn/") ||
        f.startsWith("packages/client-core/") ||
        f.startsWith("packages/unified-ui/") ||
        f === "desktop/main.cjs" ||
        f.startsWith("desktop/build/") ||
        f === "package.json" ||
        f === "package-lock.json" ||
        f.startsWith("build/") ||
        f.startsWith("bin/")
    );
    resolvedHot = !hasNativeOrMain;
  } else {
    const hasMainOrNativeHint = (Array.isArray(commits) ? commits : []).some((c) => {
      const subj = typeof c === "string" ? c : String(c?.subject || "");
      return resolvedAndroid || /\b(?:main\.cjs|electron-builder|msi|dmg|installer|packaging)\b|安装包|主进程|打包/i.test(subj);
    });
    resolvedHot = !hasMainOrNativeHint;
  }
  return { androidChanged: resolvedAndroid, hotDeltaEligible: resolvedHot };
}

function buildUpgradeNotesForLocale(lang, { androidChanged = false, hotDeltaEligible = true } = {}) {
  const tpl = UPGRADE_HINT_TEMPLATES[lang] || UPGRADE_HINT_TEMPLATES.en;
  const out = [];
  if (androidChanged) out.push(tpl.apkRequired);
  if (hotDeltaEligible) out.push(tpl.hotDelta);
  else if (!androidChanged) out.push(tpl.desktopRestart);
  return out;
}

function buildCleanHighlights(items, cleanTexts, maxHighlights = 5) {
  const ranked = items.map((item, idx) => {
    const text = cleanUserFacingNoteText(cleanTexts[idx] ?? item.text);
    let priority = 3;
    if (item.type === "feat") priority = 0;
    else if (item.type === "perf") priority = 1;
    else if (item.type === "fix") priority = 2;
    else if (item.type === "refactor") priority = 3;
    else if (item.type === "style") priority = 4;
    else priority = 5;
    return { text, priority, idx };
  });
  const highSignal = ranked.filter((r) => r.text && r.priority <= 3);
  const pool = highSignal.length > 0 ? highSignal : ranked.filter((r) => r.text);
  pool.sort((a, b) => a.priority - b.priority || a.idx - b.idx);
  const out = [];
  const seen = new Set();
  for (const entry of pool) {
    const key = entry.text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry.text);
    if (out.length >= maxHighlights) break;
  }
  return out;
}

function buildGroupedItems(items, cleanTexts) {
  const bucketMap = new Map(PREVIEW_DOMAIN_ORDER.map((d) => [d, []]));
  const seen = new Set();
  items.forEach((item, idx) => {
    const text = cleanUserFacingNoteText(cleanTexts[idx] ?? item.text);
    if (!text) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const domain = item.domain || classifyPreviewDomain(item.scope, item.text, item.type);
    const bucket = bucketMap.get(domain) || bucketMap.get("other");
    bucket.push(text);
  });
  return PREVIEW_DOMAIN_ORDER
    .map((domain) => ({ domain, items: bucketMap.get(domain) || [] }))
    .filter((g) => g.items.length > 0);
}

function buildStructuredMarkdownForLocale({
  lang,
  items = [],
  cleanTexts = [],
  androidChanged = false,
  hotDeltaEligible = true,
}) {
  const labels = PREVIEW_SECTION_LABELS[lang] || PREVIEW_SECTION_LABELS.en;
  const highlights = buildCleanHighlights(items, cleanTexts, 5);
  const groups = buildGroupedItems(items, cleanTexts);
  const upgradeNotes = buildUpgradeNotesForLocale(lang, { androidChanged, hotDeltaEligible });
  const lines = [];
  if (highlights.length > 0) {
    lines.push(`#### ${labels.highlights}`);
    for (const h of highlights) lines.push(`- ${h}`);
    lines.push("");
  }
  if (groups.length > 0) {
    lines.push(`#### ${labels.changes}`);
    for (const g of groups) {
      lines.push(`##### ${labels.domains[g.domain] || labels.domains.other}`);
      for (const text of g.items) lines.push(`- ${text}`);
      lines.push("");
    }
  }
  if (upgradeNotes.length > 0) {
    lines.push(`#### ${labels.upgradeNotes}`);
    for (const note of upgradeNotes) lines.push(`- ${note}`);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

function parseRawNoteToCommitItem(rawNote) {
  const line = stripBomAndTrim(rawNote).replace(/^[-*]\s+/, "");
  if (!line) return null;
  let sha = "";
  let rest = line;
  const linkShaMatch = rest.match(/\s*\(\[`?([0-9a-f]{7,40})`?\]\([^)]+\)\)\s*$/i);
  if (linkShaMatch) {
    sha = linkShaMatch[1].slice(0, 7);
    rest = rest.slice(0, linkShaMatch.index).trim();
  } else {
    const plainShaMatch = rest.match(/\s*\(([0-9a-f]{7,40})\)\s*$/i);
    if (plainShaMatch) {
      sha = plainShaMatch[1].slice(0, 7);
      rest = rest.slice(0, plainShaMatch.index).trim();
    }
  }
  let type = "other";
  let scope = "";
  const tagMatch = rest.match(/^\[([^\]]+)\]\s*(.+)$/);
  if (tagMatch) {
    const rawTag = tagMatch[1].trim().toLowerCase();
    rest = tagMatch[2].trim();
    for (const [k, map] of Object.entries(COMMIT_TYPE_LABELS)) {
      if (rawTag === k || Object.values(map).some((v) => v.toLowerCase() === rawTag)) {
        type = k;
        break;
      }
    }
  } else {
    const convMatch = rest.match(/^(feat|fix|perf|refactor|docs|chore|test|style)(?:\(([^)]+)\))?:\s*(.+)$/i);
    if (convMatch) {
      type = convMatch[1].toLowerCase();
      scope = (convMatch[2] || "").trim();
      rest = convMatch[3].trim();
    }
  }
  const text = cleanUserFacingNoteText(rest);
  if (!text) return null;
  return {
    sha,
    type,
    scope,
    text,
    domain: classifyPreviewDomain(scope, text, type),
  };
}

function cleanRepoUrl(repoUrl) {
  return String(repoUrl || "https://github.com/ssesweb/local-mcp")
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

/**
 * Build rich trilingual preview changelog notes, summary, highlights, and markdown
 * from git commits since the previous preview/stable tag.
 */
export function buildPreviewChangelogNotes({
  commits = [],
  cycleCommits = [],
  stableTag = "",
  previewVersion = "",
  shortSha = "",
  builtTargets = [],
  prevTag = "",
  repoUrl = "https://github.com/ssesweb/local-mcp",
  maxItems = 30,
  changedFiles = [],
  androidChanged = null,
  hotDeltaEligible = null,
} = {}) {
  const cleanRepo = cleanRepoUrl(repoUrl);
  const pv = String(previewVersion || "").trim();
  const sha = String(shortSha || "").trim();
  const targetsStr = (Array.isArray(builtTargets) ? builtTargets : []).filter(Boolean).join(",");
  const cleanStableTag = String(stableTag || "").trim();
  const cap = Math.max(1, Number(maxItems) || 30);

  const parseCommitList = (list, seenSubjects) => {
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const shaToken = typeof raw === "string" ? "" : String(raw?.sha || "").trim().slice(0, 7);
      const subjectRaw = typeof raw === "string" ? raw : String(raw?.subject || "");
      const subject = stripBomAndTrim(subjectRaw);
      if (!subject) continue;
      if (/^Merge\s+(?:branch|pull request|remote-tracking)\b/i.test(subject)) continue;
      const m = subject.match(/^(feat|fix|perf|refactor|docs|chore|test|style)(?:\(([^)]+)\))?:\s*(.+)$/i);
      const type = m ? m[1].toLowerCase() : "other";
      const scope = m && m[2] ? m[2].trim() : "";
      const text = (m ? m[3] : subject).trim();
      const cleanText = cleanUserFacingNoteText(text);
      const dedupeKey = (cleanText || text).toLowerCase();
      if (!text || seenSubjects.has(dedupeKey)) continue;
      seenSubjects.add(dedupeKey);
      const isNoise =
        (type === "chore" && /^(?:merge|release|bump|sync)/i.test(scope || text)) ||
        (type === "test" && /^(?:ci|flake)/i.test(scope || text));
      const domain = classifyPreviewDomain(scope, cleanText || text, type);
      out.push({ sha: shaToken, type, scope, text, cleanText: cleanText || text, subject, domain, isNoise });
    }
    return out;
  };

  const seenSubjects = new Set();
  const parsedDelta = parseCommitList(commits, seenSubjects);
  const primaryDelta = parsedDelta.filter((c) => !c.isNoise);
  const deltaPool = primaryDelta.length > 0 ? primaryDelta : parsedDelta;
  const deltaChosen = deltaPool.slice(0, cap);

  const parsedCycle = parseCommitList(cycleCommits, seenSubjects);
  const highSignalCycle = parsedCycle.filter(
    (c) => !c.isNoise && ["feat", "fix", "perf", "refactor"].includes(c.type)
  );
  const cyclePool = highSignalCycle.length > 0 ? highSignalCycle : parsedCycle.filter((c) => !c.isNoise);
  const cycleExtra = deltaChosen.length < cap ? cyclePool.slice(0, cap - deltaChosen.length) : [];
  const chosen = [...deltaChosen, ...cycleExtra];
  const rawCommits = [...parsedDelta, ...parsedCycle].map((c) => ({
    sha: c.sha,
    type: c.type,
    scope: c.scope,
    text: c.text,
    subject: c.subject,
    domain: c.domain,
  }));
  const upgradeFlags = detectUpgradeFlags({
    changedFiles,
    androidChanged,
    hotDeltaEligible,
    commits: rawCommits,
  });

  if (chosen.length === 0) {
    const fallbacks = {
      zh: `预览版 ${pv}（提交 ${sha}${targetsStr ? `，构建端: ${targetsStr}` : ""}）`,
      "zh-Hant": `預覽版 ${pv}（提交 ${sha}${targetsStr ? `，建置端: ${targetsStr}` : ""}）`,
      en: `Preview ${pv} (commit ${sha}${targetsStr ? `, targets: ${targetsStr}` : ""})`,
      ja: `プレビュー版 ${pv}（コミット ${sha}${targetsStr ? `、対象: ${targetsStr}` : ""}）`,
      es: `Vista previa ${pv} (commit ${sha}${targetsStr ? `, destinos: ${targetsStr}` : ""})`,
      ko: `프리뷰 ${pv} (커밋 ${sha}${targetsStr ? `, 대상: ${targetsStr}` : ""})`,
      fr: `Aperçu ${pv} (commit ${sha}${targetsStr ? `, cibles : ${targetsStr}` : ""})`,
      de: `Vorschau ${pv} (Commit ${sha}${targetsStr ? `, Ziele: ${targetsStr}` : ""})`,
      pt: `Prévia ${pv} (commit ${sha}${targetsStr ? `, alvos: ${targetsStr}` : ""})`,
    };
    const notesI18n = {};
    const markdownI18n = {};
    const upgradeNotesI18n = {};
    for (const loc of RELEASE_LOCALE_ORDER) {
      notesI18n[loc] = [fallbacks[loc]];
      upgradeNotesI18n[loc] = buildUpgradeNotesForLocale(loc, upgradeFlags);
      markdownI18n[loc] = `- ${fallbacks[loc]}\n`;
    }
    return {
      summary: fallbacks.zh,
      summaryI18n: fallbacks,
      highlights: [fallbacks.zh],
      notes: [fallbacks.en],
      notesI18n,
      markdown: markdownI18n.en,
      markdownI18n,
      groupsI18n: {},
      highlightsCleanI18n: {},
      upgradeNotesI18n,
      androidChanged: upgradeFlags.androidChanged,
      hotDeltaEligible: upgradeFlags.hotDeltaEligible,
      rawCommits,
    };
  }

  const fmtLine = (c, lang) => {
    const lbl = COMMIT_TYPE_LABELS[c.type]?.[lang];
    const tag = lbl ? `[${lbl}] ` : "";
    const suffix = c.sha ? ` (${c.sha})` : "";
    return `${tag}${c.text}${suffix}`;
  };

  const notesI18n = {};
  for (const loc of RELEASE_LOCALE_ORDER) {
    notesI18n[loc] = chosen.map((c) => fmtLine(c, loc));
  }

  const hasCycleRollup = cycleExtra.length > 0 && cleanStableTag && cleanStableTag !== prevTag;
  const summaryI18n = {
    zh: hasCycleRollup
      ? prevTag
        ? `较 ${prevTag} 新增 ${deltaChosen.length} 项，相对 ${cleanStableTag} 共 ${chosen.length} 项核心更新（${sha}）`
        : `相对 ${cleanStableTag} 共 ${chosen.length} 项核心更新（${sha}）`
      : prevTag
        ? `较 ${prevTag} 共 ${chosen.length} 项更新（${sha}）`
        : `预览版 ${pv} 共 ${chosen.length} 项更新（${sha}）`,
    "zh-Hant": hasCycleRollup
      ? prevTag
        ? `較 ${prevTag} 新增 ${deltaChosen.length} 項，相對 ${cleanStableTag} 共 ${chosen.length} 項核心更新（${sha}）`
        : `相對 ${cleanStableTag} 共 ${chosen.length} 項核心更新（${sha}）`
      : prevTag
        ? `較 ${prevTag} 共 ${chosen.length} 項更新（${sha}）`
        : `預覽版 ${pv} 共 ${chosen.length} 項更新（${sha}）`,
    en: hasCycleRollup
      ? prevTag
        ? `${deltaChosen.length} new since ${prevTag}; ${chosen.length} key updates since ${cleanStableTag} (${sha})`
        : `${chosen.length} key updates since ${cleanStableTag} (${sha})`
      : prevTag
        ? `${chosen.length} changes since ${prevTag} (${sha})`
        : `Preview ${pv}: ${chosen.length} changes (${sha})`,
    ja: hasCycleRollup
      ? prevTag
        ? `${prevTag} から ${deltaChosen.length} 件追加・${cleanStableTag} 以降 ${chosen.length} 件の主な更新（${sha}）`
        : `${cleanStableTag} 以降 ${chosen.length} 件の主な更新（${sha}）`
      : prevTag
        ? `${prevTag} から ${chosen.length} 件の更新（${sha}）`
        : `プレビュー版 ${pv}：${chosen.length} 件の更新（${sha}）`,
    es: hasCycleRollup
      ? prevTag
        ? `${deltaChosen.length} nuevos desde ${prevTag}; ${chosen.length} cambios clave desde ${cleanStableTag} (${sha})`
        : `${chosen.length} cambios clave desde ${cleanStableTag} (${sha})`
      : prevTag
        ? `${chosen.length} cambios desde ${prevTag} (${sha})`
        : `Vista previa ${pv}: ${chosen.length} cambios (${sha})`,
    ko: hasCycleRollup
      ? prevTag
        ? `${prevTag} 이후 ${deltaChosen.length}건 추가, ${cleanStableTag} 이후 주요 ${chosen.length}건 업데이트 (${sha})`
        : `${cleanStableTag} 이후 주요 ${chosen.length}건 업데이트 (${sha})`
      : prevTag
        ? `${prevTag} 이후 ${chosen.length}건 업데이트 (${sha})`
        : `프리뷰 ${pv}: ${chosen.length}건 업데이트 (${sha})`,
    fr: hasCycleRollup
      ? prevTag
        ? `${deltaChosen.length} nouveautés depuis ${prevTag} ; ${chosen.length} changements clés depuis ${cleanStableTag} (${sha})`
        : `${chosen.length} changements clés depuis ${cleanStableTag} (${sha})`
      : prevTag
        ? `${chosen.length} changements depuis ${prevTag} (${sha})`
        : `Aperçu ${pv} : ${chosen.length} changements (${sha})`,
    de: hasCycleRollup
      ? prevTag
        ? `${deltaChosen.length} neu seit ${prevTag}; ${chosen.length} wichtige Änderungen seit ${cleanStableTag} (${sha})`
        : `${chosen.length} wichtige Änderungen seit ${cleanStableTag} (${sha})`
      : prevTag
        ? `${chosen.length} Änderungen seit ${prevTag} (${sha})`
        : `Vorschau ${pv}: ${chosen.length} Änderungen (${sha})`,
    pt: hasCycleRollup
      ? prevTag
        ? `${deltaChosen.length} novos desde ${prevTag}; ${chosen.length} atualizações principais desde ${cleanStableTag} (${sha})`
        : `${chosen.length} atualizações principais desde ${cleanStableTag} (${sha})`
      : prevTag
        ? `${chosen.length} alterações desde ${prevTag} (${sha})`
        : `Prévia ${pv}: ${chosen.length} alterações (${sha})`,
  };

  const fmtMarkdownLines = (lang) =>
    chosen.map((c) => {
      const lbl = COMMIT_TYPE_LABELS[c.type]?.[lang] || FALLBACK_CHANGE_LABELS[lang] || "Change";
      const scopePart = c.scope ? `(${c.scope})` : "";
      const sep = lang === "zh" || lang === "zh-Hant" || lang === "ja" ? "：" : ": ";
      const shaLink = c.sha ? ` ([\`${c.sha}\`](${cleanRepo}/commit/${c.sha}))` : "";
      return `- **${lbl}${scopePart}**${sep}${c.text}${shaLink}`;
    });

  const cleanTexts = chosen.map((c) => c.cleanText || cleanUserFacingNoteText(c.text));
  const markdownI18n = {};
  const technicalMarkdownI18n = {};
  const groupsI18n = {};
  const highlightsCleanI18n = {};
  const upgradeNotesI18n = {};
  for (const loc of RELEASE_LOCALE_ORDER) {
    groupsI18n[loc] = buildGroupedItems(chosen, cleanTexts);
    highlightsCleanI18n[loc] = buildCleanHighlights(chosen, cleanTexts, 5);
    upgradeNotesI18n[loc] = buildUpgradeNotesForLocale(loc, upgradeFlags);
    const structuredMd = buildStructuredMarkdownForLocale({
      lang: loc,
      items: chosen,
      cleanTexts,
      androidChanged: upgradeFlags.androidChanged,
      hotDeltaEligible: upgradeFlags.hotDeltaEligible,
    });
    const techMd = `${fmtMarkdownLines(loc).join("\n")}\n`;
    technicalMarkdownI18n[loc] = techMd;
    markdownI18n[loc] =
      `${structuredMd}\n<details>\n<summary><b>${TECHNICAL_DETAILS_SUMMARY}</b></summary>\n\n${techMd.trim()}\n\n</details>\n`;
  }

  return {
    summary: summaryI18n.zh,
    summaryI18n,
    highlights: highlightsCleanI18n.zh.length > 0 ? highlightsCleanI18n.zh.slice(0, 6) : notesI18n.zh.slice(0, 6),
    highlightsCleanI18n,
    groupsI18n,
    upgradeNotesI18n,
    androidChanged: upgradeFlags.androidChanged,
    hotDeltaEligible: upgradeFlags.hotDeltaEligible,
    notes: notesI18n.en,
    notesI18n,
    markdown: markdownI18n.en,
    markdownI18n,
    technicalMarkdownI18n,
    rawCommits,
    items: chosen.map((c) => ({ sha: c.sha, type: c.type, scope: c.scope, text: c.text, domain: c.domain })),
    repoUrl: cleanRepo,
  };
}

const DEFAULT_TRANSLATE_ENDPOINT = "";
const DEFAULT_TRANSLATE_MODEL = "openai/gpt-4o-mini";
const TRANSLATE_TARGET_LOCALES = ["zh-Hant", "en", "ja", "es", "ko", "fr", "de", "pt"];
const DEFAULT_PREVIEW_DICTIONARY_PATH = new URL("./preview-notes-i18n.json", import.meta.url);

function loadPreviewNotesDictionary(dictionaryPath = DEFAULT_PREVIEW_DICTIONARY_PATH) {
  try {
    if (!dictionaryPath || !existsSync(dictionaryPath)) return {};
    const parsed = JSON.parse(readFileSync(dictionaryPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function lookupDictTranslation(dict, item, loc) {
  if (!dict || typeof dict !== "object") return "";
  const sha = String(item?.sha || "").trim();
  const shortSha = sha.slice(0, 7);
  const text = String(item?.text || "").trim();
  const entry = (sha && dict[sha]) || (shortSha && dict[shortSha]) || (text && dict[text]) || null;
  const val = entry && typeof entry === "object" ? entry[loc] : "";
  return typeof val === "string" ? val.trim() : "";
}

function extractJsonObjectFromModelText(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {}
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {}
  }
  return null;
}

/**
 * Translate preview changelog items into all 8 non-zh locales.
 * Prefers the deterministic committed dictionary (`scripts/preview-notes-i18n.json`) so releases
 * never depend on retired or flaky third-party inference endpoints, and optionally calls an
 * OpenAI-compatible endpoint for any remaining uncached items when endpoint + token are provided.
 * Deterministically re-attaches localized commit type tags and commit SHAs, and degrades
 * gracefully to the original changelog on any missing token, timeout, or API error.
 */
export async function translatePreviewChangelogNotes({
  changelog,
  token = "",
  endpoint = DEFAULT_TRANSLATE_ENDPOINT,
  model = DEFAULT_TRANSLATE_MODEL,
  dictionary = null,
  dictionaryPath = DEFAULT_PREVIEW_DICTIONARY_PATH,
  timeoutMs = 25_000,
  fetchImpl = globalThis.fetch,
  log = (msg) => console.log(msg),
} = {}) {
  if (!changelog || typeof changelog !== "object") return changelog;
  const items = Array.isArray(changelog.items) ? changelog.items : [];
  if (items.length === 0) return changelog;

  const cleanRepo = cleanRepoUrl(changelog.repoUrl);
  const dict = dictionary && typeof dictionary === "object" ? dictionary : loadPreviewNotesDictionary(dictionaryPath);

  const resolvedByLocale = {};
  const missingIndices = new Set();
  for (const loc of TRANSLATE_TARGET_LOCALES) {
    resolvedByLocale[loc] = items.map((item, idx) => {
      const hit = lookupDictTranslation(dict, item, loc);
      if (!hit) missingIndices.add(idx);
      return hit;
    });
  }

  const cleanToken = String(token || "").trim();
  const cleanEndpoint = String(endpoint || DEFAULT_TRANSLATE_ENDPOINT).trim();
  const cleanModel = String(model || DEFAULT_TRANSLATE_MODEL).trim();
  const effectiveEndpoint = cleanEndpoint || (fetchImpl !== globalThis.fetch ? "https://models.github.ai/inference/chat/completions" : "");
  const missingList = [...missingIndices].sort((a, b) => a - b);

  if (missingList.length > 0 && cleanToken && effectiveEndpoint && typeof fetchImpl === "function") {
    const missingTexts = missingList.map((idx) => String(items[idx].text || "").trim());
    const systemPrompt =
      "You are a concise software release-notes translator for LocalMCP. " +
      "Translate the given array of Simplified Chinese changelog items into each target locale: " +
      "zh-Hant, en, ja, es, ko, fr, de, pt. " +
      "Return ONLY a strict JSON object whose keys are those exact 8 locale codes, and each value is an array of translated strings of the exact same length and order. " +
      "Preserve technical identifiers (MCP, SQLite, WAL, P2P, TUN, Codex, Windows, macOS, Linux, Android, PR/issue numbers, filenames) accurately. " +
      "Do not add leading bullets, type tags like [Fix], or commit hashes.";

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    timer?.unref?.();

    try {
      const res = await fetchImpl(effectiveEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cleanToken}`,
        },
        body: JSON.stringify({
          model: cleanModel,
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: JSON.stringify({ items: missingTexts }) },
          ],
        }),
        ...(controller ? { signal: controller.signal } : {}),
      });

      if (!res.ok) {
        log(`[preview-notes] WARN: translation API HTTP ${res.status}; keeping available dictionary/original titles.`);
      } else {
        const payload = await res.json();
        const content = payload?.choices?.[0]?.message?.content;
        const parsed = typeof content === "string" ? extractJsonObjectFromModelText(content) : content;
        if (!parsed || typeof parsed !== "object") {
          log("[preview-notes] WARN: translation API returned non-JSON payload; keeping available dictionary/original titles.");
        } else {
          for (const loc of TRANSLATE_TARGET_LOCALES) {
            const arr = parsed[loc];
            if (!Array.isArray(arr) || arr.length !== missingList.length) continue;
            missingList.forEach((origIdx, pos) => {
              const cleaned = String(arr[pos] || "")
                .trim()
                .replace(/^[-*]\s+/, "")
                .replace(/^\[[^\]]+\]\s*/, "")
                .replace(/\s*\([0-9a-f]{7,40}\)$/i, "")
                .trim();
              if (cleaned && !resolvedByLocale[loc][origIdx]) {
                resolvedByLocale[loc][origIdx] = cleaned;
              }
            });
          }
        }
      }
    } catch (err) {
      log(`[preview-notes] WARN: translation skipped (${err?.message || err}); keeping available dictionary/original titles.`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const nextNotesI18n = { ...(changelog.notesI18n || {}) };
  const nextMarkdownI18n = { ...(changelog.markdownI18n || {}) };
  const nextTechnicalMarkdownI18n = { ...(changelog.technicalMarkdownI18n || {}) };
  const nextGroupsI18n = { ...(changelog.groupsI18n || {}) };
  const nextHighlightsCleanI18n = { ...(changelog.highlightsCleanI18n || {}) };
  const upgradeFlags = {
    androidChanged: Boolean(changelog.androidChanged),
    hotDeltaEligible: changelog.hotDeltaEligible !== false,
  };
  const translatedLocales = [];

  for (const loc of TRANSLATE_TARGET_LOCALES) {
    const arr = resolvedByLocale[loc] || [];
    if (!arr.some(Boolean)) continue;

    const sep = loc === "zh" || loc === "zh-Hant" || loc === "ja" ? "：" : ": ";
    const mergedTexts = items.map((c, i) => arr[i] || String(c.text || "").trim());
    const cleanMergedTexts = mergedTexts.map((t) => cleanUserFacingNoteText(t) || t);
    nextNotesI18n[loc] = items.map((c, i) => {
      const lbl = COMMIT_TYPE_LABELS[c.type]?.[loc];
      const tag = lbl ? `[${lbl}] ` : "";
      const suffix = c.sha ? ` (${c.sha})` : "";
      return `${tag}${mergedTexts[i]}${suffix}`;
    });
    nextGroupsI18n[loc] = buildGroupedItems(items, cleanMergedTexts);
    nextHighlightsCleanI18n[loc] = buildCleanHighlights(items, cleanMergedTexts, 5);
    const structuredMd = buildStructuredMarkdownForLocale({
      lang: loc,
      items,
      cleanTexts: cleanMergedTexts,
      androidChanged: upgradeFlags.androidChanged,
      hotDeltaEligible: upgradeFlags.hotDeltaEligible,
    });
    const techMd =
      items
        .map((c, i) => {
          const lbl = COMMIT_TYPE_LABELS[c.type]?.[loc] || FALLBACK_CHANGE_LABELS[loc] || "Change";
          const scopePart = c.scope ? `(${c.scope})` : "";
          const shaLink = c.sha ? ` ([\`${c.sha}\`](${cleanRepo}/commit/${c.sha}))` : "";
          return `- **${lbl}${scopePart}**${sep}${mergedTexts[i]}${shaLink}`;
        })
        .join("\n") + "\n";
    nextTechnicalMarkdownI18n[loc] = techMd;
    nextMarkdownI18n[loc] =
      `${structuredMd}\n<details>\n<summary><b>${TECHNICAL_DETAILS_SUMMARY}</b></summary>\n\n${techMd.trim()}\n\n</details>\n`;
    translatedLocales.push(loc);
  }

  if (translatedLocales.length === 0) {
    return changelog;
  }

  log(`[preview-notes] Translated ${items.length} changelog item(s) into ${translatedLocales.length} locale(s): ${translatedLocales.join(", ")}`);
  return {
    ...changelog,
    notes: nextNotesI18n.en || changelog.notes,
    notesI18n: nextNotesI18n,
    groupsI18n: nextGroupsI18n,
    highlightsCleanI18n: nextHighlightsCleanI18n,
    markdown: nextMarkdownI18n.en || changelog.markdown,
    markdownI18n: nextMarkdownI18n,
    technicalMarkdownI18n: nextTechnicalMarkdownI18n,
    translatedLocales,
  };
}

function normalizePreviewTargets(rawTargets, fallbackTargets = []) {
  const order = ["android", "win", "mac", "linux", "npm"];
  const src = rawTargets !== null && rawTargets !== undefined && rawTargets !== ""
    ? rawTargets
    : fallbackTargets;
  if (Array.isArray(src)) {
    const set = new Set(src.map((t) => String(t || "").trim().toLowerCase()).filter((t) => order.includes(t)));
    return order.filter((t) => set.has(t));
  }
  const str = String(src || "").trim().toLowerCase();
  if (!str || str === "all") return [...order];
  const alias = { android: "android", apk: "android", win: "win", windows: "win", mac: "mac", macos: "mac", darwin: "mac", linux: "linux", npm: "npm", cli: "npm" };
  const set = new Set();
  for (const tok of str.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (tok === "all") return [...order];
    if (alias[tok]) set.add(alias[tok]);
  }
  return order.filter((t) => set.has(t));
}

function formatPreviewNoteBullet(rawItem, cleanRepo, lang) {
  let line = String(rawItem || "").trim();
  if (!line) return "";
  line = line.replace(/^[-*]\s+/, "");
  const sep = lang === "zh" || lang === "zh-Hant" || lang === "ja" ? "：" : ": ";
  // Convert trailing commit hash "(abcdef0)" to a clickable commit link when not already linked
  line = line.replace(/\(([0-9a-f]{7,40})\)$/i, (_, hash) => {
    const short = hash.slice(0, 7);
    return `([\`${short}\`](${cleanRepo}/commit/${hash}))`;
  });
  // Convert leading "[Tag] body" into "**Tag**: body" or "**Tag**：body"
  const tagMatch = line.match(/^\[([^\]]+)\]\s*(.+)$/);
  if (tagMatch) {
    return `- **${tagMatch[1].trim()}**${sep}${tagMatch[2].trim()}`;
  }
  return `- ${line}`;
}

function stripLeadingTagForCompare(arr) {
  return (Array.isArray(arr) ? arr : []).map((s) => String(s || "").replace(/^\[[^\]]+\]\s*/, "").trim());
}

function hasCustomTranslatedNotes(notesI18n) {
  if (!notesI18n || typeof notesI18n !== "object") return false;
  const zh = stripLeadingTagForCompare(notesI18n.zh);
  if (zh.length === 0) return false;
  const zhJoined = zh.join("\n");
  return RELEASE_LOCALE_ORDER.some((loc) => {
    if (loc === "zh") return false;
    const candidate = stripLeadingTagForCompare(notesI18n[loc]);
    return candidate.length > 0 && candidate.join("\n") !== zhJoined;
  });
}

/**
 * Build unified language-neutral download table + trilingual collapsible preview release notes
 * (English / Simplified Chinese / Japanese) aligned with stable release UX while hiding macOS ZIP.
 */
export function buildPreviewReleaseNotesMarkdown({
  variant = "",
  tagName = "",
  repoUrl = "https://github.com/ssesweb/local-mcp",
  versionMeta = {},
  commits = [],
  checksumLines = [],
  previewVersion = "",
  stage = "",
  archiveTag = "",
  sourceVersion = "",
  targets = null,
  shortSha = "",
  commitSha = "",
  buildTime = "",
  androidVersionCode = "",
  runNumber = "",
  runUrl = "",
  prevTag = "",
  changedFiles = [],
  androidChanged = null,
  hotDeltaEligible = null,
} = {}) {
  const cleanRepo = cleanRepoUrl(repoUrl);
  const cleanTag = String(tagName || "").trim();
  const resolvedVariant = variant
    ? String(variant).trim().toLowerCase()
    : cleanTag === "preview"
      ? "rolling"
      : "archive";
  const isRolling = resolvedVariant === "rolling";

  const pv = String(previewVersion || versionMeta?.version || cleanTag.replace(/^v/i, "") || "").trim();
  const archTag = String(archiveTag || versionMeta?.archiveTag || (pv ? `v${pv}` : cleanTag)).trim();
  const inferredStage = pv.match(/-(alpha|beta|rc)\./i)?.[1]?.toLowerCase() || "beta";
  const stg = String(stage || versionMeta?.stage || inferredStage).trim();
  const srcVer = String(sourceVersion || versionMeta?.sourceVersion || "").trim();
  const targetList = normalizePreviewTargets(targets, versionMeta?.targets);
  const targetsDisplay = targetList.length === 5 || targetList.length === 0 ? "all" : targetList.join(",");
  const hasBuiltTarget = (name) => isRolling || targetList.length === 0 || targetList.includes(name);

  const fullSha = String(commitSha || versionMeta?.commitSha || "").trim();
  const sSha = String(shortSha || versionMeta?.shortSha || (fullSha ? fullSha.slice(0, 7) : "")).trim();
  const bTime = String(buildTime || versionMeta?.buildTime || "").trim();
  const aCode = String(androidVersionCode || versionMeta?.androidVersionCode || "").trim();
  const rNum = String(runNumber || "").trim();
  const rUrl = String(runUrl || "").trim();

  const dlBase = isRolling
    ? `${cleanRepo}/releases/download/preview`
    : `${cleanRepo}/releases/download/${archTag}`;
  const sumsName = isRolling ? "SHA256SUMS-preview.txt" : "SHA256SUMS.txt";

  const lines = [];

  // Top: Language-neutral concise download table for end users (explicitly excludes macOS ZIP)
  lines.push("| Platform | Artifact / Command |");
  lines.push("| :--- | :--- |");
  if (hasBuiltTarget("android")) {
    const apkName = isRolling ? "LocalMCP-android-preview.apk" : `LocalMCP-${pv}-android.apk`;
    lines.push(`| **Android** | [**${apkName}**](${dlBase}/${apkName}) |`);
  }
  if (hasBuiltTarget("win")) {
    const msiName = isRolling ? "LocalMCP-preview-win-x64.msi" : `LocalMCP-${pv}-win-x64.msi`;
    const zipName = isRolling ? "LocalMCP-preview-win-x64-portable.zip" : `LocalMCP-${pv}-win-x64-portable.zip`;
    lines.push(`| **Windows x64 (MSI)** | [**${msiName}**](${dlBase}/${msiName}) |`);
    lines.push(`| **Windows x64 (Portable)** | [**${zipName}**](${dlBase}/${zipName}) |`);
  }
  if (hasBuiltTarget("mac")) {
    const dmgName = isRolling ? "LocalMCP-preview-mac-arm64.dmg" : `LocalMCP-${pv}-mac-arm64.dmg`;
    lines.push(`| **macOS Apple Silicon (DMG)** | [**${dmgName}**](${dlBase}/${dmgName}) |`);
  }
  if (hasBuiltTarget("linux") && (!isRolling || versionMeta?.downloads?.linuxAppImage)) {
    const app = isRolling ? "LocalMCP-preview-linux-x64.AppImage" : `LocalMCP-${pv}-linux-x64.AppImage`;
    const deb = isRolling ? "LocalMCP-preview-linux-x64.deb" : `LocalMCP-${pv}-linux-x64.deb`;
    lines.push(`| **Linux x64 (AppImage)** | [**${app}**](${dlBase}/${app}) |`);
    lines.push(`| **Linux x64 (deb)** | [**${deb}**](${dlBase}/${deb}) |`);
  }
  if (hasBuiltTarget("npm")) {
    const npmCmd = isRolling
      ? "`npx localmcp-cli@preview` / `npm i -g localmcp-cli@preview`"
      : `\`npx localmcp-cli@${pv}\` / \`npx localmcp-cli@preview\``;
    lines.push(`| **Linux / CLI (npm \`@preview\`)** | ${npmCmd} |`);
  }
  lines.push(`| **Checksums** | [**${sumsName}**](${dlBase}/${sumsName}) |`);
  lines.push("");

  // Resolve structured user-facing changelog sections and collapsible technical commit details
  const commitList = Array.isArray(commits) ? commits : [];
  const effectiveAndroidChanged =
    typeof androidChanged === "boolean"
      ? androidChanged
      : typeof versionMeta?.androidChanged === "boolean"
        ? versionMeta.androidChanged
        : null;
  const effectiveHotDeltaEligible =
    typeof hotDeltaEligible === "boolean"
      ? hotDeltaEligible
      : typeof versionMeta?.hotDeltaEligible === "boolean"
        ? versionMeta.hotDeltaEligible
        : null;
  const generatedChangelog = commitList.length > 0
    ? buildPreviewChangelogNotes({
        commits: commitList,
        previewVersion: pv,
        shortSha: sSha,
        builtTargets: targetList,
        prevTag,
        repoUrl: cleanRepo,
        changedFiles,
        androidChanged: effectiveAndroidChanged,
        hotDeltaEligible: effectiveHotDeltaEligible,
      })
    : null;
  const resolvedUpgradeFlags = detectUpgradeFlags({
    changedFiles,
    androidChanged: effectiveAndroidChanged ?? generatedChangelog?.androidChanged ?? null,
    hotDeltaEligible: effectiveHotDeltaEligible ?? generatedChangelog?.hotDeltaEligible ?? null,
    commits: generatedChangelog?.rawCommits || commitList,
  });

  const metaNotesI18n = versionMeta?.notesI18n;
  const hasMetaNotes =
    (Array.isArray(metaNotesI18n?.zh) && metaNotesI18n.zh.length > 0) ||
    (Array.isArray(metaNotesI18n?.en) && metaNotesI18n.en.length > 0) ||
    (Array.isArray(versionMeta?.notes) && versionMeta.notes.length > 0);
  const preferMetaNotes = !generatedChangelog || hasCustomTranslatedNotes(metaNotesI18n) || hasMetaNotes;

  const getLangRawList = (lang) => {
    const rawList = Array.isArray(metaNotesI18n?.[lang]) && metaNotesI18n[lang].length > 0
      ? metaNotesI18n[lang]
      : Array.isArray(metaNotesI18n?.zh) && metaNotesI18n.zh.length > 0
        ? metaNotesI18n.zh
        : Array.isArray(versionMeta?.notes) && versionMeta.notes.length > 0
          ? versionMeta.notes
          : [];
    return rawList;
  };

  const getLangStructuredLines = (lang) => {
    if (!preferMetaNotes && generatedChangelog?.markdownI18n?.[lang]) {
      return generatedChangelog.markdownI18n[lang]
        .split(/<details\b[^>]*>\s*<summary[^>]*>(?:<b>)?\s*(?:完整提交明细|完整提交明細|Technical Details)/i)[0]
        .trim()
        .split(/\r?\n/);
    }
    const rawList = getLangRawList(lang);
    if (rawList.length > 0) {
      const parsedItems = rawList.map((item) => parseRawNoteToCommitItem(item)).filter(Boolean);
      if (parsedItems.length > 0) {
        const md = buildStructuredMarkdownForLocale({
          lang,
          items: parsedItems,
          cleanTexts: parsedItems.map((p) => p.text),
          androidChanged: resolvedUpgradeFlags.androidChanged,
          hotDeltaEligible: resolvedUpgradeFlags.hotDeltaEligible,
        });
        return md.trim().split(/\r?\n/);
      }
      return rawList.map((item) => formatPreviewNoteBullet(item, cleanRepo, lang)).filter(Boolean);
    }
    if (generatedChangelog?.markdownI18n?.[lang]) {
      return generatedChangelog.markdownI18n[lang].trim().split(/\r?\n/);
    }
    const fallback = buildPreviewChangelogNotes({
      commits: [],
      previewVersion: pv,
      shortSha: sSha,
      builtTargets: targetList,
      prevTag,
      repoUrl: cleanRepo,
      changedFiles,
      androidChanged: resolvedUpgradeFlags.androidChanged,
      hotDeltaEligible: resolvedUpgradeFlags.hotDeltaEligible,
    });
    return fallback.markdownI18n[lang].trim().split(/\r?\n/);
  };

  const getLangTechnicalBullets = (lang) => {
    if (!preferMetaNotes && generatedChangelog?.technicalMarkdownI18n?.[lang]) {
      return generatedChangelog.technicalMarkdownI18n[lang].trim().split(/\r?\n/).filter(Boolean);
    }
    const rawList = getLangRawList(lang);
    if (rawList.length > 0) {
      return rawList.map((item) => formatPreviewNoteBullet(item, cleanRepo, lang)).filter(Boolean);
    }
    if (generatedChangelog?.technicalMarkdownI18n?.[lang]) {
      return generatedChangelog.technicalMarkdownI18n[lang].trim().split(/\r?\n/).filter(Boolean);
    }
    return [];
  };

  const archiveUrl = `${cleanRepo}/releases/tag/${archTag}`;
  const commitLink = sSha ? `[\`${sSha}\`](${cleanRepo}/commit/${fullSha || sSha})` : "";
  const runLabel = rNum ? `Actions #${rNum}` : "GitHub Actions";

  const allPreviewLocaleConfigs = [
    {
      lang: "en",
      summaryTitle: "English — Preview Notes & Changelog",
      notice: isRolling
        ? `> **Rolling Preview Channel** — Fixed entry pointing to the latest phased pre-release ([\`${archTag}\`](${archiveUrl}), targets: \`${targetsDisplay}\`). Untouched platforms retain their latest valid preview artifacts. Does **not** affect stable \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""} downloads or stable auto-updates.`
        : `> **SemVer 2.0 Phased Pre-release (\`${archTag}\`)** — Immutable archive build for the \`${stg}\` stage (targets: \`${targetsDisplay}\`). Does **not** affect stable \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""}.`,
      versionLabel: `- **Preview Version**: \`${pv}\` (stage: \`${stg}\`, targets: \`${targetsDisplay}\`${isRolling ? `, archive: [\`${archTag}\`](${archiveUrl})` : ""})`,
      androidLabel: `- **Android versionCode**: \`${aCode}\``,
      commitLabel: `- **Commit SHA**: ${commitLink}${fullSha ? ` (\`${fullSha}\`)` : ""}`,
      buildTimeLabel: `- **Build Time**: \`${bTime}\``,
      runLabelLine: `- **Workflow Run**: [${runLabel}](${rUrl})`,
    },
    {
      lang: "zh",
      summaryTitle: "简体中文 — 预览版说明与更新内容",
      notice: isRolling
        ? `> **滚动预览通道（Rolling Preview）** — 固定指向最新分阶段预发布版本（[\`${archTag}\`](${archiveUrl})，本次构建端：\`${targetsDisplay}\`）。未重新构建的平台保留同通道最新有效产物，**不会**影响正式版 \`latest\`${srcVer ? `（\`v${srcVer}\`）` : ""}下载或正式版自动更新。`
        : `> **SemVer 2.0 分阶段预发布归档（\`${archTag}\`）** — \`${stg}\` 阶段不可变归档构建（构建端：\`${targetsDisplay}\`），**不会**影响正式版 \`latest\`${srcVer ? `（\`v${srcVer}\`）` : ""}。`,
    },
    {
      lang: "zh-Hant",
      summaryTitle: "繁體中文 — 預覽版說明與更新內容",
      notice: isRolling
        ? `> **滾動預覽通道（Rolling Preview）** — 固定指向最新分階段預發布版本（[\`${archTag}\`](${archiveUrl})，本次建置端：\`${targetsDisplay}\`）。未重新建置的平台保留同通道最新有效產物，**不會**影響正式版 \`latest\`${srcVer ? `（\`v${srcVer}\`）` : ""}下載或正式版自動更新。`
        : `> **SemVer 2.0 分階段預發布歸檔（\`${archTag}\`）** — \`${stg}\` 階段不可變歸檔建置（建置端：\`${targetsDisplay}\`），**不會**影響正式版 \`latest\`${srcVer ? `（\`v${srcVer}\`）` : ""}。`,
    },
    {
      lang: "ja",
      summaryTitle: "日本語 — プレビュー版案内・更新内容",
      notice: isRolling
        ? `> **ローリングプレビューチャンネル（Rolling Preview）** — 最新の段階的プレリリース（[\`${archTag}\`](${archiveUrl})、対象：\`${targetsDisplay}\`）を指します。今回未ビルドのプラットフォームは最新の有効なプレビュー版を維持し、安定版 \`latest\`${srcVer ? `（\`v${srcVer}\`）` : ""}や通常版自動更新には影響しません。`
        : `> **SemVer 2.0 段階的プレリリースアーカイブ（\`${archTag}\`）** — \`${stg}\` 段階の不変アーカイブビルドです（対象：\`${targetsDisplay}\`）。安定版 \`latest\`${srcVer ? `（\`v${srcVer}\`）` : ""}には影響しません。`,
    },
    {
      lang: "es",
      summaryTitle: "Español — Notas de vista previa y cambios",
      notice: isRolling
        ? `> **Canal de vista previa continuo** — Apunta siempre a la última prelanzamiento ([\`${archTag}\`](${archiveUrl}), destinos: \`${targetsDisplay}\`). No afecta a las descargas estables \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""}.`
        : `> **Prelanzamiento SemVer 2.0 (\`${archTag}\`)** — Compilación archivada inmutable para la fase \`${stg}\` (destinos: \`${targetsDisplay}\`). No afecta a \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""}.`,
    },
    {
      lang: "ko",
      summaryTitle: "한국어 — 프리뷰 안내 및 변경 사항",
      notice: isRolling
        ? `> **롤링 프리뷰 채널** — 최신 단계별 프리릴리스([\`${archTag}\`](${archiveUrl}), 대상: \`${targetsDisplay}\`)를 가리킵니다. 정식 버전 \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""}에는 영향을 주지 않습니다.`
        : `> **SemVer 2.0 단계별 프리릴리스 (\`${archTag}\`)** — \`${stg}\` 단계 불변 아카이브 빌드입니다(대상: \`${targetsDisplay}\`). 정식 버전 \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""}에는 영향을 주지 않습니다.`,
    },
    {
      lang: "fr",
      summaryTitle: "Français — Notes d'aperçu et changements",
      notice: isRolling
        ? `> **Canal d'aperçu continu** — Pointe vers la dernière préversion ([\`${archTag}\`](${archiveUrl}), cibles : \`${targetsDisplay}\`). N'affecte pas la version stable \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""}.`
        : `> **Préversion SemVer 2.0 (\`${archTag}\`)** — Archive immuable pour la phase \`${stg}\` (cibles : \`${targetsDisplay}\`). N'affecte pas \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""}.`,
    },
    {
      lang: "de",
      summaryTitle: "Deutsch — Vorschauhinweise & Änderungen",
      notice: isRolling
        ? `> **Fortlaufender Vorschaukanal** — Verweist stets auf die neueste Vorabversion ([\`${archTag}\`](${archiveUrl}), Ziele: \`${targetsDisplay}\`). Beeinflusst die stabile Version \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""} nicht.`
        : `> **SemVer 2.0 Vorabversion (\`${archTag}\`)** — Unveränderliches Archiv für die Phase \`${stg}\` (Ziele: \`${targetsDisplay}\`). Beeinflusst \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""} nicht.`,
    },
    {
      lang: "pt",
      summaryTitle: "Português — Notas da prévia e alterações",
      notice: isRolling
        ? `> **Canal de prévia contínua** — Aponta sempre para o pré-lançamento mais recente ([\`${archTag}\`](${archiveUrl}), alvos: \`${targetsDisplay}\`). Não afeta a versão estável \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""}.`
        : `> **Pré-lançamento SemVer 2.0 (\`${archTag}\`)** — Compilação arquivada imutável para a fase \`${stg}\` (alvos: \`${targetsDisplay}\`). Não afeta \`latest\`${srcVer ? ` (\`v${srcVer}\`)` : ""}.`,
    },
  ];

  const zhRawCompare = stripLeadingTagForCompare(metaNotesI18n?.zh).join("\n");
  const localeConfigs = allPreviewLocaleConfigs.filter((cfg) => {
    if (CORE_RELEASE_LOCALES.has(cfg.lang)) return true;
    const rawItems = metaNotesI18n?.[cfg.lang];
    if (!Array.isArray(rawItems) || rawItems.length === 0) return false;
    const compared = stripLeadingTagForCompare(rawItems).join("\n");
    return Boolean(compared) && (!zhRawCompare || compared !== zhRawCompare);
  });

  localeConfigs.forEach((cfg, idx) => {
    if (idx > 0) lines.push("");
    lines.push("<details>");
    lines.push(`<summary><b>${cfg.summaryTitle}</b></summary>`);
    lines.push("");
    lines.push(cfg.notice);
    lines.push("");
    lines.push(...getLangStructuredLines(cfg.lang));
    lines.push("");
    lines.push("</details>");
  });

  // Full lossless raw commit traceability block (collapsed by default)
  const techLines = [];
  const seenTech = new Set();
  const seenRawShas = new Set();
  for (const cfg of localeConfigs) {
    if (!CORE_RELEASE_LOCALES.has(cfg.lang)) continue;
    for (const bullet of getLangTechnicalBullets(cfg.lang)) {
      if (!bullet || seenTech.has(bullet)) continue;
      seenTech.add(bullet);
      const shaHit = bullet.match(/commit\/([0-9a-f]{7,40})/i);
      if (shaHit) seenRawShas.add(shaHit[1].slice(0, 7).toLowerCase());
      techLines.push(bullet);
    }
  }
  for (const rc of generatedChangelog?.rawCommits || []) {
    const shortHash = String(rc?.sha || "").slice(0, 7).toLowerCase();
    if (shortHash && seenRawShas.has(shortHash)) continue;
    const rawLine = shortHash
      ? `- [\`${shortHash}\`](${cleanRepo}/commit/${rc.sha}) ${stripBomAndTrim(rc.subject || rc.text)}`
      : `- ${stripBomAndTrim(rc.subject || rc.text)}`;
    if (rawLine && !seenTech.has(rawLine)) {
      seenTech.add(rawLine);
      techLines.push(rawLine);
    }
  }
  if (techLines.length > 0) {
    lines.push("");
    lines.push("<details>");
    lines.push(`<summary><b>${TECHNICAL_DETAILS_SUMMARY}</b></summary>`);
    lines.push("");
    lines.push(...techLines);
    lines.push("");
    lines.push("</details>");
  }

  const metaLines = [
    localeConfigs[0].versionLabel,
    ...(aCode && hasBuiltTarget("android") ? [localeConfigs[0].androidLabel] : []),
    ...(commitLink ? [localeConfigs[0].commitLabel] : []),
    ...(bTime ? [localeConfigs[0].buildTimeLabel] : []),
    ...(rUrl ? [localeConfigs[0].runLabelLine] : []),
  ];
  if (metaLines.length > 0) {
    lines.push("");
    lines.push("<details>");
    lines.push("<summary><b>Build Metadata</b></summary>");
    lines.push("");
    lines.push(...metaLines);
    lines.push("");
    lines.push("</details>");
  }

  const cleanSums = (Array.isArray(checksumLines) ? checksumLines : [])
    .map((l) => String(l || "").trim())
    .filter(Boolean);
  if (cleanSums.length > 0) {
    lines.push("");
    lines.push("<details>");
    lines.push(`<summary><b>SHA-256 Checksums (${sumsName})</b></summary>`);
    lines.push("");
    lines.push("```text");
    for (const s of cleanSums) {
      lines.push(s);
    }
    lines.push("```");
    lines.push("");
    lines.push("</details>");
  }

  return lines.join("\n") + "\n";
}

function parseArgs(argv) {
  const opts = {
    mode: "stable",
    variant: "",
    tag: "",
    sums: "",
    out: "",
    versionJson: path.join(ROOT, "version.json"),
    packageJson: path.join(ROOT, "package.json"),
    commitsFile: "",
    previewVersion: "",
    stage: "",
    archiveTag: "",
    sourceVersion: "",
    targets: "",
    shortSha: "",
    commitSha: "",
    buildTime: "",
    androidVersionCode: "",
    runNumber: "",
    runUrl: "",
    prevTag: "",
    repoUrl: "",
    changedFiles: "",
    androidChanged: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === "--variant" && argv[i + 1]) opts.variant = argv[++i];
    else if (arg === "--tag" && argv[i + 1]) opts.tag = argv[++i];
    else if (arg === "--sums" && argv[i + 1]) opts.sums = argv[++i];
    else if (arg === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (arg === "--version-json" && argv[i + 1]) opts.versionJson = argv[++i];
    else if (arg === "--commits-file" && argv[i + 1]) opts.commitsFile = argv[++i];
    else if (arg === "--preview-version" && argv[i + 1]) opts.previewVersion = argv[++i];
    else if (arg === "--stage" && argv[i + 1]) opts.stage = argv[++i];
    else if (arg === "--archive-tag" && argv[i + 1]) opts.archiveTag = argv[++i];
    else if (arg === "--source-version" && argv[i + 1]) opts.sourceVersion = argv[++i];
    else if (arg === "--targets" && argv[i + 1]) opts.targets = argv[++i];
    else if (arg === "--short-sha" && argv[i + 1]) opts.shortSha = argv[++i];
    else if (arg === "--commit-sha" && argv[i + 1]) opts.commitSha = argv[++i];
    else if (arg === "--build-time" && argv[i + 1]) opts.buildTime = argv[++i];
    else if (arg === "--android-version-code" && argv[i + 1]) opts.androidVersionCode = argv[++i];
    else if (arg === "--run-number" && argv[i + 1]) opts.runNumber = argv[++i];
    else if (arg === "--run-url" && argv[i + 1]) opts.runUrl = argv[++i];
    else if (arg === "--prev-tag" && argv[i + 1]) opts.prevTag = argv[++i];
    else if (arg === "--repo-url" && argv[i + 1]) opts.repoUrl = argv[++i];
    else if (arg === "--changed-files" && argv[i + 1]) opts.changedFiles = argv[++i];
    else if (arg === "--android-changed") {
      const next = argv[i + 1];
      if (next === "true" || next === "false") {
        opts.androidChanged = next === "true";
        i += 1;
      } else {
        opts.androidChanged = true;
      }
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = existsSync(opts.packageJson) ? JSON.parse(readFileSync(opts.packageJson, "utf8")) : {};
  const vj = existsSync(opts.versionJson) ? JSON.parse(readFileSync(opts.versionJson, "utf8")) : {};
  const repoUrl = opts.repoUrl || pkg.repository?.url || "https://github.com/ssesweb/local-mcp";
  const checksumLines = opts.sums && existsSync(opts.sums)
    ? readFileSync(opts.sums, "utf8").split(/\r?\n/)
    : [];

  let tagName = opts.tag;
  let md = "";
  if (String(opts.mode || "").toLowerCase() === "preview") {
    tagName = tagName || (opts.variant === "archive" ? vj.archiveTag || `v${vj.version || ""}` : "preview");
    const commits = opts.commitsFile && existsSync(opts.commitsFile)
      ? JSON.parse(readFileSync(opts.commitsFile, "utf8"))
      : [];
    let changedFiles = [];
    if (opts.changedFiles && existsSync(opts.changedFiles)) {
      const rawChanged = readFileSync(opts.changedFiles, "utf8").trim();
      if (rawChanged.startsWith("[")) {
        try {
          const parsedChanged = JSON.parse(rawChanged);
          if (Array.isArray(parsedChanged)) changedFiles = parsedChanged;
        } catch {}
      } else {
        changedFiles = rawChanged.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      }
    }
    md = buildPreviewReleaseNotesMarkdown({
      variant: opts.variant,
      tagName,
      repoUrl,
      versionMeta: vj,
      commits: Array.isArray(commits) ? commits : [],
      checksumLines,
      previewVersion: opts.previewVersion,
      stage: opts.stage,
      archiveTag: opts.archiveTag,
      sourceVersion: opts.sourceVersion,
      targets: opts.targets || null,
      shortSha: opts.shortSha,
      commitSha: opts.commitSha,
      buildTime: opts.buildTime,
      androidVersionCode: opts.androidVersionCode,
      runNumber: opts.runNumber,
      runUrl: opts.runUrl,
      prevTag: opts.prevTag,
      changedFiles,
      androidChanged: opts.androidChanged,
    });
  } else {
    tagName = tagName || `v${pkg.version || vj.version || "0.1.0"}`;
    md = buildReleaseNotesMarkdown({
      tagName,
      repoUrl,
      versionMeta: vj,
      checksumLines,
    });
  }

  if (opts.out) {
    writeFileSync(opts.out, md, "utf8");
    console.log(`Wrote formatted trilingual release notes for ${tagName} to ${opts.out}`);
  } else {
    process.stdout.write(md);
  }
}
