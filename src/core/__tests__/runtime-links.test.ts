import { describe, expect, it } from 'vitest';
import { runtimeLinks } from '../runtime-links';
import { runtimeCandidates } from '../graph-bridges';

const script = { fromPath: 'pyproject.toml', toPath: 'backend.py', kind: 'spawn' as const, line: 2 };
const manifest = '[project.scripts]\nrun-api = "backend:main"';
const rust = (code: string) => runtimeLinks({'pyproject.toml': manifest, 'src/main.rs': code}, ['backend.py'], [script]);

describe('fronteras de ejecución', () => {
  it('resuelve solo el ejecutable declarado y no sus argumentos', () => {
    expect(rust('Command::new("run-api")')).toMatchObject([{fromPath: 'src/main.rs', toPath: 'backend.py', kind: 'spawn'}]);
    expect(rust('Command::new("other").arg("run-api")')).toEqual([]);
    expect(rust('// Command::new("run-api")')).toEqual([]);
    expect(rust('let doc = r#"Command::new("run-api")"#;')).toEqual([]);
    expect(rust('fn launch() { Config { program: "uv".into(), args: ["run", "--quiet", "--python", VERSION, "run-api"] } }')).toHaveLength(1);
    expect(rust('fn launch() { Config { program: "uv".into(), args: ["run", "other", "run-api"] } }')).toHaveLength(0);
  });

  it('no resuelve dos scripts homónimos de manifiestos distintos', () => {
    const files = {'pyproject.toml': manifest, 'sub/pyproject.toml': manifest, 'src/main.rs': 'Command::new("run-api")'};
    expect(runtimeLinks(files, [], [script, {...script, fromPath:'sub/pyproject.toml', toPath:'sub/backend.py'}])).toEqual([]);
  });

  it('solo vincula submódulos existentes con un paquete nativo inequívoco', () => {
    const ffi = { fromPath: 'pkg/__init__.py', toPath: 'src/lib.rs', kind: 'ffi' as const };
    const paths = [ffi.fromPath, 'pkg/client.py', 'pkg/runtime.py'];
    const files = {'main.py':'from pkg.client import api'};
    expect(runtimeCandidates(paths)).toContain(ffi.fromPath);
    expect(runtimeLinks(files, paths, [ffi])).toMatchObject([{fromPath:'main.py',toPath:ffi.fromPath}]);
    expect(runtimeLinks(files, [...paths,'other/pkg/__init__.py'], [ffi])).toEqual([]);
    expect(runtimeLinks(files, [ffi.fromPath], [ffi])).toEqual([]);
  });
});

it('no confunde la clave de una tabla inline con un ejecutable', () => {
  const files = {'pyproject.toml': '[project]\nscripts = { api = "backend:main" }', 'main.rs': 'Command::new("scripts")'};
  expect(runtimeLinks(files, ['backend.py'], [script])).toEqual([]);
});

it('descarta imports de ejemplo dentro de docstrings de Python', () => {
  const ffi = { fromPath: 'pkg/__init__.py', toPath: 'src/lib.rs', kind: 'ffi' as const };
  const files = {'main.py': '"""Ejemplo\nfrom pkg.client import api\n"""'};
  expect(runtimeLinks(files, [ffi.fromPath, 'pkg/client.py'], [ffi])).toEqual([]);
});
