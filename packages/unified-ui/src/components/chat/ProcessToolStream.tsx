/*
 * Adapted from stablyai/orca (src/renderer/src/components/native-chat/messages/events/NativeChatEventRow.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useState } from "react";
import {
  Brain,
  ChevronDown,
  ChevronRight,
  FilePen,
  FileText,
  Globe,
  Loader2,
  Search,
  Sparkles,
  Terminal,
} from "lucide-react";
import { localizeToolMeta, useI18n } from "@/lib/i18n";
import { useApp } from "@/state/store";
import { AdaptiveOverlay } from "@/components/shell/AdaptiveOverlay";

export interface ProcessStepItem {
  id?: string;
  step?: number;
  kind?: string;
  toolName?: string;
  name?: string;
  title?: string;
  summary?: string;
  target?: string;
  filePath?: string;
  status?: string;
  durationMs?: number;
  added?: number;
  removed?: number;
  input?: unknown;
  output?: unknown;
  diff?: string;
  [key: string]: unknown;
}

export interface ProcessToolStreamProps {
  steps: readonly ProcessStepItem[];
  thinking?: string;
  running?: boolean;
  durationMs?: number;
  sessionId?: string;
}

function stepIcon(name: string, kind: string) {
  const lower = `${name} ${kind}`.toLowerCase();
  if (lower.includes("think") || lower.includes("reason")) return <Brain className="size-3.5 text-muted-foreground" />;
  if (lower.includes("edit") || lower.includes("write") || lower.includes("patch"))
    return <FilePen className="size-3.5 text-callout-note" />;
  if (lower.includes("read") || lower.includes("view") || lower.includes("file"))
    return <FileText className="size-3.5 text-muted-foreground" />;
  if (lower.includes("shell") || lower.includes("cmd") || lower.includes("bash") || lower.includes("command") || lower.includes("terminal"))
    return <Terminal className="size-3.5 text-status-warning" />;
  if (lower.includes("search") || lower.includes("grep") || lower.includes("glob") || lower.includes("find"))
    return <Search className="size-3.5 text-muted-foreground" />;
  if (lower.includes("web") || lower.includes("fetch") || lower.includes("browser"))
    return <Globe className="size-3.5 text-muted-foreground" />;
  return <Sparkles className="size-3.5 text-muted-foreground" />;
}

export function ProcessToolStream({
  steps,
  thinking,
  running = false,
  durationMs,
  sessionId,
}: ProcessToolStreamProps) {
  const { copy, locale } = useI18n();
  const app = useApp();
  const [expanded, setExpanded] = useState(running);
  const [inspectedStep, setInspectedStep] = useState<ProcessStepItem | null>(null);
  const [stepDetailLoading, setStepDetailLoading] = useState(false);

  const count = steps.length;
  if (count === 0 && !thinking) return null;

  const summaryText = running
    ? copy.session.processRunning
    : count > 0
      ? `${copy.session.foldedToolsPrefix} ${count} ${copy.session.processStepUnit}${durationMs ? ` · ${(durationMs / 1000).toFixed(1)}s` : ""}`
      : copy.session.thinkingTitle;

  const handleInspect = async (step: ProcessStepItem, idx: number) => {
    setInspectedStep(step);
    const stepKey = step.id || (step.step !== undefined ? String(step.step) : String(idx));
    if (!sessionId || (step.input !== undefined && step.output !== undefined)) return;
    setStepDetailLoading(true);
    try {
      const res = await app.api.requestJson<Record<string, unknown>>(
        `/api/ui/sessions?detail=${encodeURIComponent(sessionId)}&step=${encodeURIComponent(stepKey)}`
      );
      if (res.ok && res.data) {
        setInspectedStep({ ...step, ...res.data });
      }
    } finally {
      setStepDetailLoading(false);
    }
  };

  return (
    <div className="my-1.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[12.5px] text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
      >
        {running ? (
          <Loader2 className="size-3.5 animate-spin text-agent-working-text" />
        ) : expanded ? (
          <ChevronDown className="size-3.5" />
        ) : (
          <ChevronRight className="size-3.5" />
        )}
        <span className="tabular-nums">{summaryText}</span>
      </button>

      {!expanded && steps.length > 0 && running ? (
        <div className="ml-2.5 mt-1 border-l-[1.5px] border-border pl-3 text-[12px] text-muted-foreground">
          {String(steps[steps.length - 1]?.toolName || steps[steps.length - 1]?.name || "")}
        </div>
      ) : null}
      {expanded ? (
        <div className="ml-2.5 mt-1 space-y-1 border-l-[1.5px] border-border pl-3">
          {thinking ? (
            <div className="rounded-md bg-muted/40 px-2.5 py-1.5 text-[12.5px] leading-relaxed text-muted-foreground whitespace-pre-wrap">
              {thinking}
            </div>
          ) : null}
          {steps.map((step, idx) => {
            const rawName = String(step.toolName || step.name || step.kind || "");
            const meta = localizeToolMeta(rawName, locale);
            const label = String(step.title || meta?.name || rawName || copy.session.runningTool);
            const target = String(step.target || step.filePath || step.summary || "");
            const added = Number(step.added || 0);
            const removed = Number(step.removed || 0);
            const isStepRunning = String(step.status || "").toLowerCase() === "running";
            return (
              <button
                key={step.id || idx}
                type="button"
                onClick={() => void handleInspect(step, idx)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[12.5px] text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
              >
                {isStepRunning ? (
                  <Loader2 className="size-3.5 shrink-0 animate-spin text-agent-working-text" />
                ) : (
                  <span className="shrink-0">{stepIcon(rawName, String(step.kind || ""))}</span>
                )}
                <span className="shrink-0 font-medium text-foreground/88">{label}</span>
                {target ? (
                  <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted-foreground">
                    {target}
                  </span>
                ) : (
                  <span className="flex-1" />
                )}
                {added > 0 || removed > 0 ? (
                  <span className="tabular-nums shrink-0 font-mono text-[11px]">
                    {added > 0 ? <span className="text-status-success">+{added}</span> : null}
                    {added > 0 && removed > 0 ? " " : null}
                    {removed > 0 ? <span className="text-destructive">-{removed}</span> : null}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <AdaptiveOverlay
        open={Boolean(inspectedStep)}
        onClose={() => setInspectedStep(null)}
        isMobile={app.viewport.isMobile}
        kind="dialog"
        widthClass="w-[640px]"
        title={
          inspectedStep
            ? String(inspectedStep.title || inspectedStep.toolName || inspectedStep.name || "")
            : ""
        }
        closeLabel={copy.workbench.closePopover}
      >
        {inspectedStep ? (
          <div className="space-y-3 p-4 text-[12.5px]">
            {stepDetailLoading ? (
              <div className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                <span>{copy.session.loadingDetail}</span>
              </div>
            ) : null}
            {inspectedStep.input !== undefined ? (
              <div className="space-y-1">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  {copy.session.toolInputLabel}
                </div>
                <pre className="orca-scrollbar max-h-56 overflow-auto rounded-lg border border-border bg-(--chat-code-surface) p-2.5 font-mono text-[12px]">
                  {typeof inspectedStep.input === "string"
                    ? inspectedStep.input
                    : JSON.stringify(inspectedStep.input, null, 2)}
                </pre>
              </div>
            ) : null}
            {inspectedStep.diff ? (
              <div className="space-y-1">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  {copy.workbench.tabDiff}
                </div>
                <div className="orca-scrollbar max-h-72 overflow-auto rounded-lg border border-border bg-(--chat-code-surface) font-mono text-[12px]">
                  {inspectedStep.diff.split("\n").map((line, i) => {
                    const cls = line.startsWith("+") && !line.startsWith("+++")
                      ? "diff-line-add text-status-success"
                      : line.startsWith("-") && !line.startsWith("---")
                        ? "diff-line-del text-destructive"
                        : line.startsWith("@@")
                          ? "diff-line-hunk"
                          : "";
                    return (
                      <div key={i} className={`whitespace-pre px-2.5 py-0.5 ${cls}`}>
                        {line || " "}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
            {inspectedStep.output !== undefined ? (
              <div className="space-y-1">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  {copy.session.toolOutputLabel}
                </div>
                <pre className="orca-scrollbar max-h-64 overflow-auto rounded-lg border border-border bg-(--chat-code-surface) p-2.5 font-mono text-[12px] whitespace-pre-wrap">
                  {typeof inspectedStep.output === "string"
                    ? inspectedStep.output
                    : JSON.stringify(inspectedStep.output, null, 2)}
                </pre>
              </div>
            ) : null}
            {!stepDetailLoading &&
            inspectedStep.input === undefined &&
            inspectedStep.output === undefined &&
            !inspectedStep.diff ? (
              <div className="text-muted-foreground">{copy.session.toolNoDetail}</div>
            ) : null}
          </div>
        ) : null}
      </AdaptiveOverlay>
    </div>
  );
}
