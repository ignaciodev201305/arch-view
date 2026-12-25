import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type {
  AiProvider,
  AppConfig,
  ArchitectureGraph,
  AuditPreview,
  CacheReview,
  CacheStatusReport,
  CachedDiagram,
  GenerationStage,
  ProjectScan,
  ProjectSummary,
  SequenceDiagram,
  SequenceFlowRecord,
  SubsystemWiki,
} from "../types";
import { isNoise, isSensitive } from "../core/scoring";
import { runtimeLinks } from "../core/runtime-links";
import { enrichLocalGraph, runtimeCandidates } from "../core/graph-bridges";
import {
  architectureIndex,
  graphCoverage,
  graphQuality,
  isRuntimeLink,
  type GraphQualityReport,
} from "../core/graph-quality";
import { SelectionTracker, type SelectionToken } from "./selection-guard";
import {
  ArchitectureGraphSchema,
  buildArchitectureSystemPrompt,
  buildAuditPreview,
  buildExcerpts,
  buildSourceIndex,
  buildUserPrompt,
  compileGraphToMermaid,
  compileSequenceToMermaid,
  deriveSubgraph,
  buildPathScopeContext,
  filePathsOf,
  pathWikiGroupId,
  effectiveCustomInstructions,
  GENERATION_VERSION,
  generateArchitectureGraph,
  generateSequenceDiagram,
  generateSubsystemWiki,
  graphTierBudget,
  graphTierIndex,
  isAuditApprovalCurrent,
  normalizeAiProvider,
  normalizeFlowKey,
  providerDisplayName,
  redactSecrets,
  resolveModelForProvider,
  SequenceDiagramSchema,
  selectCandidatePathsForIndex,
  selectFilesForContext,
  selectFilesForFlow,
  type GraphAttempt,
} from "../core";
import { useContextLocale, type Locale } from "../i18n";

export interface ActiveSubsystem {
  groupId: string;
  groupLabel: string;
  wiki: SubsystemWiki;
  graph: ArchitectureGraph;
  mermaidCode: string;
  stale: boolean;
}

export interface ActiveSequence {
  record: SequenceFlowRecord;
  sequence: SequenceDiagram;
  mermaidCode: string;
  stale: boolean;
}

interface PreparedContext {
  scan: ProjectScan;
  excerptPaths: string[];
  referencePaths: string[];
  treeText: string;
  files: Record<string, string>;
  indexText: string;
  relations: ReturnType<typeof buildSourceIndex>["relations"];
  coreModules: string[];
  sourceFilesText: string;
  totalChars: number;
  readme: string | null;
  preview: AuditPreview;
  /** Snapshot único aprobado: la vista previa y el envío inicial salen de aquí. */
  projectPath: string;
  provider: AiProvider;
  model: string;
  customInstructions: string;
  /** Base and artifact token captured with the exact audited scan. */
  review: CacheReview;
  systemPrompt: string;
  userPrompt: string;
  locale: Locale;
}

export interface UseDiagramResult {
  config: AppConfig | null;
  configLoaded: boolean;
  projects: ProjectSummary[];
  projectsLoading: boolean;
  selectedProject: ProjectSummary | null;
  scan: ProjectScan | null;
  cached: CachedDiagram | null;
  stale: boolean;
  graph: ArchitectureGraph | null;
  mermaidCode: string | null;
  explanation: string | null;
  status: GenerationStage;
  stageDetail: string;
  error: string | null;
  auditPreview: AuditPreview | null;
  auditOpen: boolean;
  selectedNodeId: string | null;
  /** Grafo para el canvas: vista de vecindad derivada cuando el foco está activo. */
  displayGraph: ArchitectureGraph | null;
  /** Mermaid recompilado localmente cuando el canvas muestra el grafo derivado. */
  displayMermaidCode: string | null;
  neighborhoodFocus: boolean;
  /** Cobertura del grafo vigente: archivos conocidos con nodo / total de archivos. */
  coverage: { covered: number; total: number } | null;
  customInstructions: string;
  cachedWikiGroupIds: string[];
  activeSubsystem: ActiveSubsystem | null;
  /** Detalle LLM por carpeta (drill-down); no reemplaza el grafo base del canvas. */
  activePathWiki: ActiveSubsystem | null;
  sequenceFlows: SequenceFlowRecord[];
  activeSequence: ActiveSequence | null;
  loadConfig: () => Promise<void>;
  saveConfig: (config: AppConfig) => Promise<void>;
  refreshProjects: () => Promise<void>;
  selectProject: (project: ProjectSummary) => Promise<void>;
  openAudit: () => Promise<void>;
  closeAudit: () => void;
  confirmGenerate: (overrideInstructions?: string) => Promise<void>;
  regenerate: (overrideInstructions?: string) => Promise<void>;
  saveInstructionsAndRegenerate: (instructions: string) => Promise<void>;
  openSubsystem: (groupId: string, forceRegenerate?: boolean) => Promise<void>;
  exitSubsystem: () => void;
  openPathWiki: (prefix: string, forceRegenerate?: boolean) => Promise<void>;
  exitPathWiki: () => void;
  traceFlow: (query: string, forceRegenerate?: boolean) => Promise<void>;
  openSequenceFlow: (flowKey: string) => Promise<void>;
  deleteSequenceFlow: (flowKey: string) => Promise<void>;
  exitSequence: () => void;
  cancel: () => void;
  selectNode: (id: string | null) => void;
  toggleNeighborhoodFocus: () => void;
  readFiles: (relativePaths: string[]) => Promise<Record<string, string>>;
  openInEditor: (relativePath: string, line?: number) => Promise<void>;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

function staleSelectionError(): DOMException {
  return new DOMException("La selección cambió durante la operación.", "AbortError");
}

function isRecordStale(
  record: { treeHash: string; invalidated?: boolean; contentHash?: string },
  scan: ProjectScan,
): boolean {
  if (record.invalidated) return true;
  if (record.contentHash && scan.contentHash) {
    return record.contentHash !== scan.contentHash;
  }
  // Legacy artifact without a reviewed content fingerprint.
  return record.treeHash !== scan.treeHash;
}

/**
 * Frescura del grafo cacheado. Si quality.generationVersion existe y difiere
 * de la actual, el grafo se trata como obsoleto por el flujo existente de
 * treeHash; si está ausente (grafo legacy), NO se fuerza la regeneración.
 * Exportada para pruebas unitarias sin renderizar el hook.
 */
export function isCachedGraphStale(item: CachedDiagram, scan: ProjectScan): boolean {
  try {
    const parsed = JSON.parse(item.graphJson) as ArchitectureGraph;
    const version = parsed.quality?.generationVersion;
    if (typeof version === "number" && version !== GENERATION_VERSION) return true;
  } catch {
    // JSON corrupto: applyCached ya lo maneja al cargar.
  }
  if (item.contentHash && scan.contentHash) {
    return item.contentHash !== scan.contentHash;
  }
  // Artefacto legacy sin huella de contenido revisada.
  return item.treeHash !== scan.treeHash;
}

function errorMessage(err: unknown): string {
  if (isAbortError(err)) return "Generación cancelada.";
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Carga un grafo cacheado validando su estructura con el schema Zod antes de
 * renderizarlo o compilarlo. Devuelve null si el JSON está corrupto o no
 * cumple el schema, para que la fila cacheada se ignore limpiamente en vez de
 * usarse en crudo. Tras validar, se conservan los metadatos extra persistidos
 * (quality) que el schema no declara.
 */
function parseCachedGraph(json: string): ArchitectureGraph | null {
  try {
    const raw: unknown = JSON.parse(json);
    const result = ArchitectureGraphSchema.safeParse(raw);
    if (!result.success) return null;
    const quality = (raw as { quality?: ArchitectureGraph["quality"] }).quality;
    return quality === undefined ? result.data : { ...result.data, quality };
  } catch {
    return null;
  }
}

/**
 * Carga un diagrama de secuencia cacheado con la misma validación estricta
 * que parseCachedGraph: null ante JSON corrupto o estructura inválida.
 */
function parseCachedSequence(json: string): SequenceDiagram | null {
  try {
    const raw: unknown = JSON.parse(json);
    const result = SequenceDiagramSchema.safeParse(raw);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export interface UseDiagramOptions {
  /** Idioma de salida de la IA; si falta, se usa el del `I18nProvider` o `'es'`. */
  locale?: Locale;
}

async function withLocalConnections(graph: ArchitectureGraph, scan: ProjectScan) {
  try {
    return await enrichLocalGraph(graph, scan.files, relativePaths =>
      invoke<Record<string, string>>("read_project_files", { projectPath: scan.projectPath, relativePaths }));
  } catch {
    console.warn("[ArchView] No se pudo ampliar el grafo localmente");
    return graph;
  }
}

export function useDiagram(options?: UseDiagramOptions): UseDiagramResult {
  const contextLocale = useContextLocale();
  const locale: Locale = options?.locale ?? contextLocale ?? "es";
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [selectedProject, setSelectedProject] = useState<ProjectSummary | null>(null);
  const [scan, setScan] = useState<ProjectScan | null>(null);
  const [cached, setCached] = useState<CachedDiagram | null>(null);
  const [stale, setStale] = useState(false);
  const [graph, setGraph] = useState<ArchitectureGraph | null>(null);
  const [mermaidCode, setMermaidCode] = useState<string | null>(null);
  const [explanation, setExplanation] = useState<string | null>(null);
  const [status, setStatus] = useState<GenerationStage>("idle");
  const [stageDetail, setStageDetail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [auditPreview, setAuditPreview] = useState<AuditPreview | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [neighborhoodFocus, setNeighborhoodFocus] = useState(false);
  const [customInstructions, setCustomInstructions] = useState("");
  const [cachedWikiGroupIds, setCachedWikiGroupIds] = useState<string[]>([]);
  const [activeSubsystem, setActiveSubsystem] = useState<ActiveSubsystem | null>(null);
  const [activePathWiki, setActivePathWiki] = useState<ActiveSubsystem | null>(null);
  const [sequenceFlows, setSequenceFlows] = useState<SequenceFlowRecord[]>([]);
  const [activeSequence, setActiveSequence] = useState<ActiveSequence | null>(null);
  const instructionsRef = useRef("");
  instructionsRef.current = customInstructions;

  const abortRef = useRef<AbortController | null>(null);
  const preparedRef = useRef<PreparedContext | null>(null);
  const scanRef = useRef<ProjectScan | null>(null);
  const selectionRef = useRef(new SelectionTracker());
  const isCurrent = useCallback(
    (token: SelectionToken | null) => selectionRef.current.isCurrent(token),
    [],
  );
  const configRef = useRef<AppConfig | null>(null);
  configRef.current = config;

  // Vista enfocada determinista: vecindad de 2 saltos alrededor del nodo
  // seleccionado, derivada del grafo cacheado (sin llamadas al proveedor).
  // Si la selección ya no existe en el grafo vigente, se muestra el grafo base.
  const displayGraph = useMemo<ArchitectureGraph | null>(() => {
    if (!neighborhoodFocus || !selectedNodeId || !graph) return graph;
    if (!graph.nodes.some((n) => n.id === selectedNodeId)) return graph;
    return deriveSubgraph(graph, { nodeId: selectedNodeId, hops: 2 }, locale).graph;
  }, [neighborhoodFocus, selectedNodeId, graph, locale]);

  const displayMermaidCode = useMemo(() => {
    if (displayGraph === graph || !displayGraph) return mermaidCode;
    return compileGraphToMermaid(displayGraph);
  }, [displayGraph, graph, mermaidCode]);

  const toggleNeighborhoodFocus = useCallback(() => {
    setNeighborhoodFocus((v) => !v);
  }, []);

  // Cobertura del grafo vigente: calculada en vivo con el escaneo actual
  // cuando está disponible; si no, se reutiliza la persistida en quality.
  // Mismo universo de archivos que el tier de generación (filePathsOf).
  const coverage = useMemo(() => {
    if (!graph) return null;
    if (scan) {
      const report = graphCoverage(graph, filePathsOf(scan.files));
      return { covered: report.coveredPaths.length, total: report.knownCount };
    }
    const persisted = graph.quality?.coverage;
    return persisted
      ? { covered: persisted.coveredPaths.length, total: persisted.knownCount }
      : null;
  }, [graph, scan]);

  const applyCached = useCallback(async (item: CachedDiagram, scan: ProjectScan | null, token: SelectionToken) => {
    try {
      const parsed = parseCachedGraph(item.graphJson);
      if (!parsed) throw new Error("Cached graph failed schema validation");
      const display = scan ? await withLocalConnections(parsed, scan) : parsed;
      if (!isCurrent(token)) return;
      setGraph(display);
      setMermaidCode(compileGraphToMermaid(display));
      setExplanation(item.explanation);
      setStatus("ready");
      setError(null);
    } catch {
      if (!isCurrent(token)) return;
      setGraph(null);
      setMermaidCode(null);
      setExplanation(null);
    }
  }, [isCurrent]);

  const refreshProjects = useCallback(async (overrideRootDir?: string) => {
    const rootDir = overrideRootDir ?? configRef.current?.rootDir;
    if (!rootDir) {
      setProjects([]);
      return;
    }
    setProjectsLoading(true);
    const isCurrentRoot = () => configRef.current?.rootDir === rootDir;
    try {
      const list = await invoke<ProjectSummary[]>("list_projects", { rootDir });
      if (isCurrentRoot()) setProjects(list);
    } catch (err) {
      if (isCurrentRoot()) setError(errorMessage(err));
    } finally {
      if (isCurrentRoot()) setProjectsLoading(false);
    }
  }, []);

  const loadConfig = useCallback(async () => {
    try {
      const cfg = await invoke<AppConfig>("config_get");
      configRef.current = cfg;
      setConfig(cfg);
      if (cfg.rootDir) {
        await refreshProjects(cfg.rootDir);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setConfigLoaded(true);
    }
  }, [refreshProjects]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const saveConfig = useCallback(
    async (next: AppConfig) => {
      const prevRootDir = configRef.current?.rootDir;
      const prevProvider = configRef.current?.provider;
      const prevModel = configRef.current?.model;
      const saved = await invoke<AppConfig>("config_set", { config: next });
      configRef.current = saved;
      setConfig(saved);
      if (
        saved.rootDir === prevRootDir &&
        prevProvider !== undefined &&
        (normalizeAiProvider(saved.provider) !== normalizeAiProvider(prevProvider) ||
          saved.model !== prevModel)
      ) {
        // El destino aprobado ya no vale: se exige una auditoría actualizada.
        preparedRef.current = null;
        setAuditPreview(null);
        setAuditOpen(false);
        setError(
          "El proveedor o el modelo cambió desde la última revisión. Revisa la vista previa actualizada antes de generar."
        );
      }
      if (saved.rootDir !== prevRootDir) {
        selectionRef.current.clear();
        abortRef.current?.abort();
        abortRef.current = null;
        setSelectedProject(null);
        setScan(null);
        scanRef.current = null;
        preparedRef.current = null;
        setGraph(null);
        setMermaidCode(null);
        setExplanation(null);
        setCached(null);
        setStale(false);
        setError(null);
        setAuditPreview(null);
        setAuditOpen(false);
        setSelectedNodeId(null);
        setNeighborhoodFocus(false);
        setActiveSubsystem(null);
        setActivePathWiki(null);
        setCachedWikiGroupIds([]);
        setActiveSequence(null);
        setSequenceFlows([]);
        setStatus("idle");
        setStageDetail("");
        await refreshProjects(saved.rootDir);
      }
    },
    [refreshProjects],
  );

  const selectProject = useCallback(async (project: ProjectSummary) => {
    const token = selectionRef.current.select(project.path);
    abortRef.current?.abort();
    abortRef.current = null;
    setSelectedProject(project);
    setSelectedNodeId(null);
    setNeighborhoodFocus(false);
    setError(null);
    setAuditPreview(null);
    setAuditOpen(false);
    preparedRef.current = null;
    setScan(null);
    scanRef.current = null;
    setGraph(null);
    setMermaidCode(null);
    setExplanation(null);
    setCached(null);
    setStale(false);
    setActiveSubsystem(null);
    setActivePathWiki(null);
    setCachedWikiGroupIds([]);
    setActiveSequence(null);
    setSequenceFlows([]);
    setStatus("scanning");
    setStageDetail("Escaneando proyecto…");
    try {
      const [scanResult, cachedItem, savedInstructions, wikiGroups, flows] = await Promise.all([
        invoke<ProjectScan>("scan_project", { projectPath: project.path }),
        invoke<CachedDiagram | null>("cache_get", { projectPath: project.path }),
        invoke<string>("instructions_get", { projectPath: project.path }).catch(() => ""),
        invoke<string[]>("subsystem_wiki_list", { projectPath: project.path }).catch(() => []),
        invoke<SequenceFlowRecord[]>("sequence_flow_list", { projectPath: project.path }).catch(() => []),
      ]);
      if (!isCurrent(token)) return;
      scanRef.current = scanResult;
      setScan(scanResult);
      setCached(cachedItem);
      instructionsRef.current = savedInstructions;
      setCustomInstructions(savedInstructions);
      setCachedWikiGroupIds(wikiGroups);
      setSequenceFlows(flows);
      const isStale = cachedItem !== null && isCachedGraphStale(cachedItem, scanResult);
      setStale(isStale);
      if (cachedItem) {
        await applyCached(cachedItem, isStale ? null : scanResult, token);
      } else {
        setStatus("idle");
        setStageDetail("");
      }
    } catch (err) {
      if (!isCurrent(token)) return;
      setStatus("error");
      setError(errorMessage(err));
    }
  }, [applyCached, isCurrent]);

  const prepare = useCallback(async (): Promise<PreparedContext> => {
    const project = selectedProject;
    if (!project) throw new Error("Ningún proyecto seleccionado.");
    const token = selectionRef.current.token();
    if (!isCurrent(token)) throw staleSelectionError();
    const cfg = configRef.current;
    const provider = normalizeAiProvider(cfg?.provider);
    if (!cfg?.hasApiKey) {
      throw new Error(`Falta la API key de ${providerDisplayName(provider)} (ajustes).`);
    }
    const model = resolveModelForProvider(provider, cfg.model);

    setStatus("scanning");
    setStageDetail("Escaneando proyecto…");
    const scanResult = await invoke<ProjectScan>("scan_project", {
      projectPath: project.path,
    });
    if (!isCurrent(token)) throw staleSelectionError();
    scanRef.current = scanResult;
    setScan(scanResult);

    // Capture the base and artifact fingerprint with the exact scan that will
    // be audited. Do not reuse a potentially older project-selection row.
    const maintenanceStatus = await invoke<CacheStatusReport>("cache_status", {
      projectPath: project.path,
    });
    if (!isCurrent(token)) throw staleSelectionError();
    if (maintenanceStatus.currentScanHash !== scanResult.scanHash) {
      throw new Error("El proyecto cambió durante el escaneo. Repite la revisión antes de generar.");
    }
    const review: CacheReview = {
      ...maintenanceStatus.review,
      expectedTreeHash: scanResult.treeHash,
      expectedContentHash: scanResult.contentHash,
      expectedScanHash: scanResult.scanHash,
    };

    const allPaths = scanResult.files.map((f) => f.path);

    // Pasada 1: leer candidatos y construir un índice inicial para conocer
    // los inboundCounts (qué módulos son más referenciados).
    setStatus("indexing");
    setStageDetail("Leyendo candidatos e indexando (pasada 1)…");
    const candidates = selectCandidatePathsForIndex(scanResult.files);
    const runtime = runtimeCandidates(scanResult.files.filter(f => !f.isDir && f.size <= 512 * 1024 &&
      !isNoise(f.path) && !isSensitive(f.path)).map(f => f.path));
    const candidatePaths = [...new Set([...runtime, ...candidates])].slice(0, 80);
    const candidateFiles = await invoke<Record<string, string>>("read_project_files", {
      projectPath: project.path,
      relativePaths: candidatePaths,
    });
    if (!isCurrent(token)) throw staleSelectionError();
    const firstIndex = buildSourceIndex(candidateFiles, allPaths);

    // Pasada 2: seleccionar archivos de contexto usando los inboundCounts y
    // leer solo los que falten respecto a los candidatos ya leídos.
    const priority = { ...firstIndex.inboundCounts };
    const boundaries = runtimeLinks(candidateFiles, allPaths, firstIndex.relations);
    for (const r of [...boundaries, ...firstIndex.relations.filter(isRuntimeLink)]) {
      priority[r.fromPath] = priority[r.toPath] = 8;
    }
    const selection = selectFilesForContext(scanResult.files, priority);
    const readPaths = [...new Set([...selection.excerptPaths, ...selection.referencePaths])];
    const missingPaths = readPaths.filter((p) => !(p in candidateFiles));
    let files = candidateFiles;
    if (missingPaths.length > 0) {
      setStageDetail("Leyendo archivos de contexto (pasada 2)…");
      const extraFiles = await invoke<Record<string, string>>("read_project_files", {
        projectPath: project.path,
        relativePaths: missingPaths,
      });
      if (!isCurrent(token)) throw staleSelectionError();
      files = { ...candidateFiles, ...extraFiles };
    }

    setStageDetail("Construyendo índice final y excerpts…");
    const finalIndex = buildSourceIndex(files, allPaths);
    const detected = [...runtimeLinks(files, allPaths, finalIndex.relations), ...finalIndex.relations];
    const evidence = architectureIndex(detected, selection.treeText, selection.excerptPaths);
    const excerpts = buildExcerpts(files, selection.excerptPaths, evidence.indexText);

    // Redactar secretos también del README antes de enviarlo.
    const redactedReadme = scanResult.readme
      ? redactSecrets(scanResult.readme)
      : { text: "", redactedCount: 0 };
    const redactedSecretCount = excerpts.redactedSecretCount + redactedReadme.redactedCount;

    // Snapshot único: los prompts aprobados se construyen una sola vez desde
    // las piezas preparadas y alimentan tanto la vista previa como el envío.
    // El prompt del sistema escala con el tier de tamaño del proyecto, contado
    // sobre los mismos archivos que luego alimentan knownPaths y la cobertura.
    const knownCount = filePathsOf(scanResult.files).size;
    const systemPrompt = buildArchitectureSystemPrompt(locale, graphTierBudget(knownCount));
    const customInstructions = effectiveCustomInstructions(instructionsRef.current);
    const readmeText = scanResult.readme ? redactedReadme.text : null;
    const userPrompt = buildUserPrompt({
      projectName: scanResult.projectName,
      treeText: selection.treeText,
      readme: readmeText,
      sourceFilesText: excerpts.sourceFilesText,
      customInstructions,
      locale,
    });

    const preview = buildAuditPreview(
      scanResult,
      excerpts.includedPaths,
      selection.referencePaths,
      finalIndex.coreModules,
      excerpts.totalChars,
      {
        redactedSecretCount,
        payloadTree: selection.treeText,
        payloadReadme: redactedReadme.text,
        payloadIndex: redactSecrets(evidence.indexText).text,
        payloadExcerpts: excerpts.sourceFilesText,
        provider,
        model,
        customInstructions,
        systemPrompt,
        userPrompt,
      },
    );

    const prepared: PreparedContext = {
      scan: scanResult,
      excerptPaths: excerpts.includedPaths,
      referencePaths: selection.referencePaths,
      treeText: selection.treeText,
      files,
      indexText: evidence.indexText,
      relations: evidence.relations,
      coreModules: finalIndex.coreModules,
      sourceFilesText: excerpts.sourceFilesText,
      totalChars: excerpts.totalChars,
      readme: readmeText,
      preview,
      projectPath: project.path,
      provider,
      model,
      customInstructions,
      review,
      systemPrompt,
      userPrompt,
      locale,
    };
    if (!isCurrent(token)) throw staleSelectionError();
    preparedRef.current = prepared;
    setAuditPreview(preview);
    return prepared;
  }, [isCurrent, locale, selectedProject]);

  const confirmGenerate = useCallback(async (overrideInstructions?: string) => {
    const cfg = configRef.current;
    const project = selectedProject;
    if (!cfg || !project) return;
    const provider = normalizeAiProvider(cfg.provider);
    if (!cfg.hasApiKey) {
      setError(`Falta la API key de ${providerDisplayName(provider)}. Configúrala en ajustes.`);
      setStatus("error");
      return;
    }
    if (overrideInstructions !== undefined) {
      instructionsRef.current = overrideInstructions;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const token = selectionRef.current.token();
    setError(null);
    setAuditOpen(false);

    try {
      let prepared = preparedRef.current;
      if (prepared && prepared.projectPath === project.path) {
        // A new scan fingerprint requires a new audit before sending excerpts.
        const current = await invoke<CacheStatusReport>("cache_status", {
          projectPath: project.path,
        });
        if (controller.signal.aborted || !isCurrent(token)) return;
        const approvalCurrent =
          prepared.locale === locale &&
          isAuditApprovalCurrent(prepared.preview, {
            projectPath: project.path,
            provider,
            model: resolveModelForProvider(provider, cfg.model),
            customInstructions: instructionsRef.current,
            treeHash: current.currentTreeHash,
          }) && prepared.review.expectedScanHash === current.currentScanHash &&
          prepared.review.baseUpdatedAt === current.review.baseUpdatedAt &&
          prepared.review.baseGraphHash === current.review.baseGraphHash &&
          prepared.review.expectedArtifactsHash === current.review.expectedArtifactsHash;
        if (!approvalCurrent) {
          preparedRef.current = null;
          setAuditPreview(null);
          prepared = await prepare();
          if (controller.signal.aborted || !isCurrent(token)) return;
          setError(
            "La configuración o el contenido cambió desde la última revisión. Confirma la vista previa actualizada para enviar."
          );
          setStatus(cached ? "ready" : "idle");
          setStageDetail("");
          setAuditOpen(true);
          return;
        }
      } else {
        // Fail closed: sin un snapshot aprobado no se envía nada al proveedor.
        // Se prepara el contexto y se abre la auditoría para que el usuario
        // revise y apruebe el payload exacto antes del envío.
        preparedRef.current = null;
        await prepare();
        if (controller.signal.aborted || !isCurrent(token)) return;
        setError(
          "Revisa y confirma la vista previa antes de enviar el payload al proveedor."
        );
        setStatus(cached ? "ready" : "idle");
        setStageDetail("");
        setAuditOpen(true);
        return;
      }
      if (controller.signal.aborted || !isCurrent(token)) return;

      setStatus("generating");
      setStageDetail(`Generando arquitectura con ${providerDisplayName(prepared.provider)}…`);
      // La API key nunca sale de Rust; mistral_chat actúa como proxy y recibe
      // el proveedor aprobado. El envío inicial usa los prompts del snapshot.
      // Universo de archivos (sin directorios): el mismo conjunto alimenta la
      // validación, el tier de generación, quality.tier y la cobertura, para
      // que no discrepen cerca de los límites 50/150 en proyectos con muchos
      // directorios. El árbol que ve el modelo solo lista archivos, así que la
      // validación no cambia en la práctica.
      const knownPaths = filePathsOf(prepared.scan.files);
      // Buzón para el reporte de calidad: TS no rastrea asignaciones en closures.
      const qualityReports: GraphAttempt[] = [];
      const generated = await generateArchitectureGraph({
        apiKey: "__TAURI_PROXY__",
        provider: prepared.provider,
        model: prepared.model,
        systemPrompt: prepared.systemPrompt,
        userPrompt: prepared.userPrompt,
        projectName: prepared.scan.projectName,
        treeText: prepared.treeText,
        readme: prepared.readme,
        sourceFilesText: prepared.sourceFilesText,
        relations: prepared.relations,
        onQuality: report => {
          qualityReports.push(report);
          console.info("[ArchView] graph quality", report);
        },
        knownPaths,
        customInstructions: prepared.customInstructions,
        locale: prepared.locale,
        signal: controller.signal,
        onStage: (stage, detail) => {
          if (!isCurrent(token)) return;
          setStatus(stage);
          if (detail) setStageDetail(detail);
        },
      });
      if (controller.signal.aborted || !isCurrent(token)) return;

      setStatus("compiling");
      setStageDetail("Compilando diagrama Mermaid…");
      const graphResult = await withLocalConnections(generated, prepared.scan);
      if (controller.signal.aborted || !isCurrent(token)) return;
      const mermaid = compileGraphToMermaid(graphResult);

      // Adjuntar el reporte de calidad real (el de onQuality) y la cobertura
      // calculada sobre los archivos del proyecto, para que queden persistidos
      // dentro del graphJson existente (sin migración de caché).
      let qualityReport: GraphQualityReport = graphQuality(graphResult);
      let attempts = 1;
      const lastReport = qualityReports.at(-1);
      if (lastReport) {
        const { attempt, repair, finishReason, invalidEndpoints, ...report } = lastReport;
        qualityReport = report;
        attempts = attempt;
      }
      const persistedGraph: ArchitectureGraph = {
        ...graphResult,
        quality: {
          report: qualityReport,
          coverage: graphCoverage(graphResult, knownPaths),
          attempts,
          tier: graphTierIndex(knownPaths.size),
          generationVersion: GENERATION_VERSION,
        },
      };

      const item: CachedDiagram = {
        projectPath: project.path,
        treeHash: prepared.scan.treeHash,
        contentHash: prepared.scan.contentHash,
        scanHash: prepared.scan.scanHash,
        model: prepared.model,
        explanation: persistedGraph.explanation,
        graphJson: JSON.stringify(persistedGraph),
        mermaidCode: mermaid,
        sourcePathsJson: JSON.stringify(prepared.excerptPaths),
        updatedAt: Date.now(),
        baseGeneration: prepared.review.baseGeneration,
        baseUpdatedAt: prepared.review.baseUpdatedAt,
        baseTreeHash: prepared.review.baseTreeHash,
        baseGraphHash: prepared.review.baseGraphHash,
        expectedArtifactsHash: prepared.review.expectedArtifactsHash,
      };
      const saved = await invoke<CachedDiagram>("cache_put", { item });

      // La selección pudo cambiar durante el guardado: el caché ya quedó
      // asociado a project.path, pero el grafo no se publica si ya no
      // pertenece a la selección vigente.
      if (!isCurrent(token)) return;

      setGraph(persistedGraph);
      setMermaidCode(mermaid);
      setExplanation(persistedGraph.explanation);
      setCached(saved);
      setStale(false);
      setStatus("ready");
      setStageDetail("");
      setProjects((prev) =>
        prev.map((p) =>
          p.path === project.path
            ? { ...p, cacheStatus: "fresh", updatedAt: saved.updatedAt }
            : p,
        ),
      );
    } catch (err) {
      if (!isCurrent(token)) return;
      if (isAbortError(err)) {
        setStatus(cached ? "ready" : "idle");
        setStageDetail("");
      } else {
        setStatus(cached ? "ready" : "error");
        setError(errorMessage(err));
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, [cached, isCurrent, prepare, selectedProject]);

  const openAudit = useCallback(async () => {
    const token = selectionRef.current.token();
    setError(null);
    try {
      await prepare();
      if (!isCurrent(token)) return;
      setStatus(cached ? "ready" : "idle");
      setStageDetail("");
      setAuditOpen(true);
    } catch (err) {
      if (!isCurrent(token)) return;
      setStatus("error");
      setError(errorMessage(err));
    }
  }, [cached, isCurrent, prepare]);

  const regenerate = useCallback(async (overrideInstructions?: string) => {
    if (overrideInstructions !== undefined) {
      instructionsRef.current = overrideInstructions;
    }
    // Nunca se envía directo al proveedor: se invalida el snapshot previo y
    // se abre la auditoría para aprobar el payload exacto antes del envío.
    preparedRef.current = null;
    await openAudit();
  }, [openAudit]);

  const saveInstructionsAndRegenerate = useCallback(
    async (instructions: string) => {
      const project = selectedProject;
      if (!project) return;
      const token = selectionRef.current.token();
      instructionsRef.current = instructions;
      setCustomInstructions(instructions);
      await invoke("instructions_set", {
        projectPath: project.path,
        instructions,
      });
      if (!isCurrent(token)) return;
      preparedRef.current = null;
      await openAudit();
    },
    [isCurrent, openAudit, selectedProject],
  );

  const openSubsystem = useCallback(
    async (groupId: string, forceRegenerate = false) => {
      const project = selectedProject;
      const cfg = configRef.current;
      const mainGraph = graph;
      if (!project || !mainGraph) return;
      const token = selectionRef.current.token();

      const group = mainGraph.groups.find((g) => g.id === groupId);
      const groupLabel = group?.label ?? groupId;
      setError(null);
      setSelectedNodeId(null);
      setActivePathWiki(null);

      let scanResult = scanRef.current;
      if (!scanResult || scanResult.projectPath !== project.path) {
        scanResult = await invoke<ProjectScan>("scan_project", { projectPath: project.path });
        if (!isCurrent(token)) return;
        scanRef.current = scanResult;
        setScan(scanResult);
      }

      if (!forceRegenerate) {
        const cachedWiki = await invoke<SubsystemWiki | null>("subsystem_wiki_get", {
          projectPath: project.path,
          groupId,
        }).catch(() => null);
        if (!isCurrent(token)) return;
        if (cachedWiki) {
          try {
            const subGraph = parseCachedGraph(cachedWiki.graphJson);
            if (!subGraph) throw new Error("Cached subsystem graph failed schema validation");
            setActiveSubsystem({
              groupId,
              groupLabel,
              wiki: cachedWiki,
              graph: subGraph,
              mermaidCode: compileGraphToMermaid(subGraph),
              stale: isRecordStale(cachedWiki, scanResult),
            });
            return;
          } catch {
            // Si el JSON cacheado está corrupto o no valida, regenera.
          }
        }
      }

      const wikiProvider = normalizeAiProvider(cfg?.provider);
      if (!cfg?.hasApiKey) {
        setError(
          `Falta la API key de ${providerDisplayName(wikiProvider)}. Configúrala en ajustes.`
        );
        setStatus("error");
        return;
      }
      const wikiModel = resolveModelForProvider(wikiProvider, cfg.model);

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        setStatus("indexing");
        setStageDetail(`Leyendo archivos de ${groupLabel}…`);

        const groupNodePaths = mainGraph.nodes
          .filter((n) => n.groupId === groupId && n.path)
          .map((n) => n.path as string);
        const groupDirs = new Set(
          groupNodePaths
            .map((p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""))
            .filter(Boolean),
        );
        const allPaths = scanResult.files.map((f) => f.path);
        const neighborPaths = allPaths.filter((p) => {
          for (const dir of groupDirs) {
            if (p.startsWith(dir + "/")) return true;
          }
          return false;
        });
        const focusPaths = [...new Set([...groupNodePaths, ...neighborPaths])]
          .filter((p) => !isNoise(p) && !isSensitive(p))
          .slice(0, 16);
        const filesToRead = focusPaths.length > 0 ? focusPaths : selectCandidatePathsForIndex(scanResult.files).slice(0, 12);

        const files = await invoke<Record<string, string>>("read_project_files", {
          projectPath: project.path,
          relativePaths: filesToRead,
        });
        if (controller.signal.aborted || !isCurrent(token)) return;

        const index = buildSourceIndex(files, allPaths);
        const excerpts = buildExcerpts(files, filesToRead, index.indexText);
        const selection = selectFilesForContext(scanResult.files);

        setStatus("generating");
        setStageDetail(`Generando Mini-Wiki de ${groupLabel}…`);

        const result = await generateSubsystemWiki({
          apiKey: "__TAURI_PROXY__",
          provider: wikiProvider,
          model: wikiModel,
          projectName: scanResult.projectName,
          groupLabel,
          focusPaths: filesToRead,
          treeText: selection.treeText,
          sourceFilesText: excerpts.sourceFilesText,
          knownPaths: new Set(allPaths),
          locale,
          signal: controller.signal,
          onStage: (stage, detail) => {
            if (!isCurrent(token)) return;
            setStatus(stage);
            if (detail) setStageDetail(detail);
          },
        });
        if (controller.signal.aborted || !isCurrent(token)) return;

        const subMermaid = compileGraphToMermaid(result.graph);
        const item: SubsystemWiki = {
          projectPath: project.path,
          groupId,
          treeHash: scanResult.treeHash,
          contentHash: scanResult.contentHash,
          model: wikiModel,
          markdown: result.markdown,
          graphJson: JSON.stringify(result.graph),
          mermaidCode: subMermaid,
          updatedAt: Date.now(),
        };
        await invoke("subsystem_wiki_put", { item });

        if (!isCurrent(token)) return;

        setActiveSubsystem({
          groupId,
          groupLabel,
          wiki: item,
          graph: result.graph,
          mermaidCode: subMermaid,
          stale: false,
        });
        setCachedWikiGroupIds((prev) => (prev.includes(groupId) ? prev : [...prev, groupId]));
        setStatus("ready");
        setStageDetail("");
      } catch (err) {
        if (!isCurrent(token)) return;
        if (isAbortError(err)) {
          setStatus("ready");
          setStageDetail("");
        } else {
          setStatus("error");
          setError(errorMessage(err));
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [graph, isCurrent, locale, selectedProject],
  );

  const exitSubsystem = useCallback(() => {
    setActiveSubsystem(null);
    setSelectedNodeId(null);
  }, []);

  const exitPathWiki = useCallback(() => {
    setActivePathWiki(null);
  }, []);

  /**
   * Detalle LLM bajo demanda por carpeta (alcance por prefijo de ruta).
   * Reutiliza generateSubsystemWiki y persiste con group_id `path:<prefijo>`
   * en los comandos subsystem_wiki_* existentes (sin cambios en Rust).
   * El resultado se muestra como drill-down en el panel: no reemplaza el
   * grafo base del canvas.
   */
  const openPathWiki = useCallback(
    async (prefix: string, forceRegenerate = false) => {
      const project = selectedProject;
      const cfg = configRef.current;
      if (!project) return;
      const token = selectionRef.current.token();
      const normalized = prefix.replace(/\/+$/, "");
      if (!normalized) return;
      const groupId = pathWikiGroupId(normalized);
      const groupLabel = normalized;
      setError(null);
      setSelectedNodeId(null);

      let scanResult = scanRef.current;
      if (!scanResult || scanResult.projectPath !== project.path) {
        scanResult = await invoke<ProjectScan>("scan_project", { projectPath: project.path });
        if (!isCurrent(token)) return;
        scanRef.current = scanResult;
        setScan(scanResult);
      }

      if (!forceRegenerate) {
        const cachedWiki = await invoke<SubsystemWiki | null>("subsystem_wiki_get", {
          projectPath: project.path,
          groupId,
        }).catch(() => null);
        if (!isCurrent(token)) return;
        if (cachedWiki) {
          try {
            const subGraph = parseCachedGraph(cachedWiki.graphJson);
            if (!subGraph) throw new Error("Cached path wiki graph failed schema validation");
            setActivePathWiki({
              groupId,
              groupLabel,
              wiki: cachedWiki,
              graph: subGraph,
              mermaidCode: compileGraphToMermaid(subGraph),
              stale: isRecordStale(cachedWiki, scanResult),
            });
            return;
          } catch {
            // Si el JSON cacheado está corrupto o no valida, regenera.
          }
        }
      }

      const wikiProvider = normalizeAiProvider(cfg?.provider);
      if (!cfg?.hasApiKey) {
        setError(
          `Falta la API key de ${providerDisplayName(wikiProvider)}. Configúrala en ajustes.`
        );
        setStatus("error");
        return;
      }
      const wikiModel = resolveModelForProvider(wikiProvider, cfg.model);

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        setStatus("indexing");
        setStageDetail(`Leyendo archivos de ${groupLabel}…`);

        // Alcance por prefijo: focales, árbol, índice y excerpts solo de la carpeta.
        const scope = await buildPathScopeContext({
          files: scanResult.files,
          prefix: normalized,
          read: (paths) =>
            invoke<Record<string, string>>("read_project_files", {
              projectPath: project.path,
              relativePaths: paths,
            }),
        });
        if (controller.signal.aborted || !isCurrent(token)) return;
        if (!scope) {
          setStatus("ready");
          setStageDetail("");
          setError(`No hay archivos bajo ${normalized}.`);
          return;
        }

        setStatus("generating");
        setStageDetail(`Generando detalle de ${groupLabel}…`);

        const result = await generateSubsystemWiki({
          apiKey: "__TAURI_PROXY__",
          provider: wikiProvider,
          model: wikiModel,
          projectName: scanResult.projectName,
          groupLabel: scope.groupLabel,
          focusPaths: scope.focusPaths,
          treeText: scope.treeText,
          sourceFilesText: scope.sourceFilesText,
          knownPaths: scope.knownPaths,
          locale,
          signal: controller.signal,
          onStage: (stage, detail) => {
            if (!isCurrent(token)) return;
            setStatus(stage);
            if (detail) setStageDetail(detail);
          },
        });
        if (controller.signal.aborted || !isCurrent(token)) return;

        const subMermaid = compileGraphToMermaid(result.graph);
        const item: SubsystemWiki = {
          projectPath: project.path,
          groupId,
          treeHash: scanResult.treeHash,
          contentHash: scanResult.contentHash,
          model: wikiModel,
          markdown: result.markdown,
          graphJson: JSON.stringify(result.graph),
          mermaidCode: subMermaid,
          updatedAt: Date.now(),
        };
        await invoke("subsystem_wiki_put", { item });

        if (!isCurrent(token)) return;

        setActivePathWiki({
          groupId,
          groupLabel,
          wiki: item,
          graph: result.graph,
          mermaidCode: subMermaid,
          stale: false,
        });
        setCachedWikiGroupIds((prev) => (prev.includes(groupId) ? prev : [...prev, groupId]));
        setStatus("ready");
        setStageDetail("");
      } catch (err) {
        if (!isCurrent(token)) return;
        if (isAbortError(err)) {
          setStatus("ready");
          setStageDetail("");
        } else {
          setStatus("error");
          setError(errorMessage(err));
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [isCurrent, locale, selectedProject],
  );

  const openSequenceFlow = useCallback(
    async (flowKey: string) => {
      const project = selectedProject;
      if (!project) return;
      const token = selectionRef.current.token();
      const record = await invoke<SequenceFlowRecord | null>("sequence_flow_get", {
        projectPath: project.path,
        flowKey,
      }).catch(() => null);
      if (!record || !isCurrent(token)) return;
      try {
        const sequence = parseCachedSequence(record.sequenceJson);
        if (!sequence) throw new Error("Cached sequence failed schema validation");
        const currentScan = scanRef.current;
        setActiveSubsystem(null);
        setActivePathWiki(null);
        setSelectedNodeId(null);
        setActiveSequence({
          record,
          sequence,
          mermaidCode: compileSequenceToMermaid(sequence),
          stale: currentScan ? isRecordStale(record, currentScan) : record.invalidated === true,
        });
      } catch {
        if (isCurrent(token)) setError("No se pudo abrir el flujo guardado.");
      }
    },
    [isCurrent, selectedProject],
  );

  const traceFlow = useCallback(
    async (query: string, forceRegenerate = false) => {
      const project = selectedProject;
      const cfg = configRef.current;
      if (!project) return;
      const trimmedQuery = query.trim();
      if (!trimmedQuery) return;

      const flowKey = normalizeFlowKey(trimmedQuery);
      const token = selectionRef.current.token();
      setError(null);
      setSelectedNodeId(null);

      let scanResult = scanRef.current;
      if (!scanResult || scanResult.projectPath !== project.path) {
        scanResult = await invoke<ProjectScan>("scan_project", { projectPath: project.path });
        if (!isCurrent(token)) return;
        scanRef.current = scanResult;
        setScan(scanResult);
      }

      if (!forceRegenerate) {
        const existing = await invoke<SequenceFlowRecord | null>("sequence_flow_get", {
          projectPath: project.path,
          flowKey,
        }).catch(() => null);
        if (!isCurrent(token)) return;
        if (existing) {
          try {
            const sequence = parseCachedSequence(existing.sequenceJson);
            if (!sequence) throw new Error("Cached sequence failed schema validation");
            setActiveSubsystem(null);
            setActivePathWiki(null);
            setActiveSequence({
              record: existing,
              sequence,
              mermaidCode: compileSequenceToMermaid(sequence),
              stale: isRecordStale(existing, scanResult),
            });
            return;
          } catch {
            // Si el JSON cacheado está corrupto o no valida, regenera.
          }
        }
      }

      const flowProvider = normalizeAiProvider(cfg?.provider);
      if (!cfg?.hasApiKey) {
        setError(
          `Falta la API key de ${providerDisplayName(flowProvider)}. Configúrala en ajustes.`
        );
        setStatus("error");
        return;
      }
      const flowModel = resolveModelForProvider(flowProvider, cfg.model);

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        setStatus("indexing");
        setStageDetail("Buscando archivos relevantes para el flujo…");

        const focusPaths = selectFilesForFlow(trimmedQuery, scanResult.files, graph);
        const allPaths = scanResult.files.map((f) => f.path);
        const filesToRead =
          focusPaths.length > 0
            ? focusPaths
            : selectCandidatePathsForIndex(scanResult.files).slice(0, 12);

        const files = await invoke<Record<string, string>>("read_project_files", {
          projectPath: project.path,
          relativePaths: filesToRead,
        });
        if (controller.signal.aborted || !isCurrent(token)) return;

        const index = buildSourceIndex(files, allPaths);
        const excerpts = buildExcerpts(files, filesToRead, index.indexText);
        const selection = selectFilesForContext(scanResult.files);
        const graphSummary = graph
          ? `${graph.explanation}\nNodos: ${graph.nodes.map((n) => `${n.label}${n.path ? ` (${n.path})` : ""}`).join(", ")}`
          : "";

        setStatus("generating");
        setStageDetail(
          `Trazando diagrama de secuencia con ${providerDisplayName(flowProvider)}…`
        );
        const sequence = await generateSequenceDiagram({
          apiKey: "__TAURI_PROXY__",
          provider: flowProvider,
          model: flowModel,
          projectName: scanResult.projectName,
          query: trimmedQuery,
          graphSummary,
          treeText: selection.treeText,
          sourceFilesText: excerpts.sourceFilesText,
          knownPaths: new Set(allPaths),
          locale,
          signal: controller.signal,
          onStage: (stage, detail) => {
            if (!isCurrent(token)) return;
            setStatus(stage);
            if (detail) setStageDetail(detail);
          },
        });
        if (controller.signal.aborted || !isCurrent(token)) return;

        const seqMermaid = compileSequenceToMermaid(sequence);
        const record: SequenceFlowRecord = {
          projectPath: project.path,
          flowKey,
          query: trimmedQuery,
          treeHash: scanResult.treeHash,
          contentHash: scanResult.contentHash,
          model: flowModel,
          sequenceJson: JSON.stringify(sequence),
          mermaidCode: seqMermaid,
          updatedAt: Date.now(),
        };
        await invoke("sequence_flow_put", { item: record });

        if (!isCurrent(token)) return;

        setActiveSubsystem(null);
        setActivePathWiki(null);
        setActiveSequence({
          record,
          sequence,
          mermaidCode: seqMermaid,
          stale: false,
        });
        setSequenceFlows((prev) => [
          record,
          ...prev.filter((f) => f.flowKey !== record.flowKey),
        ]);
        setStatus("ready");
        setStageDetail("");
      } catch (err) {
        if (!isCurrent(token)) return;
        if (isAbortError(err)) {
          setStatus("ready");
          setStageDetail("");
        } else {
          setStatus("error");
          setError(errorMessage(err));
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [graph, isCurrent, locale, selectedProject],
  );

  const deleteSequenceFlow = useCallback(
    async (flowKey: string) => {
      const project = selectedProject;
      if (!project) return;
      const token = selectionRef.current.token();
      await invoke("sequence_flow_delete", { projectPath: project.path, flowKey });
      if (!isCurrent(token)) return;
      setSequenceFlows((prev) => prev.filter((f) => f.flowKey !== flowKey));
      setActiveSequence((prev) => (prev?.record.flowKey === flowKey ? null : prev));
    },
    [isCurrent, selectedProject],
  );

  const exitSequence = useCallback(() => {
    setActiveSequence(null);
  }, []);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const selectNode = useCallback((id: string | null) => {
    setSelectedNodeId(id);
  }, []);

  const readFiles = useCallback(
    async (relativePaths: string[]) => {
      const project = selectedProject;
      if (!project) return {};
      return invoke<Record<string, string>>("read_project_files", {
        projectPath: project.path,
        relativePaths,
      });
    },
    [selectedProject],
  );

  const openInEditor = useCallback(
    async (relativePath: string, line?: number) => {
      const project = selectedProject;
      if (!project) return;
      await invoke("open_in_editor", {
        projectPath: project.path,
        relativePath,
        line,
      });
    },
    [selectedProject],
  );

  return {
    config,
    configLoaded,
    projects,
    projectsLoading,
    selectedProject,
    scan,
    cached,
    stale,
    graph,
    mermaidCode,
    explanation,
    status,
    stageDetail,
    error,
    auditPreview,
    auditOpen,
    selectedNodeId,
    displayGraph,
    displayMermaidCode,
    neighborhoodFocus,
    coverage,
    customInstructions,
    cachedWikiGroupIds,
    activeSubsystem,
    activePathWiki,
    sequenceFlows,
    activeSequence,
    loadConfig,
    saveConfig,
    refreshProjects,
    selectProject,
    openAudit,
    closeAudit: () => setAuditOpen(false),
    confirmGenerate,
    regenerate,
    saveInstructionsAndRegenerate,
    openSubsystem,
    exitSubsystem,
    openPathWiki,
    exitPathWiki,
    traceFlow,
    openSequenceFlow,
    deleteSequenceFlow,
    exitSequence,
    cancel,
    selectNode,
    toggleNeighborhoodFocus,
    readFiles,
    openInEditor,
  };
}
