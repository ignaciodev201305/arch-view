import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  selectFilesForContext,
  isNoise,
  isSensitive,
  scoreFile,
  selectCandidatePathsForIndex,
} from '../scoring';
import { buildSourceIndex } from '../source-index';
import { buildExcerpts, redactSecrets, buildAuditPreview } from '../source-excerpt';
import { validateAndCleanGraph, normalizePath } from '../graph-schema';
import { compileGraphToMermaid } from '../mermaid-compiler';
import {
  buildUserPrompt,
  buildSubsystemWikiUserPrompt,
  buildSubsystemWikiSystemPrompt,
  buildSubsystemWikiJsonSchema,
  generateSubsystemWiki,
} from '../mistral-client';
import {
  normalizeFlowKey,
  selectFilesForFlow,
  validateAndCleanSequence,
  compileSequenceToMermaid,
  generateSequenceDiagram,
} from '../sequence-diagram';
import type { FileEntry, ArchitectureGraph, ProjectScan, SequenceDiagram } from '../../types';

describe('scoring.ts', () => {
  const mockFiles: FileEntry[] = [
    { path: 'src/main.ts', size: 1000, isDir: false },
    { path: 'src/app.ts', size: 2000, isDir: false },
    { path: 'src/server.ts', size: 1500, isDir: false },
    { path: 'src/routes/user.ts', size: 800, isDir: false },
    { path: 'src/controllers/auth.ts', size: 1200, isDir: false },
    { path: 'src/services/user.service.ts', size: 2000, isDir: false },
    { path: 'src/workers/email.worker.ts', size: 1000, isDir: false },
    { path: 'src/pipelines/build.ts', size: 1500, isDir: false },
    { path: 'src/engine/parser.ts', size: 2000, isDir: false },
    { path: 'src/store/index.ts', size: 800, isDir: false },
    { path: 'src/client/api.ts', size: 1000, isDir: false },
    { path: 'src/index.ts', size: 500, isDir: false },
    { path: 'src/config.ts', size: 600, isDir: false },
    { path: 'src/utils/helpers.ts', size: 400, isDir: false },
    { path: 'tests/main.test.ts', size: 1000, isDir: false },
    { path: 'src/__tests__/app.spec.ts', size: 1000, isDir: false },
    { path: 'mocks/handlers.ts', size: 500, isDir: false },
    { path: 'dist/bundle.js', size: 5000, isDir: false },
    { path: 'node_modules/lodash/index.js', size: 5000, isDir: false },
    { path: '.env', size: 100, isDir: false },
    { path: '.env.local', size: 100, isDir: false },
    { path: 'secrets/api.key', size: 200, isDir: false },
    { path: 'credentials.json', size: 300, isDir: false },
    { path: 'private.pem', size: 500, isDir: false },
    { path: 'id_rsa', size: 1000, isDir: false },
    { path: 'README.md', size: 2000, isDir: false },
    { path: 'package.json', size: 800, isDir: false },
    { path: 'src/components/Button.tsx', size: 500, isDir: false },
    { path: 'docs/guide.md', size: 1000, isDir: false },
  ];

  it('should exclude noise files (tests, mocks, build outputs)', () => {
    expect(isNoise('tests/main.test.ts')).toBe(true);
    expect(isNoise('src/__tests__/app.spec.ts')).toBe(true);
    expect(isNoise('mocks/handlers.ts')).toBe(true);
    expect(isNoise('dist/bundle.js')).toBe(true);
    expect(isNoise('node_modules/lodash/index.js')).toBe(true);
    expect(isNoise('docs/guide.md')).toBe(true);
    expect(isNoise('fixtures/data.json')).toBe(true);
    expect(isNoise('e2e/test.cy.ts')).toBe(true);
    expect(isNoise('coverage/lcov.info')).toBe(true);

    // Should not exclude source files
    expect(isNoise('src/main.ts')).toBe(false);
    expect(isNoise('src/app.ts')).toBe(false);
  });

  it('should exclude sensitive files', () => {
    expect(isSensitive('.env')).toBe(true);
    expect(isSensitive('.env.local')).toBe(true);
    expect(isSensitive('.env.production')).toBe(true);
    expect(isSensitive('secrets/api.key')).toBe(true);
    expect(isSensitive('credentials.json')).toBe(true);
    expect(isSensitive('private.pem')).toBe(true);
    expect(isSensitive('id_rsa')).toBe(true);
    expect(isSensitive('config/password.txt')).toBe(true);
    expect(isSensitive('secret/key.txt')).toBe(true);
  });

  it('should score architectural files higher', () => {
    const mainFile: FileEntry = { path: 'src/main.ts', size: 1000, isDir: false };
    const utilFile: FileEntry = { path: 'src/utils/helpers.ts', size: 400, isDir: false };

    expect(scoreFile(mainFile)).toBeGreaterThan(scoreFile(utilFile));
  });

  it('should select top 12 excerpts and up to 28 references with diversity', () => {
    const result = selectFilesForContext(mockFiles);

    expect(result.excerptPaths.length).toBeLessThanOrEqual(12);
    expect(result.referencePaths.length).toBeLessThanOrEqual(28);
    expect(result.listedPaths.length).toBeGreaterThan(0);

    // Should not include noise or sensitive files
    const allSelected = [...result.excerptPaths, ...result.referencePaths];
    for (const path of allSelected) {
      expect(isNoise(path)).toBe(false);
      expect(isSensitive(path)).toBe(false);
    }

    // Should include important files
    expect(result.excerptPaths.some(p => p.includes('main'))).toBe(true);
    expect(result.excerptPaths.some(p => p.includes('app'))).toBe(true);
  });

  it('should generate treeText under 24000 chars', () => {
    const result = selectFilesForContext(mockFiles);
    expect(result.treeText.length).toBeLessThanOrEqual(24000);
  });
});

describe('source-index.ts', () => {
  const mockFiles: Record<string, string> = {
    'src/main.ts': `
import { createApp } from './app';
import { router } from './routes/router';
import { database } from './db';
createApp().listen(3000);
`,
    'src/app.ts': `
import { userService } from './services/user.service';
import { authMiddleware } from './middleware/auth';
export function createApp() {
  return { use: () => {} };
}
`,
    'src/routes/router.ts': `
import { userController } from '../controllers/user.controller';
export const router = { get: () => {} };
`,
    'src/controllers/user.controller.ts': `
import { userService } from '../services/user.service';
export const userController = { get: () => userService.getUser() };
`,
    'src/services/user.service.ts': `
import { database } from '../db';
export const userService = { getUser: () => database.query('SELECT * FROM users') };
`,
    'src/db.ts': `
export const database = { query: (sql: string) => [] };
`,
    'src/middleware/auth.ts': `
export const authMiddleware = () => {};
`,
  };

  const allPaths = Object.keys(mockFiles);

  it('should extract TypeScript imports and resolve paths', () => {
    const result = buildSourceIndex(mockFiles, allPaths);

    expect(result.indexText).toContain('src/main.ts');
    expect(result.indexText).toContain('src/app.ts');
    expect(result.referencesByFile['src/main.ts']).toContain('src/app.ts');
    expect(result.referencesByFile['src/main.ts']).toContain('src/routes/router.ts');
    expect(result.referencesByFile['src/main.ts']).toContain('src/db.ts');
  });

  it('should identify core modules (most referenced)', () => {
    const result = buildSourceIndex(mockFiles, allPaths);

    // database and user.service should be highly referenced
    expect(result.coreModules).toContain('src/db.ts');
    expect(result.coreModules).toContain('src/services/user.service.ts');
  });

  it('should respect 9000 char budget for indexText', () => {
    const result = buildSourceIndex(mockFiles, allPaths);
    expect(result.indexText.length).toBeLessThanOrEqual(9000);
  });

  it('should handle Python imports', () => {
    const pythonFiles: Record<string, string> = {
      'main.py': 'from services.user import UserService\nfrom db import database',
      'services/user.py': 'from db import database\nclass UserService: pass',
      'db.py': 'database = {}',
    };
    const pythonPaths = Object.keys(pythonFiles);
    const result = buildSourceIndex(pythonFiles, pythonPaths);

    expect(result.referencesByFile['main.py']).toContain('services/user.py');
    expect(result.referencesByFile['main.py']).toContain('db.py');
  });

  it('should handle Rust modules', () => {
    const rustFiles: Record<string, string> = {
      'src/main.rs': 'mod app;\nuse crate::services::user::UserService;',
      'src/app.rs': 'mod services;',
      'src/services/user.rs': 'pub struct UserService;',
      'src/services/mod.rs': 'pub mod user;',
    };
    const rustPaths = Object.keys(rustFiles);
    const result = buildSourceIndex(rustFiles, rustPaths);

    expect(result.referencesByFile['src/main.rs']).toContain('src/app.rs');
  });
});

describe('graph-schema.ts', () => {
  const knownPaths = new Set([
    'src/main.ts',
    'src/app.ts',
    'src/services/user.service.ts',
    'src/db.ts',
  ]);

  const validGraph: ArchitectureGraph = {
    explanation: 'This is a sample architecture with multiple components working together to serve user requests.',
    groups: [
      { id: 'api', label: 'API Layer' },
      { id: 'services', label: 'Services' },
      { id: 'data', label: 'Data Layer' },
    ],
    nodes: [
      { id: 'api_gateway', label: 'API Gateway', groupId: 'api', shape: 'box', path: 'src/main.ts', summary: 'Entry point handling HTTP requests' },
      { id: 'user_service', label: 'User Service', groupId: 'services', shape: 'box', path: 'src/services/user.service.ts', summary: 'Business logic for user management' },
      { id: 'database', label: 'Database', groupId: 'data', shape: 'database', path: 'src/db.ts', summary: 'PostgreSQL database connection' },
    ],
    edges: [
      { from: 'api_gateway', to: 'user_service', label: 'calls', style: 'solid', evidencePath: 'src/main.ts' },
      { from: 'user_service', to: 'database', label: 'queries', style: 'solid', evidencePath: 'src/services/user.service.ts' },
    ],
  };

  it('should validate a correct graph', () => {
    const result = validateAndCleanGraph(validGraph, knownPaths);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.graph.nodes).toHaveLength(3);
      expect(result.graph.edges).toHaveLength(2);
    }
  });

  it('should reject duplicate node IDs', () => {
    const badGraph = {
      ...validGraph,
      nodes: [
        ...validGraph.nodes,
        { ...validGraph.nodes[0], id: 'api_gateway' }, // duplicate
      ],
    };
    const result = validateAndCleanGraph(badGraph, knownPaths);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some(e => e.includes('Duplicate node id'))).toBe(true);
    }
  });

  it('should reject non-existent groupId', () => {
    const badGraph = {
      ...validGraph,
      nodes: [
        ...validGraph.nodes,
        { id: 'orphan', label: 'Orphan', groupId: 'nonexistent', shape: 'box', path: null, summary: 'test' },
      ],
    };
    const result = validateAndCleanGraph(badGraph, knownPaths);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some(e => e.includes('non-existent groupId'))).toBe(true);
    }
  });

  it('should reject non-existent edge endpoints', () => {
    const badGraph = {
      ...validGraph,
      edges: [
        ...validGraph.edges,
        { from: 'nonexistent', to: 'user_service', label: 'test', style: 'solid' as const, evidencePath: null },
      ],
    };
    const result = validateAndCleanGraph(badGraph, knownPaths);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some(e => e.includes('non-existent from node'))).toBe(true);
    }
  });

  it('should strip non-existent node paths without failing', () => {
    const graphWithBadPath = {
      ...validGraph,
      nodes: validGraph.nodes.map((n, i) =>
        i === 0 ? { ...n, path: 'src/nonexistent.ts' } : n
      ),
    };
    const result = validateAndCleanGraph(graphWithBadPath, knownPaths);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.graph.nodes[0].path).toBeNull();
      expect(result.strippedPaths).toContain('node.api_gateway.path: src/nonexistent.ts');
    }
  });

  it('should strip non-existent edge evidencePath without failing', () => {
    const graphWithBadEvidence = {
      ...validGraph,
      edges: [
        { ...validGraph.edges[0], evidencePath: 'src/nonexistent.ts' },
      ],
    };
    const result = validateAndCleanGraph(graphWithBadEvidence, knownPaths);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.graph.edges[0].evidencePath).toBeNull();
      expect(result.strippedPaths.some(s => s.includes('evidencePath'))).toBe(true);
    }
  });

  it('should normalize paths (remove ./ and trailing /)', () => {
    expect(normalizePath('./src/main.ts')).toBe('src/main.ts');
    expect(normalizePath('src/main.ts/')).toBe('src/main.ts');
    expect(normalizePath('./src/main.ts/')).toBe('src/main.ts');
    expect(normalizePath('src/main.ts')).toBe('src/main.ts');
  });
});

describe('mermaid-compiler.ts', () => {
  const sampleGraph: ArchitectureGraph = {
    explanation: 'A sample architecture with API, services, and data layers working together.',
    groups: [
      { id: 'api', label: 'API Layer' },
      { id: 'services', label: 'Services' },
      { id: 'data', label: 'Data Layer' },
    ],
    nodes: [
      { id: 'api_gateway', label: 'API Gateway', groupId: 'api', shape: 'box', path: 'src/main.ts', summary: 'Entry point' },
      { id: 'user_service', label: 'User Service', groupId: 'services', shape: 'box', path: 'src/services/user.service.ts', summary: 'User logic' },
      { id: 'database', label: 'Database', groupId: 'data', shape: 'database', path: 'src/db.ts', summary: 'PostgreSQL' },
      { id: 'queue', label: 'Message Queue', groupId: 'services', shape: 'queue', path: null, summary: 'RabbitMQ' },
      { id: 'config', label: 'Config File', groupId: 'data', shape: 'document', path: 'config.yaml', summary: 'Configuration' },
      { id: 'external_api', label: 'External API', groupId: null, shape: 'circle', path: null, summary: 'Third party' },
      { id: 'pipeline', label: 'Data Pipeline', groupId: 'services', shape: 'hexagon', path: 'src/pipeline.ts', summary: 'ETL process' },
    ],
    edges: [
      { from: 'api_gateway', to: 'user_service', label: 'calls', style: 'solid', evidencePath: 'src/main.ts' },
      { from: 'user_service', to: 'database', label: 'queries', style: 'solid', evidencePath: 'src/services/user.service.ts' },
      { from: 'user_service', to: 'queue', label: 'publishes', style: 'dashed', evidencePath: 'src/services/user.service.ts' },
      { from: 'pipeline', to: 'database', label: 'reads', style: 'solid', evidencePath: 'src/pipeline.ts' },
      { from: 'external_api', to: 'api_gateway', label: 'calls', style: 'dashed', evidencePath: null },
    ],
  };

  it('should compile to valid Mermaid flowchart TD', () => {
    const mermaid = compileGraphToMermaid(sampleGraph);

    expect(mermaid).toContain('flowchart TD');
    expect(mermaid).toContain('subgraph group_api');
    expect(mermaid).toContain('subgraph group_services');
    expect(mermaid).toContain('subgraph group_data');
  });

  it('should sanitize quotes, backticks, backslashes, and newlines without HTML entities', () => {
    const graphWithSpecialChars: ArchitectureGraph = {
      ...sampleGraph,
      nodes: [
        { ...sampleGraph.nodes[0], label: 'API (FastAPI) "quoted" `code` a\\b\nline2' },
      ],
    };
    const mermaid = compileGraphToMermaid(graphWithSpecialChars);

    // Preserves readable parens without HTML entity leakage
    expect(mermaid).toContain("API (FastAPI) 'quoted' 'code' a/b line2");
    expect(mermaid).not.toContain('&#40;');
    expect(mermaid).not.toContain('&quot;');
  });

  it('should use correct syntax for each shape', () => {
    const mermaid = compileGraphToMermaid(sampleGraph);

    // box: ["label"] - path may be appended to label
    expect(mermaid).toContain('node_api_gateway["API Gateway');
    // database: [("label")]
    expect(mermaid).toContain('node_database[("Database');
    // queue: [["label"]]
    expect(mermaid).toContain('node_queue[["Message Queue"]]');
    // document: [/"label"/]
    expect(mermaid).toContain('node_config[/"Config File');
    // circle: (("label"))
    expect(mermaid).toContain('node_external_api(("External API"))');
    // hexagon: {{"label"}}
    expect(mermaid).toContain('node_pipeline{{"Data Pipeline');
  });

  it('should use solid and dashed edges correctly', () => {
    const mermaid = compileGraphToMermaid(sampleGraph);

    // solid: -->
    expect(mermaid).toContain('node_api_gateway -->');
    expect(mermaid).toContain('node_user_service -->');
    expect(mermaid).toContain('node_pipeline -->');
    // dashed: -.-> 
    expect(mermaid).toContain('node_user_service -.->');
    expect(mermaid).toContain('node_external_api -.->');
  });

  it('should include edge labels with pipe syntax', () => {
    const mermaid = compileGraphToMermaid(sampleGraph);

    expect(mermaid).toContain('|"calls"|');
    expect(mermaid).toContain('|"queries"|');
    expect(mermaid).toContain('|"publishes"|');
  });

  it('should include classDef for tones', () => {
    const mermaid = compileGraphToMermaid(sampleGraph);

    expect(mermaid).toContain('classDef tone0');
    expect(mermaid).toContain('classDef tone1');
    expect(mermaid).toContain('classDef tone2');
    expect(mermaid).toContain('fill:');
    expect(mermaid).toContain('stroke:');
    expect(mermaid).toContain('color:');
  });

  it('should assign classes to nodes by group', () => {
    const mermaid = compileGraphToMermaid(sampleGraph);

    expect(mermaid).toContain('class node_api_gateway tone0');
    expect(mermaid).toContain('class node_user_service tone1');
    expect(mermaid).toContain('class node_database tone2');
  });

  it('should include click handlers for frontend interception', () => {
    const mermaid = compileGraphToMermaid(sampleGraph);

    expect(mermaid).toContain('click node_api_gateway callback "api_gateway"');
    expect(mermaid).toContain('click node_user_service callback "user_service"');
  });

  it('should not include GitHub URLs', () => {
    const mermaid = compileGraphToMermaid(sampleGraph);

    expect(mermaid).not.toContain('github.com');
    expect(mermaid).not.toContain('https://');
  });
});

describe('selectCandidatePathsForIndex (Mejora 1)', () => {
  const mockFiles: FileEntry[] = [
    { path: 'src/main.ts', size: 1000, isDir: false },
    { path: 'src/app.ts', size: 2000, isDir: false },
    { path: 'src/utils/helpers.ts', size: 400, isDir: false },
    { path: 'src/unknown-module.ts', size: 500, isDir: false }, // score === 0, nombre genérico
    { path: 'tests/main.test.ts', size: 1000, isDir: false }, // noise
    { path: '.env', size: 100, isDir: false }, // sensitive
    { path: 'package.json', size: 800, isDir: false }, // manifest
    { path: 'large-file.ts', size: 600 * 1024, isDir: false }, // > 512 KB
    { path: 'README.md', size: 2000, isDir: false },
  ];

  it('should return up to 80 paths, excluding noise, sensitive, and large files', () => {
    const paths = selectCandidatePathsForIndex(mockFiles);
    expect(paths.length).toBeLessThanOrEqual(80);
    // No noise
    expect(paths).not.toContain('tests/main.test.ts');
    // No sensitive
    expect(paths).not.toContain('.env');
    // No large files
    expect(paths).not.toContain('large-file.ts');
    // Includes source files
    expect(paths).toContain('src/main.ts');
    expect(paths).toContain('src/app.ts');
    // Includes manifest
    expect(paths).toContain('package.json');
  });

  it('should include files with score === 0 (generic names)', () => {
    const paths = selectCandidatePathsForIndex(mockFiles);
    // unknown-module.ts tiene score 0 pero debería incluirse
    expect(paths).toContain('src/unknown-module.ts');
  });

  it('should include config files and manifests', () => {
    const filesWithConfigs: FileEntry[] = [
      { path: 'tsconfig.json', size: 500, isDir: false },
      { path: 'cargo.toml', size: 500, isDir: false },
      { path: 'go.mod', size: 500, isDir: false },
      { path: 'requirements.txt', size: 500, isDir: false },
      { path: 'docker-compose.yml', size: 500, isDir: false },
    ];
    const paths = selectCandidatePathsForIndex(filesWithConfigs);
    expect(paths).toContain('tsconfig.json');
    expect(paths).toContain('cargo.toml');
    expect(paths).toContain('go.mod');
    expect(paths).toContain('requirements.txt');
    expect(paths).toContain('docker-compose.yml');
  });
});

describe('selectFilesForContext with inboundCounts (Mejora 1)', () => {
  const mockFiles: FileEntry[] = [
    { path: 'src/main.ts', size: 1000, isDir: false },
    { path: 'src/app.ts', size: 2000, isDir: false },
    { path: 'src/core/utils.ts', size: 500, isDir: false }, // nombre genérico, score bajo
    { path: 'src/services/user.service.ts', size: 1500, isDir: false },
    { path: 'src/controllers/auth.ts', size: 1200, isDir: false },
  ];

  it('should boost files with high inbound count even without keywords', () => {
    const inboundCounts = {
      'src/core/utils.ts': 10, // muy importado pero nombre genérico
      'src/app.ts': 2,
      'src/main.ts': 1,
    };
    const result = selectFilesForContext(mockFiles, inboundCounts);
    // utils.ts debería estar en excerpts gracias al boost de inbound
    expect(result.excerptPaths).toContain('src/core/utils.ts');
  });

  it('should work without inboundCounts (backward compatibility)', () => {
    const result = selectFilesForContext(mockFiles);
    expect(result.excerptPaths.length).toBeLessThanOrEqual(12);
    expect(result.referencePaths.length).toBeLessThanOrEqual(28);
  });

  it('should cap inbound boost at 8 * 6 = 48', () => {
    const inboundCounts = {
      'src/core/utils.ts': 100, // muy alto, debería cap a 8
    };
    const result = selectFilesForContext(mockFiles, inboundCounts);
    // El boost máximo es 48, no debería romper nada
    expect(result.excerptPaths.length).toBeGreaterThan(0);
  });
});

describe('source-index.ts inboundCounts', () => {
  const mockFiles: Record<string, string> = {
    'src/main.ts': `import { foo } from './utils';
import { bar } from './utils';
foo(); bar();
`,
    'src/utils.ts': `export function foo() {}
export function bar() {}
`,
    'src/other.ts': `import { foo } from './utils';
foo();
`,
  };
  const allPaths = Object.keys(mockFiles);

  it('should return inboundCounts for each file', () => {
    const result = buildSourceIndex(mockFiles, allPaths);
    expect(result.inboundCounts).toBeDefined();
    // utils.ts es importado por main.ts (2 veces: foo y bar) y other.ts (1 vez) = 3
    expect(result.inboundCounts['src/utils.ts']).toBe(3);
    // main.ts no es importado por nadie
    expect(result.inboundCounts['src/main.ts'] || 0).toBe(0);
  });
});

describe('buildExcerpts (Mejora 1 + Mejora 3 core)', () => {
  const files: Record<string, string> = {
    'src/main.ts': `
import { createApp } from './app';
import { database } from './db';
import { logger } from './logger';

createApp().listen(3000);
database.connect();
logger.info('started');
`, // ~10 líneas
    'src/app.ts': `
import { router } from './router';
import { middleware } from './middleware';

export function createApp() {
  return { use: () => {} };
}
`, // ~8 líneas
    'src/router.ts': `
export const router = { get: () => {} };
`, // ~3 líneas
    'src/middleware.ts': `
export const middleware = () => {};
`, // ~3 líneas
    'src/db.ts': `
export const database = { connect: () => {} };
`, // ~3 líneas
    'src/logger.ts': `
export const logger = { info: (msg: string) => {} };
`, // ~3 líneas
    'src/large.ts': 'x'.repeat(20000), // archivo grande
    'src/another-large.ts': 'y'.repeat(20000), // otro archivo grande
  };
  const indexText = `src/main.ts -> src/app.ts, src/db.ts, src/logger.ts
src/app.ts -> src/router.ts, src/middleware.ts`;

  it('should extract call sites from actual file content (not resolved paths)', () => {
    const result = buildExcerpts(files, ['src/main.ts'], indexText);
    // Debe encontrar llamadas a createApp, database, logger
    expect(result.sourceFilesText).toContain('createApp');
    expect(result.sourceFilesText).toContain('database');
    expect(result.sourceFilesText).toContain('logger');
  });

  it('should include initial import block in excerpts', () => {
    const result = buildExcerpts(files, ['src/main.ts'], indexText);
    // Debe incluir las líneas de import al principio
    expect(result.sourceFilesText).toContain('import { createApp }');
    expect(result.sourceFilesText).toContain('import { database }');
    expect(result.sourceFilesText).toContain('import { logger }');
  });

  it('should distribute budget equitably among multiple large files', () => {
    const result = buildExcerpts(files, ['src/large.ts', 'src/another-large.ts'], indexText);
    // Ambos archivos deberían incluirse, no solo el primero
    expect(result.includedPaths).toContain('src/large.ts');
    expect(result.includedPaths).toContain('src/another-large.ts');
    expect(result.includedPaths.length).toBe(2);
  });

  it('should return includedPaths and redactedSecretCount', () => {
    const result = buildExcerpts(files, ['src/main.ts', 'src/app.ts'], indexText);
    expect(result.includedPaths).toContain('src/main.ts');
    expect(result.includedPaths).toContain('src/app.ts');
    expect(typeof result.redactedSecretCount).toBe('number');
    expect(result.totalChars).toBeGreaterThan(0);
  });

  it('should exclude PEM body fragments from windows that start inside the block', () => {
    const bodyLines = Array.from({ length: 39 }, (_, i) => `SYNTHETICBODY${String(i).padStart(2, '0')}`);
    const content = [
      `import { boot } from './boot';`,
      '-----BEGIN RSA PRIVATE KEY-----',
      ...bodyLines,
      '-----END RSA PRIVATE KEY-----',
      'boot();',
    ].join('\n');
    const result = buildExcerpts({ 'src/key.ts': content }, ['src/key.ts'], '');
    // La segunda ventana empieza en la línea 23 (base 1), dentro del bloque:
    // sin redactar el texto completo, esos fragmentos se filtrarían.
    expect(result.sourceFilesText).toContain('[excerpt continues at line 23;');
    expect(result.sourceFilesText).not.toContain('SYNTHETICBODY');
    expect(result.sourceFilesText).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(result.sourceFilesText).toContain('[REDACTED_SECRET]');
    expect(result.sourceFilesText).toContain('boot();');
    expect(result.redactedSecretCount).toBeGreaterThan(0);
  });
});

describe('redactSecrets (Mejora 3 core)', () => {
  it('should redact PEM private key blocks', () => {
    const text = `-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEA...
-----END RSA PRIVATE KEY-----
`;
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('[REDACTED_SECRET]');
    expect(redactedCount).toBe(1);
    expect(redacted).not.toContain('MIIEowIBAAKCAQEA');
  });

  it('should redact OpenAI-style sk- tokens', () => {
    const text = 'const key = "sk-abcdefghijklmnopqrstuvwxyz123456";';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('[REDACTED_SECRET]');
    expect(redactedCount).toBe(1);
    expect(redacted).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
  });

  it('should redact GitHub tokens (ghp_, gho_, etc.)', () => {
    const text = ['ghp', 'abcdefghijklmnopqrstuvwxyz1234567890ab'].join('_');
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('[REDACTED_SECRET]');
    expect(redactedCount).toBe(1);
  });

  it('should redact AWS Access Key IDs (AKIA...)', () => {
    const text = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('[REDACTED_SECRET]');
    expect(redactedCount).toBe(1);
  });

  it('should redact Slack tokens (xoxb-, xoxa-, etc.)', () => {
    const text = ['xoxb', '123456789012', 'abcdefghijklmnop'].join('-');
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('[REDACTED_SECRET]');
    expect(redactedCount).toBe(1);
  });

  it('should redact Bearer tokens', () => {
    const text = 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('Bearer [REDACTED_SECRET]');
    expect(redactedCount).toBe(1);
  });

  it('should redact secret assignments (api_key = "...")', () => {
    const text = 'const api_key = "supersecretvalue123456";';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('api_key: "[REDACTED_SECRET]"');
    expect(redactedCount).toBe(1);
  });

  it('should redact secret assignments with colon (secret: "...")', () => {
    const text = 'secret: "mysecretpassword123"';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('secret: "[REDACTED_SECRET]"');
    expect(redactedCount).toBe(1);
  });

  it('should redact password assignments', () => {
    const text = 'password = "mypassword123456"';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('password: "[REDACTED_SECRET]"');
    expect(redactedCount).toBe(1);
  });

  it('should redact private_key assignments', () => {
    const text = 'private_key: "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redacted).toContain('[REDACTED_SECRET]');
    expect(redactedCount).toBeGreaterThan(0);
  });

  it('should not redact short values (< 12 chars)', () => {
    const text = 'api_key = "short"';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redactedCount).toBe(0);
    expect(redacted).toContain('short');
  });

  it('should preserve line positions when redacting a PEM block', () => {
    const text = [
      'antes',
      '-----BEGIN RSA PRIVATE KEY-----',
      'SYNTHETICBODYLINE',
      '-----END RSA PRIVATE KEY-----',
      'despues',
    ].join('\n');
    const { text: redacted, redactedCount } = redactSecrets(text);
    const lines = redacted.split('\n');
    expect(redactedCount).toBe(1);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe('antes');
    expect(lines[1]).toContain('[REDACTED_SECRET]');
    expect(lines[2]).toBe('');
    expect(lines[4]).toBe('despues');
    expect(redacted).not.toContain('SYNTHETICBODYLINE');
  });

  it('should redact an unterminated PEM block through the end of the text', () => {
    const text = 'ok\n-----BEGIN PRIVATE KEY-----\nSYNTHETICBODYLINE\n';
    const { text: redacted, redactedCount } = redactSecrets(text);
    expect(redactedCount).toBe(1);
    expect(redacted.split('\n')[0]).toBe('ok');
    expect(redacted).toContain('[REDACTED_SECRET]');
    expect(redacted).not.toContain('SYNTHETICBODYLINE');
  });

  it('should preserve line positions for multiline Bearer and bare secret assignments', () => {
    const text = [
      'linea1',
      'Authorization: Bearer',
      'syntheticBearerValue123456',
      'linea4',
      'api_key =',
      'syntheticBareSecretValue1234',
      'linea7',
    ].join('\n');
    const { text: redacted, redactedCount } = redactSecrets(text);
    const lines = redacted.split('\n');
    expect(redactedCount).toBe(2);
    expect(lines).toHaveLength(7);
    expect(lines[0]).toBe('linea1');
    expect(lines[3]).toBe('linea4');
    expect(lines[6]).toBe('linea7');
    expect(redacted).not.toContain('syntheticBearerValue123456');
    expect(redacted).not.toContain('syntheticBareSecretValue1234');
  });

  it('should handle multiple secrets in one text', () => {
    const text = `
api_key = "sk-abcdefghijklmnopqrstuvwxyz123456"
password = "mypassword123456"
-----BEGIN RSA PRIVATE KEY-----
KEY
-----END RSA PRIVATE KEY-----
`;
    const { text: redacted, redactedCount } = redactSecrets(text);
    // redactedCount varies (3-4) due to overlapping PEM regexes
    expect(redactedCount).toBeGreaterThanOrEqual(3);
    expect(redacted.split('[REDACTED_SECRET]').length - 1).toBeGreaterThanOrEqual(3);
  });
});

describe('buildAuditPreview with extra fields', () => {
  const mockScan: ProjectScan = {
    projectPath: '/test',
    projectName: 'test-project',
    treeHash: 'abc123',
    files: [],
    readme: '# Test',
    readmePath: 'README.md',
    excludedSensitiveCount: 2,
    totalFilesScanned: 10,
  };

  it('should populate all AuditPreview fields including new ones', () => {
    const preview = buildAuditPreview(
      mockScan,
      ['src/main.ts'],
      ['src/utils.ts'],
      ['src/core.ts'],
      5000,
      {
        redactedSecretCount: 3,
        payloadTree: 'tree...',
        payloadReadme: 'readme...',
        payloadIndex: 'index...',
        payloadExcerpts: 'excerpts...',
      }
    );

    expect(preview.projectName).toBe('test-project');
    expect(preview.treeHash).toBe('abc123');
    expect(preview.excerptFiles).toEqual(['src/main.ts']);
    expect(preview.referenceFiles).toEqual(['src/utils.ts']);
    expect(preview.excludedSensitiveCount).toBe(2);
    expect(preview.redactedSecretCount).toBe(3);
    expect(preview.estimatedChars).toBe(5000);
    expect(preview.estimatedTokens).toBe(1250);
    expect(preview.coreModules).toEqual(['src/core.ts']);
    expect(preview.payloadTree).toBe('tree...');
    expect(preview.payloadReadme).toBe('readme...');
    expect(preview.payloadIndex).toBe('index...');
    expect(preview.payloadExcerpts).toBe('excerpts...');
  });

  it('should default extra fields to empty strings/zero', () => {
    const preview = buildAuditPreview(mockScan, [], [], [], 100);
    expect(preview.redactedSecretCount).toBe(0);
    expect(preview.payloadTree).toBe('');
    expect(preview.payloadReadme).toBe('');
    expect(preview.payloadIndex).toBe('');
    expect(preview.payloadExcerpts).toBe('');
  });
});

describe('mistral-client buildUserPrompt customInstructions', () => {
  const baseParams = {
    projectName: 'demo',
    treeText: 'src/main.ts',
    readme: null,
    sourceFilesText: 'src/main.ts',
  };

  it('should include INSTRUCCIONES PERSONALIZADAS when customInstructions are passed', () => {
    const prompt = buildUserPrompt({
      ...baseParams,
      customInstructions: '  Enfócate en src/ e ignora tests  ',
    });
    expect(prompt).toContain('INSTRUCCIONES PERSONALIZADAS');
    expect(prompt).toContain(
      '=== INSTRUCCIONES PERSONALIZADAS DEL USUARIO ===\nEnfócate en src/ e ignora tests\n\n'
    );
  });

  it('should omit INSTRUCCIONES PERSONALIZADAS when customInstructions are empty', () => {
    for (const customInstructions of ['', '   ', undefined]) {
      const prompt = buildUserPrompt({ ...baseParams, customInstructions });
      expect(prompt).not.toContain('INSTRUCCIONES PERSONALIZADAS');
    }
    expect(buildUserPrompt(baseParams)).not.toContain('INSTRUCCIONES PERSONALIZADAS');
  });

  it('should truncate customInstructions to 1000 chars', () => {
    const prompt = buildUserPrompt({
      ...baseParams,
      customInstructions: 'a'.repeat(1200),
    });
    expect(prompt).toContain('a'.repeat(1000));
    expect(prompt).not.toContain('a'.repeat(1001));
  });
});

describe('mistral-client subsystem wiki (Mejora 2)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const knownPaths = new Set(['src/main.ts', 'src/services/user.service.ts', 'src/db.ts']);

  const validGraph: ArchitectureGraph = {
    explanation: 'Subgrafo del subsistema de servicios que atiende usuarios y consulta la base de datos.',
    groups: [{ id: 'services', label: 'Services' }],
    nodes: [
      { id: 'user_service', label: 'User Service', groupId: 'services', shape: 'box', path: 'src/services/user.service.ts', summary: 'Lógica de usuarios' },
      { id: 'database', label: 'Database', groupId: 'services', shape: 'database', path: 'src/db.ts', summary: 'Base de datos' },
    ],
    edges: [
      { from: 'user_service', to: 'database', label: 'queries', style: 'solid', evidencePath: 'src/services/user.service.ts' },
    ],
  };

  const validMarkdown = [
    '# Services',
    '',
    '## Propósito',
    'Atiende usuarios.',
    '',
    '## Flujo interno paso a paso',
    '1. Recibe la petición.',
    '',
    '## Archivos clave',
    '- src/services/user.service.ts',
    '',
    '## Contratos/Dependencias',
    '- Base de datos.',
  ].join('\n');

  const validPayload = { markdown: `\n${validMarkdown}\n`, graph: validGraph };

  const wikiParams = {
    apiKey: 'test-key',
    model: 'mistral-large-latest',
    projectName: 'demo',
    groupLabel: 'Services',
    focusPaths: ['src/services/user.service.ts'],
    treeText: 'src/services/user.service.ts\nsrc/db.ts',
    sourceFilesText: 'src/services/user.service.ts: contenido',
    knownPaths,
  };

  function requestBodyAt(fetchMock: unknown, index: number) {
    const calls = (fetchMock as { mock: { calls: unknown[][] } }).mock.calls;
    const init = calls[index][1] as { body: string };
    return JSON.parse(init.body);
  }

  function mistralResponse(payload: unknown) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
      text: async () => '',
    };
  }

  it('should build user prompt with group, focus paths, tree and sources', () => {
    const prompt = buildSubsystemWikiUserPrompt(wikiParams);
    expect(prompt).toContain('Proyecto: demo');
    expect(prompt).toContain('Subsistema (drill-down): Services');
    expect(prompt).toContain('- src/services/user.service.ts');
    expect(prompt).toContain('=== ÁRBOL DE ARCHIVOS ===\nsrc/services/user.service.ts\nsrc/db.ts');
    expect(prompt).toContain('src/services/user.service.ts: contenido');
    expect(prompt).toContain('Propósito');
    expect(prompt).toContain('Flujo interno paso a paso');
    expect(prompt).toContain('Archivos clave');
    expect(prompt).toContain('Contratos/Dependencias');
    expect(prompt).toContain('~16 nodos');
  });

  it('should note missing focus paths in user prompt', () => {
    const prompt = buildSubsystemWikiUserPrompt({ ...wikiParams, focusPaths: [] });
    expect(prompt).toContain('Sin rutas focales explícitas');
  });

  it('should build system prompt requiring Spanish markdown sections and focused graph', () => {
    const prompt = buildSubsystemWikiSystemPrompt();
    expect(prompt).toContain('## Propósito');
    expect(prompt).toContain('## Flujo interno paso a paso');
    expect(prompt).toContain('## Archivos clave');
    expect(prompt).toContain('## Contratos/Dependencias');
    expect(prompt).toContain('español');
    expect(prompt).toContain('máx. ~16 nodos');
    expect(prompt).toContain('"markdown"');
    expect(prompt).toContain('"graph"');
  });

  it('should build json_schema { markdown, graph } reusing the graph schema', () => {
    const schema = buildSubsystemWikiJsonSchema() as {
      name: string;
      strict: boolean;
      schema: {
        required: string[];
        properties: { markdown: unknown; graph: { properties: Record<string, unknown> } };
      };
    };
    expect(schema.name).toBe('subsystem_wiki');
    expect(schema.strict).toBe(true);
    expect(schema.schema.required).toEqual(['markdown', 'graph']);
    expect(schema.schema.properties.markdown).toBeDefined();
    expect(Object.keys(schema.schema.properties.graph.properties).sort()).toEqual([
      'edges',
      'explanation',
      'groups',
      'nodes',
    ]);
  });

  it('should generate a valid wiki and strip unknown graph paths', async () => {
    const payloadWithBadPath = {
      markdown: validMarkdown,
      graph: {
        ...validGraph,
        nodes: validGraph.nodes.map((n, i) =>
          i === 0 ? { ...n, path: 'src/inventado.ts' } : n
        ),
      },
    };
    const fetchMock = vi.fn(async () => mistralResponse(payloadWithBadPath));
    vi.stubGlobal('fetch', fetchMock);
    const stages: string[] = [];

    const result = await generateSubsystemWiki({
      ...wikiParams,
      onStage: (stage) => stages.push(stage),
    });

    expect(result.markdown).toBe(validMarkdown);
    expect(result.graph.nodes[0].path).toBeNull();
    expect(result.graph.nodes[1].path).toBe('src/db.ts');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stages).toContain('compiling');
    const body = requestBodyAt(fetchMock, 0);
    expect(body.response_format.type).toBe('json_schema');
    expect(body.response_format.json_schema.name).toBe('subsystem_wiki');
    expect(body.messages[1].content).toContain('Subsistema (drill-down): Services');
  });

  it('should fall back to json_object when json_schema is rejected (400)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => 'bad schema' })
      .mockResolvedValueOnce(mistralResponse(validPayload));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateSubsystemWiki(wikiParams);

    expect(result.markdown).toBe(validMarkdown);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryBody = requestBodyAt(fetchMock, 1);
    expect(retryBody.response_format).toEqual({ type: 'json_object' });
  });

  it('should repair an invalid graph on the repair attempt', async () => {
    const invalidPayload = {
      markdown: validMarkdown,
      graph: { ...validGraph, nodes: [...validGraph.nodes, validGraph.nodes[0]] },
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mistralResponse(invalidPayload))
      .mockResolvedValueOnce(mistralResponse(validPayload));
    vi.stubGlobal('fetch', fetchMock);
    const stages: string[] = [];

    const result = await generateSubsystemWiki({
      ...wikiParams,
      onStage: (stage) => stages.push(stage),
    });

    expect(result.graph.nodes).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(stages).toContain('repairing');
    const repairBody = requestBodyAt(fetchMock, 1);
    expect(repairBody.messages[1].content).toContain('INTENTO ANTERIOR FALLIDO');
    expect(repairBody.messages[1].content).toContain('ERRORES DE VALIDACIÓN');
    expect(repairBody.messages[1].content).toContain('Duplicate node id');
  });

  it('should repair an empty markdown on the repair attempt', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mistralResponse({ markdown: '   ', graph: validGraph }))
      .mockResolvedValueOnce(mistralResponse(validPayload));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateSubsystemWiki(wikiParams);

    expect(result.markdown).toBe(validMarkdown);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const repairBody = requestBodyAt(fetchMock, 1);
    expect(repairBody.messages[1].content).toContain('markdown:');
  });

  it('should throw after 3 attempts when the response is always invalid', async () => {
    const fetchMock = vi.fn(async () => mistralResponse({ markdown: '', graph: null }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateSubsystemWiki(wikiParams)).rejects.toThrow(
      'Failed to generate valid subsystem wiki after 3 attempts'
    );
    // 3 intentos x (llamada inicial + llamada de reparación)
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('should propagate AbortError without retrying', async () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    const fetchMock = vi.fn(async () => {
      throw abortError;
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateSubsystemWiki(wikiParams)).rejects.toThrow('aborted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('sequence-diagram normalizeFlowKey', () => {
  it('lowercases, strips accents and collapses separators', () => {
    expect(normalizeFlowKey('Flujo de Autenticación: Login!')).toBe('flujo-de-autenticacion-login');
    expect(normalizeFlowKey('  Mi  Flujo___de--Pago  ')).toBe('mi-flujo-de-pago');
    expect(normalizeFlowKey('Niño café')).toBe('nino-cafe');
  });

  it('truncates to 64 chars without trailing hyphen', () => {
    const key = normalizeFlowKey('a'.repeat(100));
    expect(key).toBe('a'.repeat(64));
    expect(key.length).toBeLessThanOrEqual(64);
    const withHyphenAtBoundary = normalizeFlowKey(`${'a'.repeat(63)}-${'b'.repeat(10)}`);
    expect(withHyphenAtBoundary).toBe('a'.repeat(63));
    expect(withHyphenAtBoundary.endsWith('-')).toBe(false);
  });

  it('returns empty string for empty or punctuation-only queries', () => {
    expect(normalizeFlowKey('')).toBe('');
    expect(normalizeFlowKey('   ')).toBe('');
    expect(normalizeFlowKey('¡¿?! ***')).toBe('');
  });
});

describe('sequence-diagram selectFilesForFlow', () => {
  const files: FileEntry[] = [
    { path: 'src/main.ts', size: 1000, isDir: false },
    { path: 'src/auth/login.ts', size: 1000, isDir: false },
    { path: 'src/auth/session.ts', size: 1000, isDir: false },
    { path: 'src/services/user.service.ts', size: 1000, isDir: false },
    { path: 'src/utils/helpers.ts', size: 1000, isDir: false },
    { path: 'src/auth', size: 0, isDir: true },
    { path: 'tests/auth.test.ts', size: 1000, isDir: false },
    { path: '.env', size: 100, isDir: false },
    { path: 'node_modules/auth/index.js', size: 1000, isDir: false },
  ];

  it('ranks token matches first and excludes noise/sensitive/dirs', () => {
    const result = selectFilesForFlow('flujo de login y session', files, null);
    expect(result.length).toBeLessThanOrEqual(12);
    expect(['src/auth/login.ts', 'src/auth/session.ts']).toContain(result[0]);
    expect(result).toContain('src/auth/login.ts');
    expect(result).toContain('src/auth/session.ts');
    expect(result).not.toContain('tests/auth.test.ts');
    expect(result).not.toContain('.env');
    expect(result).not.toContain('node_modules/auth/index.js');
    expect(result).not.toContain('src/auth');
    // Entrypoint gets a small bonus but does not beat real token matches.
    if (result.includes('src/main.ts')) {
      expect(result.indexOf('src/main.ts')).toBeGreaterThan(result.indexOf('src/auth/login.ts'));
    }
  });

  it('boosts files referenced by matching graph nodes', () => {
    const graph: ArchitectureGraph = {
      explanation: 'Grafo de ejemplo para autenticación.',
      groups: [{ id: 'auth', label: 'Auth' }],
      nodes: [
        {
          id: 'auth_service',
          label: 'Auth Service',
          groupId: 'auth',
          shape: 'box',
          path: 'src/utils/helpers.ts',
          summary: 'Gestiona el login y la autenticación de usuarios',
        },
      ],
      edges: [],
    };
    const result = selectFilesForFlow('login', files, graph);
    expect(result).toContain('src/utils/helpers.ts');
    expect(result).toContain('src/auth/login.ts');
  });

  it('caps at 12 and ignores tokens shorter than 3 chars', () => {
    const manyFiles: FileEntry[] = Array.from({ length: 20 }, (_, i) => ({
      path: `src/flow${i}/step.ts`,
      size: 100,
      isDir: false,
    }));
    const result = selectFilesForFlow('flujo step', manyFiles, null);
    expect(result.length).toBe(12);
    expect(selectFilesForFlow('a io de', files, null)).toEqual(
      expect.arrayContaining(['src/main.ts'])
    );
  });
});

describe('sequence-diagram validateAndCleanSequence', () => {
  const knownPaths = new Set(['src/main.ts', 'src/auth/login.ts', 'src/auth/session.ts']);

  const validSequence: SequenceDiagram = {
    title: 'Flujo de login',
    summary: 'El usuario inicia sesión y el sistema valida sus credenciales.',
    participants: [
      { id: 'usuario', label: 'Usuario', path: null },
      { id: 'api', label: 'API', path: 'src/main.ts' },
      { id: 'auth', label: 'Auth', path: 'src/auth/login.ts' },
    ],
    steps: [
      { from: 'usuario', to: 'api', message: 'POST /login', style: 'solid', evidencePath: 'src/main.ts' },
      { from: 'api', to: 'auth', message: 'valida credenciales', style: 'solid', evidencePath: 'src/auth/login.ts' },
      { from: 'auth', to: 'api', message: 'token de sesión', style: 'dashed', evidencePath: null },
    ],
  };

  it('should validate a correct sequence', () => {
    const result = validateAndCleanSequence(validSequence, knownPaths);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sequence.participants).toHaveLength(3);
      expect(result.sequence.steps).toHaveLength(3);
      expect(result.strippedPaths).toEqual([]);
    }
  });

  it('should reject duplicate participant IDs', () => {
    const bad = {
      ...validSequence,
      participants: [...validSequence.participants, validSequence.participants[0]],
    };
    const result = validateAndCleanSequence(bad, knownPaths);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.includes('Duplicate participant id'))).toBe(true);
    }
  });

  it('should reject steps referencing non-existent participants', () => {
    const bad = {
      ...validSequence,
      steps: [
        { from: 'fantasma', to: 'api', message: 'hola', style: 'solid' as const, evidencePath: null },
      ],
    };
    const result = validateAndCleanSequence(bad, knownPaths);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.includes('non-existent from participant'))).toBe(true);
    }
  });

  it('should strip non-existent participant paths and evidence paths without failing', () => {
    const withBadPaths: SequenceDiagram = {
      ...validSequence,
      participants: validSequence.participants.map((p, i) =>
        i === 1 ? { ...p, path: 'src/inventado.ts' } : p
      ),
      steps: validSequence.steps.map((s, i) =>
        i === 0 ? { ...s, evidencePath: 'src/falso.ts' } : s
      ),
    };
    const result = validateAndCleanSequence(withBadPaths, knownPaths);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sequence.participants[1].path).toBeNull();
      expect(result.sequence.steps[0].evidencePath).toBeNull();
      expect(result.strippedPaths.some((s) => s.includes('participant.api.path'))).toBe(true);
      expect(result.strippedPaths.some((s) => s.includes('evidencePath'))).toBe(true);
    }
  });

  it('should reject sequences violating schema bounds', () => {
    const tooFew = validateAndCleanSequence(
      { ...validSequence, participants: validSequence.participants.slice(0, 1), steps: [] },
      knownPaths
    );
    expect(tooFew.ok).toBe(false);
    const badId = validateAndCleanSequence(
      {
        ...validSequence,
        participants: [
          { id: 'Usuario!', label: 'Usuario', path: null },
          { id: 'api', label: 'API', path: null },
        ],
      },
      knownPaths
    );
    expect(badId.ok).toBe(false);
  });
});

describe('sequence-diagram compileSequenceToMermaid', () => {
  const sampleSequence: SequenceDiagram = {
    title: 'Flujo de login',
    summary: 'Login.',
    participants: [
      { id: 'usuario', label: 'Usuario', path: null },
      { id: 'api', label: 'API', path: 'src/main.ts' },
      { id: 'auth', label: 'Auth Service', path: 'src/auth/login.ts' },
    ],
    steps: [
      { from: 'usuario', to: 'api', message: 'POST /login', style: 'solid', evidencePath: null },
      { from: 'api', to: 'auth', message: 'valida credenciales', style: 'solid', evidencePath: null },
      { from: 'auth', to: 'api', message: 'token de sesión', style: 'dashed', evidencePath: null },
    ],
  };

  it('should compile deterministically to sequenceDiagram mermaid', () => {
    const mermaid = compileSequenceToMermaid(sampleSequence);
    expect(mermaid).toBe(
      [
        'sequenceDiagram',
        '  autonumber',
        '  participant usuario as Usuario',
        '  participant api as API',
        '  participant auth as Auth Service',
        '  usuario->>api: POST /login',
        '  api->>auth: valida credenciales',
        '  auth-->>api: token de sesión',
      ].join('\n')
    );
    expect(compileSequenceToMermaid(sampleSequence)).toBe(mermaid);
  });

  it('should sanitize :, ;, #, quotes and newlines so mermaid never breaks', () => {
    const dirty: SequenceDiagram = {
      ...sampleSequence,
      participants: [
        { id: 'usuario', label: 'Usuario: "admin"; #1\nroot', path: null },
        { id: 'api', label: "API `prime` \\tmp", path: null },
      ],
      steps: [
        {
          from: 'usuario',
          to: 'api',
          message: 'envía: datos; #tag "secreto"\nsegunda línea',
          style: 'solid',
          evidencePath: null,
        },
      ],
    };
    const mermaid = compileSequenceToMermaid(dirty);
    const lines = mermaid.split('\n');
    // Una línea por sentencia: los saltos dentro del texto no crean líneas nuevas.
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      expect(line).not.toContain(';');
      expect(line).not.toContain('#');
      expect(line).not.toContain('"');
      expect(line).not.toContain('`');
    }
    const stepLine = lines.find((l) => l.includes('->>'))!;
    // El único `:` de la línea de step es el separador from->>to: message.
    expect(stepLine.split(':')).toHaveLength(2);
    expect(stepLine).toContain('envía datos');
    expect(mermaid).toContain('participant usuario as Usuario admin 1 root');
  });
});

describe('sequence-diagram generateSequenceDiagram', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const knownPaths = new Set(['src/main.ts', 'src/auth/login.ts']);

  const validSequence: SequenceDiagram = {
    title: 'Flujo de login',
    summary: 'El usuario inicia sesión y el sistema valida sus credenciales.',
    participants: [
      { id: 'usuario', label: 'Usuario', path: null },
      { id: 'api', label: 'API', path: 'src/main.ts' },
      { id: 'auth', label: 'Auth', path: 'src/auth/login.ts' },
    ],
    steps: [
      { from: 'usuario', to: 'api', message: 'POST /login', style: 'solid', evidencePath: 'src/main.ts' },
      { from: 'api', to: 'auth', message: 'valida credenciales', style: 'solid', evidencePath: 'src/auth/login.ts' },
    ],
  };

  const seqParams = {
    apiKey: 'test-key',
    model: 'mistral-large-latest',
    projectName: 'demo',
    query: 'flujo de login',
    graphSummary: 'Resumen del grafo de ejemplo.',
    treeText: 'src/main.ts\nsrc/auth/login.ts',
    sourceFilesText: 'src/auth/login.ts: login handler',
    knownPaths,
  };

  function requestBodyAt(fetchMock: unknown, index: number) {
    const calls = (fetchMock as { mock: { calls: unknown[][] } }).mock.calls;
    const init = calls[index][1] as { body: string };
    return JSON.parse(init.body);
  }

  function mistralResponse(payload: unknown) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
      text: async () => '',
    };
  }

  it('should generate a valid sequence and strip unknown paths', async () => {
    const payloadWithBadPath = {
      ...validSequence,
      participants: validSequence.participants.map((p, i) =>
        i === 1 ? { ...p, path: 'src/inventado.ts' } : p
      ),
    };
    const fetchMock = vi.fn(async () => mistralResponse(payloadWithBadPath));
    vi.stubGlobal('fetch', fetchMock);
    const stages: string[] = [];

    const result = await generateSequenceDiagram({
      ...seqParams,
      onStage: (stage) => stages.push(stage),
    });

    expect(result.title).toBe('Flujo de login');
    expect(result.participants[1].path).toBeNull();
    expect(result.participants[2].path).toBe('src/auth/login.ts');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stages).toContain('compiling');
    const body = requestBodyAt(fetchMock, 0);
    expect(body.response_format.type).toBe('json_schema');
    expect(body.response_format.json_schema.name).toBe('sequence_diagram');
    expect(body.response_format.json_schema.schema.required).toEqual([
      'title',
      'summary',
      'participants',
      'steps',
    ]);
    expect(body.messages[1].content).toContain('FLUJO SOLICITADO');
    expect(body.messages[1].content).toContain('flujo de login');
    expect(body.messages[1].content).toContain('Resumen del grafo de ejemplo.');
  });

  it('should fall back to json_object when json_schema is rejected (400)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 400, text: async () => 'bad schema' })
      .mockResolvedValueOnce(mistralResponse(validSequence));
    vi.stubGlobal('fetch', fetchMock);

    const result = await generateSequenceDiagram(seqParams);

    expect(result.participants).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestBodyAt(fetchMock, 1).response_format).toEqual({ type: 'json_object' });
  });

  it('should repair an invalid sequence on the repair attempt', async () => {
    const invalidPayload = {
      ...validSequence,
      participants: [...validSequence.participants, validSequence.participants[0]],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mistralResponse(invalidPayload))
      .mockResolvedValueOnce(mistralResponse(validSequence));
    vi.stubGlobal('fetch', fetchMock);
    const stages: string[] = [];

    const result = await generateSequenceDiagram({
      ...seqParams,
      onStage: (stage) => stages.push(stage),
    });

    expect(result.participants).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(stages).toContain('repairing');
    const repairBody = requestBodyAt(fetchMock, 1);
    expect(repairBody.messages[1].content).toContain('INTENTO ANTERIOR FALLIDO');
    expect(repairBody.messages[1].content).toContain('ERRORES DE VALIDACIÓN');
    expect(repairBody.messages[1].content).toContain('Duplicate participant id');
  });

  it('should throw after 3 attempts when the response is always invalid', async () => {
    const fetchMock = vi.fn(async () => mistralResponse({ title: '', participants: [], steps: [] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateSequenceDiagram(seqParams)).rejects.toThrow(
      'Failed to generate valid sequence diagram after 3 attempts'
    );
    // 3 intentos x (llamada inicial + llamada de reparación)
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('should propagate AbortError without retrying', async () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    const fetchMock = vi.fn(async () => {
      throw abortError;
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateSequenceDiagram(seqParams)).rejects.toThrow('aborted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});