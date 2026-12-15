import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useI18n } from "../i18n";

interface CopyAgentContextButtonProps {
  getText: () => string;
  title?: string;
}

/**
 * Botón discreto de icono para copiar contexto estructurado al portapapeles
 * listo para pegar en un agente de coding externo.
 */
export default function CopyAgentContextButton({
  getText,
  title,
}: CopyAgentContextButtonProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(getText());
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignora fallo si el portapapeles no está disponible en el entorno actual.
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      title={copied ? t("common.contextCopied") : (title ?? t("common.copyContextForAgent"))}
      aria-label={copied ? t("common.contextCopied") : (title ?? t("common.copyContextForAgent"))}
      className={`rounded-md p-1.5 transition-colors hover:bg-zinc-800/60 ${
        copied ? "text-emerald-400" : "text-zinc-500 hover:text-zinc-200"
      }`}
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  );
}
