import React, { createContext, useContext, useMemo, useState, useCallback, useEffect } from "react";
import {
  UI_LOCALES,
  SUPPORTED_LOCALE_CODES,
  getTypedUiCopy,
  normalizeUiLocale,
  detectSystemLocale,
  localizeToolMeta,
  localizeCommandOrSkillMeta,
  localizeQuotaWindowLabel,
  localizeQuotaBucketLabel,
  localizeQuotaGroupName,
  localizePlanType,
  formatQuotaResetLocalized,
  localizeRuntimeStatusText,
  resolveAgentAvailabilityHint,
  resolveTimelineEmptyHint,
  localizePermDescription,
  type UiCopy,
  type UiLocaleCode,
  type UiLocalePreference,
} from "@localmcp/client-core/i18n";

export {
  UI_LOCALES,
  SUPPORTED_LOCALE_CODES,
  getTypedUiCopy,
  normalizeUiLocale,
  localizeToolMeta,
  localizeCommandOrSkillMeta,
  localizeQuotaWindowLabel,
  localizeQuotaBucketLabel,
  localizeQuotaGroupName,
  localizePlanType,
  formatQuotaResetLocalized,
  localizeRuntimeStatusText,
  resolveAgentAvailabilityHint,
  resolveTimelineEmptyHint,
  localizePermDescription,
};

export type { UiCopy, UiLocaleCode, UiLocalePreference };

const LOCALE_STORAGE_KEY = "lmcp.unified.locale";

export function readStoredLocalePref(): UiLocalePreference {
  try {
    const raw = localStorage.getItem(LOCALE_STORAGE_KEY) || "auto";
    if (raw === "auto") return "auto";
    const norm = normalizeUiLocale(raw, "");
    return (norm || "auto") as UiLocalePreference;
  } catch {
    return "auto";
  }
}

export function writeStoredLocalePref(pref: UiLocalePreference): void {
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, pref);
  } catch {}
}

export function resolveEffectiveLocale(pref: UiLocalePreference): UiLocaleCode {
  if (pref !== "auto") {
    const norm = normalizeUiLocale(pref, "");
    if (norm) return norm as UiLocaleCode;
  }
  const sys = detectSystemLocale();
  const normSys = normalizeUiLocale(sys, "en");
  return (normSys || "en") as UiLocaleCode;
}

export function formatTemplate(template: string, params: Record<string, string | number>): string {
  return String(template || "").replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      const val = params[key];
      if (val !== undefined && val !== null) return String(val);
    }
    return match;
  });
}

export interface I18nContextValue {
  preference: UiLocalePreference;
  locale: UiLocaleCode;
  copy: UiCopy;
  setPreference: (next: UiLocalePreference) => void;
  fmt: (template: string, params: Record<string, string | number>) => string;
  formatRelativeTime: (timestamp?: number | string) => string;
  engineLabel: (engineId?: string) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({
  children,
  initialPref,
}: {
  children: React.ReactNode;
  initialPref?: UiLocalePreference;
}) {
  const [preference, setPreferenceState] = useState<UiLocalePreference>(
    () => initialPref || readStoredLocalePref()
  );

  const locale = useMemo(() => resolveEffectiveLocale(preference), [preference]);
  const copy = useMemo(() => getTypedUiCopy(locale), [locale]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const setPreference = useCallback((next: UiLocalePreference) => {
    setPreferenceState(next);
    writeStoredLocalePref(next);
  }, []);

  const fmt = useCallback(
    (template: string, params: Record<string, string | number>) => formatTemplate(template, params),
    []
  );

  const formatRelativeTime = useCallback(
    (timestamp?: number | string): string => {
      if (!timestamp) return "";
      const ms = typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
      if (!Number.isFinite(ms) || ms <= 0) return "";
      const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
      if (diffSec < 60) return copy.time.justNow;
      const diffMin = Math.floor(diffSec / 60);
      if (diffMin < 60) return formatTemplate(copy.time.minutesAgo, { n: diffMin });
      const diffHours = Math.floor(diffMin / 60);
      if (diffHours < 24) return formatTemplate(copy.time.hoursAgo, { n: diffHours });
      try {
        return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(new Date(ms));
      } catch {
        return new Date(ms).toISOString().slice(5, 10);
      }
    },
    [copy.time, locale]
  );

  const engineLabel = useCallback(
    (engineId?: string): string => {
      const raw = String(engineId || "").trim().toLowerCase();
      if (!raw) return copy.engines.all;
      const map = copy.engines as unknown as Record<string, string>;
      if (map[raw]) return map[raw];
      const normalized = raw.replace(/[\s_]+/g, "-");
      if (map[normalized]) return map[normalized];
      return raw.charAt(0).toUpperCase() + raw.slice(1);
    },
    [copy.engines]
  );

  const value = useMemo<I18nContextValue>(
    () => ({ preference, locale, copy, setPreference, fmt, formatRelativeTime, engineLabel }),
    [preference, locale, copy, setPreference, fmt, formatRelativeTime, engineLabel]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used inside I18nProvider");
  }
  return ctx;
}
