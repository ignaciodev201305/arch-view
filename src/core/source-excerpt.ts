import type { ProjectScan, AuditPreview } from '../types';

/**
 * Patrones de entrypoints por lenguaje
 */
const ENTRYPOINT_PATTERNS: Record<string, RegExp[]> = {
  tsjs: [
    /export\s+default\s+(?:function\s+)?(\w+)/,
    /export\s+(?:async\s+)?function\s+(\w+)/,
    /export\s+const\s+(\w+)\s*=/,
    /function\s+(main|run|start|init|bootstrap|createApp|createServer)\s*\(/,
    /const\s+(main|run|start|init|bootstrap|createApp|createServer)\s*=/,
    /class\s+(\w+)\s+extends/,
    /class\s+(\w+)\s+implements/,
  ],
  python: [
    /def\s+(main|run|start|init|create_app|create_server)\s*\(/,
    /async\s+def\s+(main|run|start|init|create_app|create_server)\s*\(/,
    /class\s+(\w+)\s*\(/,
    /if\s+__name__\s*==\s*['"]__main__['"]/,
  ],
  rust: [
    /fn\s+main\s*\(/,
    /fn\s+(run|start|init|new)\s*\(/,
    /pub\s+fn\s+(\w+)\s*\(/,
    /impl\s+(\w+)\s*{/,
    /struct\s+(\w+)/,
  ],
  go: [
    /func\s+main\s*\(/,
    /func\s+(Run|Start|Init|New)\s*\(/,
    /func\s+(\w+)\s*\(/,
    /type\s+(\w+)\s+struct\s*{/,
  ],
  java: [
    /public\s+static\s+void\s+main\s*\(/,
    /public\s+class\s+(\w+)/,
    /interface\s+(\w+)/,
  ],
  csharp: [
    /public\s+static\s+void\s+Main\s*\(/,
    /public\s+class\s+(\w+)/,
    /interface\s+(\w+)/,
  ],
};

/**
 * Obtiene el lenguaje por extensión
 */
function getLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'tsjs';
    case 'py':
      return 'python';
    case 'rs':
      return 'rust';
    case 'go':
      return 'go';
    case 'java':
      return 'java';
    case 'cs':
      return 'csharp';
    default:
      return 'unknown';
  }
}

/**
 * Encuentra líneas de entrypoints en el contenido
 */
function findEntrypointLines(content: string, language: string): number[] {
  const patterns = ENTRYPOINT_PATTERNS[language] || [];
  const lines = content.split('\n');
  const entryLines: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const pattern of patterns) {
      if (pattern.test(line)) {
        entryLines.push(i);
        break;
      }
    }
  }

  return entryLines;
}

/**
 * Extrae símbolos importados del contenido real del archivo (no de rutas resueltas).
 * Soporta: import { foo, bar } from ..., import foo from ..., import * as foo from ...,
 * const { a } = require(...), from x import y, use crate::x::y
 */
function extractImportedSymbols(content: string): string[] {
  const symbols = new Set<string>();
  const lines = content.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();

    // import { foo, bar } from '...'
    const namedImportMatch = trimmed.match(/^import\s+{([^}]+)}\s+from\s+['"]/);
    if (namedImportMatch) {
      namedImportMatch[1].split(',').forEach(s => symbols.add(s.trim()));
      continue;
    }

    // import foo from '...' (default)
    const defaultImportMatch = trimmed.match(/^import\s+(\w+)\s+from\s+['"]/);
    if (defaultImportMatch) {
      symbols.add(defaultImportMatch[1]);
      continue;
    }

    // import * as foo from '...'
    const namespaceImportMatch = trimmed.match(/^import\s+\*\s+as\s+(\w+)\s+from\s+['"]/);
    if (namespaceImportMatch) {
      symbols.add(namespaceImportMatch[1]);
      continue;
    }

    // const foo = require('...') / const { foo, bar } = require('...')
    const requireMatch = trimmed.match(/^(?:const|let|var)\s+(?:{([^}]+)}|(\w+))\s*=\s*require\s*\(/);
    if (requireMatch) {
      if (requireMatch[1]) {
        requireMatch[1].split(',').forEach(s => symbols.add(s.trim()));
      } else if (requireMatch[2]) {
        symbols.add(requireMatch[2]);
      }
      continue;
    }

    // from x import y, z
    const fromImportMatch = trimmed.match(/^from\s+\S+\s+import\s+([\w,\s*]+)/);
    if (fromImportMatch) {
      fromImportMatch[1].split(',').forEach(s => {
        const trimmed = s.trim();
        if (trimmed && trimmed !== '*') symbols.add(trimmed);
      });
      continue;
    }

    // use crate::path::name; use self::name; use super::name;
    const useMatch = trimmed.match(/^use\s+(?:crate|self|super)::[\w:]*::(\w+)\s*;/);
    if (useMatch) {
      symbols.add(useMatch[1]);
      continue;
    }

    // use crate::name; (single segment)
    const useSimpleMatch = trimmed.match(/^use\s+(?:crate|self|super)::(\w+)\s*;/);
    if (useSimpleMatch) {
      symbols.add(useSimpleMatch[1]);
      continue;
    }
  }

  return Array.from(symbols);
}

/**
 * Encuentra las primeras ~25 líneas de imports del archivo
 */
function findInitialImportLines(content: string): number[] {
  const lines = content.split('\n');
  const importLines: number[] = [];
  let consecutiveNonImport = 0;

  for (let i = 0; i < lines.length && importLines.length < 25; i++) {
    const trimmed = lines[i].trim();
    const isImport = (
      trimmed.startsWith('import ') ||
      trimmed.startsWith('from ') && trimmed.includes(' import ') ||
      trimmed.match(/^(?:const|let|var)\s+(?:{[\w\s,]+}|\w+)\s*=\s*require\s*\(/) ||
      trimmed.startsWith('use ') && (trimmed.includes('::') || trimmed.match(/^use\s+\w+\s*;/)) ||
      trimmed.startsWith('#include') ||
      trimmed.startsWith('using ') ||
      trimmed.match(/^import\s+\w+/)
    );

    if (isImport) {
      importLines.push(i);
      consecutiveNonImport = 0;
    } else if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('#')) {
      // Allow blank lines and comments in import block
      importLines.push(i);
    } else {
      consecutiveNonImport++;
      if (consecutiveNonImport > 2) break; // Stop after 2 non-import lines
    }
  }

  return importLines;
}

/**
 * Encuentra líneas que llaman a funciones/módulos importados
 * Ahora extrae los símbolos directamente del contenido del archivo
 */
function findCallSiteLines(content: string): number[] {
  const lines = content.split('\n');
  const callLines: number[] = [];

  // Extraer nombres de funciones/módulos importados directamente del contenido
  const importedNames = extractImportedSymbols(content);

  // Compilar una vez por símbolo, incluso en archivos de miles de líneas.
  const patterns = importedNames.filter(Boolean).map(name => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\s*\\(|\\b${escaped}\\.|await\\s+${escaped}\\b`);
  });
  for (let i = 0; i < lines.length; i++) {
    if (patterns.some(pattern => pattern.test(lines[i]))) callLines.push(i);
  }

  return callLines;
}

/**
 * Extrae una ventana de líneas alrededor de las líneas objetivo
 */
function extractWindow(
  lines: string[],
  targetLines: number[],
  windowSize: number,
  maxLines: number
): { start: number; end: number; content: string }[] {
  if (targetLines.length === 0) return [];

  const sorted = [...new Set(targetLines)].sort((a, b) => a - b);
  const windows: { start: number; end: number; content: string }[] = [];

  for (const target of sorted) {
    const start = Math.max(0, target - windowSize);
    const end = Math.min(lines.length - 1, target + windowSize);

    // Fusionar con ventana anterior si se solapan
    if (windows.length > 0 && start <= windows[windows.length - 1].end + 1) {
      windows[windows.length - 1].end = Math.max(windows[windows.length - 1].end, end);
    } else {
      windows.push({ start, end, content: '' });
    }
  }

  // Generar contenido y limitar total
  let totalLines = 0;
  const result: { start: number; end: number; content: string }[] = [];

  for (const w of windows) {
    const windowLines = lines.slice(w.start, w.end + 1);
    const content = windowLines.join('\n');
    if (totalLines + windowLines.length > maxLines) {
      // Recortar última ventana
      const remaining = maxLines - totalLines;
      if (remaining > 0) {
        result.push({
          start: w.start,
          end: w.start + remaining - 1,
          content: lines.slice(w.start, w.start + remaining).join('\n'),
        });
      }
      break;
    }
    result.push({ start: w.start, end: w.end, content });
    totalLines += windowLines.length;
  }

  return result;
}

/**
 * Redacta secretos en el texto.
 * Reemplaza por [REDACTED_SECRET] patrones reales:
 * - Bloques PEM (-----BEGIN ... PRIVATE KEY-----...-----END ...-----)
 * - Prefijos de tokens (sk-..., ghp_..., gho_..., AKIA[0-9A-Z]{16}, xox[baprs]-..., Bearer <token_largo>)
 * - Asignaciones de secretos (api_key, apikey, secret, password, passwd, token, private_key, credential, dsn, connection_string, etc. seguidos de = o : con string literal ≥ 6 chars, omitiendo placeholders obvios)
 * - Credenciales en URLs de conexión (scheme://user:pass@host) y cabeceras de autenticación (Authorization, X-API-Key, etc.)
 */
/**
 * Sustitución que conserva los saltos de línea del fragmento reemplazado, para
 * que los números de línea posteriores no cambien tras la redacción.
 */
function preservingLineBreaks(match: string, replacement: string): string {
  const breaks = match.split('\n').length - 1;
  return breaks > 0 ? `${replacement}${'\n'.repeat(breaks)}` : replacement;
}

/**
 * Cuenta los marcadores dejados por una redacción sobre texto completo. Se usa
 * para atribuir el conteo solo al fragmento finalmente emitido.
 */
export function countRedactionMarkers(text: string): number {
  return text.split('[REDACTED_SECRET]').length - 1;
}

/**
 * Valores que no son secretos reales aunque acompañen a una clave sensible:
 * booleanos/nulos, marcadores de ejemplo y referencias a variables de entorno.
 */
const SECRET_PLACEHOLDER_VALUES = new Set([
  'true',
  'false',
  'null',
  'none',
  'empty',
  'undefined',
  'example',
  'changeme',
  'change-me',
  'placeholder',
  'todo',
  'fixme',
  'dummy',
  'sample',
]);

/** ¿El valor es un placeholder obvio y no un secreto real? */
function isPlaceholderSecretValue(rawValue: string): boolean {
  const value = rawValue.trim().toLowerCase();
  if (!value) return true;
  // Ya redactado: evita dobles redacciones y doble conteo al reprocesar texto.
  if (value.includes('redacted')) return true;
  if (SECRET_PLACEHOLDER_VALUES.has(value)) return true;
  if (value.startsWith('your_') || value.startsWith('your-')) return true;
  if (
    value.startsWith('process.env') ||
    value.startsWith('import.meta.env') ||
    value.startsWith('os.environ') ||
    value.startsWith('env.')
  ) {
    return true;
  }
  // Plantillas tipo <token>, <api-key>, ${VALUE}
  if (value.startsWith('<') && value.endsWith('>')) return true;
  if (value.startsWith('${') && value.endsWith('}')) return true;
  return false;
}

export function redactSecrets(text: string): { text: string; redactedCount: number } {
  let redactedCount = 0;
  let result = text;

  // 1. Bloques PEM / PGP (claves privadas)
  const pemRegex =
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/g;
  result = result.replace(pemRegex, (match) => {
    redactedCount++;
    return preservingLineBreaks(match, '[REDACTED_SECRET]');
  });

  // 1b. Bloque PEM sin cierre: todo lo que sigue al BEGIN se trata como sensible.
  const unterminatedPemRegex = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*$/g;
  result = result.replace(unterminatedPemRegex, (match) => {
    redactedCount++;
    return preservingLineBreaks(match, '[REDACTED_SECRET]');
  });

  // 2. Prefijos de tokens conocidos. Sin \b inicial/final: un token embebido en
  // un identificador (p. ej. delete_ghp_...) también debe redactarse.
  // sk-... (OpenAI, Anthropic, etc.)
  const skTokenRegex = /sk-[a-zA-Z0-9-_]{20,}/g;
  result = result.replace(skTokenRegex, () => {
    redactedCount++;
    return '[REDACTED_SECRET]';
  });

  // GitHub classic & fine-grained PATs
  const ghTokenRegex = /(?:gh[poausr]_[a-zA-Z0-9]{36,}|github_pat_[a-zA-Z0-9_]{20,})/g;
  result = result.replace(ghTokenRegex, () => {
    redactedCount++;
    return '[REDACTED_SECRET]';
  });

  // AKIA[0-9A-Z]{16} (AWS Access Key ID)
  const awsKeyIdRegex = /AKIA[0-9A-Z]{16}/g;
  result = result.replace(awsKeyIdRegex, () => {
    redactedCount++;
    return '[REDACTED_SECRET]';
  });

  // xox[baprs]-... (Slack tokens)
  const slackTokenRegex = /xox[baprs]-[a-zA-Z0-9-]{10,}/g;
  result = result.replace(slackTokenRegex, () => {
    redactedCount++;
    return '[REDACTED_SECRET]';
  });

  // JWT tokens (eyJ... . eyJ... . sig)
  const jwtRegex = /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
  result = result.replace(jwtRegex, () => {
    redactedCount++;
    return '[REDACTED_SECRET]';
  });

  // 2b. Credenciales embebidas en URLs de conexión (postgres://user:pass@host/db,
  // redis://:pass@host, mongodb+srv://user:pass@host, amqp://, mysql://,
  // http(s)://user:pass@host), con o sin comillas y con cualquier nombre de variable.
  // Se conserva el esquema y el host; solo se sustituye el userinfo (usuario:password).
  const urlCredentialsRegex = /\b([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^\s/:@]*):([^\s/@]+)@/g;
  result = result.replace(urlCredentialsRegex, (match, scheme: string) => {
    redactedCount++;
    return preservingLineBreaks(match, `${scheme}://[REDACTED_SECRET]@`);
  });

  // 2c. Cabeceras Authorization / Proxy-Authorization con cualquier esquema
  // (Basic, Token, Digest, AWS4-HMAC-SHA256, Bearer, etc.). Se conserva el
  // nombre de la cabecera y el esquema; se sustituye toda la credencial
  // (hasta fin de línea, para cubrir esquemas con varios parámetros).
  const authHeaderRegex =
    /\b((?:proxy-)?authorization)(\s*[:=]\s*)["']?(bearer|basic|token|digest|apikey|api-key|aws4-hmac-sha256|hawk|oauth|ntlm|negotiate)\s+([^\r\n]+)/gi;
  result = result.replace(
    authHeaderRegex,
    (match, header: string, separator: string, scheme: string, credential: string) => {
      if (isPlaceholderSecretValue(credential)) return match;
      redactedCount++;
      return preservingLineBreaks(match, `${header}${separator}${scheme} [REDACTED_SECRET]`);
    }
  );

  // 2d. Cabeceras comunes de credenciales (X-API-Key, X-Auth-Token, etc.).
  const apiKeyHeaderRegex =
    /\b(x-api-key|x-auth-token|x-api-secret|x-access-token|x-amz-security-token)(\s*[:=]\s*)["']?([^\r\n"']{4,})["']?/gi;
  result = result.replace(
    apiKeyHeaderRegex,
    (match, header: string, separator: string, credential: string) => {
      if (isPlaceholderSecretValue(credential)) return match;
      redactedCount++;
      return preservingLineBreaks(match, `${header}${separator}[REDACTED_SECRET]`);
    }
  );

  // Bearer <token_largo> (Authorization headers)
  const bearerRegex = /\bBearer\s+[a-zA-Z0-9\-._~+/]+=*\b/g;
  result = result.replace(bearerRegex, (match) => {
    redactedCount++;
    return preservingLineBreaks(match, 'Bearer [REDACTED_SECRET]');
  });

  // 3. Asignaciones de secretos (incluye claves JSON entrecomilladas y nombres compuestos como db_password, aws_secret_access_key, refresh_token)
  const secretKeyCore =
    '(?:[a-zA-Z0-9_-]*[_-])?(?:api[_-]?key|apikey|secret(?:[_-]?access[_-]?key)?|password|passwd|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|signing[_-]?key|encryption[_-]?key|access[_-]?key|credentials?|creds|dsn|conn[_-]?str|connection[_-]?string|token)';

  // Ambas asignaciones exigen `:` o `=`; sin esos caracteres no hay coincidencia
  // posible y se evita el coste cuadrático del patrón sobre líneas muy largas.
  // El valor mínimo baja de 12 a 6 caracteres para cubrir contraseñas cortas
  // reales, pero se omiten placeholders obvios (true, none, example, process.env...).
  if (result.includes(':') || result.includes('=')) {
    // key = "value", "key": "value", 'key': 'value' (valor >= 6 chars)
    const assignmentRegex = new RegExp(
      `(["']?)(${secretKeyCore})\\1\\s*[:=]\\s*["']([^"']{6,})["']`,
      'gi'
    );
    result = result.replace(assignmentRegex, (match, quote, key, value: string) => {
      if (isPlaceholderSecretValue(value)) return match;
      redactedCount++;
      return preservingLineBreaks(match, `${quote}${key}${quote}: "[REDACTED_SECRET]"`);
    });

    // Asignaciones sin comillas: DATABASE_PASSWORD=hunter2secret123 (valor >= 6 chars)
    const bareAssignmentRegex = new RegExp(
      `\\b(${secretKeyCore})\\s*[:=]\\s*([a-zA-Z0-9\\-._~+/]{6,})\\b`,
      'gi'
    );
    result = result.replace(bareAssignmentRegex, (match, key, value: string) => {
      if (isPlaceholderSecretValue(value)) return match;
      redactedCount++;
      return preservingLineBreaks(match, `${key}: [REDACTED_SECRET]`);
    });
  }

  return { text: result, redactedCount };
}

/**
 * Construye excerpts inteligentes para los archivos seleccionados
 */
export function buildExcerpts(
  files: Record<string, string>,
  excerptPaths: string[],
  indexText: string
): { sourceFilesText: string; totalChars: number; includedPaths: string[]; redactedSecretCount: number } {
  const MAX_TOTAL_CHARS = 48000;
  const WINDOW_SIZE = 20; // líneas antes/después
  const MAX_LINES_PER_FILE = 200;

  const indexChars = indexText.length;

  const parts: string[] = [];
  let totalChars = indexChars;
  const includedPaths: string[] = [];
  let totalRedactedCount = 0;

  // Agregar indexText primero (con redacción de secretos)
  if (indexText) {
    const { text: redactedIndex, redactedCount } = redactSecrets(indexText);
    totalRedactedCount += redactedCount;
    parts.push('=== SOURCE INDEX ===');
    parts.push(redactedIndex);
    parts.push('');
    totalChars = redactedIndex.length;
  }

  // Calcular presupuesto restante y repartir equitativamente
  let remainingBudget = MAX_TOTAL_CHARS - totalChars;

  for (let fileIdx = 0; fileIdx < excerptPaths.length; fileIdx++) {
    const path = excerptPaths[fileIdx];
    const content = files[path];
    if (!content) continue;

    // Redactar el texto completo antes de seleccionar ventanas: los patrones
    // multilínea necesitan sus delimitadores, que el recorte podría perder.
    // La redacción conserva el número de líneas, así que los índices coinciden.
    const { text: redactedFullContent } = redactSecrets(content);
    const lines = redactedFullContent.split('\n');
    const language = getLanguage(path);

    // Encontrar líneas de interés sobre el contenido original: la selección
    // de ventanas no cambia y los índices coinciden gracias a la redacción
    // que preserva líneas.
    const entryLines = findEntrypointLines(content, language);
    const callLines = findCallSiteLines(content);
    const importLines = findInitialImportLines(content);

    // Combinar todas las líneas de interés (entrypoints, call sites, imports iniciales)
    const targetLines = [...new Set([...entryLines, ...callLines, ...importLines])];
    const windows = extractWindow(lines, targetLines, WINDOW_SIZE, MAX_LINES_PER_FILE);

    // Presupuesto dinámico por archivo: min(10000, remainingBudget / remainingFiles)
    const filesLeft = excerptPaths.length - fileIdx;
    const perFileBudget = Math.min(10000, Math.floor(remainingBudget / filesLeft));

    let fileContent = '';
    if (windows.length === 0) {
      // Fallback: primeras líneas del archivo
      const fallbackLines = lines.slice(0, Math.min(50, lines.length));
      fileContent = fallbackLines.join('\n');
    } else {
      fileContent = windows.map((w, i) => {
        const marker = i === 0
          ? `[excerpt begins at line ${w.start + 1}; gaps omitted]`
          : `[excerpt continues at line ${w.start + 1}; gaps omitted]`;
        return `${marker}\n${w.content}`;
      }).join('\n\n');
    }

    // El contenido ya viene redactado del texto completo; el conteo solo
    // atribuye los marcadores que efectivamente se emiten.
    const redactedContent = fileContent;

    const fileHeader = `=== FILE: ${path} ===`;
    const estimatedFileSize = fileHeader.length + redactedContent.length + path.length + 50;

    if (estimatedFileSize > perFileBudget && fileIdx > 0) {
      // Si no cabe en el presupuesto equitativo, intentar truncar el contenido
      const availableForContent = perFileBudget - fileHeader.length - 50;
      if (availableForContent > 500) {
        const truncated = redactedContent.slice(0, availableForContent);
        totalRedactedCount += countRedactionMarkers(truncated);
        parts.push(fileHeader);
        parts.push(truncated + '\n[... truncated due to budget]');
        parts.push('');
        totalChars += fileHeader.length + truncated.length + 50;
        includedPaths.push(path);
        remainingBudget = MAX_TOTAL_CHARS - totalChars;
        continue;
      } else {
        // No hay espacio suficiente, saltar este archivo
        remainingBudget = MAX_TOTAL_CHARS - totalChars;
        continue;
      }
    }

    totalRedactedCount += countRedactionMarkers(redactedContent);
    parts.push(fileHeader);
    parts.push(redactedContent);
    parts.push('');
    totalChars += estimatedFileSize;
    includedPaths.push(path);
    remainingBudget = MAX_TOTAL_CHARS - totalChars;
  }

  const sourceFilesText = parts.join('\n');
  return { sourceFilesText, totalChars, includedPaths, redactedSecretCount: totalRedactedCount };
}

export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 1000;

/**
 * Devuelve las instrucciones personalizadas tal como se incluirán en el
 * prompt: recortadas (trim) y truncadas a MAX_CUSTOM_INSTRUCTIONS_CHARS.
 * Es la única definición de "instrucciones incluidas": la comparten la
 * construcción del prompt y la vista previa de auditoría.
 */
export function effectiveCustomInstructions(customInstructions?: string | null): string {
  const trimmed = customInstructions?.trim() ?? '';
  if (!trimmed) return '';
  return trimmed.length > MAX_CUSTOM_INSTRUCTIONS_CHARS
    ? trimmed.slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS)
    : trimmed;
}

export interface AuditFingerprintInput {
  projectPath: string;
  treeHash: string;
  provider: string;
  model: string;
  customInstructions: string;
  systemPrompt: string;
  userPrompt: string;
  excerptFiles: string[];
  referenceFiles: string[];
  coreModules: string[];
  payloadTree: string;
  payloadReadme: string;
  payloadIndex: string;
  payloadExcerpts: string;
}

/**
 * Huella determinista (FNV-1a de 64 bits sobre la codificación canónica del
 * snapshot) para detectar cualquier cambio posterior a la aprobación.
 * No es un hash criptográfico: solo vincula la vista previa con el envío.
 */
export function computeAuditFingerprint(input: AuditFingerprintInput): string {
  const canonical = JSON.stringify([
    input.projectPath,
    input.treeHash,
    input.provider,
    input.model,
    input.customInstructions,
    input.systemPrompt,
    input.userPrompt,
    input.excerptFiles,
    input.referenceFiles,
    input.coreModules,
    input.payloadTree,
    input.payloadReadme,
    input.payloadIndex,
    input.payloadExcerpts,
  ]);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(canonical)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

export interface AuditApprovalCurrent {
  projectPath: string;
  provider: string;
  model: string;
  /** Instrucciones vigentes en bruto; se comparan tras aplicar el recorte efectivo. */
  customInstructions?: string | null;
  treeHash?: string;
}

/**
 * Verdadero solo si el proyecto, el proveedor, el modelo, las instrucciones
 * incluidas y (si se aporta) el hash del árbol siguen siendo los aprobados.
 */
export function isAuditApprovalCurrent(
  preview: AuditPreview,
  current: AuditApprovalCurrent
): boolean {
  if (preview.projectPath !== current.projectPath) return false;
  if (preview.provider !== current.provider) return false;
  if (preview.model !== current.model) return false;
  if (preview.customInstructions !== effectiveCustomInstructions(current.customInstructions)) {
    return false;
  }
  if (current.treeHash !== undefined && preview.treeHash !== current.treeHash) return false;
  return true;
}

/**
 * Construye vista previa de auditoría con todos los campos del nuevo AuditPreview
 */
export function buildAuditPreview(
  scan: ProjectScan,
  excerptPaths: string[],
  referencePaths: string[],
  coreModules: string[],
  estimatedChars: number,
  extra?: {
    redactedSecretCount?: number;
    payloadTree?: string;
    payloadReadme?: string;
    payloadIndex?: string;
    payloadExcerpts?: string;
    provider?: AuditPreview['provider'];
    model?: string;
    customInstructions?: string;
    systemPrompt?: string;
    userPrompt?: string;
  }
): AuditPreview {
  const estimatedTokens = Math.ceil(estimatedChars / 4); // aproximación grosera

  const provider = extra?.provider ?? 'mistral';
  const model = extra?.model ?? '';
  const customInstructions = effectiveCustomInstructions(extra?.customInstructions);
  const systemPrompt = extra?.systemPrompt ?? '';
  const userPrompt = extra?.userPrompt ?? '';
  const payloadTree = extra?.payloadTree ?? '';
  const payloadReadme = extra?.payloadReadme ?? '';
  const payloadIndex = extra?.payloadIndex ?? '';
  const payloadExcerpts = extra?.payloadExcerpts ?? '';

  const fingerprint = computeAuditFingerprint({
    projectPath: scan.projectPath,
    treeHash: scan.treeHash,
    provider,
    model,
    customInstructions,
    systemPrompt,
    userPrompt,
    excerptFiles: excerptPaths,
    referenceFiles: referencePaths,
    coreModules,
    payloadTree,
    payloadReadme,
    payloadIndex,
    payloadExcerpts,
  });

  return {
    projectPath: scan.projectPath,
    projectName: scan.projectName,
    treeHash: scan.treeHash,
    provider,
    model,
    customInstructions,
    systemPrompt,
    userPrompt,
    fingerprint,
    excerptFiles: excerptPaths,
    referenceFiles: referencePaths,
    excludedSensitiveCount: scan.excludedSensitiveCount,
    redactedSecretCount: extra?.redactedSecretCount ?? 0,
    estimatedChars,
    estimatedTokens,
    coreModules,
    payloadTree,
    payloadReadme,
    payloadIndex,
    payloadExcerpts,
  };
}