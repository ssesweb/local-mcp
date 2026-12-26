import React, { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { AlertTriangle, Check, ExternalLink } from "lucide-react-native";
import { DESIGN_METRICS, type ThemePaletteTokens, type UiCopy } from "@localmcp/client-core";
import { BrandMonoText } from "./BrandMonoText";
import { LmcpBridge } from "../native/bridge";

export const A2UI_PROTOCOL_VERSION = "1.0";
export const A2UI_MIME_TYPE = "application/a2ui+json";
export const A2UI_LIMITS = Object.freeze({
  maxBytes: 65536,
  maxDepth: 16,
  maxComponents: 120,
  maxMessages: 64,
  maxTableRows: 200,
  maxTableCols: 20,
  maxListItems: 100,
  maxRenderedNodes: 480,
  maxTextLength: 4000,
  maxUrlLength: 2048,
});

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const COMPONENT_ID_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export type A2uiLabels = UiCopy["session"]["a2ui"];

interface A2uiSurfaceState {
  readonly surfaceId: string;
  readonly catalogId: string;
  readonly components: Record<string, Record<string, unknown>>;
  readonly dataModel: Record<string, unknown>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isForbiddenObjectKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(String(key ?? ""));
}

function clampText(value: unknown, maxLen: number = A2UI_LIMITS.maxTextLength): string {
  const s = String(value ?? "");
  return s.length > maxLen ? `${s.slice(0, maxLen)}...` : s;
}

export function sanitizeA2uiUrl(rawUrl: unknown): string {
  const raw = String(rawUrl ?? "").trim();
  if (!raw || raw.length > A2UI_LIMITS.maxUrlLength) return "";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "";
  if (/^(?:javascript|data|file|intent|localmcp|vbscript):/i.test(raw)) return "";
  const match = raw.match(/^(https?):\/\/([^/?#\s]+)(?:[/?#][^\s]*)?$/i);
  if (!match) return "";
  const authority = match[2] || "";
  if (!authority || authority.includes("@")) return "";
  if (!/^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/.test(authority)) return "";
  return raw;
}

export function hasValidA2uiSurface(raw: string): boolean {
  return parseSurfaces(raw).length > 0;
}

export function isA2uiFenceLang(lang: string): boolean {
  return /^(?:application\/a2ui\+json|a2ui\+json|a2ui)(?:\s|$)/i.test(String(lang || "").trim());
}

export function looksLikeA2uiPayload(raw: string): boolean {
  const clean = String(raw || "").trim();
  if (!clean || (!clean.startsWith("{") && !clean.startsWith("["))) return false;
  return clean.includes(A2UI_MIME_TYPE) || clean.includes('"createSurface"');
}

function assertSafeTree(node: unknown, depth: number): boolean {
  if (depth > A2UI_LIMITS.maxDepth) return false;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (!assertSafeTree(item, depth + 1)) return false;
    }
    return true;
  }
  if (isPlainObject(node)) {
    for (const k of Object.keys(node)) {
      if (isForbiddenObjectKey(k)) return false;
      if (!assertSafeTree(node[k], depth + 1)) return false;
    }
  }
  return true;
}

function cloneSafe(v: unknown, depth = 0): unknown {
  if (depth > A2UI_LIMITS.maxDepth) return null;
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((it) => cloneSafe(it, depth + 1));
  if (!isPlainObject(v)) return null;
  const out: Record<string, unknown> = Object.create(null);
  for (const k of Object.keys(v)) {
    if (isForbiddenObjectKey(k)) continue;
    out[k] = cloneSafe(v[k], depth + 1);
  }
  return out;
}

function splitPointer(pointer: string): string[] {
  const clean = String(pointer || "").trim();
  if (!clean) return [];
  const norm = clean.startsWith("/") ? clean.slice(1) : clean;
  return norm.split("/").map((seg) => seg.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function resolvePointer(model: Record<string, unknown>, pointer: string): unknown {
  const segs = splitPointer(pointer);
  if (segs.length === 0 || segs.some(isForbiddenObjectKey)) return undefined;
  let cur: unknown = model;
  for (const seg of segs) {
    if (cur === null || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (Object.prototype.hasOwnProperty.call(cur, seg)) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

function isDataBinding(v: unknown): v is { readonly "@path": string } {
  return isPlainObject(v) && typeof v["@path"] === "string";
}

function resolveDynamicValue(val: unknown, model: Record<string, unknown>): unknown {
  if (isDataBinding(val)) return resolvePointer(model, val["@path"]);
  if (isPlainObject(val) && typeof val.literalString === "string") return val.literalString;
  if (isPlainObject(val) && typeof val.literalNumber === "number") return val.literalNumber;
  if (isPlainObject(val) && typeof val.literalBoolean === "boolean") return val.literalBoolean;
  if (isPlainObject(val) && Array.isArray(val.literalArray)) return val.literalArray;
  return val;
}

function unwrapMessages(raw: unknown): Record<string, unknown>[] {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > A2UI_LIMITS.maxBytes) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
    return unwrapMessages(parsed);
  }
  if (!assertSafeTree(raw, 0)) return [];
  if (Array.isArray(raw)) {
    return raw.filter(isPlainObject).slice(0, A2UI_LIMITS.maxMessages);
  }
  if (!isPlainObject(raw)) return [];
  if (Array.isArray(raw.messages)) {
    return raw.messages.filter(isPlainObject).slice(0, A2UI_LIMITS.maxMessages);
  }
  if (isPlainObject(raw.resource) && raw.resource.mimeType === A2UI_MIME_TYPE) {
    return unwrapMessages(raw.resource.text ?? raw.resource.data);
  }
  if (Array.isArray(raw.content)) {
    const collected: Record<string, unknown>[] = [];
    for (const part of raw.content) {
      if (isPlainObject(part) && isPlainObject(part.resource) && part.resource.mimeType === A2UI_MIME_TYPE) {
        collected.push(...unwrapMessages(part.resource.text ?? part.resource.data));
      }
    }
    if (collected.length > 0) return collected.slice(0, A2UI_LIMITS.maxMessages);
  }
  if (raw.createSurface || raw.updateComponents || raw.updateDataModel || raw.deleteSurface) {
    return [raw];
  }
  return [];
}

function parseSurfaces(rawInput: string): readonly A2uiSurfaceState[] {
  const messages = unwrapMessages(rawInput);
  if (messages.length === 0) return [];
  const map = new Map<string, A2uiSurfaceState>();
  const order: string[] = [];

  for (const msg of messages) {
    if (isPlainObject(msg.createSurface)) {
      const cs = msg.createSurface;
      const sid = String(cs.surfaceId || "").trim();
      if (!sid || !COMPONENT_ID_RE.test(sid)) continue;
      if (!map.has(sid)) order.push(sid);
      map.set(sid, {
        surfaceId: sid,
        catalogId: String(cs.catalogId || ""),
        components: Object.create(null),
        dataModel: isPlainObject(cs.dataModel) ? (cloneSafe(cs.dataModel) as Record<string, unknown>) : Object.create(null),
      });
    } else if (isPlainObject(msg.updateComponents)) {
      const uc = msg.updateComponents;
      const sid = String(uc.surfaceId || "").trim();
      const surf = map.get(sid);
      if (!surf || !Array.isArray(uc.components)) continue;
      for (const comp of uc.components) {
        if (!isPlainObject(comp)) continue;
        const cid = String(comp.id || "").trim();
        if (!cid || !COMPONENT_ID_RE.test(cid) || isForbiddenObjectKey(cid)) continue;
        if (Object.keys(surf.components).length >= A2UI_LIMITS.maxComponents && !surf.components[cid]) continue;
        surf.components[cid] = cloneSafe(comp) as Record<string, unknown>;
      }
    } else if (isPlainObject(msg.updateDataModel)) {
      const udm = msg.updateDataModel;
      const sid = String(udm.surfaceId || "").trim();
      const surf = map.get(sid);
      if (!surf || !isPlainObject(udm.value)) continue;
      for (const k of Object.keys(udm.value)) {
        if (isForbiddenObjectKey(k)) continue;
        surf.dataModel[k] = cloneSafe(udm.value[k]);
      }
    } else if (isPlainObject(msg.deleteSurface)) {
      const sid = String(msg.deleteSurface.surfaceId || "").trim();
      map.delete(sid);
    }
  }
  return order.map((id) => map.get(id)).filter((s): s is A2uiSurfaceState => Boolean(s));
}

function validateChecks(checks: unknown, val: string): boolean {
  if (!Array.isArray(checks)) return true;
  for (const ch of checks) {
    if (!isPlainObject(ch)) continue;
    const fn = String(ch["@call"] || ch.call || ch.rule || "").trim();
    if (fn === "required" && !val.trim()) return false;
    if (fn === "email" && val.trim() && !SIMPLE_EMAIL_RE.test(val.trim())) return false;
    if (fn === "numeric" && val.trim() && !Number.isFinite(Number(val.trim()))) return false;
    if (fn === "length") {
      const min = Number(ch.min ?? 0);
      const max = Number(ch.max ?? 999999);
      if (val.length < min || val.length > max) return false;
    }
  }
  return true;
}

export function A2uiCardView({
  rawJson,
  tokens,
  labels,
  onFillDraft,
  onNotice,
}: {
  readonly rawJson: string;
  readonly tokens: ThemePaletteTokens;
  readonly labels: A2uiLabels;
  readonly onFillDraft?: (draftText: string) => void;
  readonly onNotice?: (msg: string, tone: "info" | "ok" | "warn" | "error") => void;
}) {
  const surfaces = useMemo(() => parseSurfaces(rawJson), [rawJson]);
  const [fieldValues, setFieldValues] = useState<Record<string, string | boolean | string[]>>({});
  const [showRaw, setShowRaw] = useState(false);

  if (surfaces.length === 0) return null;

  const setVal = (key: string, next: string | boolean | string[]) => {
    setFieldValues((prev) => ({ ...prev, [key]: next }));
  };

  return (
    <View style={styles.host}>
      {surfaces.map((surface) => {
        if (!Object.prototype.hasOwnProperty.call(surface.components, "root")) return null;
        let rendered = 0;

        const renderChildren = (
          childrenProp: unknown,
          depth: number,
          active: Set<string>
        ): React.ReactNode => {
          if (Array.isArray(childrenProp)) {
            return childrenProp
              .slice(0, A2UI_LIMITS.maxListItems)
              .map((cid, idx) =>
                typeof cid === "string" ? (
                  <React.Fragment key={`${cid}_${idx}`}>
                    {renderNode(cid, depth + 1, active)}
                  </React.Fragment>
                ) : null
              );
          }
          if (isPlainObject(childrenProp) && Array.isArray(childrenProp.explicitList)) {
            return childrenProp.explicitList
              .slice(0, A2UI_LIMITS.maxListItems)
              .map((cid, idx) =>
                typeof cid === "string" ? (
                  <React.Fragment key={`${cid}_${idx}`}>
                    {renderNode(cid, depth + 1, active)}
                  </React.Fragment>
                ) : null
              );
          }
          return null;
        };

        const renderNode = (compId: string, depth: number, active: Set<string>): React.ReactNode => {
          if (depth > A2UI_LIMITS.maxDepth || rendered >= A2UI_LIMITS.maxRenderedNodes) return null;
          if (!COMPONENT_ID_RE.test(compId) || !Object.prototype.hasOwnProperty.call(surface.components, compId)) {
            return null;
          }
          if (active.has(compId)) return null;
          const comp = surface.components[compId];
          if (!comp || typeof comp.component !== "string") return null;
          rendered += 1;
          const nextActive = new Set(active);
          nextActive.add(compId);
          const type = comp.component;
          const fKey = `${surface.surfaceId}:${compId}`;

          if (type === "Card") {
            return (
              <View style={[styles.card, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}>
                {typeof comp.child === "string" ? renderNode(comp.child, depth + 1, nextActive) : null}
              </View>
            );
          }
          if (type === "Form") {
            const titleVal = comp.title !== undefined ? clampText(resolveDynamicValue(comp.title, surface.dataModel), 200) : "";
            return (
              <View style={styles.col}>
                {titleVal ? (
                  <Text style={[styles.formTitle, { color: tokens.textPrimary }]}>{titleVal}</Text>
                ) : null}
                {comp.children ? renderChildren(comp.children, depth, nextActive) : null}
                {typeof comp.child === "string" ? renderNode(comp.child, depth + 1, nextActive) : null}
              </View>
            );
          }
          if (type === "Column" || type === "List") {
            const horiz = type === "List" && comp.direction === "horizontal";
            return (
              <View style={horiz ? styles.row : styles.col}>
                {renderChildren(comp.children, depth, nextActive)}
              </View>
            );
          }
          if (type === "Row") {
            return <View style={styles.row}>{renderChildren(comp.children, depth, nextActive)}</View>;
          }
          if (type === "Divider") {
            return <View style={[styles.divider, { backgroundColor: tokens.border }]} />;
          }
          if (type === "Text") {
            const caption = comp.variant === "caption";
            const txt = clampText(resolveDynamicValue(comp.text, surface.dataModel));
            return (
              <Text
                style={[
                  caption ? styles.textCaption : styles.textBody,
                  { color: caption ? tokens.textSecondary : tokens.textPrimary },
                ]}
              >
                {txt}
              </Text>
            );
          }
          if (type === "TextField") {
            const lbl = clampText(resolveDynamicValue(comp.label, surface.dataModel) ?? compId, 160);
            const ph =
              comp.placeholder !== undefined
                ? clampText(resolveDynamicValue(comp.placeholder, surface.dataModel), 240)
                : "";
            const initial = String(resolveDynamicValue(comp.value, surface.dataModel) ?? "");
            const cur = typeof fieldValues[fKey] === "string" ? (fieldValues[fKey] as string) : initial;
            const variant = String(comp.variant || "shortText");
            return (
              <View style={styles.field}>
                <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>{lbl}</Text>
                <TextInput
                  value={cur}
                  onChangeText={(t) => setVal(fKey, t)}
                  placeholder={ph}
                  placeholderTextColor={tokens.textSecondary}
                  multiline={variant === "longText"}
                  secureTextEntry={variant === "obscured"}
                  keyboardType={variant === "number" ? "numeric" : "default"}
                  style={[
                    styles.input,
                    variant === "longText" ? styles.inputMulti : null,
                    { color: tokens.textPrimary, backgroundColor: tokens.bgApp, borderColor: tokens.border },
                  ]}
                />
              </View>
            );
          }
          if (type === "CheckBox") {
            const lbl = clampText(resolveDynamicValue(comp.label, surface.dataModel) ?? compId, 160);
            const initial = Boolean(resolveDynamicValue(comp.value, surface.dataModel));
            const checked = typeof fieldValues[fKey] === "boolean" ? (fieldValues[fKey] as boolean) : initial;
            return (
              <View style={styles.switchRow}>
                <Text style={[styles.textBody, { color: tokens.textPrimary, flex: 1 }]}>{lbl}</Text>
                <Switch
                  value={checked}
                  onValueChange={(v) => setVal(fKey, v)}
                  trackColor={{ false: tokens.border, true: tokens.accent }}
                  thumbColor={checked ? tokens.accentForeground : tokens.textSecondary}
                />
              </View>
            );
          }
          if (type === "ChoicePicker") {
            const lbl =
              comp.label !== undefined ? clampText(resolveDynamicValue(comp.label, surface.dataModel), 160) : "";
            const isMulti = comp.variant === "multipleSelection";
            const initRaw = resolveDynamicValue(comp.value, surface.dataModel);
            const initArr = Array.isArray(initRaw) ? initRaw.map(String) : initRaw ? [String(initRaw)] : [];
            const selected = Array.isArray(fieldValues[fKey]) ? (fieldValues[fKey] as string[]) : initArr;
            const opts = Array.isArray(comp.options) ? comp.options.slice(0, 40) : [];
            return (
              <View style={styles.field}>
                {lbl ? <Text style={[styles.fieldLabel, { color: tokens.textSecondary }]}>{lbl}</Text> : null}
                <View style={styles.choiceWrap}>
                  {opts.map((opt, idx) => {
                    if (!isPlainObject(opt) || typeof opt.value !== "string") return null;
                    const optVal = opt.value;
                    const optLbl = clampText(resolveDynamicValue(opt.label, surface.dataModel) ?? optVal, 120);
                    const activeOpt = selected.includes(optVal);
                    return (
                      <Pressable
                        key={`${optVal}_${idx}`}
                        onPress={() => {
                          if (isMulti) {
                            const next = activeOpt ? selected.filter((x) => x !== optVal) : [...selected, optVal];
                            setVal(fKey, next);
                          } else {
                            setVal(fKey, [optVal]);
                          }
                        }}
                        style={[
                          styles.choiceChip,
                          {
                            backgroundColor: activeOpt ? tokens.accentSoftBg : tokens.bgApp,
                            borderColor: activeOpt ? tokens.accentBorder : tokens.border,
                          },
                        ]}
                      >
                        {activeOpt ? <Check size={13} color={tokens.accentText} /> : null}
                        <Text style={[styles.choiceText, { color: activeOpt ? tokens.accentText : tokens.textPrimary }]}>
                          {optLbl}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            );
          }
          if (type === "Table") {
            const cols = Array.isArray(comp.columns) ? comp.columns.slice(0, A2UI_LIMITS.maxTableCols) : [];
            const rowsRaw = resolveDynamicValue(comp.rows, surface.dataModel);
            const rows = Array.isArray(rowsRaw) ? rowsRaw.slice(0, A2UI_LIMITS.maxTableRows) : [];
            if (rows.length === 0) {
              return <Text style={[styles.textCaption, { color: tokens.textSecondary }]}>{labels.tableEmpty}</Text>;
            }
            return (
              <ScrollView horizontal showsHorizontalScrollIndicator style={[styles.tableWrap, { borderColor: tokens.border }]}>
                <View>
                  <View style={[styles.tableRow, { backgroundColor: tokens.bgApp, borderBottomColor: tokens.border }]}>
                    {cols.map((c, ci) => {
                      const colLabel = isPlainObject(c) ? clampText(c.label ?? c.key ?? "", 80) : clampText(c, 80);
                      return (
                        <Text key={ci} style={[styles.tableHeadCell, { color: tokens.accentText }]} numberOfLines={1}>
                          {colLabel}
                        </Text>
                      );
                    })}
                  </View>
                  {rows.map((r, ri) => (
                    <View key={ri} style={[styles.tableRow, { borderBottomColor: tokens.border }]}>
                      {cols.map((c, ci) => {
                        const cellVal = isPlainObject(r)
                          ? isPlainObject(c)
                            ? r[String(c.key ?? "")]
                            : r[String(c)]
                          : Array.isArray(r)
                            ? r[ci]
                            : "";
                        return (
                          <Text key={ci} style={[styles.tableCell, { color: tokens.textPrimary }]}>
                            {clampText(cellVal, 160)}
                          </Text>
                        );
                      })}
                    </View>
                  ))}
                </View>
              </ScrollView>
            );
          }
          if (type === "Button") {
            const variant = comp.variant === "primary" ? "primary" : comp.variant === "borderless" ? "borderless" : "default";
            const actionObj = isPlainObject(comp.action) ? comp.action : null;
            const childNode =
              typeof comp.child === "string" ? (
                renderNode(comp.child, depth + 1, nextActive)
              ) : (
                <Text
                  style={[
                    styles.btnText,
                    { color: variant === "primary" ? tokens.accentForeground : tokens.textPrimary },
                  ]}
                >
                  {labels.defaultAction}
                </Text>
              );

            if (actionObj && isPlainObject(actionObj.functionCall)) {
              const fnName = String(actionObj.functionCall["@call"] || "");
              if (fnName === "openUrl") {
                const rawUrl = resolveDynamicValue(
                  isPlainObject(actionObj.functionCall.args) ? actionObj.functionCall.args.url : "",
                  surface.dataModel
                );
                const safeUrl = sanitizeA2uiUrl(rawUrl);
                if (!safeUrl) {
                  return (
                    <View style={[styles.btn, styles.btnBlocked, { borderColor: tokens.border }]}>
                      <AlertTriangle size={14} color={tokens.statusError} />
                      <Text style={[styles.textCaption, { color: tokens.statusError }]}>{labels.openUrlBlocked}</Text>
                    </View>
                  );
                }
                return (
                  <Pressable
                    onPress={() => void LmcpBridge.openExternalUrl(safeUrl)}
                    style={[
                      styles.btn,
                      variant === "primary"
                        ? { backgroundColor: tokens.accent, borderColor: tokens.accent }
                        : variant === "borderless"
                          ? { backgroundColor: "transparent", borderColor: "transparent" }
                          : { backgroundColor: tokens.bgApp, borderColor: tokens.border },
                    ]}
                  >
                    {childNode}
                    <ExternalLink size={13} color={variant === "primary" ? tokens.accentForeground : tokens.accentText} />
                  </Pressable>
                );
              }
            }

            if (actionObj && isPlainObject(actionObj.event) && typeof actionObj.event.name === "string") {
              const evName = clampText(actionObj.event.name, 120);
              const rawEventCtx = isPlainObject(actionObj.event.context) ? actionObj.event.context : null;
              const eventUserMsg =
                typeof actionObj.event.userMessage === "string"
                  ? clampText(actionObj.event.userMessage.trim(), 400)
                  : "";
              const handleEventPress = () => {
                for (const [cid, cObj] of Object.entries(surface.components)) {
                  if (cObj.component === "TextField" && cObj["@checks"]) {
                    const key = `${surface.surfaceId}:${cid}`;
                    const init = String(resolveDynamicValue(cObj.value, surface.dataModel) ?? "");
                    const cur = typeof fieldValues[key] === "string" ? (fieldValues[key] as string) : init;
                    if (!validateChecks(cObj["@checks"], cur)) {
                      onNotice?.(labels.validationFailed, "warn");
                      return;
                    }
                  }
                }
                const payloadSummary: Record<string, unknown> = {};
                if (isPlainObject(surface.dataModel)) {
                  const clonedModel = cloneSafe(surface.dataModel);
                  if (isPlainObject(clonedModel)) {
                    for (const [mk, mv] of Object.entries(clonedModel)) {
                      if (!isForbiddenObjectKey(mk)) payloadSummary[mk] = mv;
                    }
                  }
                }
                for (const [cid, cObj] of Object.entries(surface.components)) {
                  const cType = String(cObj.component || "");
                  if (cType === "TextField" || cType === "CheckBox" || cType === "ChoicePicker") {
                    const key = `${surface.surfaceId}:${cid}`;
                    if (Object.prototype.hasOwnProperty.call(fieldValues, key)) {
                      payloadSummary[cid] = fieldValues[key];
                    } else if (cObj.value !== undefined) {
                      payloadSummary[cid] = resolveDynamicValue(cObj.value, surface.dataModel);
                    }
                  }
                }
                for (const [k, v] of Object.entries(fieldValues)) {
                  if (k.startsWith(`${surface.surfaceId}:`)) {
                    payloadSummary[k.slice(surface.surfaceId.length + 1)] = v;
                  }
                }
                if (rawEventCtx) {
                  const safeCtx = cloneSafe(rawEventCtx);
                  if (isPlainObject(safeCtx)) payloadSummary.context = safeCtx;
                }
                const draftMsg = eventUserMsg
                  ? `${eventUserMsg}\n[A2UI ${evName}] ${JSON.stringify(payloadSummary)}`
                  : `[A2UI ${evName}] ${JSON.stringify(payloadSummary)}`;
                onFillDraft?.(draftMsg);
                onNotice?.(labels.draftFilled, "ok");
              };
              return (
                <Pressable
                  onPress={handleEventPress}
                  style={[
                    styles.btn,
                    variant === "primary"
                      ? { backgroundColor: tokens.accent, borderColor: tokens.accent }
                      : variant === "borderless"
                        ? { backgroundColor: "transparent", borderColor: "transparent" }
                        : { backgroundColor: tokens.bgApp, borderColor: tokens.border },
                  ]}
                >
                  {childNode}
                </Pressable>
              );
            }

            return (
              <View style={[styles.btn, styles.btnBlocked, { borderColor: tokens.border }]}>
                {childNode}
              </View>
            );
          }

          return (
            <Text style={[styles.textCaption, { color: tokens.textSecondary }]}>
              {labels.unsupportedComponent.replace("{name}", type)}
            </Text>
          );
        };

        return (
          <View
            key={surface.surfaceId}
            style={[styles.surface, { backgroundColor: tokens.bgPanel, borderColor: tokens.accentBorder }]}
          >
            <View style={[styles.surfaceHead, { borderBottomColor: tokens.border }]}>
              <View style={[styles.badge, { backgroundColor: tokens.accentSoftBg }]}>
                <BrandMonoText weight="semibold" style={[styles.a2uiBadgeMono, { color: tokens.accentText }]}>
                  {labels.badge}
                </BrandMonoText>
              </View>
              <BrandMonoText weight="medium" style={[styles.surfaceId, { color: tokens.textSecondary }]} numberOfLines={1}>
                {surface.surfaceId}
              </BrandMonoText>
              <Pressable onPress={() => setShowRaw((v) => !v)} hitSlop={6}>
                <Text style={[styles.rawToggle, { color: tokens.accentText }]}>{labels.rawJsonLabel}</Text>
              </Pressable>
            </View>
            <View style={styles.surfaceBody}>{renderNode("root", 0, new Set())}</View>
            {showRaw ? (
              <ScrollView horizontal style={[styles.rawBox, { backgroundColor: tokens.bgApp, borderTopColor: tokens.border }]}>
                <Text style={[styles.rawText, { color: tokens.textSecondary }]}>{rawJson}</Text>
              </ScrollView>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  host: { gap: 8, marginVertical: 4 },
  surface: { borderWidth: 1, borderRadius: 3, overflow: "hidden" },
  surfaceHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  badge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 2 },
  rawToggle: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  surfaceBody: { padding: 10, gap: 8 },
  card: { padding: 10, borderRadius: 3, borderWidth: StyleSheet.hairlineWidth, gap: 8 },
  col: { gap: 8 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: 2 },
  formTitle: { fontSize: 15, fontWeight: "600" },
  textBody: { fontSize: 14, lineHeight: 20 },
  textCaption: { fontSize: DESIGN_METRICS.minFontSizePx, lineHeight: 18 },
  field: { gap: 4 },
  fieldLabel: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  input: {
    height: 38,
    borderWidth: 1,
    borderRadius: 3,
    paddingHorizontal: 10,
    fontSize: 14,
  },
  inputMulti: { height: 76, textAlignVertical: "top", paddingTop: 8 },
  switchRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  choiceWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  choiceChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    borderRadius: 3,
  },
  choiceText: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "500" },
  tableWrap: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 3 },
  tableRow: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth },
  tableHeadCell: { minWidth: 96, paddingHorizontal: 8, paddingVertical: 6, fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  tableCell: { minWidth: 96, paddingHorizontal: 8, paddingVertical: 6, fontSize: DESIGN_METRICS.minFontSizePx },
  btn: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderRadius: 3,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  btnBlocked: { opacity: 0.65 },
  btnText: { fontSize: DESIGN_METRICS.minFontSizePx, fontWeight: "600" },
  rawBox: { padding: 8, maxHeight: 160, borderTopWidth: StyleSheet.hairlineWidth },
  rawText: { fontSize: DESIGN_METRICS.minFontSizePx, fontFamily: "monospace" },
  a2uiBadgeMono: { fontSize: DESIGN_METRICS.minFontSizePx },
  surfaceId: { flex: 1, fontSize: DESIGN_METRICS.minFontSizePx },
});
