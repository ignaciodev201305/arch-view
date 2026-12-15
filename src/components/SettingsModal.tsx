import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ChevronDown, Eye, EyeOff, FolderOpen, HelpCircle, Loader2, Search, X } from "lucide-react";
import type { AiProvider, AppConfig } from "../types";
import { useI18n, type Locale } from "../i18n";

const MISTRAL_MODELS = [
  { value: "mistral-large-latest", label: "mistral-large-latest (recomendado)" },
  { value: "codestral-latest", label: "codestral-latest (código)" },
  { value: "mistral-small-latest", label: "mistral-small-latest (rápido)" },
];

const OPENROUTER_SUGGESTIONS = [
  "anthropic/claude-sonnet-4",
  "openai/gpt-4.1-mini",
  "google/gemini-2.5-flash",
  "deepseek/deepseek-chat-v3-0324",
  "mistralai/mistral-large-2411",
];

interface SettingsModalProps {
  open: boolean;
  config: AppConfig | null;
  onSave: (config: AppConfig) => Promise<void> | void;
  onClose: () => void;
}

export default function SettingsModal({ open, config, onSave, onClose }: SettingsModalProps) {
  const { t, locale, setLocale } = useI18n();
  const [rootDir, setRootDir] = useState("");
  const [provider, setProvider] = useState<AiProvider>("mistral");
  const [mistralApiKey, setMistralApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [model, setModel] = useState(MISTRAL_MODELS[0].value);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [editorCmd, setEditorCmd] = useState("code");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open && config) {
      setRootDir(config.rootDir);
      setProvider(config.provider === "openrouter" ? "openrouter" : "mistral");
      // Never prefill the stored key: the backend only returns hasApiKey/apiKeyLast4.
      setMistralApiKey("");
      setModel(config.model || MISTRAL_MODELS[0].value);
      setModelSearch("");
      setModelDropdownOpen(false);
      setEditorCmd(config.editorCmd || "code");
      setError(null);
    }
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setModelsLoading(true);
    invoke<string[]>("list_provider_models", { provider })
      .then((list) => {
        if (!cancelled) setAvailableModels(list);
      })
      .catch(() => {
        if (!cancelled) setAvailableModels([]);
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, provider]);

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    const base =
      availableModels.length > 0
        ? availableModels
        : provider === "openrouter"
          ? OPENROUTER_SUGGESTIONS
          : MISTRAL_MODELS.map((m) => m.value);
    if (!q) return base.slice(0, 40);
    return base.filter((id) => id.toLowerCase().includes(q)).slice(0, 40);
  }, [availableModels, modelSearch, provider]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const pickDir = async () => {
    const selected = await openDialog({ directory: true, multiple: false });
    if (typeof selected === "string" && selected.length > 0) {
      setRootDir(selected);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const trimmedKey = mistralApiKey.trim();
      const next: AppConfig = {
        rootDir,
        provider,
        model: model.trim() || (provider === "openrouter" ? OPENROUTER_SUGGESTIONS[0] : MISTRAL_MODELS[0].value),
        editorCmd,
        hasApiKey: config?.hasApiKey ?? false,
        apiKeyLast4: config?.apiKeyLast4 ?? null,
        // Only send a new key when the user typed one; empty keeps the stored key.
        ...(trimmedKey ? { mistralApiKey: trimmedKey } : {}),
      };
      await onSave(next);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.title")}
        className="w-full max-w-md overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <h2 className="text-sm font-semibold text-zinc-100">{t("settings.title")}</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-400">
              {t("settings.rootDirLabel")}
            </label>
            <div className="flex gap-2">
              <input
                value={rootDir}
                onChange={(e) => setRootDir(e.target.value)}
                placeholder={t("settings.rootDirPlaceholder")}
                className="w-full rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 font-mono text-xs text-zinc-200 placeholder-zinc-600 outline-none focus:border-zinc-600"
              />
              <button
                type="button"
                onClick={pickDir}
                title={t("settings.chooseFolder")}
                className="flex shrink-0 items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 text-xs text-zinc-300 transition-colors hover:border-zinc-600"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {t("settings.chooseFolder")}
              </button>
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-400">
              {t("settings.aiProvider")}
            </label>
            <div className="grid grid-cols-2 gap-1.5">
              {(["mistral", "openrouter"] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => {
                    setProvider(p);
                    if (p === "mistral" && !MISTRAL_MODELS.some((m) => m.value === model)) {
                      setModel(MISTRAL_MODELS[0].value);
                    } else if (p === "openrouter" && MISTRAL_MODELS.some((m) => m.value === model)) {
                      setModel(OPENROUTER_SUGGESTIONS[0]);
                    }
                  }}
                  className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                    provider === p
                      ? "border-indigo-500/60 bg-indigo-500/15 text-indigo-300"
                      : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                  }`}
                >
                  {p === "mistral" ? "Mistral AI" : "OpenRouter"}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-400">
              {provider === "openrouter"
                ? t("settings.openrouterApiKey")
                : t("settings.mistralApiKey")}
            </label>
            {config?.hasApiKey && (
              <p className="mb-1.5 rounded-md border border-emerald-900/50 bg-emerald-950/40 px-2 py-1 text-[11px] text-emerald-300">
                {t("settings.keySaved", { last4: config.apiKeyLast4 ?? "????" })}
              </p>
            )}
            <div className="flex gap-2">
              <input
                type={showKey ? "text" : "password"}
                value={mistralApiKey}
                onChange={(e) => setMistralApiKey(e.target.value)}
                placeholder={
                  config?.hasApiKey
                    ? t("settings.newKeyOptional")
                    : provider === "openrouter"
                      ? "sk-or-v1-…"
                      : "sk-…"
                }
                autoComplete="off"
                className="w-full rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 font-mono text-xs text-zinc-200 placeholder-zinc-600 outline-none focus:border-zinc-600"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                title={showKey ? t("settings.hideKey") : t("settings.showKey")}
                className="shrink-0 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 text-zinc-400 transition-colors hover:border-zinc-600 hover:text-zinc-200"
              >
                {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-400">
              {provider === "openrouter"
                ? t("settings.openrouterModel")
                : t("settings.mistralModel")}
            </label>
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setModelDropdownOpen((v) => !v);
                  setModelSearch("");
                }}
                className="flex w-full items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 text-left font-mono text-xs text-zinc-200 transition-colors hover:border-zinc-700 focus:border-zinc-600 focus:outline-none"
              >
                <span className="truncate">{model || t("settings.selectModel")}</span>
                {modelsLoading ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-zinc-500" />
                ) : (
                  <ChevronDown
                    className={`h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform ${
                      modelDropdownOpen ? "rotate-180" : ""
                    }`}
                  />
                )}
              </button>

              {modelDropdownOpen && (
                <div className="mt-1.5 overflow-hidden rounded-md border border-zinc-800 bg-zinc-950 shadow-xl">
                  <div className="flex items-center gap-1.5 border-b border-zinc-800 bg-zinc-900/50 px-2.5 py-1.5">
                    <Search className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                    <input
                      autoFocus
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter") {
                          e.preventDefault();
                          const pick = filteredModels[0] ?? modelSearch.trim();
                          if (pick) {
                            setModel(pick);
                            setModelDropdownOpen(false);
                          }
                        } else if (e.key === "Escape") {
                          e.stopPropagation();
                          setModelDropdownOpen(false);
                        }
                      }}
                      placeholder={t("settings.searchModels", {
                        count:
                          availableModels.length ||
                          (provider === "openrouter"
                            ? OPENROUTER_SUGGESTIONS.length
                            : MISTRAL_MODELS.length),
                      })}
                      className="w-full bg-transparent text-xs text-zinc-200 placeholder-zinc-500 outline-none"
                    />
                  </div>
                  <ul className="max-h-40 space-y-0.5 overflow-y-auto p-1">
                    {filteredModels.length === 0 ? (
                      <li className="px-2 py-1.5 text-center text-[11px] text-zinc-500">
                        {modelSearch.trim() ? (
                          <button
                            type="button"
                            onClick={() => {
                              setModel(modelSearch.trim());
                              setModelDropdownOpen(false);
                            }}
                            className="text-indigo-400 hover:underline"
                          >
                            {t("settings.useCustomModel", { query: modelSearch.trim() })}
                          </button>
                        ) : (
                          t("settings.noMatches")
                        )}
                      </li>
                    ) : (
                      filteredModels.map((id) => (
                        <li key={id}>
                          <button
                            type="button"
                            onClick={() => {
                              setModel(id);
                              setModelDropdownOpen(false);
                            }}
                            className={`w-full truncate rounded px-2 py-1 text-left font-mono text-[11px] transition-colors ${
                              model === id
                                ? "bg-indigo-500/20 text-indigo-300"
                                : "text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-200"
                            }`}
                            title={id}
                          >
                            {id}
                          </button>
                        </li>
                      ))
                    )}
                  </ul>
                </div>
              )}
            </div>
          </div>

          <div>
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-zinc-400">
              {t("settings.editorCommand")}
              <span
                title={t("settings.editorCommandHint")}
                className="group relative inline-flex cursor-help items-center text-zinc-500 hover:text-zinc-300"
              >
                <HelpCircle className="h-3.5 w-3.5" />
                <span className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1.5 hidden w-56 -translate-x-1/2 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-normal leading-snug text-zinc-300 shadow-lg group-hover:block">
                  {t("settings.editorCommandHint")}
                </span>
              </span>
            </label>
            <input
              value={editorCmd}
              onChange={(e) => setEditorCmd(e.target.value)}
              placeholder={t("settings.editorCommandPlaceholder")}
              className="w-full rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 font-mono text-xs text-zinc-200 placeholder-zinc-600 outline-none focus:border-zinc-600"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-400">
              {t("settings.language")}
            </label>
            <div className="grid grid-cols-2 gap-1.5">
              {(["en", "es"] as Locale[]).map((l) => (
                <button
                  key={l}
                  type="button"
                  onClick={() => setLocale(l)}
                  className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                    locale === l
                      ? "border-indigo-500/60 bg-indigo-500/15 text-indigo-300"
                      : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                  }`}
                >
                  {l === "en"
                    ? t("settings.languageEnglish")
                    : t("settings.languageSpanish")}
                </button>
              ))}
            </div>
          </div>

          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="rounded-md bg-indigo-500 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? t("common.saving") : t("common.save")}
          </button>
        </div>
      </div>
    </div>
  );
}
