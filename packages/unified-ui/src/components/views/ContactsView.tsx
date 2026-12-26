import React, { useMemo, useState } from "react";
import {
  Bot,
  ChevronRight,
  Copy,
  Cpu,
  Play,
  Plus,
  Search,
  Share2,
  Shuffle,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
import type { BotRecord } from "@localmcp/client-core";
import { resolveAgentAvailabilityHint, useI18n } from "@/lib/i18n";
import { writeClipboardSafe } from "@/lib/mobile-shell";
import { useApp } from "@/state/store";
import {
  BOT_AVATAR_GALLERY,
  BOT_AVATAR_PALETTE,
  BOT_TEMPLATES,
  BOT_TEMPLATE_CATEGORIES,
  BotAvatar,
  EngineIcon,
  localizeBotTemplate,
  randomBotAvatar,
  type BotTemplateRecord,
} from "@/lib/assets-bridge";
import { AdaptiveOverlay } from "@/components/shell/AdaptiveOverlay";

type ContactsSection = "bots" | "templates" | "external" | "engines";

export function ContactsView() {
  const { copy, locale, engineLabel } = useI18n();
  const app = useApp();
  const [section, setSection] = useState<ContactsSection>("bots");
  const [templateCat, setTemplateCat] = useState<string>("all");
  const [templateQuery, setTemplateQuery] = useState("");
  const [engineQuery, setEngineQuery] = useState("");
  const [editingBot, setEditingBot] = useState<BotRecord | null>(null);
  const [botName, setBotName] = useState("");
  const [botSoul, setBotSoul] = useState("");
  const [botMemory, setBotMemory] = useState("");
  const [botAvatar, setBotAvatar] = useState<unknown>(null);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [sharedBotLink, setSharedBotLink] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importSources, setImportSources] = useState<Array<{ app?: string; folderPath?: string; name?: string }>>([]);

  const openImportSources = () => {
    setImportOpen(true);
    void app.api
      .requestJson<{ sources?: Array<{ app?: string; bots?: Array<{ name?: string; absolutePath?: string; folderPath?: string }> }> }>(
        "/api/ui/bots/import/sources"
      )
      .then((res) => {
        if (res.ok && Array.isArray(res.data?.sources)) {
          const flat: Array<{ app?: string; folderPath?: string; name?: string }> = [];
          for (const src of res.data.sources) {
            for (const b of src.bots || []) {
              flat.push({
                app: src.app,
                name: b.name || b.folderPath,
                folderPath: b.absolutePath || b.folderPath,
              });
            }
          }
          setImportSources(flat);
        }
      });
  };

  const openEditBot = (bot: BotRecord) => {
    setEditingBot(bot);
    setBotName(bot.name || "");
    const extra = bot as unknown as Record<string, unknown>;
    setBotSoul(String(extra.soul || extra.rolePrompt || bot.description || ""));
    setBotMemory(String(extra.memory || ""));
    setBotAvatar(bot.avatar);
    setSharedBotLink("");
    setCreateModalOpen(true);
    void app.api
      .requestJson<{ soul?: string; memory?: string }>(`/api/ui/bots/${encodeURIComponent(bot.botId)}`)
      .then((res) => {
        if (res.ok && res.data) {
          if (typeof res.data.soul === "string") setBotSoul(res.data.soul);
          if (typeof res.data.memory === "string") setBotMemory(res.data.memory);
        }
      });
  };

  const openCreateNew = () => {
    setEditingBot(null);
    setBotName("");
    setBotSoul("");
    setBotMemory("");
    setBotAvatar(randomBotAvatar());
    setSharedBotLink("");
    setCreateModalOpen(true);
  };

  const handleSaveBot = async () => {
    const cleanName = botName.trim();
    if (!cleanName) return;
    if (editingBot) {
      const patchRes = await app.api.requestJson(`/api/ui/bots/${encodeURIComponent(editingBot.botId)}`, {
        method: "PATCH",
        body: JSON.stringify({ name: cleanName, avatar: botAvatar }),
      });
      const [soulRes, memRes] = await Promise.all([
        app.api.requestJson(`/api/ui/bots/${encodeURIComponent(editingBot.botId)}/documents`, {
          method: "PUT",
          body: JSON.stringify({ name: "SOUL.md", content: botSoul }),
        }),
        app.api.requestJson(`/api/ui/bots/${encodeURIComponent(editingBot.botId)}/documents`, {
          method: "PUT",
          body: JSON.stringify({ name: "MEMORY.md", content: botMemory }),
        }),
      ]);
      if (patchRes.ok && soulRes.ok && memRes.ok) {
        app.pushToast(copy.workbench.rooms.botSaved, "success");
        setCreateModalOpen(false);
        await app.refreshBootstrap();
      } else {
        app.pushToast(copy.workbench.errorGeneric, "error");
      }
      return;
    }
    const res = await app.api.requestJson("/api/ui/bots", {
      method: "POST",
      body: JSON.stringify({
        name: cleanName,
        soul: botSoul,
        memory: botMemory,
        avatar: botAvatar,
      }),
    });
    if (res.ok) {
      app.pushToast(copy.workbench.rooms.botSaved, "success");
      setCreateModalOpen(false);
      await app.refreshBootstrap();
    } else {
      app.pushToast(copy.workbench.errorGeneric, "error");
    }
  };

  const handleShareBot = async (botId: string) => {
    const res = await app.api.requestJson<{ share?: { shareUri?: string; previewUrl?: string } }>(
      `/api/ui/bots/${encodeURIComponent(botId)}/shares`,
      {
        method: "POST",
        body: JSON.stringify({ riskAccepted: true }),
      }
    );
    if (res.ok) {
      const shareLink = String(res.data?.share?.shareUri || res.data?.share?.previewUrl || "");
      if (shareLink) {
        setSharedBotLink(shareLink);
        if (await writeClipboardSafe(shareLink)) {
          app.pushToast(copy.share.copiedToast, "success");
          return;
        }
      }
      app.pushToast(copy.share.createdToast, "success");
    } else {
      app.pushToast(copy.share.loadFailed, "error");
    }
  };

  const handleDeleteBot = async (botId: string) => {
    const res = await app.api.requestJson(`/api/ui/bots/${encodeURIComponent(botId)}`, {
      method: "DELETE",
    });
    if (res.ok) {
      app.pushToast(copy.workbench.rooms.botDeletedToast, "info");
      setCreateModalOpen(false);
      await app.refreshBootstrap();
    } else {
      app.pushToast(copy.workbench.rooms.botDeleteFailed, "error");
    }
  };

  const handleUseTemplate = async (tpl: BotTemplateRecord) => {
    const loc = localizeBotTemplate(tpl, locale);
    const res = await app.api.requestJson("/api/ui/bots", {
      method: "POST",
      body: JSON.stringify({
        name: loc.displayName || tpl.name,
        soul: loc.displayDoes || tpl.line,
        avatar: tpl.avatar,
        templateId: tpl.id,
      }),
    });
    if (res.ok) {
      app.pushToast(copy.workbench.rooms.botSaved, "success");
      setSection("bots");
      await app.refreshBootstrap();
    } else {
      app.pushToast(copy.workbench.errorGeneric, "error");
    }
  };

  const filteredTemplates = useMemo(() => {
    const q = templateQuery.trim().toLowerCase();
    return BOT_TEMPLATES.map((t) => localizeBotTemplate(t, locale)).filter((t) => {
      if (templateCat !== "all" && t.category !== templateCat) return false;
      if (!q) return true;
      return (
        String(t.displayName || t.name).toLowerCase().includes(q) ||
        String(t.displayLine || t.line).toLowerCase().includes(q)
      );
    });
  }, [locale, templateCat, templateQuery]);

  const filteredEngines = useMemo(() => {
    const q = engineQuery.trim().toLowerCase();
    return app.engines.filter((e) => {
      if (!q) return true;
      return (
        e.id.toLowerCase().includes(q) ||
        String(e.label || "").toLowerCase().includes(q) ||
        engineLabel(e.id).toLowerCase().includes(q)
      );
    });
  }, [app.engines, engineLabel, engineQuery]);

  const catLabel = (cat: string): string => {
    const r = copy.workbench.rooms;
    if (cat === "coding") return r.botTemplateCatCoding;
    if (cat === "releases") return r.botTemplateCatReleases;
    if (cat === "support") return r.botTemplateCatSupport;
    if (cat === "planning") return r.botTemplateCatPlanning;
    if (cat === "ops") return r.botTemplateCatOps;
    if (cat === "personal") return r.botTemplateCatPersonal;
    return r.botTemplateAll;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* Header */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-[16px] font-semibold text-foreground">
            {copy.workbench.rooms.tabContacts}
          </h1>
          <span className="tabular-nums rounded-md bg-muted px-1.5 py-0.5 text-[11.5px] text-muted-foreground">
            {app.bots.length}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={openImportSources}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 text-[12px] hover:bg-accent"
          >
            <span>{copy.workbench.rooms.botImportBtn}</span>
          </button>
          <button
            type="button"
            onClick={openCreateNew}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3 text-[12.5px] font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="size-3.5" />
            <span>{copy.workbench.rooms.botCreate}</span>
          </button>
        </div>
      </header>

      {/* Section Tabs */}
      <div className="orca-scrollbar flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border bg-(--tab-bar) px-2.5 py-1.5 sm:gap-1 sm:px-4">
        {(
          [
            ["bots", copy.workbench.rooms.botsTitle, app.bots.length],
            ["templates", copy.workbench.rooms.contactsTemplatesTag, BOT_TEMPLATES.length],
            ["external", copy.workbench.rooms.contactsExternalTag, app.sharedBotContacts.length],
            ["engines", copy.desktop.nav.agents, app.engines.length],
          ] as const
        ).map(([id, label, count]) => (
          <button
            key={id}
            type="button"
            onClick={() => setSection(id)}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[12px] font-medium transition-colors sm:gap-1.5 sm:px-2.5 sm:text-[12.5px] ${
              section === id
                ? "bg-(--tab-active) text-foreground shadow-2xs"
                : "text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
            }`}
          >
            <span>{label}</span>
            <span className="tabular-nums text-[11px] opacity-65">{count}</span>
          </button>
        ))}
      </div>

      {/* Body */}
      <div className="orca-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-5xl space-y-4">
          {section === "bots" ? (
            app.bots.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border py-14 text-center">
                <Bot className="mb-2 size-7 text-muted-foreground/60" />
                <div className="text-[13.5px] font-medium text-foreground">
                  {copy.workbench.rooms.botsTitle}
                </div>
                <button
                  type="button"
                  onClick={() => setSection("templates")}
                  className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-[12.5px] hover:bg-accent"
                >
                  <Sparkles className="size-3.5" />
                  <span>{copy.workbench.rooms.botBrowseTemplates}</span>
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {app.bots.map((bot) => (
                  <button
                    key={bot.botId}
                    type="button"
                    onClick={() => openEditBot(bot)}
                    className="flex items-start gap-3 rounded-xl border border-border bg-card p-3.5 text-left transition-colors hover:bg-accent/60"
                  >
                    <BotAvatar
                      avatar={bot.avatar}
                      seedName={bot.name}
                      size={40}
                      showStateDot
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-semibold text-foreground">
                          {bot.name}
                        </span>
                        {bot.defaultEngine ? <EngineIcon engine={String(bot.defaultEngine)} size={13} /> : null}
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-[12px] text-muted-foreground">
                        {String((bot as unknown as Record<string, unknown>).soul || bot.description || "")}
                      </p>
                    </div>
                    <ChevronRight className="mt-1 size-4 shrink-0 text-muted-foreground/60" />
                  </button>
                ))}
              </div>
            )
          ) : null}

          {section === "templates" ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[200px] flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="text"
                    value={templateQuery}
                    onChange={(e) => setTemplateQuery(e.target.value)}
                    placeholder={copy.workbench.rooms.botTemplateSearchPlaceholder}
                    className="h-8 w-full rounded-lg border border-input bg-background pl-8 pr-3 text-[12.5px] outline-none focus:border-ring"
                  />
                </div>
                <div className="flex flex-wrap gap-1">
                  {["all", ...BOT_TEMPLATE_CATEGORIES].map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setTemplateCat(cat)}
                      className={`rounded-md border px-2.5 py-1 text-[12px] ${
                        templateCat === cat
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border text-muted-foreground hover:bg-accent"
                      }`}
                    >
                      {catLabel(cat)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {filteredTemplates.map((tpl) => (
                  <div
                    key={tpl.id}
                    className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-3.5"
                  >
                    <div className="flex items-start gap-2.5">
                      <BotAvatar avatar={tpl.avatar} seedName={tpl.name} size={36} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13.5px] font-semibold text-foreground">
                          {tpl.displayName || tpl.name}
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-muted-foreground">
                          {tpl.displayLine || tpl.line}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2">
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                        {catLabel(tpl.category)}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleUseTemplate(tpl)}
                        className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-[11.5px] font-medium text-primary-foreground hover:opacity-90"
                      >
                        <Plus className="size-3" />
                        <span>{copy.workbench.rooms.botUseTemplate}</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {section === "external" ? (
            app.sharedBotContacts.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border py-12 text-center text-[13px] text-muted-foreground">
                {copy.workbench.rooms.emptyExternalContacts}
              </div>
            ) : (
              <div className="space-y-2">
                {app.sharedBotContacts.map((c) => (
                  <div
                    key={c.contactId}
                    className="flex items-center gap-3 rounded-xl border border-border bg-card px-3.5 py-3"
                  >
                    <BotAvatar seedName={c.name || c.contactId} size={34} externalBadge="S" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-medium text-foreground">{c.name || c.contactId}</div>
                      <div className="truncate text-[12px] text-muted-foreground">{c.endpointOrigin || c.sourceHost || ""}</div>
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : null}

          {section === "engines" ? (
            <div className="space-y-3">
              <div className="relative max-w-sm">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  value={engineQuery}
                  onChange={(e) => setEngineQuery(e.target.value)}
                  placeholder={copy.workbench.engineSearchPlaceholder}
                  className="h-8 w-full rounded-lg border border-input bg-background pl-8 pr-3 text-[12.5px] outline-none focus:border-ring"
                />
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {filteredEngines.map((eng) => {
                  const ready = eng.available !== false && eng.installed !== false;
                  const hint = resolveAgentAvailabilityHint(
                    {
                      engine: eng.id,
                      label: eng.label,
                      issue: typeof eng.reason === "string" ? eng.reason : undefined,
                    },
                    copy
                  );
                  return (
                    <div
                      key={eng.id}
                      className="flex items-center gap-2.5 rounded-xl border border-border bg-card p-3"
                    >
                      <EngineIcon engine={eng.id} size={22} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-foreground">
                            {eng.label || engineLabel(eng.id)}
                          </span>
                          <span
                            className={`size-2 shrink-0 rounded-full ${
                              ready ? "bg-status-success" : "bg-muted-foreground/40"
                            }`}
                          />
                        </div>
                        <div className="truncate text-[11.5px] text-muted-foreground">
                          {eng.version || hint || eng.id}
                        </div>
                      </div>
                      {ready ? (
                        <div className="flex shrink-0 items-center gap-1">
                          {eng.running ? (
                            <button
                              type="button"
                              onClick={() =>
                                void app.api
                                  .requestJson("/api/ui/engines/stop", {
                                    method: "POST",
                                    body: JSON.stringify({ engine: eng.id }),
                                  })
                                  .then(() => {
                                    app.pushToast(copy.session.stoppedToast, "info");
                                    void app.refreshBootstrap();
                                  })
                              }
                              title={copy.session.stop}
                              className="inline-flex h-7 items-center gap-1 rounded-md border border-destructive/40 px-2 text-[11.5px] text-destructive hover:bg-destructive/10"
                            >
                              <Square className="size-3" />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            onClick={() =>
                              void app.api
                                .requestJson("/api/ui/engines/launch", {
                                  method: "POST",
                                  body: JSON.stringify({ engine: eng.id }),
                                })
                                .then(() => app.pushToast(copy.workbench.rooms.engineLaunchStartedToast, "success"))
                            }
                            title={copy.workbench.rooms.launchEngineBtn}
                            className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11.5px] hover:bg-accent"
                          >
                            <Play className="size-3" />
                          </button>
                        </div>
                      ) : (
                        <Cpu className="size-3.5 text-muted-foreground/40" />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Bot Create / Profile Editor Modal */}
      <AdaptiveOverlay
        open={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
        isMobile={app.viewport.isMobile}
        kind="dialog"
        widthClass="w-[540px]"
        title={editingBot ? copy.workbench.rooms.botEdit : copy.workbench.rooms.botCreate}
        closeLabel={copy.workbench.closePopover}
      >
        <div className="space-y-4 p-4 text-[13px]">
          <div className="flex items-center gap-3">
            <BotAvatar avatar={botAvatar} seedName={botName || copy.workbench.rooms.botName} size={56} animated />
            <div className="flex flex-1 flex-col gap-1.5">
              <input
                type="text"
                value={botName}
                onChange={(e) => setBotName(e.target.value)}
                placeholder={copy.workbench.rooms.botName}
                className="h-9 w-full rounded-lg border border-input bg-background px-3 text-[13.5px] font-medium outline-none focus:border-ring"
              />
              <button
                type="button"
                onClick={() => setBotAvatar(randomBotAvatar())}
                className="inline-flex h-7 w-fit items-center gap-1 rounded-md border border-border px-2.5 text-[11.5px] hover:bg-accent"
              >
                <Shuffle className="size-3" />
                <span>{copy.workbench.rooms.botAvatarShuffle}</span>
              </button>
            </div>
          </div>

          {/* 16-shape Gallery */}
          <div className="space-y-1.5">
            <span className="text-[11.5px] font-medium text-muted-foreground">
              {copy.workbench.rooms.botAvatarShape}
            </span>
            <div className="grid grid-cols-8 gap-1.5">
              {BOT_AVATAR_GALLERY.slice(0, 16).map((shape) => {
                const currColor =
                  (botAvatar as { color?: string } | null)?.color || "#1f7cf2";
                const selected =
                  (botAvatar as { definition?: { id?: string } } | null)?.definition?.id === shape.id;
                return (
                  <button
                    key={shape.id}
                    type="button"
                    onClick={() =>
                      setBotAvatar({
                        kind: "open-bot-avatar",
                        definition: shape,
                        color: currColor,
                        material: "flat",
                      })
                    }
                    className={`flex size-9 items-center justify-center rounded-lg border ${
                      selected ? "border-primary bg-primary/10" : "border-border hover:bg-accent"
                    }`}
                  >
                    <BotAvatar
                      avatar={{ kind: "open-bot-avatar", definition: shape, color: currColor, material: "flat" }}
                      size={22}
                    />
                  </button>
                );
              })}
            </div>
          </div>

          {/* Color Palette */}
          <div className="space-y-1.5">
            <span className="text-[11.5px] font-medium text-muted-foreground">
              {copy.workbench.rooms.botAvatarColor}
            </span>
            <div className="flex flex-wrap gap-1.5">
              {BOT_AVATAR_PALETTE.map((sw) => (
                <button
                  key={sw.value}
                  type="button"
                  title={sw.name}
                  onClick={() =>
                    setBotAvatar((prev: unknown) => ({
                      ...(prev && typeof prev === "object" ? prev : randomBotAvatar()),
                      kind: "open-bot-avatar",
                      color: sw.value,
                    }))
                  }
                  className="size-6 rounded-full border border-white/20 transition-transform hover:scale-110"
                  style={{ background: sw.value }}
                />
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[11.5px] font-medium text-muted-foreground">
              {copy.workbench.rooms.botSoul}
            </label>
            <textarea
              rows={3}
              value={botSoul}
              onChange={(e) => setBotSoul(e.target.value)}
              className="w-full resize-none rounded-lg border border-input bg-background p-2.5 text-[12.5px] outline-none focus:border-ring"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11.5px] font-medium text-muted-foreground">
              {copy.workbench.rooms.botMemory}
            </label>
            <textarea
              rows={2}
              value={botMemory}
              onChange={(e) => setBotMemory(e.target.value)}
              className="w-full resize-none rounded-lg border border-input bg-background p-2.5 text-[12.5px] outline-none focus:border-ring"
            />
          </div>

          {sharedBotLink ? (
            <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 p-2">
              <input
                type="text"
                readOnly
                value={sharedBotLink}
                className="h-7 min-w-0 flex-1 bg-transparent font-mono text-[12px] text-foreground outline-none"
              />
              <button
                type="button"
                onClick={() => {
                  void writeClipboardSafe(sharedBotLink);
                  app.pushToast(copy.share.copiedToast, "success");
                }}
                aria-label={copy.remoteModal.copyLink}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 text-[11.5px] hover:bg-accent"
              >
                <Copy className="size-3" />
                <span>{copy.remoteModal.copyLink}</span>
              </button>
            </div>
          ) : null}

          <div className="flex items-center justify-between border-t border-border pt-3">
            {editingBot ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleShareBot(editingBot.botId)}
                  className="inline-flex h-8 items-center gap-1 rounded-md border border-border px-2.5 text-[12px] hover:bg-accent"
                >
                  <Share2 className="size-3.5" />
                  <span>{copy.share.btn}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteBot(editingBot.botId)}
                  className="inline-flex h-8 items-center gap-1 rounded-md border border-destructive/35 px-2.5 text-[12px] text-destructive hover:bg-destructive/10"
                >
                  <Trash2 className="size-3.5" />
                  <span>{copy.workbench.rooms.botDelete}</span>
                </button>
              </div>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setSharedBotLink("");
                  setCreateModalOpen(false);
                }}
                className="h-8 rounded-md border border-border px-3 text-[12.5px] hover:bg-accent"
              >
                {copy.workbench.rooms.cancelBtn}
              </button>
              <button
                type="button"
                onClick={() => void handleSaveBot()}
                className="h-8 rounded-md bg-primary px-3.5 text-[12.5px] font-medium text-primary-foreground"
              >
                {copy.workbench.rooms.saveBtn}
              </button>
            </div>
          </div>
        </div>
      </AdaptiveOverlay>

      {/* Bot Import Sources Modal */}
      <AdaptiveOverlay
        open={importOpen}
        onClose={() => setImportOpen(false)}
        isMobile={app.viewport.isMobile}
        kind="dialog"
        widthClass="w-[460px]"
        title={copy.workbench.rooms.botImportBtn}
        closeLabel={copy.workbench.closePopover}
      >
        <div className="space-y-2 p-4 text-[13px]">
          {importSources.length === 0 ? (
            <div className="py-8 text-center text-[12.5px] text-muted-foreground">
              {copy.workbench.rooms.emptyExternalContacts}
            </div>
          ) : (
            importSources.map((src, idx) => (
              <div
                key={`${src.folderPath || idx}`}
                className="flex items-center justify-between gap-2 rounded-lg border border-border p-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">{src.name || src.folderPath}</div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground">{src.app || ""}</div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (!src.folderPath) return;
                    void app.api
                      .requestJson("/api/ui/bots/import/plan", {
                        method: "POST",
                        body: JSON.stringify({ app: src.app || "export", folderPath: src.folderPath }),
                      })
                      .then((planRes) => {
                        if (!planRes.ok) {
                          app.pushToast(copy.workbench.errorGeneric, "error");
                          return;
                        }
                        return app.api
                          .requestJson("/api/ui/bots/import/apply", {
                            method: "POST",
                            body: JSON.stringify({
                              app: src.app || "export",
                              folderPath: src.folderPath,
                              confirmed: true,
                            }),
                          })
                          .then((applyRes) => {
                            if (applyRes.ok) {
                              app.pushToast(copy.workbench.rooms.botSaved, "success");
                              setImportOpen(false);
                              void app.refreshBootstrap();
                            } else {
                              app.pushToast(copy.workbench.errorGeneric, "error");
                            }
                          });
                      });
                  }}
                  className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-[12px] font-medium text-primary-foreground hover:opacity-90"
                >
                  {copy.workbench.rooms.botImportBtn}
                </button>
              </div>
            ))
          )}
        </div>
      </AdaptiveOverlay>
    </div>
  );
}
