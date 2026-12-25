import { describe, expect, it, vi } from 'vitest';
import type { FileEntry } from '../../types';
import { redactSecrets } from '../source-excerpt';
import { buildPathScopeContext } from '../path-scope';
import { executeHarnessTool } from '../../harness/tools';
import type { HarnessContext, HarnessToolExecutors } from '../../harness/types';

/**
 * Regresión de seguridad: redacción de secretos (URLs de conexión, cabeceras
 * de autenticación, claves expandidas, umbral 6 con placeholders), exclusión
 * de archivos sensibles del alcance por carpeta y sanitización de rawArgs en
 * las ramas de error del harness (trazas persistidas en SQLite).
 */

const CANARY_TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz1234567890AB';
const CANARY_PASSWORD = 'hunter2prod123';

describe('redactSecrets: credenciales en URLs de conexión', () => {
  it('redacta el userinfo de DATABASE_URL postgres entrecomillado conservando esquema y host', () => {
    const text = 'DATABASE_URL="postgres://appuser:hunter2prod@db.internal:5432/app"';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('postgres://[REDACTED_SECRET]@db.internal:5432/app');
    expect(redacted).not.toContain('hunter2prod');
    expect(redacted).not.toContain('appuser');
    expect(redactedCount).toBeGreaterThanOrEqual(1);
  });

  it('redacta URLs bare sin comillas y con usuario vacío (redis://:pass@host)', () => {
    const text = 'REDIS_URL=redis://:redispass99@cache.internal:6379';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('redis://[REDACTED_SECRET]@cache.internal:6379');
    expect(redacted).not.toContain('redispass99');
    expect(redactedCount).toBeGreaterThanOrEqual(1);
  });

  it('redacta mongodb+srv, amqp, mysql y http(s) con credenciales', () => {
    const cases: Array<[string, string]> = [
      ['mongodb+srv://user:pass123@cluster0.example.net/myapp', 'mongodb+srv://[REDACTED_SECRET]@cluster0.example.net/myapp'],
      ['amqp://guest:guest123@mq.internal:5672/vhost', 'amqp://[REDACTED_SECRET]@mq.internal:5672/vhost'],
      ['mysql://root:rootpass123@db.internal:3306/app', 'mysql://[REDACTED_SECRET]@db.internal:3306/app'],
      ['https://user:pass123@api.internal.example.com/v1', 'https://[REDACTED_SECRET]@api.internal.example.com/v1'],
    ];
    for (const [input, expected] of cases) {
      const { text: redacted } = redactSecrets(input);
      expect(redacted).toContain(expected);
      expect(redacted).not.toContain('pass123');
      expect(redacted).not.toContain('guest123');
      expect(redacted).not.toContain('rootpass123');
    }
  });

  it('no toca URLs sin credenciales (puerto no es secreto)', () => {
    const text = 'fetch("http://localhost:8080/health")';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toBe(text);
    expect(redactedCount).toBe(0);
  });
});

describe('redactSecrets: cabeceras de autenticación', () => {
  it('redacta Authorization: Basic ...', () => {
    const text = 'Authorization: Basic dXNlcjpwYXNzd29yZDEyMw==';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('Authorization: Basic [REDACTED_SECRET]');
    expect(redacted).not.toContain('dXNlcjpwYXNzd29yZDEyMw==');
    expect(redactedCount).toBe(1);
  });

  it('redacta Authorization: Token ... y Proxy-Authorization: Digest ...', () => {
    const token = redactSecrets('Authorization: Token abcdef1234567890');
    expect(token.text).toContain('Authorization: Token [REDACTED_SECRET]');
    expect(token.text).not.toContain('abcdef1234567890');

    const digest = redactSecrets('Proxy-Authorization: Digest username="u", response="abc123def456"');
    expect(digest.text).not.toContain('abc123def456');
  });

  it('redacta X-API-Key y X-Auth-Token', () => {
    const apiKey = redactSecrets('X-API-Key: abcdef123456');
    expect(apiKey.text).toContain('X-API-Key: [REDACTED_SECRET]');
    expect(apiKey.text).not.toContain('abcdef123456');

    const authToken = redactSecrets('X-Auth-Token: tok_9876543210abcdef');
    expect(authToken.text).not.toContain('tok_9876543210abcdef');
  });

  it('sigue redactando Authorization: Bearer una sola vez', () => {
    const text = 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('Bearer [REDACTED_SECRET]');
    expect(redactedCount).toBe(1);
  });

  it('redacta tokens embebidos en identificadores (sin frontera de palabra)', () => {
    const { text: redacted, redactedCount } = redactSecrets(`delete_${CANARY_TOKEN}`);
    expect(redacted).not.toContain(CANARY_TOKEN);
    expect(redacted).toContain('[REDACTED_SECRET]');
    expect(redactedCount).toBe(1);
  });
});

describe('redactSecrets: claves expandidas y umbral de 6 caracteres', () => {
  it('redacta MYAPP_CREDENTIAL con valor corto real (>= 6 chars)', () => {
    const { text: redacted, redactedCount } = redactSecrets('MYAPP_CREDENTIAL=s3cr3t');
    expect(redacted).not.toContain('s3cr3t');
    expect(redacted).toContain('[REDACTED_SECRET]');
    expect(redactedCount).toBe(1);
  });

  it('redacta dsn, conn_str, connection_string, access_key y auth_token', () => {
    const cases = [
      'dsn=postgres://u:p@host/db',
      'conn_str="Server=db;Password=short1;"',
      'connection_string: "mongodb://u:pass123@host/db"',
      'access_key=AKIA1234567890ABCDEF',
      'auth_token=tok_abcdef123456',
    ];
    for (const input of cases) {
      const { text: redacted } = redactSecrets(input);
      expect(redacted).toContain('[REDACTED_SECRET]');
    }
  });

  it('no redacta placeholders obvios aunque acompañen a una clave sensible', () => {
    const placeholders = [
      'password = "true"',
      'password = "false"',
      'password = "null"',
      'password = "none"',
      'password = "empty"',
      'api_key = "example"',
      'api_key = "changeme"',
      'api_key = "placeholder"',
      'api_key = "your_api_key_here"',
      'token = process.env.API_TOKEN',
      'secret = "${SECRET_VALUE}"',
    ];
    for (const input of placeholders) {
      const { text: redacted, redactedCount } = redactSecrets(input);
      expect(redactedCount).toBe(0);
      expect(redacted).toBe(input);
    }
  });

  it('mantiene compatibilidad con core.test.ts:726: "short" (5 chars) no se redacta', () => {
    const { text: redacted, redactedCount } = redactSecrets('api_key = "short"');
    expect(redactedCount).toBe(0);
    expect(redacted).toContain('short');
  });

  it('es idempotente: no re-redacta texto ya redactado', () => {
    const first = redactSecrets('password = "mypassword123"');
    expect(first.redactedCount).toBe(1);
    const second = redactSecrets(first.text);
    expect(second.redactedCount).toBe(0);
    expect(second.text).toBe(first.text);
  });
});

describe('buildPathScopeContext: excluye archivos sensibles del alcance', () => {
  const files: FileEntry[] = [
    { path: 'app', size: 0, isDir: true },
    { path: 'app/main.ts', size: 100, isDir: false },
    { path: 'app/util.ts', size: 100, isDir: false },
    { path: 'app/config', size: 0, isDir: true },
    { path: 'app/config/prod.env', size: 50, isDir: false },
    { path: 'app/secret', size: 0, isDir: true },
    { path: 'app/secret/alpha.ts', size: 50, isDir: false },
    { path: 'app/secrets', size: 0, isDir: true },
    { path: 'app/secrets/settings.ini', size: 50, isDir: false },
    { path: 'app/certs', size: 0, isDir: true },
    { path: 'app/certs/server.crt', size: 50, isDir: false },
  ];

  const contents: Record<string, string> = {
    'app/main.ts': "import { util } from './util';\nexport function main() { return util(); }\n",
    'app/util.ts': 'export function util() { return 42; }\n',
    'app/config/prod.env': 'DATABASE_URL=postgres://appuser:hunter2prod@db.internal:5432/app\n',
    'app/secret/alpha.ts': 'export const alpha = "t0ps3cretvalue";\n',
    'app/secrets/settings.ini': '[auth]\npassword=hunter2prod123\n',
    'app/certs/server.crt': '-----BEGIN CERTIFICATE-----\nSYNTHETICCERTBODY\n-----END CERTIFICATE-----\n',
  };

  it('config/prod.env y secret/alpha.ts nunca entran en focusPaths ni sourceFilesText', async () => {
    const requested: string[] = [];
    const read = async (paths: string[]) => {
      requested.push(...paths);
      return Object.fromEntries(paths.filter((p) => p in contents).map((p) => [p, contents[p]]));
    };

    const scope = await buildPathScopeContext({ files, prefix: 'app', read });
    expect(scope).not.toBeNull();

    // focusPaths solo con archivos no sensibles ni ruido.
    expect(scope!.focusPaths).toEqual(['app/main.ts', 'app/util.ts']);

    // knownPaths tampoco expone rutas sensibles como válidas para el subgrafo.
    expect([...scope!.knownPaths].sort()).toEqual(['app/main.ts', 'app/util.ts']);

    // El callback de lectura nunca recibió rutas sensibles.
    expect(requested).toEqual(['app/main.ts', 'app/util.ts']);

    // Ni los nombres ni el contenido de los sensibles aparecen en la salida.
    const leaked = [
      'prod.env',
      'alpha.ts',
      'settings.ini',
      'server.crt',
      'hunter2prod',
      't0ps3cretvalue',
      'SYNTHETICCERTBODY',
      'DATABASE_URL',
    ];
    for (const needle of leaked) {
      expect(scope!.sourceFilesText).not.toContain(needle);
      expect(scope!.treeText).not.toContain(needle);
    }
    expect(scope!.sourceFilesText).toContain('app/main.ts');
  });
});

describe('executeHarnessTool: sanitiza rawArgs en las ramas de error', () => {
  function makeContext(): HarnessContext {
    return {
      projectPath: '/tmp/demo',
      projectName: 'demo-app',
      knownPaths: ['src/main.ts'],
      graph: null,
    };
  }

  function makeExecutors(overrides: Partial<HarnessToolExecutors> = {}): HarnessToolExecutors {
    return {
      searchCode: vi.fn().mockResolvedValue([]),
      readFile: vi.fn().mockResolvedValue(null),
      ...overrides,
    };
  }

  function collectStrings(value: unknown): string[] {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.flatMap(collectStrings);
    if (value && typeof value === 'object') {
      return Object.values(value).flatMap(collectStrings);
    }
    return [];
  }

  function expectSanitized(args: Record<string, unknown>) {
    const serialized = JSON.stringify(args);
    expect(serialized).not.toContain(CANARY_TOKEN);
    expect(serialized).not.toContain(CANARY_PASSWORD);
    const strings = collectStrings(args);
    for (const s of strings) {
      expect(s.length).toBeLessThanOrEqual(512);
    }
    expect(strings.reduce((acc, s) => acc + s.length, 0)).toBeLessThanOrEqual(2048);
  }

  it('rama 1: query vacío redacta y trunca rawArgs', async () => {
    const res = await executeHarnessTool(
      'search_code',
      {
        query: '   ',
        note: `password=${CANARY_PASSWORD}`,
        blob: 'A'.repeat(3000),
        token: CANARY_TOKEN,
      },
      makeContext(),
      makeExecutors()
    );
    expect(res.trace.ok).toBe(false);
    expect(res.trace.summary).toBe('query vacío');
    expectSanitized(res.trace.args);
    expect(JSON.stringify(res.trace.args)).toContain('[REDACTED_SECRET]');
  });

  it('rama 2: ruta read_file desconocida redacta y trunca rawArgs', async () => {
    const res = await executeHarnessTool(
      'read_file',
      {
        path: 'src/nope.ts',
        context: `Authorization: Basic ${CANARY_TOKEN}`,
        nested: { inner: `api_key=${CANARY_PASSWORD}` },
      },
      makeContext(),
      makeExecutors()
    );
    expect(res.trace.ok).toBe(false);
    expect(res.trace.summary).toBe('ruta fuera del proyecto');
    expectSanitized(res.trace.args);
    expect(JSON.stringify(res.trace.args)).toContain('[REDACTED_SECRET]');
  });

  it('rama 3: herramienta desconocida redacta y trunca rawArgs', async () => {
    const res = await executeHarnessTool(
      'delete_project',
      {
        confirm: `token=${CANARY_TOKEN}`,
        reason: `credential=${CANARY_PASSWORD}`,
      },
      makeContext(),
      makeExecutors()
    );
    expect(res.trace.ok).toBe(false);
    expect(res.trace.summary).toBe('herramienta desconocida');
    expectSanitized(res.trace.args);
  });

  it('rama 4: excepción del ejecutor redacta y trunca rawArgs', async () => {
    const executors = makeExecutors({
      searchCode: vi.fn().mockRejectedValue(new Error('boom')),
    });
    const res = await executeHarnessTool(
      'search_code',
      {
        query: 'x',
        header: `Authorization: Token ${CANARY_TOKEN}`,
        note: `password=${CANARY_PASSWORD}`,
      },
      makeContext(),
      executors
    );
    expect(res.trace.ok).toBe(false);
    expectSanitized(res.trace.args);
  });

  it('el tope total de 2048 chars se aplica entre varios strings', async () => {
    const res = await executeHarnessTool(
      'delete_project',
      {
        a: 'x'.repeat(1000),
        b: 'y'.repeat(1000),
        c: 'z'.repeat(1000),
        d: 'w'.repeat(1000),
        e: 'v'.repeat(1000),
      },
      makeContext(),
      makeExecutors()
    );
    expect(res.trace.ok).toBe(false);
    const strings = collectStrings(res.trace.args);
    expect(strings.reduce((acc, s) => acc + s.length, 0)).toBeLessThanOrEqual(2048);
    for (const s of strings) {
      expect(s.length).toBeLessThanOrEqual(512);
    }
  });

  it('los valores no string (números, booleanos) se conservan', async () => {
    const res = await executeHarnessTool(
      'delete_project',
      { max_results: 5, force: true },
      makeContext(),
      makeExecutors()
    );
    expect(res.trace.args).toEqual({ max_results: 5, force: true });
  });

  it('la salida de error y trace.name tampoco ecoan secretos del modelo', async () => {
    // Rama 2: la ruta desconocida se ecoa redactada en output.
    const badPath = await executeHarnessTool(
      'read_file',
      { path: `../x?password=${CANARY_PASSWORD}` },
      makeContext(),
      makeExecutors()
    );
    expect(badPath.trace.ok).toBe(false);
    expect(badPath.output).not.toContain(CANARY_PASSWORD);

    // Rama 3: el nombre de herramienta desconocido se redacta en output y trace.name.
    const badTool = await executeHarnessTool(
      `delete_${CANARY_TOKEN}`,
      {},
      makeContext(),
      makeExecutors()
    );
    expect(badTool.trace.ok).toBe(false);
    expect(badTool.output).not.toContain(CANARY_TOKEN);
    expect(badTool.trace.name).not.toContain(CANARY_TOKEN);

    // Rama 4: el mensaje de la excepción se redacta en output y summary.
    const executors = makeExecutors({
      searchCode: vi.fn().mockRejectedValue(new Error(`boom token ${CANARY_TOKEN}`)),
    });
    const boom = await executeHarnessTool('search_code', { query: 'x' }, makeContext(), executors);
    expect(boom.trace.ok).toBe(false);
    expect(boom.output).not.toContain(CANARY_TOKEN);
    expect(boom.trace.summary).not.toContain(CANARY_TOKEN);
  });
});
