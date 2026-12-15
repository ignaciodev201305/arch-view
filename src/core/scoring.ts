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
  /(^|\/)e2e\//,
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

  // Puntuación por nombre de archivo (coincidencia exacta con keywords)
  for (const [i, keyword] of ARCH_KEYWORDS.entries()) {
    const weight = ARCH_KEYWORDS.length - i;
    if (name === keyword) {
      score += weight * 10;
    } else if (name.startsWith(keyword) || name.endsWith(keyword) || name.includes(keyword)) {
      score += weight * 5;
    }
    const plural = keyword.endsWith('ity') || keyword.endsWith('ory')
      ? `${keyword.slice(0, -1)}ies`
      : `${keyword}s`;
    if (parentDir === keyword || parentDir === plural) {
      score += weight * 3;
    }
  }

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

  // Tomar hasta 80
  return scored.slice(0, 80).map(s => s.file.path);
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
        // Boost: min(inbound, 8) * 6
        score += Math.min(inboundCounts[f.path], 8) * 6;
      }
      return { file: f, score };
    })
    .sort((a, b) => b.score - a.score);

  // Diversidad greedy: penalizar repetición en misma carpeta
  const seenDirs = new Map<string, number>();
  const selectedExcerpts: string[] = [];
  const selectedReferences: string[] = [];

  for (const { file, score } of scored) {
    if (score === 0) continue;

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

  // listedPaths = todos los archivos no-ruido no-sensibles (para árbol visual)
  const listedPaths = filtered.map(f => f.path).sort();

  // Generar treeText (máx 24,000 chars)
  const treeLines: string[] = [];
  let treeChars = 0;
  const MAX_TREE_CHARS = 24000;

  for (const path of listedPaths) {
    const line = `  ${path}`;
    if (treeChars + line.length > MAX_TREE_CHARS) {
      treeLines.push('  ... (truncated)');
      break;
    }
    treeLines.push(line);
    treeChars += line.length + 1;
  }

  const treeText = treeLines.join('\n');

  return {
    excerptPaths: selectedExcerpts,
    referencePaths: selectedReferences,
    listedPaths,
    treeText,
  };
}

export { isNoise, isSensitive, scoreFile };
