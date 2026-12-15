import { useEffect, useMemo, useRef, useState } from "react";
import { Boxes, Search, X } from "lucide-react";
import type { ArchitectureGraph, DiagramNode } from "../types";
import { useI18n } from "../i18n";

interface QuickSearchModalProps {
  open: boolean;
  graph: ArchitectureGraph | null;
  onSelectNode: (nodeId: string) => void;
  onClose: () => void;
}

export default function QuickSearchModal({
  open,
  graph,
  onSelectNode,
  onClose,
}: QuickSearchModalProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const groupLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of graph?.groups ?? []) {
      map.set(g.id, g.label);
    }
    return map;
  }, [graph]);

  const matches = useMemo<DiagramNode[]>(() => {
    const nodes = graph?.nodes ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return nodes;
    return nodes.filter((n) => {
      const group = n.groupId ? (groupLabels.get(n.groupId) ?? "") : "";
      return (
        n.label.toLowerCase().includes(q) ||
        (n.path ?? "").toLowerCase().includes(q) ||
        n.summary.toLowerCase().includes(q) ||
        group.toLowerCase().includes(q)
      );
    });
  }, [graph, query, groupLabels]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open || !graph) return null;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => (matches.length === 0 ? 0 : (i + 1) % matches.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) =>
        matches.length === 0 ? 0 : (i - 1 + matches.length) % matches.length,
      );
    } else if (e.key === "Enter" && matches[activeIndex]) {
      e.preventDefault();
      onSelectNode(matches[activeIndex].id);
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-[14vh] backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("search.ariaLabel")}
        className="w-full max-w-lg overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-zinc-800 px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-zinc-500" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("search.placeholder")}
            className="w-full bg-transparent text-sm text-zinc-100 placeholder-zinc-500 outline-none"
          />
          <kbd className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
            ESC
          </kbd>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-zinc-500 hover:bg-zinc-800/60 hover:text-zinc-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto p-1.5">
          {matches.length === 0 ? (
            <p className="py-8 text-center text-xs text-zinc-500">
              {t("search.noResults", { query })}
            </p>
          ) : (
            <ul className="space-y-0.5">
              {matches.map((node, idx) => {
                const active = idx === activeIndex;
                const group = node.groupId ? groupLabels.get(node.groupId) : null;
                return (
                  <li key={node.id}>
                    <button
                      type="button"
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => {
                        onSelectNode(node.id);
                        onClose();
                      }}
                      className={`flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left transition-colors ${
                        active
                          ? "bg-indigo-500/15 text-zinc-100"
                          : "text-zinc-300 hover:bg-zinc-900"
                      }`}
                    >
                      <Boxes
                        className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                          active ? "text-indigo-400" : "text-zinc-500"
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-xs font-medium">
                            {node.label}
                          </span>
                          {group && (
                            <span className="shrink-0 rounded bg-zinc-800/80 px-1.5 py-0.5 text-[10px] text-zinc-400">
                              {group}
                            </span>
                          )}
                        </div>
                        {node.path && (
                          <p className="mt-0.5 truncate font-mono text-[10px] text-zinc-500">
                            {node.path}
                          </p>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
