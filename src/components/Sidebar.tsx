import { useMemo, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, Loader2, RefreshCw, Search, Settings } from "lucide-react";
import type { ProjectSummary } from "../types";
import { useI18n } from "../i18n";

interface SidebarProps {
  appName: string;
  rootDir: string;
  projects: ProjectSummary[];
  loading: boolean;
  selectedPath: string | null;
  onSelect: (project: ProjectSummary) => void;
  onRootDirChange: (dir: string) => void;
  onOpenSettings: () => void;
}

function CacheBadge({ status }: { status: ProjectSummary["cacheStatus"] }) {
  const { t } = useI18n();
  if (status === "fresh") {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-400">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
        {t("sidebar.cacheFresh")}
      </span>
    );
  }
  if (status === "stale") {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-400">
        <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
        {t("sidebar.cacheStale")}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500">
      <span className="h-1.5 w-1.5 rounded-full bg-zinc-600" />
      {t("sidebar.cacheNone")}
    </span>
  );
}

export default function Sidebar({
  appName,
  rootDir,
  projects,
  loading,
  selectedPath,
  onSelect,
  onRootDirChange,
  onOpenSettings,
}: SidebarProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => p.name.toLowerCase().includes(q));
  }, [projects, query]);

  const pickRootDir = async () => {
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected === "string" && selected.length > 0) {
      onRootDirChange(selected);
    }
  };

  return (
    <aside className="flex h-full w-72 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950">
      <div className="flex items-center justify-between px-4 pb-3 pt-4">
        <div className="flex items-center">
          <img
            src="/logo.png"
            alt={appName}
            title={appName}
            className="h-12 w-12 rounded-xl border border-zinc-800 object-cover"
          />
        </div>
        <button
          type="button"
          onClick={onOpenSettings}
          title={t("sidebar.settingsTitle")}
          className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200"
        >
          <Settings className="h-4 w-4" />
        </button>
      </div>

      <div className="px-4 pb-3">
        <div className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5">
          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
          <span
            className="truncate text-xs text-zinc-400"
            title={rootDir || t("sidebar.noRootFolder")}
          >
            {rootDir || t("sidebar.noRootFolder")}
          </span>
          <button
            type="button"
            onClick={pickRootDir}
            className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-indigo-400 transition-colors hover:bg-indigo-500/10 hover:text-indigo-300"
          >
            {t("sidebar.changeFolder")}
          </button>
        </div>
      </div>

      <div className="px-4 pb-2">
        <div className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 focus-within:border-zinc-700">
          <Search className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("sidebar.searchPlaceholder")}
            className="w-full bg-transparent text-xs text-zinc-200 placeholder-zinc-500 outline-none"
          />
        </div>
      </div>

      <div className="flex items-center justify-between px-4 pb-1.5 pt-1">
        <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          {t("sidebar.projects")}
        </span>
        {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-500" />}
      </div>

      <div className="flex-1 overflow-y-auto px-2 pb-3">
        {filtered.length === 0 && (
          <p className="px-2 py-4 text-center text-xs text-zinc-500">
            {loading
              ? t("common.loading")
              : rootDir
                ? t("sidebar.noProjects")
                : t("sidebar.configureRootHint")}
          </p>
        )}
        <ul className="space-y-0.5">
          {filtered.map((project) => {
            const active = project.path === selectedPath;
            return (
              <li key={project.path}>
                <button
                  type="button"
                  onClick={() => onSelect(project)}
                  className={`flex w-full flex-col gap-1 rounded-md px-2.5 py-2 text-left transition-colors ${
                    active
                      ? "bg-zinc-800/70 text-zinc-100"
                      : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                  }`}
                >
                  <span className="truncate text-[13px] font-medium">
                    {project.name}
                  </span>
                  <CacheBadge status={project.cacheStatus} />
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="border-t border-zinc-800 px-4 py-2.5">
        <button
          type="button"
          onClick={pickRootDir}
          className="flex w-full items-center justify-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1.5 text-xs text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-200"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t("sidebar.changeRootFolder")}
        </button>
      </div>
    </aside>
  );
}
