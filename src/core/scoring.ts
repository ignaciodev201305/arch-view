import type { FileEntry } from '../types';

/**
 * Patrones de exclusión de ruido (tests, mocks, docs, build outputs, etc.)
 */
const NOISE_PATTERNS = [
  // Directorios de test/mock
  /(^|\/)tests?\//,
  /(^|\/)__tests__\//,
  /(^|\/)mocks?\//,
  /(^|\/)fixtures?\//,
  /(^|\/)(?:[^/]+[-_.])?e2e(?:[-_.][^/]*)?\//i,
  /(^|\/)(?:goldens?|__snapshots__|testdata)\//i,
  /(^|\/)(?:benchmark|bench)[_.-][^/]+$/i,
  /\.spec$/i,
  // Directorios de docs/ejemplos (solo raíz o plural para no excluir paquetes Java com/example/)
  /(^|\/)docs?\//,
  /(^|\/)examples\//,
  /^example\//,
  // Directorios de documentación/ejemplos/pruebas: no consumen presupuesto del mapa principal
  /(^|\/)docs_src\//,
  /(^|\/)samples?\//,
  /(^|\/)benchmarks?\//,
  /(^|\/)demos\//,
  /(^|\/)tutorials?\//,
  // Directorios de salida/build
  /(^|\/)dist\//,
  /(^|\/)build\//,
  /(^|\/)node_modules\//,
  /(^|\/)vendor\//,
  /(^|\/)generated\//,
  /(^|\/)migrations?\//,
  /(^|\/)assets?\//,
  /(^|\/)locales?\//,
  /(^|\/)\.git\//,
  /(^|\/)\.next\//,
  /(^|\/)\.turbo\//,
  /(^|\/)\.vercel\//,
  /(^|\/)\.output\//,
  /(^|\/)coverage\//,
  /(^|\/)(target|\.mvn|bin|obj)\//i,
  /(^|\/)gradle\/wrapper\//i,
  /(^|\/)(mvnw(?:\.cmd)?|gradlew(?:\.bat)?)$/i,
  /\.designer\.cs$/i,
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|cargo\.lock|go\.sum|gemfile\.lock|deno\.lock)$/i,
  // Archivos de test por nombre
  /\.(test|spec)\.(ts|tsx|js|jsx|py|rs|go|java|cs)$/,
  // Archivos de declaración de tipos
  /\.d\.ts$/,
];

/**
 * Patrones de exclusión de secretos/sensibles
 */
const SENSITIVE_PATTERNS = [
  /\.env(\..*)?$/,
  /(^|\/)\.(npmrc|pypirc|netrc)$/,
  /(^|\/)kubeconfig$/,
  /secret/,
  /credential/,
  /password/,
  /\.pem$/,
  /\.key$/,
  /id_rsa/,
  /id_ed25519/,
  /id_ecdsa/,
  /\.p12$/,
  /\.pfx$/,
  /\.crt$/,
  /\.jks$/,
  /\.keystore$/,
];

/**
 * Palabras clave que indican relevancia arquitectónica (ordenadas por prioridad)
 */
const ARCH_KEYWORDS = [
  'main',
  'app',
  'server',
  'route',
  'router',
  'controller',
  'handler',
  'service',
  'worker',
  'pipeline',
  'engine',
  'store',
  'client',
  'index',
  'bootstrap',
  'entry',
  'start',
  'run',
  'init',
  'config',
  'settings',
  'database',
  'db',
  'repository',
  'model',
  'schema',
  'entity',
  'middleware',
  'interceptor',
  'plugin',
  'module',
  'core',
  'api',
  'graphql',
  'rest',
  'grpc',
  'queue',
  'event',
  'bus',
  'message',
  'publisher',
  'subscriber',
  'consumer',
  'producer',
  'scheduler',
  'task',
  'job',
  'cron',
  'auth',
  'security',
  'permission',
  'role',
  'user',
  'session',
  'token',
  'jwt',
  'oauth',
  'component',
  'page',
  'hook',
  'action',
  'filter',
  'mapper',
  'dto',
  'dao',
  'hub',
  'advice',
];

/**
 * Verifica si un archivo debe excluirse por ser ruido
 */
function isNoise(path: string): boolean {
  const normalized = path.replace(/\\/g, '/');
  if (NOISE_PATTERNS.some(pattern => pattern.test(normalized))) return true;
  // demo/ y example/ en singular: ruido en cualquier nivel, salvo paquetes Java
  // com.example.demo / com.example.example, que son nombres de paquete reales.
  if (!/(^|\/)(demo|example)\//.test(normalized)) return false;
  const lower = normalized.toLowerCase();
  if (lower.includes('/com/example/') || lower.startsWith('com/example/')) return false;
  return true;
}

/**
 * Verifica si un archivo es sensible (secretos, credenciales)
 */
function isSensitive(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').toLowerCase();
  return SENSITIVE_PATTERNS.some(pattern => pattern.test(normalized));
}

/**
 * Calcula la puntuación de relevancia arquitectónica de un archivo
 */
function scoreFile(entry: FileEntry): number {
  if (entry.isDir) return 0;
  const path = entry.path.replace(/\\/g, '/');
  const basename = path.split('/').pop()?.toLowerCase() || '';
  const name = basename.replace(/\.(ts|tsx|js|jsx|py|rs|go|java|kt|cs)$/, '');
  const dirParts = path.split('/').slice(0, -1);
  const parentDir = dirParts[dirParts.length - 1]?.toLowerCase() || '';

  let score = 0;

  let nameScore = 0;
  // Puntuación por nombre de archivo (coincidencia exacta con keywords)
  for (const [i, keyword] of ARCH_KEYWORDS.entries()) {
    const weight = ARCH_KEYWORDS.length - i;
    if (name === keyword) {
      nameScore = Math.max(nameScore, weight * 10);
    } else if (name.startsWith(keyword) || name.endsWith(keyword) || name.includes(keyword)) {
      nameScore = Math.max(nameScore, weight * 5);
    }
    const plural = keyword.endsWith('ity') || keyword.endsWith('ory')
      ? `${keyword.slice(0, -1)}ies`
      : `${keyword}s`;
    if (parentDir === keyword || parentDir === plural) {
      score += weight * 3;
    }
  }

  score += nameScore;

  // Bonus por estar en directorio raíz o src/
  if (dirParts.length <= 1 || dirParts[0] === 'src' || dirParts[0] === 'lib') {
    score += 15;
  }

  // Bonus por ser archivo de entrada (main, index, app)
  if (['main', 'index', 'app', 'server', 'entry', 'start'].includes(name)) {
    score += 50;
  }

  // Los paquetes Java y las rutas de Next.js reflejan su estructura en los directorios.
  const isNestedSource = dirParts.includes('src') && /\.(java|kt|cs|tsx?|jsx?)$/.test(basename);
  if (!isNestedSource && dirParts.length > 4) {
    score -= (dirParts.length - 4) * 5;
  }

  // Archivos de configuración importantes
  if (['package.json', 'tsconfig.json', 'cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'requirements.txt', 'pyproject.toml'].includes(basename) || /\.(csproj|sln)$/.test(basename)) {
    score += 20;
  }

  if (
    /application\.java$/.test(basename) ||
    /^(program|startup)\.cs$|dbcontext\.cs$/.test(basename) ||
    /^page\.(tsx?|jsx?)$|^layout\.tsx?$|^route\.(ts|js)$|^(middleware|actions)\.ts$/.test(basename)
  ) {
    score += 300;
  }

  if (/^application\.(properties|ya?ml)$|^appsettings\.json$|^next\.config\./.test(basename)) {
    score += 100;
  }

  // README y docs principales
  if (/^readme(\..*)?$/i.test(basename)) {
    score += 30;
  }

  // Penalización fuerte: la documentación, los ejemplos y las pruebas no deben
  // competir por el presupuesto de nodos del mapa arquitectónico principal.
  const penalizedDirs = new Set([
    'docs_src', 'docs', 'examples', 'example', 'samples', 'benchmarks',
    'demo', 'demos', 'tutorials', '__tests__', 'tests', 'test',
  ]);
  const lowerPath = path.toLowerCase();
  const isJavaExamplePkg =
    lowerPath.includes('/com/example/') || lowerPath.startsWith('com/example/');
  const inPenalizedDir = dirParts.some(dir => {
    const segment = dir.toLowerCase();
    if (!penalizedDirs.has(segment)) return false;
    if (isJavaExamplePkg && (segment === 'demo' || segment === 'demos' || segment === 'example')) {
      return false;
    }
    return true;
  });
  if (inPenalizedDir) score -= 1000;

  return Math.max(0, score);
}

/**
 * Selecciona hasta 80 rutas candidatas para el índice de fuentes (pasada 1).
 * Incluye archivos con score === 0 para que módulos centrales sin keywords no queden ciegos.
 * Extensiones de código y manifiestos, excluye ruido y sensibles, tamaño ≤ 512 KB.
 */
export function selectCandidatePathsForIndex(files: FileEntry[]): string[] {
  const CODE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|cs|kt|swift|rb|php|scala|clj|hs|ml|fs|vb|dart|lua|pl|pm|sh|bash|zsh|fish|ps1|sql|graphql|gql|proto|thrift|avro|yaml|yml|toml|ini|conf|config|json|xml|html|htm|css|scss|sass|less|vue|svelte|astro|mdx?|txt|dockerfile|makefile|cmake|gradle|bazel|buck|ninja|just|taskfile|csproj|sln)$/i;
  const MANIFEST_BASENAMES = new Set([
    'package.json', 'tsconfig.json', 'cargo.toml', 'go.mod', 'application.properties',
    'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle',
    'requirements.txt', 'pyproject.toml', 'setup.py', 'setup.cfg',
    'composer.json', 'gemfile',
    'makefile', 'cmakelists.txt', 'bazel.build', 'buck.config',
    'justfile', 'taskfile.yml', 'dockerfile', 'docker-compose.yml',
    'docker-compose.yaml', '.github/workflows', '.gitlab-ci.yml',
    'jest.config.js', 'jest.config.ts', 'vitest.config.ts', 'pytest.ini',
    'mypy.ini', 'ruff.toml', 'eslint.config.js', 'prettier.config.js'
  ]);

  const filtered = files.filter(f => {
    if (f.isDir) return false;
    if (f.size > 512 * 1024) return false; // 512 KB
    if (isNoise(f.path)) return false;
    if (isSensitive(f.path)) return false;
    const basename = f.path.split(/[/\\]/).pop() || '';
    // Incluir si tiene extensión de código O es un manifiesto conocido
    return CODE_EXTENSIONS.test(f.path) || MANIFEST_BASENAMES.has(basename.toLowerCase());
  });

  // Ordenar por score descendente, pero NO filtrar score === 0
  const scored = filtered
    .map(f => ({ file: f, score: scoreFile(f) }))
    .sort((a, b) => b.score - a.score);

  // Reservar manifiestos cercanos a los candidatos para resolver crates y alias.
  const paths = scored.map(s => s.file.path);
  if (paths.length <= 80) return paths;
  const available = new Set(paths);
  const configs = new Set<string>();
  for (const path of paths.slice(0, 72)) {
    const config = path.endsWith('.rs') ? 'Cargo.toml' : /\.[cm]?[jt]sx?$/.test(path) ? 'tsconfig.json' : null;
    if (!config) continue;
    const parts = path.split('/');
    parts.pop();
    while (true) {
      const candidate = [...parts, config].join('/');
      if (available.has(candidate)) {
        configs.add(candidate);
        break;
      }
      if (!parts.length) break;
      parts.pop();
    }
    if (configs.size >= 8) break;
  }
  return [...new Set([...paths.slice(0, 72), ...configs, ...paths.slice(72, 80)])].slice(0, 80);
}

/**
 * Selecciona archivos para contexto usando diversidad greedy
 * Ahora acepta inboundCounts opcional para boost por grado de entrada
 */
export function selectFilesForContext(
  files: FileEntry[],
  inboundCounts?: Record<string, number>
): {
  excerptPaths: string[];
  referencePaths: string[];
  listedPaths: string[];
  treeText: string;
} {
  // Filtrar ruido y sensibles
  const filtered = files.filter(f => !f.isDir && !isNoise(f.path) && !isSensitive(f.path));

  // Puntuar y ordenar, aplicando boost de inbound si se proporciona
  const scored = filtered
    .map(f => {
      let score = scoreFile(f);
      if (inboundCounts && inboundCounts[f.path]) {
        score += Math.min(inboundCounts[f.path], 8) * 40;
      }
      return { file: f, score };
    })
    .sort((a, b) => b.score - a.score);

  // Diversidad greedy: penalizar repetición en misma carpeta
  const seenDirs = new Map<string, number>();
  const selectedExcerpts: string[] = [];
  const selectedReferences: string[] = [];

  for (const { file, score } of scored) {
    if (score === 0 || file.size > 512 * 1024) continue;

    const dir = file.path.split('/').slice(0, -1).join('/') || 'root';
    const count = seenDirs.get(dir) || 0;

    // Máximo 1 archivo por directorio para excerpts (manifiestos)
    if (selectedExcerpts.length < 12) {
      if (count === 0 || (count === 1 && selectedExcerpts.length < 6)) {
        selectedExcerpts.push(file.path);
        seenDirs.set(dir, count + 1);
        continue;
      }
    }

    // Referencias adicionales (hasta 28)
    if (selectedReferences.length < 28) {
      selectedReferences.push(file.path);
      seenDirs.set(dir, count + 1);
    }
  }

  // Si hay pocos directorios, completar con las mejores referencias restantes.
  selectedExcerpts.push(...selectedReferences.splice(0, 12 - selectedExcerpts.length));

  // listedPaths = todos los archivos no-ruido no-sensibles (para árbol visual)
  const listedPaths = filtered.map(f => f.path).sort();

  const ranked = scored.map(({ file }) => file.path);
  const { treeText, visible } = buildContextTree(listedPaths, ranked, selectedExcerpts, selectedReferences, inboundCounts);

  return {
    excerptPaths: selectedExcerpts.filter(path => visible.has(path)),
    referencePaths: selectedReferences.filter(path => visible.has(path)),
    listedPaths,
    treeText,
  };
}

export { isNoise, isSensitive, scoreFile };

/**
 * Rutas de archivos (sin directorios) de un escaneo. Es el universo único
 * que comparten el tier de generación, la cobertura persistida y la
 * cobertura visible, para que no discrepen cerca de los límites 50/150.
 */
export function filePathsOf(files: FileEntry[]): Set<string> {
  return new Set(files.filter((f) => !f.isDir).map((f) => f.path));
}

/** Reservar espacio por categoría y redistribuir lo sobrante por relevancia. */
function buildContextTree(
  listed: string[], ranked: string[], excerpts: string[], references: string[],
  inbound: Record<string, number> = {},
) {
  const max = 24000;
  const marker = '  ... (truncated)';
  const lines = (paths: string[]) => paths.map(path => '  ' + path).join('\n');
  if (listed.reduce((total, path) => total + path.length + 3, -1) <= max) {
    return { visible: new Set(listed), treeText: lines(listed) };
  }
  const visible = new Set<string>();
  let remaining = max - marker.length;
  function add(paths: string[], quota = remaining) {
    for (const path of paths) {
      const cost = path.length + 3;
      if (visible.has(path) || cost > quota || cost > remaining) continue;
      visible.add(path);
      remaining -= cost;
      quota -= cost;
      if (remaining <= 3) break;
    }
  }

  // La selección obligatoria tiene prioridad incluso con nombres muy largos.
  const first = Math.floor(remaining * 0.35);
  add(excerpts);
  const entrypoints = ranked.filter(p => /(^|\/)(main|index|app|server|program|entry)\./i.test(p));
  add([...references, ...entrypoints], Math.max(0, first - (max - marker.length - remaining)));
  add(ranked.filter(p => inbound[p] > 0).sort((a, b) => inbound[b] - inbound[a]), max * 0.30);
  const directories = new Set<string>();
  const representatives = ranked.filter(path => {
    const dir = path.slice(0, path.lastIndexOf('/') + 1);
    if (directories.has(dir)) return false;
    directories.add(dir);
    return true;
  });
  add(representatives, max * 0.25);
  add(ranked.filter(p => /(^|\/)(package\.json|cargo\.toml|go\.mod|pom\.xml|pyproject\.toml|[^/]*config[.][^/]+)$/i.test(p)), max * 0.10);
  add(ranked);
  return { visible, treeText: lines([...visible].sort()) + '\n' + marker };
}
