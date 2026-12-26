/*
 * Adapted from stablyai/orca (src/renderer/src/components/right-sidebar/RightSidebar.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FileCode2,
  Folder,
  GitBranch,
  GitCommit,
  Globe,
  Loader2,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  Save,
  Square,
  Terminal,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { downloadViaNative } from "@/lib/mobile-shell";
import { useApp, type WorkbenchKind } from "@/state/store";
import { EngineIcon } from "@/lib/assets-bridge";
import { inferLanguageFromPath, tokenizeCodeLine } from "@/lib/syntax";
import { parseAnsiSegments } from "@/lib/ansi";
import { safeBrowserUrl, safeImageUrl } from "@/lib/url-safety";
import { AuthImage } from "@/components/common/AuthImage";
import { MarkdownRenderer } from "@/components/chat/MarkdownRenderer";

interface TreeEntry {
  name: string;
  path: string;
  absPath: string;
  type: "file" | "directory";
}

interface DiffFileItem {
  path: string;
  code?: string;
  status?: string;
  added?: number;
  removed?: number;
  patch?: string;
  diff?: string;
}

interface CommitItem {
  hash: string;
  shortHash?: string;
  message?: string;
  subject?: string;
  author?: string;
  date?: string;
  timestamp?: number;
}

function splitUnifiedDiffByFile(rawDiff: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!rawDiff || !rawDiff.trim()) return map;
  const blocks = rawDiff.split(/(?=^diff --git )/m);
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const headerMatch = trimmed.match(/^diff --git a\/(.+?) b\/(.+?)$/m);
    if (headerMatch?.[2]) {
      const key = headerMatch[2].replace(/^"|"$/g, "");
      const prev = map.get(key);
      map.set(key, prev ? `${prev}\n${trimmed}` : trimmed);
    }
  }
  return map;
}

interface ShellSessionItem {
  id: string;
  title?: string;
  status?: string;
  cwd?: string;
}

function EditorPanel() {
  const { copy } = useI18n();
  const app = useApp();
  const [treeEntries, setTreeEntries] = useState<TreeEntry[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeOpen, setTreeOpen] = useState(true);
  const [saving, setSaving] = useState(false);

  const cwd = app.activeSessionDetail?.cwd || app.bootstrap?.allowedRoots?.[0] || "";
  const activeTab = app.openFiles.find((f) => f.path === app.activeFilePath) || null;
  const highlightRef = useRef<HTMLDivElement | null>(null);

  const loadTree = async () => {
    if (!cwd) {
      setTreeEntries([]);
      return;
    }
    setTreeLoading(true);
    try {
      const qs = new URLSearchParams({ cwd });
      const res = await app.api.requestJson<{ entries?: TreeEntry[]; items?: TreeEntry[]; files?: TreeEntry[] }>(
        `/api/ui/workspace/files?${qs.toString()}`
      );
      if (res.ok && res.data) {
        const list = Array.isArray(res.data.entries)
          ? res.data.entries
          : Array.isArray(res.data.items)
            ? res.data.items
            : Array.isArray(res.data.files)
              ? res.data.files
              : [];
        setTreeEntries(list.map((raw) => {
          const rec = raw as unknown as Record<string, unknown>;
          const abs = String(rec.path || "");
          const rel = String(rec.relPath || rec.name || abs);
          const isDirectory = rec.kind === "dir" || Boolean(rec.isDir) || rec.type === "directory";
          return {
            name: String(rec.name || rel || abs),
            path: rel,
            absPath: abs || rel,
            type: isDirectory ? "directory" : "file",
          };
        }));
      }
    } finally {
      setTreeLoading(false);
    }
  };

  useEffect(() => {
    void loadTree();
  }, [cwd]);

  useEffect(() => {
    if (activeTab?.highlightLine && highlightRef.current) {
      highlightRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [activeTab?.highlightLine, activeTab?.path, activeTab?.loading]);

  const codeLines = useMemo(
    () => (activeTab ? activeTab.content.split("\n") : []),
    [activeTab?.content]
  );

  const lang = activeTab ? inferLanguageFromPath(activeTab.path) : "text";
  const canPreview = lang === "markdown";

  const handleSave = async () => {
    if (!activeTab || activeTab.dirtyContent === undefined) return;
    setSaving(true);
    try {
      const res = await app.api.requestJson("/api/ui/workspace/file", {
        method: "POST",
        body: JSON.stringify({ cwd, path: activeTab.absPath || activeTab.path, content: activeTab.dirtyContent }),
      });
      if (res.ok) {
        app.updateFileTab(activeTab.path, {
          content: activeTab.dirtyContent,
          dirtyContent: undefined,
          previewMode: "source",
        });
        app.pushToast(copy.workbench.filesSavedToast, "success");
      } else {
        app.pushToast(copy.workbench.filesSaveFailed, "error");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Open File Tabs */}
      {app.openFiles.length > 0 ? (
        <div className="orca-scrollbar flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border bg-muted/35 px-1">
          {app.openFiles.map((file) => {
            const selected = file.path === app.activeFilePath;
            return (
              <div
                key={file.path}
                role="tab"
                tabIndex={0}
                onClick={() => app.setActiveFilePath(file.path)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") app.setActiveFilePath(file.path);
                }}
                className={`group flex h-6 max-w-[160px] shrink-0 cursor-pointer items-center gap-1 rounded px-2 text-[12px] ${
                  selected
                    ? "bg-background font-medium text-foreground shadow-2xs"
                    : "text-muted-foreground hover:bg-background/50 hover:text-foreground"
                }`}
              >
                <FileCode2 className="size-3 shrink-0" />
                <span className="truncate">{file.name}</span>
                <button
                  type="button"
                  aria-label={copy.workbench.closeTab}
                  onClick={(e) => {
                    e.stopPropagation();
                    app.closeFileTab(file.path);
                  }}
                  className="inline-flex size-4 items-center justify-center rounded opacity-60 hover:bg-foreground/10 hover:opacity-100"
                >
                  <X className="size-2.5" />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* File Tree / Editor Split */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center justify-between border-b border-border px-2.5 py-1.5 text-[11.5px] text-muted-foreground">
          <button
            type="button"
            onClick={() => setTreeOpen((v) => !v)}
            className="flex min-w-0 items-center gap-1 font-mono hover:text-foreground"
          >
            {treeOpen ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
            <span className="truncate">{activeTab?.path || cwd || copy.workbench.tabFiles}</span>
          </button>
          <div className="flex shrink-0 items-center gap-1">
            {activeTab && canPreview ? (
              <div className="flex rounded bg-muted p-0.5 text-[11px]">
                {(["preview", "source"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => app.updateFileTab(activeTab.path, { previewMode: m })}
                    className={`rounded px-1.5 py-0.5 ${
                      activeTab.previewMode === m ? "bg-background text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {m === "preview" ? copy.workbench.modePreview : copy.workbench.modeSource}
                  </button>
                ))}
              </div>
            ) : null}
            {activeTab && app.capabilities.writes ? (
              activeTab.previewMode === "edit" ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  className="inline-flex h-6 items-center gap-1 rounded bg-primary px-2 text-[11px] font-medium text-primary-foreground"
                >
                  <Save className="size-3" />
                  <span>{copy.workbench.filesSave}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    app.updateFileTab(activeTab.path, {
                      previewMode: "edit",
                      dirtyContent: activeTab.content,
                    })
                  }
                  className="rounded border border-border px-1.5 py-0.5 text-[11px] hover:bg-accent"
                >
                  {copy.workbench.filesEdit}
                </button>
              )
            ) : null}
            <button
              type="button"
              onClick={() => void loadTree()}
              aria-label={copy.workbench.filesRefresh}
              className="inline-flex size-6 items-center justify-center rounded hover:bg-accent"
            >
              <RefreshCw className={`size-3 ${treeLoading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {treeOpen ? (
          <div
            className={`orca-scrollbar overflow-y-auto px-1.5 py-1 ${
              activeTab ? "max-h-44 shrink-0 border-b border-border" : "min-h-0 flex-1"
            }`}
          >
            {treeEntries.length === 0 ? (
              <div className="px-2 py-2 text-[12px] text-muted-foreground">{copy.workbench.filesEmpty}</div>
            ) : (
              treeEntries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => {
                    if (entry.type === "file") {
                      void app.openFileInWorkbench(entry.absPath || entry.path);
                      setTreeOpen(false);
                    }
                  }}
                  className={`flex w-full items-center gap-1.5 rounded px-2 py-1 text-left font-mono text-[12px] ${
                    entry.absPath === app.activeFilePath || entry.path === app.activeFilePath
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                  }`}
                >
                  {entry.type === "directory" ? (
                    <Folder className="size-3.5 shrink-0 opacity-75" />
                  ) : (
                    <FileCode2 className="size-3.5 shrink-0 opacity-75" />
                  )}
                  <span className="truncate">{entry.path || entry.name}</span>
                </button>
              ))
            )}
          </div>
        ) : null}

        {/* Active File Viewer */}
        {activeTab ? (
          <div className="orca-scrollbar min-h-0 flex-1 overflow-auto bg-(--editor-surface)">
          {!activeTab ? (
            <div className="flex h-full items-center justify-center p-6 text-center text-[12.5px] text-muted-foreground">
              {copy.workbench.launcherRecentFiles}
            </div>
          ) : activeTab.loading ? (
            <div className="flex items-center justify-center py-12 text-muted-foreground">
              <Loader2 className="mr-2 size-4 animate-spin" />
              <span>{copy.workbench.filesLoading}</span>
            </div>
          ) : activeTab.error ? (
            <div className="p-4 text-[12.5px] text-destructive">{activeTab.error}</div>
          ) : activeTab.previewMode === "edit" ? (
            <textarea
              value={activeTab.dirtyContent ?? activeTab.content}
              onChange={(e) => app.updateFileTab(activeTab.path, { dirtyContent: e.target.value })}
              className="h-full w-full resize-none bg-transparent p-3 font-mono text-[12.5px] leading-relaxed text-foreground outline-none"
            />
          ) : activeTab.isImage && activeTab.imageUrl ? (
            (() => {
              const resolvedImgUrl = safeImageUrl(activeTab.imageUrl, app.api.getOrigin());
              return (
                <div className="flex flex-col items-center gap-3 p-4">
                  <AuthImage
                    src={resolvedImgUrl}
                    alt={activeTab.name}
                    className="max-h-[60vh] rounded border border-border object-contain"
                  />
                  {resolvedImgUrl ? (
                    <a
                      href={resolvedImgUrl}
                      download={activeTab.name}
                      onClick={(e) => {
                        if (app.isAndroidShell) {
                          e.preventDefault();
                          downloadViaNative(resolvedImgUrl, activeTab.name);
                        }
                      }}
                      className="inline-flex h-8 items-center gap-1.5 rounded border border-border px-3 text-[12px] hover:bg-accent"
                    >
                      <Download className="size-3.5" />
                      <span>{copy.workbench.filesDownloadOriginal}</span>
                    </a>
                  ) : null}
                </div>
              );
            })()
          ) : activeTab.previewMode === "preview" && lang === "markdown" ? (
            <div className="p-4">
              <MarkdownRenderer text={activeTab.content} />
            </div>
          ) : (
            <div className="py-2 font-mono text-[12px] leading-[1.55]">
              {codeLines.map((line, i) => {
                const lineNum = activeTab.startLine + i;
                const isHl = activeTab.highlightLine === lineNum;
                return (
                  <div
                    key={lineNum}
                    ref={isHl ? highlightRef : undefined}
                    className={`flex px-2 ${
                      isHl ? "bg-[#eab308]/18" : "hover:bg-foreground/[0.03]"
                    }`}
                  >
                    <span className="tabular-nums mr-3 inline-block w-9 shrink-0 select-none text-right text-muted-foreground/60">
                      {lineNum}
                    </span>
                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-words pr-3">
                      {tokenizeCodeLine(line, lang).map((tok, j) =>
                        tok.cls ? (
                          <span key={j} className={tok.cls}>
                            {tok.text}
                          </span>
                        ) : (
                          <React.Fragment key={j}>{tok.text}</React.Fragment>
                        )
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function GitDiffPanel() {
  const { copy } = useI18n();
  const app = useApp();
  const [subTab, setSubTab] = useState<"changes" | "commits">("changes");
  const [files, setFiles] = useState<DiffFileItem[]>([]);
  const [commits, setCommits] = useState<CommitItem[]>([]);
  const [rawDiff, setRawDiff] = useState("");
  const [loading, setLoading] = useState(false);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const cwd = app.activeSessionDetail?.cwd || app.bootstrap?.allowedRoots?.[0] || "";

  const loadDiff = async () => {
    if (!cwd) {
      setFiles([]);
      setCommits([]);
      setRawDiff("");
      return;
    }
    setLoading(true);
    try {
      const qs = `?cwd=${encodeURIComponent(cwd)}`;
      const res = await app.api.requestJson<{
        files?: DiffFileItem[];
        changes?: DiffFileItem[];
        diff?: string;
        unstaged?: string;
        staged?: string;
        commits?: CommitItem[];
      }>(`/api/ui/workspace/diff${qs}`);
      if (res.ok && res.data) {
        const combinedDiff = [res.data.staged || "", res.data.unstaged || "", res.data.diff || ""]
          .filter(Boolean)
          .join("\n");
        const patchMap = splitUnifiedDiffByFile(combinedDiff);
        const rawList = Array.isArray(res.data.files)
          ? res.data.files
          : Array.isArray(res.data.changes)
            ? res.data.changes
            : [];
        setFiles(
          rawList.map((f) => {
            const existingPatch = f.patch || f.diff || "";
            const normKey = f.path.replace(/\\/g, "/");
            return {
              ...f,
              patch: existingPatch || patchMap.get(normKey) || patchMap.get(f.path) || "",
            };
          })
        );
        setRawDiff(String(res.data.diff || res.data.unstaged || res.data.staged || ""));
        if (Array.isArray(res.data.commits)) setCommits(res.data.commits);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDiff();
  }, [cwd]);

  const renderPatchLines = (patch: string) =>
    patch.split("\n").map((line, i) => {
      const isAdd = line.startsWith("+") && !line.startsWith("+++");
      const isDel = line.startsWith("-") && !line.startsWith("---");
      const isHunk = line.startsWith("@@");
      return (
        <div
          key={i}
          className={`flex font-mono text-[11.5px] leading-[1.52] ${
            isAdd
              ? "diff-line-add text-status-success"
              : isDel
                ? "diff-line-del text-destructive"
                : isHunk
                  ? "diff-line-hunk"
                  : "text-foreground/85"
          }`}
        >
          <span
            className={`mr-2 inline-block w-5 shrink-0 select-none text-center ${
              isAdd ? "diff-gutter-add" : isDel ? "diff-gutter-del" : "text-muted-foreground/50"
            }`}
          >
            {isAdd ? "+" : isDel ? "-" : " "}
          </span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words pr-3">{line}</span>
        </div>
      );
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between border-b border-border px-2.5 py-1.5">
        <div className="flex rounded-md bg-muted p-0.5 text-[12px]">
          <button
            type="button"
            onClick={() => setSubTab("changes")}
            className={`inline-flex items-center gap-1 rounded px-2.5 py-1 font-medium ${
              subTab === "changes" ? "bg-background text-foreground shadow-2xs" : "text-muted-foreground"
            }`}
          >
            <GitBranch className="size-3" />
            <span>{copy.workbench.diffTabChanges}</span>
            {files.length > 0 ? <span className="tabular-nums opacity-70">{files.length}</span> : null}
          </button>
          <button
            type="button"
            onClick={() => setSubTab("commits")}
            className={`inline-flex items-center gap-1 rounded px-2.5 py-1 font-medium ${
              subTab === "commits" ? "bg-background text-foreground shadow-2xs" : "text-muted-foreground"
            }`}
          >
            <GitCommit className="size-3" />
            <span>{copy.workbench.diffTabCommits}</span>
          </button>
        </div>
        <button
          type="button"
          onClick={() => void loadDiff()}
          aria-label={copy.workbench.diffRefresh}
          className="inline-flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      <div className="orca-scrollbar min-h-0 flex-1 overflow-auto bg-(--editor-surface)">
        {subTab === "commits" ? (
          commits.length === 0 ? (
            <div className="p-6 text-center text-[12.5px] text-muted-foreground">
              {copy.workbench.diffNoCommits}
            </div>
          ) : (
            <div className="divide-y divide-border">
              {commits.map((c) => {
                const dateLabel =
                  c.date ||
                  (typeof c.timestamp === "number" && c.timestamp > 0
                    ? new Date(c.timestamp * 1000).toLocaleString()
                    : "");
                return (
                  <div key={c.hash} className="px-3 py-2.5 text-[12.5px]">
                    <div className="font-medium text-foreground">{c.subject || c.message || c.shortHash || c.hash}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                      <span>{c.shortHash || c.hash.slice(0, 7)}</span>
                      {c.author ? <span>{c.author}</span> : null}
                      {dateLabel ? <span>{dateLabel}</span> : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : files.length === 0 && !rawDiff ? (
          <div className="p-6 text-center text-[12.5px] text-muted-foreground">
            {copy.workbench.diffClean}
          </div>
        ) : files.length > 0 ? (
          <div className="divide-y divide-border">
            {files.map((f) => {
              const patch = f.patch || f.diff || "";
              const closed = collapsedFiles[f.path];
              return (
                <div key={f.path}>
                  <div className="flex items-center gap-2 bg-muted/35 px-2.5 py-1.5 text-[12px]">
                    <button
                      type="button"
                      onClick={() => setCollapsedFiles((prev) => ({ ...prev, [f.path]: !prev[f.path] }))}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-mono"
                    >
                      {closed ? <ChevronRight className="size-3.5 shrink-0" /> : <ChevronDown className="size-3.5 shrink-0" />}
                      <span className="truncate text-foreground">{f.path}</span>
                    </button>
                    <span className="tabular-nums shrink-0 font-mono text-[11px]">
                      {f.added ? <span className="text-status-success">+{f.added}</span> : null}
                      {f.added && f.removed ? " " : null}
                      {f.removed ? <span className="text-destructive">-{f.removed}</span> : null}
                    </span>
                    <button
                      type="button"
                      onClick={() => void app.openFileInWorkbench(f.path)}
                      className="rounded border border-border px-1.5 py-0.5 text-[10.5px] text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      {copy.workbench.modeSource}
                    </button>
                  </div>
                  {!closed && patch ? <div className="orca-scrollbar overflow-x-auto py-1">{renderPatchLines(patch)}</div> : null}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="orca-scrollbar overflow-x-auto py-1">{renderPatchLines(rawDiff)}</div>
        )}
      </div>
    </div>
  );
}

function TerminalPanel() {
  const { copy } = useI18n();
  const app = useApp();
  const [shells, setShells] = useState<ShellSessionItem[]>([]);
  const [activeId, setActiveId] = useState("");
  const [output, setOutput] = useState("");
  const [cmd, setCmd] = useState("");
  const cwd = app.activeSessionDetail?.cwd || app.bootstrap?.allowedRoots?.[0] || "";
  const endRef = useRef<HTMLDivElement | null>(null);
  const seqRef = useRef<number>(0);

  const loadShells = async () => {
    const res = await app.api.requestJson<{ sessions?: ShellSessionItem[]; shells?: ShellSessionItem[] }>("/api/ui/shell/list");
    if (res.ok && res.data) {
      const list = Array.isArray(res.data.shells) ? res.data.shells : Array.isArray(res.data.sessions) ? res.data.sessions : [];
      setShells(list);
      if (!activeId && list[0]?.id) setActiveId(list[0].id);
    }
  };

  const openShell = async () => {
    const res = await app.api.requestJson<{
      shell?: ShellSessionItem;
      id?: string;
      sessionId?: string;
      session?: ShellSessionItem;
    }>("/api/ui/shell/open", {
      method: "POST",
      body: JSON.stringify({ cwd }),
    });
    if (res.ok && res.data) {
      const newId = String(res.data.shell?.id || res.data.id || res.data.sessionId || res.data.session?.id || "");
      await loadShells();
      if (newId) {
        seqRef.current = 0;
        setOutput("");
        setActiveId(newId);
      }
    }
  };

  const fetchOutput = async (id: string, reset = false) => {
    if (!id) return;
    const since = reset ? 0 : seqRef.current;
    const res = await app.api.requestJson<{
      chunks?: Array<{ seq?: number; text?: string; data?: string } | string>;
      latestSeq?: number;
      output?: string;
      text?: string;
    }>(`/api/ui/shell/output?id=${encodeURIComponent(id)}&since=${since}`);
    if (res.ok && res.data) {
      if (Array.isArray(res.data.chunks)) {
        if (res.data.chunks.length > 0) {
          const piece = res.data.chunks
            .map((ch) => (typeof ch === "string" ? ch : String(ch.text ?? ch.data ?? "")))
            .join("");
          setOutput((prev) => (reset ? piece : prev + piece));
        }
        if (typeof res.data.latestSeq === "number") {
          seqRef.current = Math.max(seqRef.current, res.data.latestSeq);
        }
      } else {
        setOutput(String(res.data.output ?? res.data.text ?? ""));
      }
    }
  };

  useEffect(() => {
    void loadShells();
  }, []);

  useEffect(() => {
    if (!activeId) return;
    seqRef.current = 0;
    setOutput("");
    void fetchOutput(activeId, true);
    const timer = setInterval(() => void fetchOutput(activeId, false), 1500);
    return () => clearInterval(timer);
  }, [activeId]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "auto" });
  }, [output]);

  const segments = useMemo(() => parseAnsiSegments(output), [output]);

  const sendInput = async () => {
    const text = cmd;
    if (!text) return;
    const id = activeId;
    if (!id) {
      await openShell();
      return;
    }
    setCmd("");
    await app.api.requestJson("/api/ui/shell/input", {
      method: "POST",
      body: JSON.stringify({ id, data: `${text}\n` }),
    });
    setTimeout(() => void fetchOutput(id, false), 220);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-(--terminal-bg) text-(--terminal-fg)">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-white/10 px-2 text-[11.5px]">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {shells.map((sh, i) => (
            <button
              key={sh.id}
              type="button"
              onClick={() => setActiveId(sh.id)}
              className={`rounded px-2 py-0.5 ${
                sh.id === activeId ? "bg-white/15 text-white" : "text-white/60 hover:bg-white/8"
              }`}
            >
              {sh.title || `sh-${i + 1}`}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void openShell()}
          title={copy.workbench.shellNew}
          className="inline-flex size-6 items-center justify-center rounded text-white/70 hover:bg-white/10"
        >
          <Plus className="size-3.5" />
        </button>
        {activeId ? (
          <>
            <button
              type="button"
              onClick={() =>
                void app.api.requestJson("/api/ui/shell/interrupt", {
                  method: "POST",
                  body: JSON.stringify({ id: activeId }),
                })
              }
              title={copy.workbench.shellInterrupt}
              className="inline-flex size-6 items-center justify-center rounded text-white/70 hover:bg-white/10"
            >
              <Square className="size-3" />
            </button>
            <button
              type="button"
              onClick={() => {
                seqRef.current = 0;
                setOutput("");
                void app.api.requestJson("/api/ui/shell/clear", {
                  method: "POST",
                  body: JSON.stringify({ id: activeId }),
                });
              }}
              title={copy.workbench.shellClear}
              className="inline-flex size-6 items-center justify-center rounded text-white/70 hover:bg-white/10"
            >
              <Trash2 className="size-3" />
            </button>
          </>
        ) : null}
      </div>

      <div className="orca-scrollbar min-h-0 flex-1 overflow-auto p-3 font-mono text-[12px] leading-[1.52] whitespace-pre-wrap">
        {!activeId ? (
          <div className="text-white/55">
            <button
              type="button"
              onClick={() => void openShell()}
              className="rounded border border-white/20 px-3 py-1.5 text-[12px] text-white/90 hover:bg-white/10"
            >
              {copy.workbench.shellNew}
            </button>
          </div>
        ) : (
          segments.map((seg, i) => (
            <span
              key={i}
              style={{
                color: seg.fg,
                backgroundColor: seg.bg,
                fontWeight: seg.bold ? 700 : undefined,
                opacity: seg.dim ? 0.65 : undefined,
                fontStyle: seg.italic ? "italic" : undefined,
                textDecoration: seg.underline ? "underline" : undefined,
              }}
            >
              {seg.text}
            </span>
          ))
        )}
        <div ref={endRef} />
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-white/10 px-3 py-2">
        <span className="font-mono text-[12px] text-[#7ee787]">$</span>
        <input
          type="text"
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void sendInput();
            }
          }}
          placeholder={copy.workbench.shellPlaceholder}
          className="min-w-0 flex-1 bg-transparent font-mono text-[12.5px] text-white placeholder:text-white/35 outline-none"
        />
        <button
          type="button"
          onClick={() => void sendInput()}
          className="rounded bg-white/15 px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-white/25"
        >
          {copy.workbench.shellSend}
        </button>
      </div>
    </div>
  );
}

function BrowserPanel() {
  const { copy } = useI18n();
  const app = useApp();
  const [urlInput, setUrlInput] = useState(app.browserUrl || "");
  const [mobileFrame, setMobileFrame] = useState(false);
  const safeUrl = safeBrowserUrl(app.browserUrl);

  const commitUrl = () => {
    const checked = safeBrowserUrl(urlInput);
    if (!urlInput.trim()) {
      app.setBrowserUrl("");
      return;
    }
    if (!checked) {
      app.pushToast(copy.workbench.errorGeneric, "warn");
      return;
    }
    app.setBrowserUrl(checked);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-1.5">
        <input
          type="url"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitUrl();
          }}
          placeholder={copy.workbench.bUrl}
          className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-[12px] outline-none focus:border-ring"
        />
        <button
          type="button"
          onClick={() => setMobileFrame((v) => !v)}
          className="rounded border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent"
        >
          {mobileFrame ? "390" : "100%"}
        </button>
        {safeUrl ? (
          <a
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={copy.workbench.bExt}
            className="inline-flex size-7 items-center justify-center rounded border border-border text-muted-foreground hover:bg-accent"
          >
            <ExternalLink className="size-3.5" />
          </a>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center bg-muted/30 p-2">
        {safeUrl ? (
          <iframe
            src={safeUrl}
            title={copy.workbench.bUrl}
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            className="h-full rounded-lg border border-border bg-white"
            style={{ width: mobileFrame ? 390 : "100%" }}
          />
        ) : (
          <div className="flex flex-col items-center gap-2 p-6 text-center text-[12.5px] text-muted-foreground">
            <Globe className="size-6 opacity-50" />
            <span>{copy.workbench.rtNoUrl}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function SubagentsPanel() {
  const { copy, engineLabel } = useI18n();
  const app = useApp();
  const detailRec = app.activeSessionDetail as Record<string, unknown> | null;
  const rawSubs = detailRec?.activeSubagents ?? detailRec?.subagents;
  const subs = Array.isArray(rawSubs) ? (rawSubs as Array<Record<string, unknown>>) : [];

  return (
    <div className="orca-scrollbar min-h-0 flex-1 overflow-y-auto p-3">
      {subs.length === 0 ? (
        <div className="py-12 text-center text-[12.5px] text-muted-foreground">
          {copy.workbench.subagentsEmpty}
        </div>
      ) : (
        <div className="space-y-2">
          {subs.map((sub, i) => {
            const id = String(sub.conversationId || sub.id || "");
            const eng = String(sub.engine || app.activeSessionDetail?.engine || "");
            return (
              <button
                key={id || i}
                type="button"
                onClick={() => id && app.selectSession(id)}
                className="flex w-full items-start gap-2.5 rounded-lg border border-border bg-card p-3 text-left transition-colors hover:bg-accent"
              >
                <EngineIcon engine={eng} size={18} title={engineLabel(eng)} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-foreground">
                    {String(sub.title || sub.role || id)}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-muted-foreground">
                    {String(sub.status || "")}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface WorkbenchPaneProps {
  width?: number;
  isMobile: boolean;
}

export function WorkbenchPane({ width, isMobile }: WorkbenchPaneProps) {
  const { copy } = useI18n();
  const app = useApp();

  if (!app.workbenchOpen) return null;

  const tabs: Array<{ id: WorkbenchKind; icon: React.ReactNode; label: string }> = [
    { id: "editor", icon: <FileCode2 className="size-3.5" />, label: copy.workbench.tabFiles },
    { id: "diff", icon: <GitBranch className="size-3.5" />, label: copy.workbench.tabDiff },
    { id: "terminal", icon: <Terminal className="size-3.5" />, label: copy.workbench.tabShell },
    { id: "browser", icon: <Globe className="size-3.5" />, label: copy.workbench.bUrl },
    { id: "subagents", icon: <Users className="size-3.5" />, label: copy.workbench.tabSubagents },
  ];

  const body = (
    <div
      style={isMobile || app.workbenchMaximized ? undefined : { width: width || 460 }}
      className={`flex h-full shrink-0 flex-col overflow-hidden bg-background ${
        isMobile ? "w-full pb-safe-tabs" : app.workbenchMaximized ? "min-w-0 flex-1 border-l border-border" : "border-l border-border"
      }`}
    >
      <div className="flex h-(--app-header-height) shrink-0 items-center justify-between gap-1 border-b border-border bg-(--tab-bar) px-1.5">
        <div className="orca-scrollbar flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {tabs.map((tab) => {
            const active = app.workbenchKind === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`wb-tab-${tab.id}`}
                onClick={() => app.setWorkbenchKind(tab.id)}
                className={`inline-flex h-(--pill-height) shrink-0 items-center gap-1 rounded-md px-2 text-[12px] transition-colors ${
                  active
                    ? "bg-(--tab-active) font-medium text-foreground shadow-2xs"
                    : "text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
                }`}
              >
                {tab.icon}
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {!isMobile ? (
            <button
              type="button"
              onClick={() => app.setWorkbenchMaximized(!app.workbenchMaximized)}
              aria-label={app.workbenchMaximized ? copy.workbench.bRestore : copy.workbench.bExpand}
              className="inline-flex h-(--pill-height) w-(--pill-height) items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
            >
              {app.workbenchMaximized ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              app.setWorkbenchMaximized(false);
              app.setWorkbenchOpen(false);
            }}
            aria-label={copy.workbench.toolsClose}
            className="inline-flex h-(--pill-height) w-(--pill-height) items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>

      {app.workbenchKind === "editor" ? <EditorPanel /> : null}
      {app.workbenchKind === "diff" ? <GitDiffPanel /> : null}
      {app.workbenchKind === "terminal" ? <TerminalPanel /> : null}
      {app.workbenchKind === "browser" ? <BrowserPanel /> : null}
      {app.workbenchKind === "subagents" ? <SubagentsPanel /> : null}
    </div>
  );

  if (isMobile) {
    return (
      <div
        className="fixed inset-0 z-50 flex justify-end bg-black/55"
        onClick={() => app.setWorkbenchOpen(false)}
      >
        <div
          className="orca-drawer-animate h-full w-[92vw] max-w-[420px] shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          {body}
        </div>
      </div>
    );
  }

  return body;
}
