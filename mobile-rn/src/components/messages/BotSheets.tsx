import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  Check,
  Clock,
  Copy,
  Folder,
  Globe,
  MessageSquare,
  Monitor,
  Share2,
  Trash2,
  Upload,
} from "lucide-react-native";
import {
  BOT_AVATAR_GALLERY,
  BOT_AVATAR_PALETTE,
  DESIGN_METRICS,
  getGalleryAvatarById,
  resolveBotAvatarConfig,
  type BotFolder,
  type BotRecord,
  type EngineCatalogEntry,
  type ThemePaletteTokens,
  type UiCopy,
} from "@localmcp/client-core";
import type { BotTemplateItem, ProjectCatalogEntry } from "../../state/AppStore";
import { LmcpBridge } from "../../native/bridge";
import { BotAvatar, type BotAvatarAuth } from "../BotAvatar";
import { BottomSheet } from "../BottomSheet";
import { BrandMonoText } from "../BrandMonoText";
import { EngineBrandIcon } from "../EngineBrandIcon";

export function BotTemplatesSheet({
  visible,
  onClose,
  tokens,
  copy,
  fetchTemplates,
  onSelectTemplate,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly fetchTemplates: (category?: string, query?: string) => Promise<readonly BotTemplateItem[]>;
  readonly onSelectTemplate: (tpl: BotTemplateItem) => void;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [loading, setLoading] = useState(false);
  const [templates, setTemplates] = useState<readonly BotTemplateItem[]>([]);

  const categories = useMemo(
    () => [
      { id: "", label: copy.workbench.rooms.botTemplateAll },
      { id: "coding", label: copy.workbench.rooms.botTemplateCatCoding },
      { id: "releases", label: copy.workbench.rooms.botTemplateCatReleases },
      { id: "support", label: copy.workbench.rooms.botTemplateCatSupport },
      { id: "planning", label: copy.workbench.rooms.botTemplateCatPlanning },
      { id: "ops", label: copy.workbench.rooms.botTemplateCatOps },
      { id: "personal", label: copy.workbench.rooms.botTemplateCatPersonal },
    ],
    [copy]
  );

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    setLoading(true);
    void fetchTemplates(category, query.trim())
      .then((list) => {
        if (!cancelled) setTemplates(list);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, category, query, fetchTemplates]);

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      kicker={copy.workbench.rooms.templatesTag}
      title={copy.workbench.rooms.templatesTitle}
      closeLabel={copy.workbench.closePopover}
      maxHeight="86%"
    >
      <View style={styles.filterHeader}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={copy.workbench.rooms.botTemplateSearchPlaceholder}
          placeholderTextColor={tokens.textSecondary}
          style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
        />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
          {categories.map((cat) => {
            const active = category === cat.id;
            return (
              <Pressable
                key={cat.id === "" ? "_" : cat.id}
                onPress={() => setCategory(cat.id)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                    borderColor: active ? tokens.accentBorder : tokens.border,
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                  {cat.label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
      <ScrollView contentContainerStyle={styles.scrollBody}>
        {loading ? (
          <ActivityIndicator size="small" color={tokens.accentText} style={styles.loaderPad} />
        ) : templates.length === 0 ? (
          <Text style={[styles.mutedText, { color: tokens.textSecondary }]}>
            {copy.workbench.rooms.botTemplateEmpty}
          </Text>
        ) : (
          templates.map((tpl) => (
            <Pressable
              key={tpl.id}
              onPress={() => onSelectTemplate(tpl)}
              style={[styles.listRow, { borderBottomColor: tokens.border }]}
            >
              <BotAvatar
                avatar={tpl.avatar}
                seedName={tpl.name}
                size={32}
                showStateDot={false}
                tokens={tokens}
              />
              <View style={styles.flex}>
                <Text style={[styles.rowTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
                  {tpl.name}
                </Text>
                {(() => {
                  const descText = tpl.description || tpl.line || "";
                  return descText ? (
                    <Text style={[styles.rowDesc, { color: tokens.textSecondary }]} numberOfLines={2}>
                      {descText}
                    </Text>
                  ) : null;
                })()}
              </View>
              <Text style={[styles.actionLink, { color: tokens.accentText }]}>
                {copy.workbench.rooms.botUseTemplate}
              </Text>
            </Pressable>
          ))
        )}
      </ScrollView>
    </BottomSheet>
  );
}

export function BotCreateSheet({
  visible,
  onClose,
  tokens,
  copy,
  engines,
  folders,
  projects,
  auth,
  initialTemplate,
  onCreate,
  onUploadAvatar,
  showToast,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly engines: readonly EngineCatalogEntry[];
  readonly folders: readonly BotFolder[];
  readonly projects?: readonly ProjectCatalogEntry[];
  readonly auth?: BotAvatarAuth | null;
  readonly initialTemplate: BotTemplateItem | null;
  readonly onCreate: (payload: Readonly<Record<string, unknown>>) => Promise<{ ok: boolean; error?: string }>;
  readonly onUploadAvatar?: () => Promise<{ ok: boolean; url?: string; error?: string }>;
  readonly showToast: (text: string, tone?: "info" | "ok" | "warn" | "error") => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [soul, setSoul] = useState("");
  const [engine, setEngine] = useState("");
  const [defaultCwd, setDefaultCwd] = useState("");
  const [folderId, setFolderId] = useState("");
  const [shapeId, setShapeId] = useState(BOT_AVATAR_GALLERY[0]?.id || "blob");
  const [color, setColor] = useState<string>(BOT_AVATAR_PALETTE[0]?.value || "#dfb053");
  const [uploadedAvatarUrl, setUploadedAvatarUrl] = useState("");
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [saving, setSaving] = useState(false);

  const availEngines = useMemo(
    () => engines.filter((e) => e.available !== false),
    [engines]
  );

  useEffect(() => {
    if (!visible) return;
    if (initialTemplate) {
      setName(initialTemplate.name || "");
      setDescription(initialTemplate.description || initialTemplate.line || "");
      setSoul(
        initialTemplate.soul ||
          [initialTemplate.line, initialTemplate.watches, initialTemplate.does, initialTemplate.reports]
            .filter(Boolean)
            .join("\n")
      );
      setEngine(initialTemplate.defaultEngine || availEngines[0]?.engine || "codex");
    } else {
      setName("");
      setDescription("");
      setSoul("");
      setEngine(availEngines[0]?.engine || "codex");
    }
    setDefaultCwd("");
    setFolderId("");
    setUploadedAvatarUrl("");
    if (initialTemplate?.avatar) {
      const resolved = resolveBotAvatarConfig(initialTemplate.avatar, initialTemplate.name || "");
      if (resolved.kind === "open-bot-avatar" && resolved.definition?.id) {
        setShapeId(resolved.definition.id);
        setColor(resolved.color || BOT_AVATAR_PALETTE[0]?.value || "#dfb053");
        return;
      }
    }
    setShapeId(BOT_AVATAR_GALLERY[0]?.id || "blob");
    setColor(BOT_AVATAR_PALETTE[0]?.value || "#dfb053");
  }, [visible, initialTemplate, availEngines]);

  const handleUploadAvatar = async () => {
    if (!onUploadAvatar || uploadingAvatar) return;
    setUploadingAvatar(true);
    const res = await onUploadAvatar();
    setUploadingAvatar(false);
    if (res.ok && res.url) {
      setUploadedAvatarUrl(res.url);
      showToast(copy.workbench.fileUploaded, "ok");
    } else if (res.error && res.error !== "CANCELLED") {
      showToast(res.error || copy.workbench.uploadFailed, "error");
    }
  };

  const handleSave = async () => {
    const cleanName = name.trim();
    if (!cleanName || saving) return;
    setSaving(true);
    const res = await onCreate({
      name: cleanName,
      description: description.trim(),
      soul: soul.trim(),
      defaultEngine: engine || availEngines[0]?.engine || "codex",
      ...(defaultCwd.trim() ? { defaultCwd: defaultCwd.trim() } : {}),
      ...(folderId ? { folderId } : {}),
      avatar: uploadedAvatarUrl
        ? uploadedAvatarUrl
        : {
            kind: "open-bot-avatar",
            definition: getGalleryAvatarById(shapeId) ?? BOT_AVATAR_GALLERY[0],
            color,
          },
      ...(initialTemplate ? { templateId: initialTemplate.id } : {}),
    });
    setSaving(false);
    if (res.ok) {
      showToast(copy.workbench.rooms.botSaved, "ok");
      onClose();
    } else {
      showToast(res.error || copy.workbench.errorGeneric, "error");
    }
  };

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      title={copy.workbench.rooms.botCreate}
      closeLabel={copy.workbench.closePopover}
      maxHeight="88%"
      footer={
        <View style={styles.footerRow}>
          <Pressable
            onPress={onClose}
            style={[styles.btnGhost, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
          >
            <Text style={[styles.btnText, { color: tokens.textSecondary }]}>{copy.session.menuCancel}</Text>
          </Pressable>
          <Pressable
            disabled={!name.trim() || saving}
            onPress={() => void handleSave()}
            style={[styles.btnPrimary, { backgroundColor: tokens.accent, opacity: !name.trim() || saving ? 0.5 : 1 }]}
          >
            {saving ? (
              <ActivityIndicator size="small" color={tokens.accentForeground} />
            ) : (
              <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>{copy.workbench.rooms.botCreate}</Text>
            )}
          </Pressable>
        </View>
      }
    >
      <ScrollView contentContainerStyle={styles.scrollBody} keyboardShouldPersistTaps="handled">
        <View style={styles.avatarPreviewRow}>
          {uploadedAvatarUrl ? (
            <BotAvatar avatar={uploadedAvatarUrl} seedName={name || copy.workbench.rooms.botName} size={52} showStateDot={false} tokens={tokens} auth={auth} />
          ) : (
            <BotAvatar shapeId={shapeId} color={color} size={52} showStateDot={false} tokens={tokens} />
          )}
          <View style={styles.flex}>
            <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.workbench.rooms.botName}</Text>
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder={copy.workbench.rooms.botName}
              placeholderTextColor={tokens.textSecondary}
              style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
            />
          </View>
        </View>

        {onUploadAvatar ? (
          <View style={styles.chipRow}>
            <Pressable
              disabled={uploadingAvatar}
              onPress={() => void handleUploadAvatar()}
              style={[styles.chipIcon, { backgroundColor: tokens.accentSoftBg, borderColor: tokens.accentBorder }]}
            >
              {uploadingAvatar ? (
                <ActivityIndicator size="small" color={tokens.accentText} />
              ) : (
                <Upload size={14} color={tokens.accentText} />
              )}
              <Text style={[styles.chipText, { color: tokens.accentText }]}>
                {copy.workbench.rooms.botAvatarUpload}
              </Text>
            </Pressable>
            {uploadedAvatarUrl ? (
              <Pressable
                onPress={() => setUploadedAvatarUrl("")}
                style={[styles.chip, { backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
              >
                <Text style={[styles.chipText, { color: tokens.textSecondary }]}>
                  {copy.workbench.rooms.botAvatarShape}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.workbench.rooms.botAvatarShape}</Text>
        <View style={styles.shapeGrid}>
          {BOT_AVATAR_GALLERY.map((item) => {
            const active = !uploadedAvatarUrl && shapeId === item.id;
            return (
              <Pressable
                key={item.id}
                onPress={() => {
                  setUploadedAvatarUrl("");
                  setShapeId(item.id);
                }}
                style={[
                  styles.shapeCell,
                  {
                    backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                    borderColor: active ? tokens.accentBorder : "transparent",
                  },
                ]}
              >
                <BotAvatar shapeId={item.id} color={color} size={28} showStateDot={false} tokens={tokens} />
              </Pressable>
            );
          })}
        </View>

        <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.workbench.rooms.botAvatarColor}</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
          {BOT_AVATAR_PALETTE.map((swatch) => {
            const hex = swatch.value;
            const active = color.toLowerCase() === hex.toLowerCase();
            return (
              <Pressable
                key={hex}
                onPress={() => setColor(hex)}
                accessibilityLabel={swatch.name}
                style={[
                  styles.colorSwatch,
                  {
                    backgroundColor: hex,
                    borderColor: active ? tokens.textPrimary : "transparent",
                    borderWidth: active ? 2 : 0,
                  },
                ]}
              />
            );
          })}
        </ScrollView>

        <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.workbench.rooms.botPurposeLabel}</Text>
        <TextInput
          value={description}
          onChangeText={setDescription}
          placeholder={copy.workbench.rooms.botPurposePlaceholder}
          placeholderTextColor={tokens.textSecondary}
          style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
        />

        <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.createModal.engineLabel}</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
          {availEngines.slice(0, 14).map((eng) => {
            const active = engine === eng.engine;
            return (
              <Pressable
                key={eng.engine}
                onPress={() => setEngine(eng.engine)}
                style={[
                  styles.chipIcon,
                  {
                    backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                    borderColor: active ? tokens.accentBorder : tokens.border,
                  },
                ]}
              >
                <EngineBrandIcon engine={eng.engine} size={15} monoColor={active ? tokens.accentText : tokens.textSecondary} />
                <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                  {eng.label || eng.engine}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        {projects && projects.length > 0 ? (
          <>
            <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.workbench.rooms.botProfileComputer}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
              <Pressable
                onPress={() => setDefaultCwd("")}
                style={[
                  styles.chip,
                  {
                    backgroundColor: !defaultCwd ? tokens.accentSoftBg : tokens.bgSecondary,
                    borderColor: !defaultCwd ? tokens.accentBorder : tokens.border,
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: !defaultCwd ? tokens.accentText : tokens.textPrimary }]}>
                  {copy.theme.auto}
                </Text>
              </Pressable>
              {projects.slice(0, 12).map((p) => {
                const pathVal = String(p.path || p.rawPath || "");
                if (!pathVal) return null;
                const active = defaultCwd === pathVal;
                return (
                  <Pressable
                    key={pathVal}
                    onPress={() => setDefaultCwd(pathVal)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                        borderColor: active ? tokens.accentBorder : tokens.border,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]} numberOfLines={1}>
                      {p.name || pathVal}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </>
        ) : null}

        {folders.length > 0 ? (
          <>
            <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.workbench.rooms.botImportFolderLabel}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
              <Pressable
                onPress={() => setFolderId("")}
                style={[
                  styles.chip,
                  {
                    backgroundColor: !folderId ? tokens.accentSoftBg : tokens.bgSecondary,
                    borderColor: !folderId ? tokens.accentBorder : tokens.border,
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: !folderId ? tokens.accentText : tokens.textPrimary }]}>
                  {copy.workbench.rooms.botFolderUnfiled}
                </Text>
              </Pressable>
              {folders.map((f) => {
                const active = folderId === f.id;
                return (
                  <Pressable
                    key={f.id}
                    onPress={() => setFolderId(f.id)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                        borderColor: active ? tokens.accentBorder : tokens.border,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                      {f.name}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </>
        ) : null}

        <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.workbench.rooms.botSoul}</Text>
        <TextInput
          value={soul}
          onChangeText={setSoul}
          multiline
          placeholder={copy.workbench.rooms.botPurposePlaceholder}
          placeholderTextColor={tokens.textSecondary}
          style={[
            styles.inputMulti,
            { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border },
          ]}
        />
      </ScrollView>
    </BottomSheet>
  );
}

export function BotFolderSheet({
  visible,
  onClose,
  tokens,
  copy,
  editingFolder,
  onCreate,
  onUpdate,
  onDelete,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly editingFolder: BotFolder | null;
  readonly onCreate: (name: string) => Promise<boolean>;
  readonly onUpdate: (folderId: string, patch: { name?: string }) => Promise<boolean>;
  readonly onDelete: (folderId: string) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setName(editingFolder?.name || "");
  }, [visible, editingFolder]);

  const handleSave = async () => {
    const clean = name.trim();
    if (!clean || saving) return;
    setSaving(true);
    const ok = editingFolder ? await onUpdate(editingFolder.id, { name: clean }) : await onCreate(clean);
    setSaving(false);
    if (ok) onClose();
  };

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      title={editingFolder ? copy.workbench.rooms.botFolderRename : copy.workbench.rooms.botFolderNew}
      closeLabel={copy.workbench.closePopover}
      footer={
        <View style={styles.footerRow}>
          {editingFolder ? (
            <Pressable
              disabled={saving}
              onPress={() => {
                setSaving(true);
                void onDelete(editingFolder.id).then((ok) => {
                  setSaving(false);
                  if (ok) onClose();
                });
              }}
              style={[styles.btnDanger, { borderColor: tokens.statusError }]}
            >
              <Trash2 size={15} color={tokens.statusError} />
              <Text style={[styles.btnText, { color: tokens.statusError }]}>
                {copy.workbench.rooms.botFolderDelete}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              onPress={onClose}
              style={[styles.btnGhost, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
            >
              <Text style={[styles.btnText, { color: tokens.textSecondary }]}>{copy.session.menuCancel}</Text>
            </Pressable>
          )}
          <Pressable
            disabled={!name.trim() || saving}
            onPress={() => void handleSave()}
            style={[styles.btnPrimary, { backgroundColor: tokens.accent, opacity: !name.trim() || saving ? 0.5 : 1 }]}
          >
            <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
              {copy.workbench.peers.saveBtn}
            </Text>
          </Pressable>
        </View>
      }
    >
      <View style={styles.scrollBody}>
        <TextInput
          value={name}
          onChangeText={setName}
          autoFocus
          placeholder={copy.workbench.rooms.botFolderNamePrompt}
          placeholderTextColor={tokens.textSecondary}
          style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
        />
      </View>
    </BottomSheet>
  );
}

export function BotImportSheet({
  visible,
  onClose,
  tokens,
  copy,
  fetchSources,
  applyImport,
  showToast,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly fetchSources: () => Promise<{ readonly sources: readonly Record<string, unknown>[]; readonly exportPrompt: string }>;
  readonly applyImport: (payload: Readonly<Record<string, unknown>>) => Promise<{ ok: boolean; error?: string }>;
  readonly showToast: (text: string, tone?: "info" | "ok" | "warn" | "error") => void;
}) {
  const [loading, setLoading] = useState(false);
  const [sources, setSources] = useState<readonly Record<string, unknown>[]>([]);
  const [exportPrompt, setExportPrompt] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    setLoading(true);
    setSelectedIds(new Set());
    void fetchSources()
      .then((res) => {
        if (!cancelled) {
          setSources(res.sources);
          setExportPrompt(res.exportPrompt);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, fetchSources]);

  const toggleId = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const flattenedCandidates = useMemo(() => {
    const out: Array<{
      key: string;
      app: string;
      name: string;
      path: string;
      absolutePath: string;
      importedName: string;
    }> = [];
    for (const src of sources) {
      const app = String(src.app || "export");
      const nestedBots = Array.isArray(src.bots) ? (src.bots as Record<string, unknown>[]) : [];
      if (nestedBots.length > 0) {
        for (const cand of nestedBots) {
          const absPath = String(cand.absolutePath || cand.path || "");
          const relPath = String(cand.path || absPath);
          const name = String(cand.name || cand.agent || relPath);
          const importedAs = cand.importedAs as { name?: string } | undefined;
          out.push({
            key: `${app}:${absPath || relPath}:${name}`,
            app,
            name,
            path: relPath,
            absolutePath: absPath || relPath,
            importedName: importedAs?.name ? String(importedAs.name) : "",
          });
        }
      } else if (src.absolutePath || src.path || src.folderPath) {
        const absPath = String(src.absolutePath || src.folderPath || src.path || "");
        const relPath = String(src.path || absPath);
        const name = String(src.name || src.label || relPath);
        out.push({
          key: `${app}:${absPath}:${name}`,
          app,
          name,
          path: relPath,
          absolutePath: absPath,
          importedName: "",
        });
      }
    }
    return out;
  }, [sources]);

  const handleImport = async () => {
    if (selectedIds.size === 0 || importing) return;
    setImporting(true);
    const chosen = flattenedCandidates.filter((c) => selectedIds.has(c.key));
    let importedCount = 0;
    let lastError = "";
    for (const item of chosen) {
      const res = await applyImport({
        app: item.app,
        folderPath: item.absolutePath || item.path,
        botName: item.name,
        confirmed: true,
      });
      if (res.ok) importedCount += 1;
      else lastError = res.error || copy.workbench.errorGeneric;
    }
    setImporting(false);
    if (importedCount > 0 && !lastError) {
      showToast(copy.workbench.rooms.botSaved, "ok");
      onClose();
    } else if (lastError) {
      showToast(lastError, "error");
    }
  };

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      title={copy.workbench.rooms.botImportTitle}
      closeLabel={copy.workbench.closePopover}
      footer={
        <View style={styles.footerRow}>
          <Pressable
            onPress={() => {
              void LmcpBridge.copyToClipboard(exportPrompt || copy.workbench.rooms.botImportExportPrompt);
              showToast(copy.workbench.rooms.botImportCopiedToast, "ok");
            }}
            style={[styles.btnGhost, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
          >
            <Copy size={14} color={tokens.textPrimary} />
            <Text style={[styles.btnText, { color: tokens.textPrimary }]} numberOfLines={1}>
              {copy.workbench.rooms.botImportCopyPrompt}
            </Text>
          </Pressable>
          <Pressable
            disabled={selectedIds.size === 0 || importing}
            onPress={() => void handleImport()}
            style={[styles.btnPrimary, { backgroundColor: tokens.accent, opacity: selectedIds.size === 0 || importing ? 0.5 : 1 }]}
          >
            <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
              {copy.workbench.rooms.botImportApplyBtn}
            </Text>
          </Pressable>
        </View>
      }
    >
      <ScrollView contentContainerStyle={styles.scrollBody}>
        <Text style={[styles.mutedText, { color: tokens.textSecondary }]}>
          {copy.workbench.rooms.botImportExportHint}
        </Text>
        {loading ? (
          <ActivityIndicator size="small" color={tokens.accentText} style={styles.loaderPad} />
        ) : flattenedCandidates.length === 0 ? (
          <Text style={[styles.mutedText, { color: tokens.textSecondary }]}>
            {copy.workbench.rooms.botImportScanEmpty}
          </Text>
        ) : (
          flattenedCandidates.map((cand) => {
            const active = selectedIds.has(cand.key);
            return (
              <Pressable
                key={cand.key}
                onPress={() => toggleId(cand.key)}
                style={[styles.listRow, { borderBottomColor: tokens.border }]}
              >
                <Folder size={16} color={active ? tokens.accentText : tokens.textSecondary} />
                <View style={styles.flex}>
                  <Text style={[styles.rowTitle, { color: tokens.textPrimary }]} numberOfLines={1}>
                    {cand.name}
                  </Text>
                  <Text style={[styles.rowDesc, { color: tokens.textSecondary }]} numberOfLines={1}>
                    {`${cand.app} · ${cand.path}`}
                  </Text>
                </View>
                {active ? <Check size={16} color={tokens.accentText} /> : null}
              </Pressable>
            );
          })
        )}
      </ScrollView>
    </BottomSheet>
  );
}

export function BotProfileSheet({
  visible,
  onClose,
  bot,
  auth,
  tokens,
  copy,
  folders,
  engines,
  projects,
  fetchProfile,
  onUpdate,
  onSaveDocument,
  onDelete,
  onOpenChat,
  onOpenShare,
  showToast,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly bot: BotRecord | null;
  readonly auth: BotAvatarAuth | null;
  readonly tokens: ThemePaletteTokens;
  readonly copy: UiCopy;
  readonly folders: readonly BotFolder[];
  readonly engines?: readonly EngineCatalogEntry[];
  readonly projects?: readonly ProjectCatalogEntry[];
  readonly fetchProfile: (botId: string) => Promise<Record<string, unknown> | null>;
  readonly onUpdate: (botId: string, patch: Readonly<Record<string, unknown>>) => Promise<boolean>;
  readonly onSaveDocument?: (botId: string, name: "SOUL.md" | "MEMORY.md" | "AGENTS.md", content: string) => Promise<boolean>;
  readonly onDelete: (botId: string) => Promise<boolean>;
  readonly onOpenChat: (bot: BotRecord) => void;
  readonly onOpenShare?: (bot: BotRecord) => void;
  readonly showToast: (text: string, tone?: "info" | "ok" | "warn" | "error") => void;
}) {
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [soul, setSoul] = useState("");
  const [defaultEngine, setDefaultEngine] = useState("");
  const [defaultCwd, setDefaultCwd] = useState("");
  const [notifyEnabled, setNotifyEnabled] = useState(true);
  const [folderId, setFolderId] = useState("");
  const [skillsCount, setSkillsCount] = useState(0);
  const [enabledConns, setEnabledConns] = useState(0);
  const [enabledAutos, setEnabledAutos] = useState(0);
  const [libraryCount, setLibraryCount] = useState(0);
  const [boundSessionId, setBoundSessionId] = useState("");
  const [saving, setSaving] = useState(false);

  const isExternalBot = bot?.runtimeKind === "external";
  const initialSoulRef = useRef("");
  const botRef = useRef<BotRecord | null>(bot);
  botRef.current = bot;

  useEffect(() => {
    const cur = botRef.current;
    if (!visible || !cur) return;
    setEditing(false);
    setConfirmDelete(false);
    setName(cur.name || "");
    setDescription(cur.description || cur.purpose || "");
    setSoul("");
    initialSoulRef.current = "";
    setDefaultEngine(cur.defaultEngine || cur.runtime?.engine || "");
    setDefaultCwd(String((cur as unknown as Record<string, unknown>).defaultCwd || ""));
    setFolderId(cur.folderId || "");
    setNotifyEnabled(cur.guardrails?.notificationsEnabled !== false);
    setBoundSessionId(String(cur.runtime?.sessionId || ""));
    setSkillsCount(Array.isArray(cur.skills) ? cur.skills.filter(Boolean).length : 0);
    setEnabledConns(0);
    setEnabledAutos(0);
    setLibraryCount(0);
    let cancelled = false;
    void fetchProfile(cur.botId).then((prof) => {
      if (cancelled || !prof) return;
      const profBot = prof.bot as BotRecord | undefined;
      if (typeof prof.soul === "string") {
        setSoul(prof.soul);
        initialSoulRef.current = prof.soul;
      }
      if (profBot?.defaultEngine) setDefaultEngine(String(profBot.defaultEngine));
      const pCwd = (profBot as unknown as Record<string, unknown> | undefined)?.defaultCwd;
      if (typeof pCwd === "string") setDefaultCwd(pCwd);
      if (profBot?.guardrails) {
        setNotifyEnabled(profBot.guardrails.notificationsEnabled !== false);
      }
      const rt = prof.runtime as { sessionId?: string } | undefined;
      if (rt?.sessionId) setBoundSessionId(String(rt.sessionId));
      const localCount =
        typeof prof.localSkillsCount === "number" && prof.localSkillsCount > 0
          ? prof.localSkillsCount
          : Array.isArray(prof.localSkills)
            ? prof.localSkills.length
            : Array.isArray(profBot?.skills)
              ? profBot.skills.filter(Boolean).length
              : 0;
      setSkillsCount(localCount);
      if (Array.isArray(prof.connectors)) {
        setEnabledConns(prof.connectors.filter((c) => Boolean((c as { enabled?: boolean })?.enabled)).length);
      }
      if (Array.isArray(prof.automations)) {
        setEnabledAutos(prof.automations.filter((a) => Boolean((a as { enabled?: boolean })?.enabled)).length);
      }
      const topics = Array.isArray(prof.memoryTopics) ? prof.memoryTopics.length : 0;
      const docCount = (typeof prof.soul === "string" && prof.soul.trim() ? 1 : 0) + (typeof prof.memory === "string" && prof.memory.trim() ? 1 : 0);
      setLibraryCount(topics + docCount);
    });
    return () => {
      cancelled = true;
    };
  }, [visible, bot?.botId, fetchProfile]);

  useEffect(() => {
    if (!visible || !bot) return;
    setNotifyEnabled(bot.guardrails?.notificationsEnabled !== false);
    if (bot.runtime?.sessionId) setBoundSessionId(String(bot.runtime.sessionId));
    if (!editing) {
      setName(bot.name || "");
      setDescription(bot.description || bot.purpose || "");
      setFolderId(bot.folderId || "");
    }
  }, [visible, bot, editing]);

  if (!bot) return null;

  const handleSave = async () => {
    if (saving || !name.trim()) return;
    setSaving(true);
    const patch: Record<string, unknown> = {
      name: name.trim(),
      description: description.trim(),
      folderId: folderId || "",
      ...(isExternalBot
        ? {}
        : {
            ...(defaultEngine ? { defaultEngine } : {}),
            ...(defaultCwd.trim() ? { defaultCwd: defaultCwd.trim() } : {}),
          }),
    };
    const patchOk = await onUpdate(bot.botId, patch);
    let ok = patchOk;
    if (patchOk && !isExternalBot && onSaveDocument && soul !== initialSoulRef.current) {
      ok = await onSaveDocument(bot.botId, "SOUL.md", soul);
    }
    setSaving(false);
    if (ok) {
      initialSoulRef.current = soul;
      setEditing(false);
      showToast(copy.workbench.rooms.botSaved, "ok");
    } else {
      showToast(copy.workbench.errorGeneric, "error");
    }
  };

  const handleToggleNotify = (next: boolean) => {
    const prev = notifyEnabled;
    setNotifyEnabled(next);
    const nextGuardrails = { ...(bot.guardrails || {}), notificationsEnabled: next };
    void onUpdate(bot.botId, { guardrails: nextGuardrails }).then((ok) => {
      if (!ok) {
        setNotifyEnabled(prev);
        showToast(copy.workbench.rooms.botUnavailable, "error");
      }
    });
  };

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      tokens={tokens}
      title={copy.workbench.rooms.botProfileTitle}
      closeLabel={copy.workbench.closePopover}
      headerRight={
        <Pressable
          onPress={() => setEditing((v) => !v)}
          hitSlop={6}
          style={styles.headerActionBtn}
        >
          <Text style={[styles.actionLink, { color: tokens.accentText }]}>
            {editing ? copy.session.menuCancel : copy.workbench.rooms.botProfileEditBtn}
          </Text>
        </Pressable>
      }
      footer={
        <View style={styles.footerRow}>
          {editing ? (
            <Pressable
              disabled={saving}
              onPress={() => void handleSave()}
              style={[styles.btnPrimary, { backgroundColor: tokens.accent }]}
            >
              <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
                {copy.workbench.peers.saveBtn}
              </Text>
            </Pressable>
          ) : (
            <>
              <Pressable
                onPress={() => {
                  onClose();
                  onOpenChat(bot);
                }}
                style={[styles.btnPrimary, { backgroundColor: tokens.accent }]}
              >
                <MessageSquare size={15} color={tokens.accentForeground} />
                <Text style={[styles.btnPrimaryText, { color: tokens.accentForeground }]}>
                  {copy.workbench.rooms.botChat}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  void LmcpBridge.copyToClipboard(bot.botId);
                  showToast(copy.workbench.rooms.botProfileIdCopied, "ok");
                }}
                style={[styles.btnGhost, { borderColor: tokens.border, backgroundColor: tokens.bgSecondary }]}
              >
                <Copy size={14} color={tokens.textPrimary} />
                <Text style={[styles.btnText, { color: tokens.textPrimary }]} numberOfLines={1}>
                  {copy.workbench.rooms.botProfileCopyId}
                </Text>
              </Pressable>
            </>
          )}
        </View>
      }
    >
      <ScrollView contentContainerStyle={styles.scrollBody}>
        <View style={styles.profileHero}>
          <BotAvatar
            avatar={bot.avatar}
            seedName={bot.name || bot.botId}
            size={56}
            tokens={tokens}
            auth={auth}
          />
          <View style={styles.flex}>
            {editing ? (
              <TextInput
                value={name}
                onChangeText={setName}
                style={[styles.input, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
              />
            ) : (
              <Text style={[styles.profileName, { color: tokens.textPrimary }]}>{bot.name || bot.botId}</Text>
            )}
            <View style={styles.metaInline}>
              <EngineBrandIcon engine={bot.defaultEngine || bot.runtime?.engine || "codex"} size={14} monoColor={tokens.textSecondary} />
              <BrandMonoText weight="medium" style={[styles.rowDesc, { color: tokens.textSecondary }]}>
                {bot.defaultEngine || bot.runtime?.engine || "codex"}
              </BrandMonoText>
            </View>
          </View>
        </View>

        {editing ? (
          <>
            <TextInput
              value={description}
              onChangeText={setDescription}
              multiline
              placeholder={copy.workbench.rooms.botPurposePlaceholder}
              placeholderTextColor={tokens.textSecondary}
              style={[styles.inputMulti, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
            />
            {!isExternalBot ? (
              <>
                <Text style={[styles.label, { color: tokens.textSecondary }]}>{copy.workbench.rooms.botSoul}</Text>
                <TextInput
                  value={soul}
                  onChangeText={setSoul}
                  multiline
                  placeholder={copy.workbench.rooms.botPurposePlaceholder}
                  placeholderTextColor={tokens.textSecondary}
                  style={[styles.inputMulti, { color: tokens.textPrimary, backgroundColor: tokens.bgSecondary, borderColor: tokens.border }]}
                />
              </>
            ) : null}
            {engines && engines.length > 0 && !isExternalBot ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
                {engines.filter((e) => e.available !== false).slice(0, 14).map((eng) => {
                  const active = defaultEngine === eng.engine;
                  return (
                    <Pressable
                      key={eng.engine}
                      onPress={() => setDefaultEngine(eng.engine)}
                      style={[
                        styles.chipIcon,
                        {
                          backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                          borderColor: active ? tokens.accentBorder : tokens.border,
                        },
                      ]}
                    >
                      <EngineBrandIcon engine={eng.engine} size={14} monoColor={active ? tokens.accentText : tokens.textSecondary} />
                      <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>
                        {eng.label || eng.engine}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}
            {projects && projects.length > 0 ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
                {projects.slice(0, 10).map((p) => {
                  const pv = String(p.path || p.rawPath || "");
                  if (!pv) return null;
                  const active = defaultCwd === pv;
                  return (
                    <Pressable
                      key={pv}
                      onPress={() => setDefaultCwd(pv)}
                      style={[
                        styles.chip,
                        {
                          backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary,
                          borderColor: active ? tokens.accentBorder : tokens.border,
                        },
                      ]}
                    >
                      <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]} numberOfLines={1}>
                        {p.name || pv}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}
          </>
        ) : bot.description ? (
          <Text style={[styles.mutedText, { color: tokens.textSecondary }]}>{bot.description}</Text>
        ) : null}

        <View style={[styles.infoRow, { borderBottomColor: tokens.border }]}>
          <View style={styles.metaInline}>
            <Folder size={15} color={tokens.textSecondary} />
            <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
              {copy.workbench.rooms.botProfileLibrary}
            </Text>
          </View>
          <BrandMonoText weight="medium" style={[styles.rowDesc, { color: tokens.textSecondary }]}>
            {String(libraryCount)}
          </BrandMonoText>
        </View>

        <View style={[styles.infoRow, { borderBottomColor: tokens.border }]}>
          <View style={styles.metaInline}>
            <Monitor size={15} color={tokens.textSecondary} />
            <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
              {copy.workbench.rooms.botProfileComputer}
            </Text>
          </View>
          <Text style={[styles.rowDesc, { color: tokens.textSecondary }]} numberOfLines={1}>
            {boundSessionId
              ? ((copy.engines as Record<string, string>)[bot.defaultEngine || bot.runtime?.engine || ""] || bot.defaultEngine || boundSessionId)
              : copy.workbench.rooms.botProfileUnbound}
          </Text>
        </View>

        {!isExternalBot ? (
          <>
            <View style={[styles.infoRow, { borderBottomColor: tokens.border }]}>
              <View style={styles.metaInline}>
                <Globe size={15} color={tokens.textSecondary} />
                <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
                  {copy.workbench.rooms.botConnectorsTitle}
                </Text>
              </View>
              <Text style={[styles.rowDesc, { color: tokens.textSecondary }]}>
                {enabledConns > 0
                  ? copy.workbench.rooms.botProfileEnabledCount.replace("{n}", String(enabledConns))
                  : copy.workbench.rooms.botProfileNotConfigured}
              </Text>
            </View>

            <View style={[styles.infoRow, { borderBottomColor: tokens.border }]}>
              <View style={styles.metaInline}>
                <Clock size={15} color={tokens.textSecondary} />
                <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
                  {copy.workbench.rooms.botAutomationsTitle}
                </Text>
              </View>
              <Text style={[styles.rowDesc, { color: tokens.textSecondary }]}>
                {copy.workbench.rooms.botProfileEnabledCount.replace("{n}", String(enabledAutos))}
              </Text>
            </View>
          </>
        ) : null}

        <View style={[styles.infoRow, { borderBottomColor: tokens.border }]}>
          <View style={styles.metaInline}>
            <Share2 size={15} color={tokens.textSecondary} />
            <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
              {copy.workbench.rooms.botProfileSkills}
            </Text>
          </View>
          <Text style={[styles.rowDesc, { color: tokens.textSecondary }]}>
            {copy.workbench.rooms.botProfileSkillsCount.replace("{n}", String(skillsCount))}
          </Text>
        </View>

        {!isExternalBot && onOpenShare ? (
          <Pressable
            onPress={() => {
              onClose();
              onOpenShare(bot);
            }}
            style={[styles.infoRow, { borderBottomColor: tokens.border }]}
          >
            <View style={styles.metaInline}>
              <Share2 size={15} color={tokens.accentText} />
              <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
                {copy.workbench.rooms.botShareTitle}
              </Text>
            </View>
            <Text style={[styles.actionLink, { color: tokens.accentText }]}>
              {copy.workbench.rooms.botShareCreateBtn}
            </Text>
          </Pressable>
        ) : null}

        {!isExternalBot ? (
          <View style={[styles.infoRow, { borderBottomColor: tokens.border }]}>
            <View style={styles.flex}>
              <Text style={[styles.rowTitle, { color: tokens.textPrimary }]}>
                {copy.workbench.rooms.botProfileNotifyTitle}
              </Text>
              <Text style={[styles.rowDesc, { color: tokens.textSecondary }]}>
                {copy.workbench.rooms.botProfileNotifyHint}
              </Text>
            </View>
            <Switch
              value={notifyEnabled}
              onValueChange={handleToggleNotify}
              trackColor={{ false: tokens.border, true: tokens.accent }}
              thumbColor={notifyEnabled ? tokens.accentForeground : tokens.textSecondary}
            />
          </View>
        ) : null}

        {editing && folders.length > 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
            <Pressable
              onPress={() => setFolderId("")}
              style={[styles.chip, { backgroundColor: !folderId ? tokens.accentSoftBg : tokens.bgSecondary, borderColor: !folderId ? tokens.accentBorder : tokens.border }]}
            >
              <Text style={[styles.chipText, { color: !folderId ? tokens.accentText : tokens.textPrimary }]}>
                {copy.workbench.rooms.botFolderUnfiled}
              </Text>
            </Pressable>
            {folders.map((f) => {
              const active = folderId === f.id;
              return (
                <Pressable
                  key={f.id}
                  onPress={() => setFolderId(f.id)}
                  style={[styles.chip, { backgroundColor: active ? tokens.accentSoftBg : tokens.bgSecondary, borderColor: active ? tokens.accentBorder : tokens.border }]}
                >
                  <Text style={[styles.chipText, { color: active ? tokens.accentText : tokens.textPrimary }]}>{f.name}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}

        {confirmDelete ? (
          <View style={[styles.confirmBox, { borderColor: tokens.statusError, backgroundColor: tokens.bgSecondary }]}>
            <Text style={[styles.rowDesc, { color: tokens.textPrimary }]}>
              {(isExternalBot
                ? copy.workbench.rooms.botDeleteExternalConfirmBody
                : copy.workbench.rooms.botDeleteConfirmBody
              ).replace("{name}", bot.name || bot.botId)}
            </Text>
            <View style={styles.footerRow}>
              <Pressable onPress={() => setConfirmDelete(false)} style={[styles.btnGhost, { borderColor: tokens.border }]}>
                <Text style={[styles.btnText, { color: tokens.textSecondary }]}>{copy.session.menuCancel}</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  void onDelete(bot.botId).then((ok) => {
                    if (ok) {
                      showToast(copy.workbench.rooms.botDeletedToast, "ok");
                      onClose();
                    }
                  });
                }}
                style={[styles.btnDanger, { borderColor: tokens.statusError }]}
              >
                <Text style={[styles.btnText, { color: tokens.statusError }]}>
                  {copy.workbench.rooms.botDeleteConfirmBtn}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <Pressable
            onPress={() => setConfirmDelete(true)}
            style={styles.deleteLinkRow}
          >
            <Trash2 size={15} color={tokens.statusError} />
            <Text style={[styles.btnText, { color: tokens.statusError }]}>{copy.workbench.rooms.botDelete}</Text>
          </Pressable>
        )}
      </ScrollView>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  filterHeader: {
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 6,
    gap: 8,
  },
  scrollBody: {
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 16,
    gap: 10,
  },
  loaderPad: {
    paddingVertical: 20,
  },
  chipRow: {
    gap: 6,
    paddingVertical: 2,
  },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  chipIcon: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
  },
  chipText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "500",
  },
  listRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  rowDesc: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 18,
  },
  mutedText: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    lineHeight: 19,
  },
  actionLink: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
  },
  headerActionBtn: {
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  input: {
    height: 38,
    paddingHorizontal: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    fontSize: DESIGN_METRICS.minFontSizePx,
  },
  inputMulti: {
    minHeight: 72,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    fontSize: DESIGN_METRICS.minFontSizePx,
    textAlignVertical: "top",
  },
  label: {
    fontSize: DESIGN_METRICS.minFontSizePx,
    fontWeight: "600",
    marginTop: 2,
  },
  avatarPreviewRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  shapeGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  shapeCell: {
    width: 38,
    height: 38,
    borderRadius: 3,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  colorSwatch: {
    width: 28,
    height: 28,
    borderRadius: 999,
  },
  profileHero: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  profileName: {
    fontSize: 16,
    fontWeight: "700",
  },
  metaInline: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    marginTop: 3,
  },
  infoRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  confirmBox: {
    padding: 10,
    borderLeftWidth: 2.5,
    borderRadius: 2,
    gap: 8,
  },
  deleteLinkRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 8,
  },
  footerRow: {
    flexDirection: "row",
    gap: 8,
  },
  btnGhost: {
    flex: 1,
    flexDirection: "row",
    gap: 5,
    height: 40,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
  },
  btnDanger: {
    flex: 1,
    flexDirection: "row",
    gap: 5,
    height: 40,
    borderWidth: 1,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
  },
  btnPrimary: {
    flex: 1.5,
    flexDirection: "row",
    gap: 6,
    height: 40,
    borderRadius: 3,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  btnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  btnPrimaryText: {
    fontSize: 14,
    fontWeight: "700",
  },
});
