/*
 * Adapted from stablyai/orca (src/renderer/src/components/native-chat/prompts/NativeChatQuestionCardParts.tsx).
 * Copyright (c) 2026 Lovecast Inc. - MIT License.
 * See root THIRD_PARTY_NOTICES.md for the full license text.
 */

import React, { useState } from "react";
import { Check, HelpCircle, ShieldAlert } from "lucide-react";
import type { PendingAskQuestion, PendingPermission } from "@localmcp/client-core";
import { useI18n } from "@/lib/i18n";

export interface AskQuestionAnswerPayload {
  selectedOptions: string[];
  freeText: string;
}

export interface InlineAskQuestionCardProps {
  question: PendingAskQuestion;
  onAnswer: (answer: AskQuestionAnswerPayload) => Promise<boolean>;
}

interface ParsedOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

function normalizeOptions(raw?: readonly unknown[]): ParsedOption[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item): ParsedOption | null => {
      if (typeof item === "string") return { label: item };
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const label = String(rec.label || rec.title || rec.value || rec.text || "");
        if (!label) return null;
        return {
          label,
          description: rec.description ? String(rec.description) : undefined,
          recommended: Boolean(rec.recommended),
        };
      }
      return null;
    })
    .filter((x): x is ParsedOption => x !== null);
}

export function InlineAskQuestionCard({ question, onAnswer }: InlineAskQuestionCardProps) {
  const { copy } = useI18n();
  const options = normalizeOptions(question.options);
  const isMulti = Boolean((question as Record<string, unknown>).multiSelect || (question as Record<string, unknown>).multiple);
  const [selected, setSelected] = useState<string[]>([]);
  const [customText, setCustomText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const toggleOpt = (label: string) => {
    if (isMulti) {
      setSelected((prev) =>
        prev.includes(label) ? prev.filter((x) => x !== label) : [...prev, label]
      );
    } else {
      setSelected([label]);
    }
  };

  const handleSubmit = async () => {
    const freeText = customText.trim();
    if (selected.length === 0 && !freeText) return;
    setSubmitting(true);
    try {
      await onAnswer({ selectedOptions: selected, freeText });
    } finally {
      setSubmitting(false);
    }
  };

  const titleText = String(
    (question as Record<string, unknown>).title ||
      question.question ||
      ""
  );

  return (
    <div className="my-3 rounded-xl border border-(--question-card-border) bg-card p-3.5 shadow-xs">
      <div className="mb-2 flex items-center gap-2 text-[12px] font-semibold text-agent-question-text">
        <HelpCircle className="size-4 shrink-0" />
        <span>{copy.session.askCardTitle}</span>
        <span className="ml-auto text-[11px] font-normal text-muted-foreground">
          {isMulti ? copy.session.askMultiHint : copy.session.askSingleHint}
        </span>
      </div>
      <div className="mb-3 text-[13.5px] font-medium leading-snug text-foreground">
        {titleText}
      </div>
      {options.length > 0 ? (
        <div className="mb-2.5 space-y-1.5">
          {options.map((opt) => {
            const active = selected.includes(opt.label);
            return (
              <button
                key={opt.label}
                type="button"
                onClick={() => toggleOpt(opt.label)}
                className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left text-[13px] transition-colors ${
                  active
                    ? "border-primary bg-primary/8 text-foreground"
                    : "border-(--question-option-border) text-foreground/90 hover:bg-accent/60"
                }`}
              >
                <span
                  className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded${isMulti ? "" : "-full"} border ${
                    active ? "border-primary bg-primary text-primary-foreground" : "border-foreground/30"
                  }`}
                >
                  {active ? <Check className="size-2.5" /> : null}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="font-medium">{opt.label}</span>
                  {opt.recommended ? (
                    <span className="ml-1.5 rounded bg-status-success-background px-1.5 py-px text-[10.5px] font-medium text-status-success">
                      {copy.session.askRecommended}
                    </span>
                  ) : null}
                  {opt.description ? (
                    <span className="mt-0.5 block text-[12px] text-muted-foreground">
                      {opt.description}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={customText}
          onChange={(e) => setCustomText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          placeholder={copy.session.askCustomPlaceholder}
          className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-[13px] outline-none focus:border-ring"
        />
        <button
          type="button"
          disabled={submitting || (selected.length === 0 && !customText.trim())}
          onClick={() => void handleSubmit()}
          className="h-9 shrink-0 rounded-lg bg-primary px-3.5 text-[12.5px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-45"
        >
          {copy.session.askSendReply}
        </button>
      </div>
    </div>
  );
}

export interface InlinePermissionCardProps {
  permission: PendingPermission;
  onRespond: (decision: string) => Promise<boolean>;
}

export function InlinePermissionCard({ permission, onRespond }: InlinePermissionCardProps) {
  const { copy } = useI18n();
  const [busy, setBusy] = useState(false);

  const act = async (decision: string) => {
    setBusy(true);
    try {
      await onRespond(decision);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="my-3 rounded-xl border border-status-warning-border bg-status-warning-background p-3.5">
      <div className="mb-1.5 flex items-center gap-2 text-[12.5px] font-semibold text-status-warning-text">
        <ShieldAlert className="size-4 shrink-0" />
        <span>{copy.session.permissionTitle}</span>
        {permission.toolName ? (
          <code className="ml-auto rounded bg-background/60 px-1.5 py-0.5 font-mono text-[11.5px] text-foreground">
            {permission.toolName}
          </code>
        ) : null}
      </div>
      {permission.description ? (
        <p className="mb-3 text-[13px] leading-snug text-foreground/90">{permission.description}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void act("allow_once")}
          className="h-8 rounded-md bg-primary px-3 text-[12.5px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
        >
          {copy.session.agAllowOnce}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void act("allow_conversation")}
          className="h-8 rounded-md border border-border bg-background px-3 text-[12.5px] font-medium text-foreground hover:bg-accent disabled:opacity-50"
        >
          {copy.session.agAllowConversation}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void act("deny")}
          className="h-8 rounded-md border border-destructive/35 px-3 text-[12.5px] font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
        >
          {copy.session.agDeny}
        </button>
      </div>
    </div>
  );
}
