import { useEffect, useState } from "react";
import {
  Bot,
  Cpu,
  FileCode2,
  FileText,
  KeyRound,
  ScrollText,
  ShieldAlert,
  X,
  Zap,
} from "lucide-react";
import type { AuditPreview } from "../types";
import { providerDisplayName } from "../core/mistral-client";

interface AuditModalProps {
  open: boolean;
  preview: AuditPreview | null;
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

type AuditTab = "resumen" | "excerpts" | "indice" | "arbol" | "readme" | "prompt";

const TABS: { id: AuditTab; label: string }[] = [
  { id: "resumen", label: "Resumen" },
  { id: "excerpts", label: "Excerpts" },
  { id: "indice", label: "Índice" },
  { id: "arbol", label: "Árbol" },
  { id: "readme", label: "README" },
  { id: "prompt", label: "Prompt exacto" },
];

function FileList({ title, files, icon }: { title: string; files: string[]; icon: React.ReactNode }) {
  return (
    <div>
      <h3 className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
        {icon}
        {title} ({files.length})
      </h3>
      {files.length === 0 ? (
        <p className="text-xs text-zinc-600">Ninguno</p>
      ) : (
        <ul className="max-h-36 space-y-0.5 overflow-y-auto rounded-md border border-zinc-800/80 bg-zinc-900/40 p-1.5">
          {files.map((f) => (
            <li key={f} className="truncate rounded px-1.5 py-0.5 font-mono text-[11px] text-zinc-400" title={f}>
              {f}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PayloadBlock({ text }: { text: string }) {
  return (
    <pre className="max-h-[52vh] overflow-auto whitespace-pre-wrap break-all rounded-md border border-zinc-800 bg-zinc-900/40 p-3 font-mono text-[11px] leading-relaxed text-zinc-300">
      {text || "(vacío)"}
    </pre>
  );
}

export default function AuditModal({ open, preview, busy, onConfirm, onClose }: AuditModalProps) {
  const [tab, setTab] = useState<AuditTab>("resumen");

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || !preview) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Auditoría de envío"
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Auditoría de envío</h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Esto es exactamente lo que se enviará a {providerDisplayName(preview.provider)}
              {preview.model ? ` (${preview.model})` : ""} para «{preview.projectName}».
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex gap-1 border-b border-zinc-800 px-5 pt-2">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`rounded-t-md border-b-2 px-3 py-1.5 text-xs font-medium transition-colors ${
                tab === t.id
                  ? "border-indigo-400 text-indigo-300"
                  : "border-transparent text-zinc-500 hover:text-zinc-300"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {tab === "resumen" && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5">
                  <div className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                    <Bot className="h-3 w-3 text-indigo-400" /> Proveedor
                  </div>
                  <p className="mt-1 text-sm font-semibold text-zinc-100">
                    {providerDisplayName(preview.provider)}
                  </p>
                  <p className="font-mono text-[11px] text-zinc-500">{preview.provider}</p>
                </div>
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5">
                  <div className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                    <Cpu className="h-3 w-3 text-indigo-400" /> Modelo
                  </div>
                  <p className="mt-1 break-all font-mono text-sm font-semibold text-zinc-100">
                    {preview.model || "—"}
                  </p>
                </div>
              </div>

              <div>
                <h3 className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  <ScrollText className="h-3.5 w-3.5" />
                  Instrucciones personalizadas incluidas
                </h3>
                {preview.customInstructions ? (
                  <pre className="whitespace-pre-wrap break-words rounded-md border border-zinc-800/80 bg-zinc-900/40 p-2.5 font-mono text-[11px] leading-relaxed text-zinc-300">
                    {preview.customInstructions}
                  </pre>
                ) : (
                  <p className="text-xs text-zinc-600">Sin instrucciones personalizadas.</p>
                )}
              </div>

              <FileList
                title="Excerpts enviados completos"
                files={preview.excerptFiles}
                icon={<FileCode2 className="h-3.5 w-3.5" />}
              />
              <FileList
                title="Archivos de referencia (solo índice)"
                files={preview.referenceFiles}
                icon={<FileText className="h-3.5 w-3.5" />}
              />

              {preview.coreModules.length > 0 && (
                <div>
                  <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                    Módulos core detectados
                  </h3>
                  <div className="flex flex-wrap gap-1">
                    {preview.coreModules.map((m) => (
                      <span
                        key={m}
                        className="rounded-full bg-indigo-500/10 px-2 py-0.5 font-mono text-[11px] text-indigo-300"
                      >
                        {m}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5">
                  <div className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                    <ShieldAlert className="h-3 w-3 text-amber-400" /> Sensibles excluidos
                  </div>
                  <p className="mt-1 text-lg font-semibold text-amber-300">
                    {preview.excludedSensitiveCount}
                  </p>
                </div>
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5">
                  <div className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                    <KeyRound className="h-3 w-3 text-red-400" /> Secretos redactados
                  </div>
                  <p className="mt-1 text-lg font-semibold text-red-300">
                    {preview.redactedSecretCount}
                  </p>
                </div>
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5">
                  <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                    Caracteres est.
                  </div>
                  <p className="mt-1 text-lg font-semibold text-zinc-100">
                    {preview.estimatedChars.toLocaleString()}
                  </p>
                </div>
                <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5">
                  <div className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                    <Zap className="h-3 w-3 text-indigo-400" /> Tokens est.
                  </div>
                  <p className="mt-1 text-lg font-semibold text-indigo-300">
                    {preview.estimatedTokens.toLocaleString()}
                  </p>
                </div>
              </div>
            </div>
          )}

          {tab === "excerpts" && <PayloadBlock text={preview.payloadExcerpts} />}
          {tab === "indice" && <PayloadBlock text={preview.payloadIndex} />}
          {tab === "arbol" && <PayloadBlock text={preview.payloadTree} />}
          {tab === "readme" && <PayloadBlock text={preview.payloadReadme} />}
          {tab === "prompt" && (
            <div className="space-y-3">
              <div>
                <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  Prompt de sistema
                </h3>
                <PayloadBlock text={preview.systemPrompt} />
              </div>
              <div>
                <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  Prompt de usuario
                </h3>
                <PayloadBlock text={preview.userPrompt} />
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-5 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="rounded-md bg-indigo-500 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? "Generando…" : "Confirmar y Generar"}
          </button>
        </div>
      </div>
    </div>
  );
}
