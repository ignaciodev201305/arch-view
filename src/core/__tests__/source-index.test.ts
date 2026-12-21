import { describe, it, expect } from 'vitest';
import { buildSourceIndex, type DetectedRelation } from '../source-index';

describe('source-index Java', () => {
  it('resuelve imports normales contra paquetes locales e ignora stdlib', () => {
    const files: Record<string, string> = {
      'src/main/java/com/example/App.java':
        'package com.example;\n' +
        'import com.example.service.UserService;\n' +
        'import java.util.List;\n' +
        'import java.util.ArrayList;\n' +
        'public class App {}\n',
      'src/main/java/com/example/service/UserService.java':
        'package com.example.service;\npublic class UserService {}\n',
      'src/main/java/com/example/service/OrderService.java':
        'package com.example.service;\npublic class OrderService {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/main/java/com/example/App.java']).toEqual([
      'src/main/java/com/example/service/UserService.java',
    ]);
    expect(result.inboundCounts['src/main/java/com/example/service/UserService.java']).toBe(1);
    expect(result.inboundCounts['src/main/java/com/example/service/OrderService.java'] || 0).toBe(0);
    expect(result.coreModules).toContain('src/main/java/com/example/service/UserService.java');
    expect(result.indexText).toContain('src/main/java/com/example/App.java');
  });

  it('resuelve wildcard de paquete a todos los archivos del paquete', () => {
    const files: Record<string, string> = {
      'src/main/java/com/example/web/Controller.java':
        'package com.example.web;\nimport com.example.service.*;\nimport java.util.*;\npublic class Controller {}\n',
      'src/main/java/com/example/service/UserService.java':
        'package com.example.service;\npublic class UserService {}\n',
      'src/main/java/com/example/service/OrderService.java':
        'package com.example.service;\npublic class OrderService {}\n',
      'src/main/java/com/example/service/sub/Nested.java':
        'package com.example.service.sub;\npublic class Nested {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const refs = result.referencesByFile['src/main/java/com/example/web/Controller.java'];

    expect(refs).toContain('src/main/java/com/example/service/UserService.java');
    expect(refs).toContain('src/main/java/com/example/service/OrderService.java');
    expect(refs).not.toContain('src/main/java/com/example/service/sub/Nested.java');
    expect(refs).toHaveLength(2);
  });

  it('resuelve imports static y static wildcard a la clase contenedora', () => {
    const files: Record<string, string> = {
      'src/main/java/com/example/A.java':
        'package com.example;\nimport static com.example.Util.helpers;\npublic class A {}\n',
      'src/main/java/com/example/B.java':
        'package com.example;\nimport static com.example.Util.*;\npublic class B {}\n',
      'src/main/java/com/example/Util.java':
        'package com.example;\npublic class Util { public static Object helpers() { return null; } }\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/main/java/com/example/A.java']).toContain(
      'src/main/java/com/example/Util.java'
    );
    expect(result.referencesByFile['src/main/java/com/example/B.java']).toContain(
      'src/main/java/com/example/Util.java'
    );
    expect(result.inboundCounts['src/main/java/com/example/Util.java']).toBe(2);
  });

  it('resuelve clases anidadas descartando segmentos finales', () => {
    const files: Record<string, string> = {
      'src/main/java/com/example/App.java':
        'package com.example;\nimport com.example.Outer.Inner;\npublic class App {}\n',
      'src/main/java/com/example/Outer.java':
        'package com.example;\npublic class Outer { public static class Inner {} }\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/main/java/com/example/App.java']).toContain(
      'src/main/java/com/example/Outer.java'
    );
  });

  it('resuelve por declaración de paquete aunque el path no siga la convención', () => {
    const files: Record<string, string> = {
      'src/main/java/com/example/App.java':
        'package com.example;\nimport com.example.Foo;\npublic class App {}\n',
      'lib/Foo.java': 'package com.example;\npublic class Foo {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/main/java/com/example/App.java']).toContain('lib/Foo.java');
  });

  it('resuelve por sufijo de path cuando el destino no fue leído', () => {
    const files: Record<string, string> = {
      'src/main/java/com/example/App.java':
        'package com.example;\nimport com.example.service.Repo;\npublic class App {}\n',
    };
    const allPaths = [
      'src/main/java/com/example/App.java',
      'src/main/java/com/example/service/Repo.java',
    ];
    const result = buildSourceIndex(files, allPaths);

    expect(result.referencesByFile['src/main/java/com/example/App.java']).toContain(
      'src/main/java/com/example/service/Repo.java'
    );
    expect(result.inboundCounts['src/main/java/com/example/service/Repo.java']).toBe(1);
  });
});

describe('source-index C#', () => {
  it('resuelve using de namespace contra los archivos que lo declaran e ignora System', () => {
    const files: Record<string, string> = {
      'src/Program.cs':
        'using System;\nusing System.Collections.Generic;\nusing MyApp.Services;\nclass Program {}\n',
      'src/Services/UserService.cs':
        'namespace MyApp.Services;\npublic class UserService {}\n',
      'src/Services/OrderService.cs':
        'namespace MyApp.Services { public class OrderService {} }\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const refs = result.referencesByFile['src/Program.cs'];

    expect(refs).toContain('src/Services/UserService.cs');
    expect(refs).toContain('src/Services/OrderService.cs');
    expect(refs).toHaveLength(2);
    expect(result.inboundCounts['src/Services/UserService.cs']).toBe(1);
  });

  it('resuelve using por convención de carpetas cuando no hay namespace declarado', () => {
    const files: Record<string, string> = {
      'src/Program.cs': 'using Legacy.Data;\nclass Program {}\n',
      'Legacy/Data/Db.cs': 'public class Db {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/Program.cs']).toContain('Legacy/Data/Db.cs');
  });

  it('resuelve alias y using static a la clase destino', () => {
    const files: Record<string, string> = {
      'src/Program.cs':
        'using UserSvc = MyApp.Services.UserService;\nusing static MyApp.Util.MathHelper;\nclass Program {}\n',
      'src/Services/UserService.cs':
        'namespace MyApp.Services;\npublic class UserService {}\n',
      'src/Util/MathHelper.cs':
        'namespace MyApp.Util;\npublic static class MathHelper { public static int Round(double d) => 0; }\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const refs = result.referencesByFile['src/Program.cs'];

    expect(refs).toContain('src/Services/UserService.cs');
    expect(refs).toContain('src/Util/MathHelper.cs');
    expect(refs).toHaveLength(2);
  });

  it('resuelve global using y refleja inboundCounts/coreModules reales', () => {
    const files: Record<string, string> = {
      'src/Program.cs': 'using MyApp.Services;\nclass Program {}\n',
      'src/Worker.cs': 'global using MyApp.Services;\nclass Worker {}\n',
      'src/Services/UserService.cs':
        'namespace MyApp.Services;\npublic class UserService {}\n',
      'src/Services/OrderService.cs':
        'namespace MyApp.Services;\npublic class OrderService {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/Worker.cs']).toContain('src/Services/UserService.cs');
    expect(result.inboundCounts['src/Services/UserService.cs']).toBe(2);
    expect(result.inboundCounts['src/Services/OrderService.cs']).toBe(2);
    expect(result.coreModules).toContain('src/Services/UserService.cs');
  });

  it('ignora namespaces externos sin archivos locales', () => {
    const files: Record<string, string> = {
      'src/Program.cs':
        'using System;\nusing System.Linq;\nusing Microsoft.Extensions.DependencyInjection;\nusing Newtonsoft.Json;\nclass Program {}\n',
      'src/Other.cs': 'class Other {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/Program.cs']).toBeUndefined();
    expect(Object.keys(result.inboundCounts)).toHaveLength(0);
  });
});

describe('source-index Go', () => {
  it('resuelve imports del módulo vía go.mod e ignora stdlib', () => {
    const files: Record<string, string> = {
      'go.mod': 'module example.com/myapp\n\ngo 1.22\n',
      'main.go':
        'package main\nimport (\n\t"fmt"\n\t"example.com/myapp/internal/user"\n)\nfunc main() { fmt.Println(user.X) }\n',
      'worker.go':
        'package main\nimport "example.com/myapp/internal/user"\nvar _ = user.Y\n',
      'internal/user/user.go': 'package user\nvar X = 1\n',
      'internal/user/admin.go': 'package user\nvar Y = 2\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['main.go']).toContain('internal/user/user.go');
    expect(result.referencesByFile['main.go']).toContain('internal/user/admin.go');
    expect(result.referencesByFile['main.go']).toHaveLength(2);
    expect(result.inboundCounts['internal/user/user.go']).toBe(2);
    expect(result.inboundCounts['internal/user/admin.go']).toBe(2);
    expect(result.coreModules).toContain('internal/user/user.go');
  });

  it('resuelve bloques import con alias, blank y dot', () => {
    const files: Record<string, string> = {
      'go.mod': 'module example.com/myapp\n',
      'cmd/main.go':
        'package main\nimport (\n' +
        '\talias "example.com/myapp/internal/user"\n' +
        '\t_ "example.com/myapp/internal/db"\n' +
        '\t. "example.com/myapp/internal/cache"\n' +
        '\t"net/http"\n' +
        ')\nvar _, _, _ = alias.X, http.MethodGet, 1\n',
      'internal/user/user.go': 'package user\nvar X = 1\n',
      'internal/db/db.go': 'package db\nvar Conn = 1\n',
      'internal/cache/cache.go': 'package cache\nvar Hit = 1\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const refs = result.referencesByFile['cmd/main.go'];

    expect(refs).toContain('internal/user/user.go');
    expect(refs).toContain('internal/db/db.go');
    expect(refs).toContain('internal/cache/cache.go');
    expect(refs).toHaveLength(3);
  });

  it('resuelve por sufijo de directorio cuando no hay go.mod leído', () => {
    const files: Record<string, string> = {
      'main.go': 'package main\nimport "example.com/myapp/internal/user"\nvar _ = user.X\n',
      'internal/user/user.go': 'package user\nvar X = 1\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['main.go']).toContain('internal/user/user.go');
    expect(result.inboundCounts['internal/user/user.go']).toBe(1);
  });

  it('no confunde paquetes externos con carpetas locales de un segmento', () => {
    const files: Record<string, string> = {
      'main.go': 'package main\nimport "github.com/google/uuid"\nvar _ = uuid.New\n',
      'uuid/uuid.go': 'package uuid\nvar New = 1\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['main.go']).toBeUndefined();
  });

  it('ignora imports comentados', () => {
    const files: Record<string, string> = {
      'go.mod': 'module example.com/myapp\n',
      'main.go':
        'package main\n// import "example.com/myapp/internal/user"\nfunc main() {}\n',
      'internal/user/user.go': 'package user\nvar X = 1\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['main.go']).toBeUndefined();
  });

  it('resuelve imports relativos legacy ./', () => {
    const files: Record<string, string> = {
      'cmd/main.go': 'package main\nimport "./helper"\nvar _ = helper.X\n',
      'cmd/helper/helper.go': 'package helper\nvar X = 1\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['cmd/main.go']).toContain('cmd/helper/helper.go');
  });
});

describe('source-index Rust', () => {
  it('resuelve mod foo;, mod con mod.rs y use crate:: con ítem final', () => {
    const files: Record<string, string> = {
      'src/main.rs': 'mod app;\nmod store;\nuse crate::services::user::UserService;\nfn main() {}\n',
      'src/app.rs': 'pub fn app() {}\n',
      'src/store/mod.rs': 'pub fn store() {}\n',
      'src/services/mod.rs': 'pub mod user;\n',
      'src/services/user.rs': 'pub struct UserService;\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const refs = result.referencesByFile['src/main.rs'];

    expect(refs).toContain('src/app.rs');
    expect(refs).toContain('src/store/mod.rs');
    expect(refs).toContain('src/services/user.rs');
    expect(result.referencesByFile['src/services/mod.rs']).toContain('src/services/user.rs');
    expect(result.inboundCounts['src/services/user.rs']).toBe(2);
  });

  it('aplica las reglas 2018: mod en un archivo regular vive bajo su carpeta', () => {
    const files: Record<string, string> = {
      'src/main.rs': 'mod app;\nfn main() {}\n',
      'src/app.rs': 'mod services;\n',
      'src/app/services.rs': 'pub fn services() {}\n',
      'src/services/mod.rs': 'pub fn legacy() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/app.rs']).toContain('src/app/services.rs');
    expect(result.referencesByFile['src/app.rs']).not.toContain('src/services/mod.rs');
  });

  it('resuelve grupos use crate::{a, b} y glob', () => {
    const files: Record<string, string> = {
      'src/main.rs': 'use crate::services::{user, order};\nuse crate::util::*;\nfn main() {}\n',
      'src/services/user.rs': 'pub struct UserService;\n',
      'src/services/order.rs': 'pub struct OrderService;\n',
      'src/util.rs': 'pub fn helper() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const refs = result.referencesByFile['src/main.rs'];

    expect(refs).toContain('src/services/user.rs');
    expect(refs).toContain('src/services/order.rs');
    expect(refs).toContain('src/util.rs');
  });

  it('resuelve use super::, super::super:: y self::', () => {
    const files: Record<string, string> = {
      'src/lib.rs': 'pub mod services;\npub mod util;\npub mod app;\n',
      'src/services/mod.rs': 'pub mod user;\npub mod config;\n',
      'src/services/user.rs':
        'use super::config::Config;\nuse super::super::util::helper;\n',
      'src/services/config.rs': 'pub struct Config;\n',
      'src/util.rs': 'pub fn helper() {}\n',
      'src/app.rs': 'use self::inner::thing;\npub mod inner;\n',
      'src/app/inner.rs': 'pub fn thing() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/services/user.rs']).toContain('src/services/config.rs');
    expect(result.referencesByFile['src/services/user.rs']).toContain('src/util.rs');
    expect(result.referencesByFile['src/app.rs']).toContain('src/app/inner.rs');
    expect(result.referencesByFile['src/lib.rs']).toContain('src/services/mod.rs');
    expect(result.referencesByFile['src/lib.rs']).toContain('src/util.rs');
    expect(result.inboundCounts['src/util.rs']).toBe(2);
  });

  it('resuelve #[path = "..."] mod y no cuenta módulos inline', () => {
    const files: Record<string, string> = {
      'src/main.rs': '#[path = "custom.rs"]\nmod fancy;\nmod inline { pub fn x() {} }\nfn main() {}\n',
      'src/custom.rs': 'pub fn fancy() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/main.rs']).toContain('src/custom.rs');
    expect(result.referencesByFile['src/main.rs']).toHaveLength(1);
  });

  it('ignora use externos (std, crates de terceros)', () => {
    const files: Record<string, string> = {
      'src/main.rs':
        'use std::collections::HashMap;\nuse std::vec::Vec;\nuse serde::Serialize;\nfn main() {}\n',
      'src/other.rs': 'pub fn other() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/main.rs']).toBeUndefined();
    expect(Object.keys(result.inboundCounts)).toHaveLength(0);
  });
});

describe('source-index regresión TS/JS/Python', () => {
  it('sigue resolviendo imports de TypeScript y require de JS', () => {
    const files: Record<string, string> = {
      'src/main.ts': "import { foo } from './foo';\nimport { bar } from './bar';\nfoo(bar);\n",
      'src/foo.js': "const bar = require('./bar');\nmodule.exports = { foo: () => bar };\n",
      'src/bar.ts': 'export const bar = 1;\n',
      'src/foo.ts': 'export const foo = (x: unknown) => {};\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['src/main.ts']).toContain('src/foo.ts');
    expect(result.referencesByFile['src/main.ts']).toContain('src/bar.ts');
    expect(result.referencesByFile['src/foo.js']).toContain('src/bar.ts');
    expect(result.inboundCounts['src/bar.ts']).toBe(2);
  });

  it('sigue resolviendo imports de Python', () => {
    const files: Record<string, string> = {
      'main.py': 'import services.user\nfrom db import database\n',
      'services/user.py': 'from db import database\nclass UserService: pass\n',
      'db.py': 'database = {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.referencesByFile['main.py']).toContain('services/user.py');
    expect(result.referencesByFile['main.py']).toContain('db.py');
    // Un import absoluto de Python también se resuelve desde la raíz:
    // services/user.py referencia a db.py igual que main.py.
    expect(result.inboundCounts['db.py']).toBe(2);
  });
});

describe('source-index fase 4: Rust llamadas cualificadas', () => {
  it('resuelve una llamada crate:: sin use como kind call con línea', () => {
    const files: Record<string, string> = {
      'src/main.rs': 'fn main() {\n  crate::services::user::run();\n}\n',
      'src/services/user.rs': 'pub fn run() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const found: DetectedRelation | undefined = result.relations.find(
      (r) => r.fromPath === 'src/main.rs' && r.kind === 'call'
    );

    expect(found).toEqual({
      fromPath: 'src/main.rs',
      toPath: 'src/services/user.rs',
      kind: 'call',
      line: 2,
    });
    expect(result.referencesByFile['src/main.rs']).toContain('src/services/user.rs');
    expect(result.inboundCounts['src/services/user.rs']).toBe(1);
    expect(result.indexText).toContain('src/main.rs -> src/services/user.rs');
  });

  it('resuelve llamadas con turbofish y función asociada ::new()', () => {
    const files: Record<string, string> = {
      'src/main.rs':
        'fn main() { crate::services::user::run::<u32>(); }\nfn other() { crate::services::user::UserService::new(); }\n',
      'src/services/user.rs':
        'pub struct UserService;\nimpl UserService { pub fn new() -> Self { UserService } }\npub fn run<T>() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const calls = result.relations.filter((r) => r.fromPath === 'src/main.rs' && r.kind === 'call');

    expect(calls).toHaveLength(2);
    expect(calls.map((r) => r.line)).toEqual([1, 2]);
    expect(calls.every((r) => r.toPath === 'src/services/user.rs')).toBe(true);
  });

  it('resuelve el paquete local vibe_rs desde vibe/cli-rust/src/main.rs (Cargo.toml)', () => {
    const files: Record<string, string> = {
      'vibe/cli-rust/Cargo.toml': '[package]\nname = "vibe_rs"\nversion = "0.1.0"\n',
      'vibe/cli-rust/src/main.rs': 'fn main() {\n    vibe_rs::run_server::run();\n}\n',
      'vibe/cli-rust/src/lib.rs': 'pub mod run_server;\n',
      'vibe/cli-rust/src/run_server.rs': 'pub fn run() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.relations).toContainEqual({
      fromPath: 'vibe/cli-rust/src/main.rs',
      toPath: 'vibe/cli-rust/src/run_server.rs',
      kind: 'call',
      line: 2,
    });
  });

  it('resuelve vibe_rs::run_server::run sin Cargo.toml si el ítem está definido en el destino', () => {
    const files: Record<string, string> = {
      'vibe/cli-rust/src/main.rs': 'fn main() { vibe_rs::run_server::run(); }\n',
      'vibe/cli-rust/src/run_server.rs': 'pub fn run() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.relations).toContainEqual({
      fromPath: 'vibe/cli-rust/src/main.rs',
      toPath: 'vibe/cli-rust/src/run_server.rs',
      kind: 'call',
      line: 1,
    });
  });

  it('resuelve llamadas self:: y super:: al archivo local', () => {
    const files: Record<string, string> = {
      'src/lib.rs': 'pub mod services;\npub mod app;\n',
      'src/services/mod.rs': 'pub mod user;\n',
      'src/services/user.rs': 'pub fn go() { super::config::load(); }\n',
      'src/services/config.rs': 'pub fn load() {}\n',
      'src/app.rs': 'pub mod inner;\npub fn go() { self::inner::thing(); }\n',
      'src/app/inner.rs': 'pub fn thing() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.relations).toContainEqual({
      fromPath: 'src/services/user.rs',
      toPath: 'src/services/config.rs',
      kind: 'call',
      line: 1,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'src/app.rs',
      toPath: 'src/app/inner.rs',
      kind: 'call',
      line: 2,
    });
  });

  it('distingue module/import/call y no doble cuenta la llamada al destino ya importado', () => {
    const files: Record<string, string> = {
      'src/main.rs':
        'mod store;\nuse crate::services::user::UserService;\nfn main() { crate::services::user::run(); }\n',
      'src/store.rs': 'pub fn store() {}\n',
      'src/services/user.rs': 'pub struct UserService;\npub fn run() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const fromMain = result.relations.filter((r) => r.fromPath === 'src/main.rs');

    expect(fromMain).toContainEqual({
      fromPath: 'src/main.rs', toPath: 'src/store.rs', kind: 'module', line: 1,
    });
    expect(fromMain).toContainEqual({
      fromPath: 'src/main.rs', toPath: 'src/services/user.rs', kind: 'import', line: 2,
    });
    expect(fromMain).toContainEqual({
      fromPath: 'src/main.rs', toPath: 'src/services/user.rs', kind: 'call', line: 3,
    });
    expect(result.inboundCounts['src/services/user.rs']).toBe(1);
    expect(result.referencesByFile['src/main.rs']).toHaveLength(2);
  });

  it('no inventa llamadas externas, comentadas, en cadenas ni sin destino local', () => {
    const files: Record<string, string> = {
      'src/main.rs': [
        'use std::collections::HashMap;',
        'fn main() {',
        '  std::thread::park();',
        '  serde::de::value::run();',
        '  tokio::task::spawn(async {});',
        '  // crate::services::user::run();',
        '  let s = "crate::services::user::run()";',
        '  crate::missing::thing::nope();',
        '}',
        '',
      ].join('\n'),
      'src/services/user.rs': 'pub fn run() {}\n',
      // tokio::task::spawn resolvería a task.rs, pero spawn no está definido ahí.
      'src/task.rs': 'pub fn other() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.relations.filter((r) => r.fromPath === 'src/main.rs')).toEqual([]);
    expect(result.referencesByFile['src/main.rs']).toBeUndefined();
  });
});

describe('source-index fase 4: Python multilínea y reexports', () => {
  it('resuelve imports multilínea con paréntesis, backslash y múltiples por línea', () => {
    const files: Record<string, string> = {
      'main.py': [
        'from pkg.mod import (',
        '    Alpha,',
        '    Beta,',
        ')',
        'import pkg.other, \\',
        '    pkg.third',
        'import pkg.fourth, pkg.fifth',
        '',
      ].join('\n'),
      'pkg/mod.py': 'class Alpha: pass\nclass Beta: pass\n',
      'pkg/other.py': 'x = 1\n',
      'pkg/third.py': 'x = 1\n',
      'pkg/fourth.py': 'x = 1\n',
      'pkg/fifth.py': 'x = 1\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const fromMain = result.relations.filter((r) => r.fromPath === 'main.py');

    expect(fromMain).toContainEqual({ fromPath: 'main.py', toPath: 'pkg/mod.py', kind: 'import', line: 1 });
    expect(fromMain).toContainEqual({ fromPath: 'main.py', toPath: 'pkg/other.py', kind: 'import', line: 5 });
    expect(fromMain).toContainEqual({ fromPath: 'main.py', toPath: 'pkg/third.py', kind: 'import', line: 6 });
    expect(fromMain).toContainEqual({ fromPath: 'main.py', toPath: 'pkg/fourth.py', kind: 'import', line: 7 });
    expect(fromMain).toContainEqual({ fromPath: 'main.py', toPath: 'pkg/fifth.py', kind: 'import', line: 7 });
  });

  it('resuelve relativos, submódulos y reexports de __init__ resolubles', () => {
    const files: Record<string, string> = {
      'pkg/__init__.py': 'from .core import Thing\nfrom . import sibling\n',
      'pkg/core.py': 'class Thing: pass\n',
      'pkg/sibling.py': 'VALUE = 1\n',
      'pkg/sub/deep.py': 'from ..core import Thing\nfrom .. import sibling\n',
      'main.py':
        'from pkg import core\nfrom pkg import missing_name\nimport pkg.core as core_mod\n',
      'pkg/sub/__init__.py': '',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    // Reexport en el paquete: __init__ -> core / sibling (resoluble).
    expect(result.relations).toContainEqual({
      fromPath: 'pkg/__init__.py', toPath: 'pkg/core.py', kind: 'import', line: 1,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'pkg/__init__.py', toPath: 'pkg/sibling.py', kind: 'import', line: 2,
    });
    // Relativos de dos niveles desde pkg/sub/deep.py.
    expect(result.relations).toContainEqual({
      fromPath: 'pkg/sub/deep.py', toPath: 'pkg/core.py', kind: 'import', line: 1,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'pkg/sub/deep.py', toPath: 'pkg/sibling.py', kind: 'import', line: 2,
    });
    // `from pkg import core` carga el paquete y el submódulo core.
    expect(result.relations).toContainEqual({
      fromPath: 'main.py', toPath: 'pkg/core.py', kind: 'import', line: 1,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'main.py', toPath: 'pkg/__init__.py', kind: 'import', line: 1,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'main.py', toPath: 'pkg/core.py', kind: 'import', line: 3,
    });
    // Sin archivo para missing_name: ninguna relación inventada hacia él.
    expect(result.relations.some((r) => r.toPath.includes('missing'))).toBe(false);
  });

  it('ignora comentarios y módulos externos, y resuelve imports indentados', () => {
    const files: Record<string, string> = {
      'main.py':
        '# from pkg.mod import Alpha\nimport os\nimport nonexistent_pkg.mod\nfrom __future__ import annotations\n',
      'pkg/mod.py': 'class Alpha: pass\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    expect(result.relations.filter((r) => r.fromPath === 'main.py')).toEqual([]);

    const indented: Record<string, string> = {
      'main.py': 'def f():\n    from pkg.mod import Alpha\n    import pkg.other\n',
      'pkg/mod.py': 'class Alpha: pass\n',
      'pkg/other.py': 'x = 1\n',
    };
    const result2 = buildSourceIndex(indented, Object.keys(indented));
    expect(result2.relations).toContainEqual({
      fromPath: 'main.py', toPath: 'pkg/mod.py', kind: 'import', line: 2,
    });
    expect(result2.relations).toContainEqual({
      fromPath: 'main.py', toPath: 'pkg/other.py', kind: 'import', line: 3,
    });
  });
});

describe('source-index fase 4: TypeScript dinámico y alias', () => {
  it('resuelve import dinámico y require con literal completo, no interpolados', () => {
    const files: Record<string, string> = {
      'src/main.ts': [
        "const a = await import('./lazy');",
        'const b = await import(`./templ`);',
        "const name = 'lazy'; const c = await import(`./${name}`);",
        'const d = require(`./legacy`);',
        'const e = await import(`./dyn${name}`);',
        '',
      ].join('\n'),
      'src/lazy.ts': 'export default 1;\n',
      'src/templ.ts': 'export default 2;\n',
      'src/legacy.ts': 'export default 3;\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const fromMain = result.relations.filter((r) => r.fromPath === 'src/main.ts');

    expect(fromMain).toContainEqual({
      fromPath: 'src/main.ts', toPath: 'src/lazy.ts', kind: 'import', line: 1,
    });
    expect(fromMain).toContainEqual({
      fromPath: 'src/main.ts', toPath: 'src/templ.ts', kind: 'import', line: 2,
    });
    expect(fromMain).toContainEqual({
      fromPath: 'src/main.ts', toPath: 'src/legacy.ts', kind: 'import', line: 4,
    });
    // La línea interpolada no añade otra relación a lazy.ts.
    expect(fromMain.filter((r) => r.toPath === 'src/lazy.ts')).toHaveLength(1);
    expect(fromMain).toHaveLength(3);
  });

  it('resuelve @/ a src/ y alias de tsconfig (JSONC), sin inventar bare externos', () => {
    const files: Record<string, string> = {
      'tsconfig.json':
        '{\n  // comentario\n  "compilerOptions": {\n    "baseUrl": ".",\n' +
        '    "paths": {\n      "@app/*": ["src/app/*"],\n      "@lib/*": ["lib/*",],\n    },\n  },\n}\n',
      'src/main.ts': [
        "import { a } from '@/app/a';",
        "import { b } from '@app/b';",
        "import { c } from '@lib/c';",
        "import React from 'react';",
        "import { d } from '@/missing/deep';",
        "import { e } from '@unknown/e';",
        '',
      ].join('\n'),
      'src/app/a.ts': 'export const a = 1;\n',
      'src/app/b.ts': 'export const b = 1;\n',
      'lib/c.ts': 'export const c = 1;\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const fromMain = result.relations.filter((r) => r.fromPath === 'src/main.ts');

    expect(fromMain).toContainEqual({
      fromPath: 'src/main.ts', toPath: 'src/app/a.ts', kind: 'import', line: 1,
    });
    expect(fromMain).toContainEqual({
      fromPath: 'src/main.ts', toPath: 'src/app/b.ts', kind: 'import', line: 2,
    });
    expect(fromMain).toContainEqual({
      fromPath: 'src/main.ts', toPath: 'lib/c.ts', kind: 'import', line: 3,
    });
    expect(fromMain).toHaveLength(3);
    expect(result.referencesByFile['src/main.ts']).toHaveLength(3);
  });

  it('resuelve el alias # de package.json imports solo si el destino existe', () => {
    const files: Record<string, string> = {
      'package.json': '{"imports":{"#internal/*":"./src/internal/*"}}\n',
      'src/main.ts': "import { x } from '#internal/x';\nimport { y } from '#internal/y';\n",
      'src/internal/x.ts': 'export const x = 1;\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.relations).toContainEqual({
      fromPath: 'src/main.ts', toPath: 'src/internal/x.ts', kind: 'import', line: 1,
    });
    expect(result.relations.filter((r) => r.fromPath === 'src/main.ts')).toHaveLength(1);
  });

  it('resuelve reexports multilínea y export * as ns con línea del enunciado', () => {
    const files: Record<string, string> = {
      'src/index.ts': "export {\n  A\n} from './a';\nexport * as b from './b';\n",
      'src/a.ts': 'export const A = 1;\n',
      'src/b.ts': 'export const B = 1;\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.relations).toContainEqual({
      fromPath: 'src/index.ts', toPath: 'src/a.ts', kind: 'import', line: 1,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'src/index.ts', toPath: 'src/b.ts', kind: 'import', line: 4,
    });
  });
});

describe('resolución sin ambigüedades', () => {
  it('distingue una función Rust del archivo homónimo bajo el módulo', () => {
    const files = {
      'vibe/cli-rust/Cargo.toml': '[package]\nname = "vibe-rs"\n',
      'vibe/cli-rust/src/main.rs': 'fn main() { vibe_rs::run_server::run(); }',
      'vibe/cli-rust/src/run_server.rs': 'mod run; pub async fn run() {}',
      'vibe/cli-rust/src/run_server/run.rs': 'pub struct LiveRun;',
    };
    const index = buildSourceIndex(files, Object.keys(files));
    expect(index.referencesByFile['vibe/cli-rust/src/main.rs']).toEqual(['vibe/cli-rust/src/run_server.rs']);
  });

  it('respeta límites de paquete y aliases exactos de TypeScript', () => {
    const files = {
      'a/tsconfig.json': '{"compilerOptions":{"paths":{"lib":["src/lib"]}}}',
      'a/src/lib.ts': 'export const x = 1;',
      'a/src/app.ts': 'import "library";',
      'b/src/app.ts': 'import "lib";',
    };
    expect(buildSourceIndex(files, Object.keys(files)).relations).toEqual([]);
  });
});

it('no toma ejemplos en comentarios, literales o docstrings como relaciones', () => {
  const files = {
    'a.ts': "// import './b';\n/* require('./b') */\nconst example = \"import('./b')\";",
    'b.ts': 'export default 1;',
    'a.py': '"""\nfrom b import name\n"""',
    'b.py': 'name = 1',
  };
  expect(buildSourceIndex(files, Object.keys(files)).relations).toEqual([]);
});

describe('source-index fase 3: spawn desde scripts de pyproject', () => {
  it('resuelve [project.scripts] y [project.gui-scripts] a módulos locales', () => {
    const files: Record<string, string> = {
      'pyproject.toml':
        '[project]\n' +
        'name = "demo"\n' +
        '[project.scripts]\n' +
        'vibe = "vibe.cli.launcher:main"\n' +
        'vibe-acp = "vibe.acp.entrypoint:main"\n' +
        '[project.gui-scripts]\n' +
        'vibe-gui = "vibe.gui.app:run"\n',
      'vibe/cli/launcher.py': 'def main(): pass\n',
      'vibe/acp/entrypoint.py': 'def main(): pass\n',
      'vibe/gui/app.py': 'def run(): pass\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.relations).toContainEqual({
      fromPath: 'pyproject.toml', toPath: 'vibe/cli/launcher.py', kind: 'spawn', line: 4,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'pyproject.toml', toPath: 'vibe/acp/entrypoint.py', kind: 'spawn', line: 5,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'pyproject.toml', toPath: 'vibe/gui/app.py', kind: 'spawn', line: 7,
    });
    expect(result.referencesByFile['pyproject.toml']).toHaveLength(3);
    expect(result.inboundCounts['vibe/cli/launcher.py']).toBe(1);
    expect(result.indexText).toContain('pyproject.toml -> ');
  });

  it('resuelve el legacy de Poetry bajo el directorio del manifiesto con layout src/', () => {
    const files: Record<string, string> = {
      'packages/app/pyproject.toml': '[tool.poetry.scripts]\napp = "app.cli:main"\n',
      'packages/app/src/app/cli.py': 'async def main(): pass\n',
      'app/cli.py': 'def main(): pass\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.relations).toContainEqual({
      fromPath: 'packages/app/pyproject.toml',
      toPath: 'packages/app/src/app/cli.py',
      kind: 'spawn',
      line: 2,
    });
    expect(result.relations.filter((r) => r.kind === 'spawn')).toHaveLength(1);
  });

  it('resuelve la tabla inline de una línea y un paquete reexportado en __init__', () => {
    const inline: Record<string, string> = {
      'pyproject.toml':
        '[project]\nname = "x"\nscripts = { vibe = "vibe.cli:main", other = "vibe.other:run" }\n',
      'vibe/cli.py': 'def main(): pass\n',
      'vibe/other.py': 'def run(): pass\n',
    };
    const inlineResult = buildSourceIndex(inline, Object.keys(inline));
    expect(inlineResult.relations.filter((r) => r.kind === 'spawn')).toHaveLength(2);
    expect(inlineResult.relations).toContainEqual({
      fromPath: 'pyproject.toml', toPath: 'vibe/cli.py', kind: 'spawn', line: 3,
    });

    const pkg: Record<string, string> = {
      'pyproject.toml': '[project.scripts]\npkg = "pkg:main"\n',
      'pkg/__init__.py': 'from .cli import main\n',
      'pkg/cli.py': 'def main(): pass\n',
    };
    expect(buildSourceIndex(pkg, Object.keys(pkg)).relations).toContainEqual({
      fromPath: 'pyproject.toml', toPath: 'pkg/__init__.py', kind: 'spawn', line: 2,
    });
  });

  it('no inventa spawn sin destino local, sin attr definido o fuera de scripts', () => {
    const missing: Record<string, string> = {
      'pyproject.toml': '[project.scripts]\next = "requests.api:get"\nmaybe = "missing.mod:main"\n',
    };
    expect(buildSourceIndex(missing, Object.keys(missing)).relations).toEqual([]);

    const wrongAttr: Record<string, string> = {
      'pyproject.toml': '[project.scripts]\nvibe = "vibe.cli:main"\n',
      'vibe/cli.py': 'def other(): pass\n',
    };
    expect(buildSourceIndex(wrongAttr, Object.keys(wrongAttr)).relations).toEqual([]);

    const noColon: Record<string, string> = {
      'pyproject.toml': '[project.scripts]\nvibe = "vibe.cli"\n',
      'vibe/cli.py': 'def main(): pass\n',
    };
    expect(buildSourceIndex(noColon, Object.keys(noColon)).relations).toEqual([]);

    const wrongSection: Record<string, string> = {
      'pyproject.toml':
        '[tool.other]\nvibe = "vibe.cli:main"\n[project.scripts]\n# ghost = "vibe.cli:main"\n',
      'vibe/cli.py': 'def main(): pass\n',
    };
    expect(buildSourceIndex(wrongSection, Object.keys(wrongSection)).relations).toEqual([]);
  });

  it('emite spawn por existencia si el destino no fue leído y no doble cuenta dos scripts al mismo módulo', () => {
    const unread: Record<string, string> = {
      'pyproject.toml': '[project.scripts]\nvibe = "vibe.cli:main"\n',
    };
    const unreadResult = buildSourceIndex(unread, ['pyproject.toml', 'vibe/cli.py']);
    expect(unreadResult.relations).toContainEqual({
      fromPath: 'pyproject.toml', toPath: 'vibe/cli.py', kind: 'spawn', line: 2,
    });

    const twice: Record<string, string> = {
      'pyproject.toml': '[project.scripts]\na = "vibe.cli:main"\nb = "vibe.cli:other"\n',
      'vibe/cli.py': 'def main(): pass\ndef other(): pass\n',
    };
    const twiceResult = buildSourceIndex(twice, Object.keys(twice));
    expect(twiceResult.relations.filter((r) => r.kind === 'spawn')).toHaveLength(2);
    expect(twiceResult.inboundCounts['vibe/cli.py']).toBe(1);
    expect(twiceResult.referencesByFile['pyproject.toml']).toEqual(['vibe/cli.py']);
  });
});

describe('source-index fase 3: ffi de extensión PyO3 nativa', () => {
  const nativeCargo =
    '[package]\nname = "native"\n[lib]\nname = "_native"\ncrate-type = ["cdylib", "rlib"]\n' +
    '[dependencies]\npyo3 = { version = "0.29" }\n';
  const nativeLib =
    '#[pymodule]\nfn _native(m: &Bound<PyModule>) -> PyResult<()> { Ok(()) }\n';

  it('resuelve imports absolutos y relativos por el module-name de maturin', () => {
    const files: Record<string, string> = {
      'pyproject.toml':
        '[tool.maturin]\nmodule-name = "native_pkg._native"\nmanifest-path = "crates/native/Cargo.toml"\n',
      'crates/native/Cargo.toml': nativeCargo,
      'crates/native/src/lib.rs': nativeLib,
      'native_pkg/__init__.py': 'from native_pkg._native import Session\n',
      'native_pkg/runtime.py': 'import native_pkg._native as native\nfrom ._native import Session\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.relations).toContainEqual({
      fromPath: 'native_pkg/__init__.py', toPath: 'crates/native/src/lib.rs', kind: 'ffi', line: 1,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'native_pkg/runtime.py', toPath: 'crates/native/src/lib.rs', kind: 'ffi', line: 1,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'native_pkg/runtime.py', toPath: 'crates/native/src/lib.rs', kind: 'ffi', line: 2,
    });
    expect(result.inboundCounts['crates/native/src/lib.rs']).toBe(2);
    expect(result.referencesByFile['native_pkg/runtime.py']).toEqual(['crates/native/src/lib.rs']);
  });

  it('resuelve por hoja única verificada sin maturin y con #[pymodule] fuera de lib.rs', () => {
    const leafOnly: Record<string, string> = {
      'crates/fast/Cargo.toml':
        '[lib]\nname = "fast_ext"\ncrate-type = ["cdylib"]\n[dependencies]\npyo3 = "0.29"\n',
      'crates/fast/src/lib.rs':
        '#[pymodule]\nfn fast_ext(m: &Bound<PyModule>) -> PyResult<()> { Ok(()) }\n',
      'app/main.py': 'import fast_ext\nfrom fast_ext import run\n',
      'toolbox/__init__.py': '',
      'toolbox/runner.py': 'import toolbox.fast_ext\n',
    };
    const leafResult = buildSourceIndex(leafOnly, Object.keys(leafOnly));
    expect(leafResult.relations).toContainEqual({
      fromPath: 'app/main.py', toPath: 'crates/fast/src/lib.rs', kind: 'ffi', line: 1,
    });
    expect(leafResult.relations).toContainEqual({
      fromPath: 'app/main.py', toPath: 'crates/fast/src/lib.rs', kind: 'ffi', line: 2,
    });
    expect(leafResult.relations).toContainEqual({
      fromPath: 'toolbox/runner.py', toPath: 'crates/fast/src/lib.rs', kind: 'ffi', line: 1,
    });
    expect(leafResult.inboundCounts['crates/fast/src/lib.rs']).toBe(2);

    const nonLib: Record<string, string> = {
      'crates/x/Cargo.toml':
        '[lib]\nname = "x_ext"\ncrate-type = ["cdylib"]\n[dependencies]\npyo3 = "0.29"\n',
      'crates/x/src/lib.rs': 'pub mod binding;\n',
      'crates/x/src/binding.rs':
        '#[pymodule]\nfn x_ext(m: &Bound<PyModule>) -> PyResult<()> { Ok(()) }\n',
      'main.py': 'from x_ext import go\n',
    };
    expect(buildSourceIndex(nonLib, Object.keys(nonLib)).relations).toContainEqual({
      fromPath: 'main.py', toPath: 'crates/x/src/binding.rs', kind: 'ffi', line: 1,
    });
  });

  it('no inventa ffi con shim .py, sin PyO3 verificado, con hoja ambigua o solo en comentarios/dinámico', () => {
    const maturin: Record<string, string> = {
      'pyproject.toml':
        '[tool.maturin]\nmodule-name = "native_pkg._native"\nmanifest-path = "crates/native/Cargo.toml"\n',
      'crates/native/Cargo.toml': nativeCargo,
      'crates/native/src/lib.rs': nativeLib,
    };

    const shadowed: Record<string, string> = {
      ...maturin,
      'native_pkg/_native.py': 'Session = object\n',
      'native_pkg/user.py': 'from native_pkg._native import Session\n',
    };
    const shadowedResult = buildSourceIndex(shadowed, Object.keys(shadowed));
    expect(shadowedResult.relations.filter((r) => r.kind === 'ffi')).toEqual([]);
    expect(shadowedResult.relations).toContainEqual({
      fromPath: 'native_pkg/user.py', toPath: 'native_pkg/_native.py', kind: 'import', line: 1,
    });

    const unqualified: Record<string, string> = {
      'crates/plain/Cargo.toml':
        '[lib]\nname = "_native"\ncrate-type = ["rlib"]\n[dependencies]\nserde = "1.0"\n',
      'crates/plain/src/lib.rs': '// #[pymodule]\n// fn _native() {}\npub fn x() {}\n',
      'native_pkg/user.py': 'from native_pkg._native import Session\n',
    };
    expect(
      buildSourceIndex(unqualified, Object.keys(unqualified)).relations.filter((r) => r.kind === 'ffi')
    ).toEqual([]);

    const ambiguous: Record<string, string> = {
      'crates/a/Cargo.toml': '[lib]\nname = "_ext"\ncrate-type = ["cdylib"]\n[dependencies]\npyo3 = "0.29"\n',
      'crates/a/src/lib.rs': '#[pymodule]\nfn _ext(m: &Bound<PyModule>) -> PyResult<()> { Ok(()) }\n',
      'crates/b/Cargo.toml': '[lib]\nname = "_ext"\ncrate-type = ["cdylib"]\n[dependencies]\npyo3 = "0.29"\n',
      'crates/b/src/lib.rs': '#[pymodule]\nfn _ext(m: &Bound<PyModule>) -> PyResult<()> { Ok(()) }\n',
      'main.py': 'import _ext\n',
    };
    expect(
      buildSourceIndex(ambiguous, Object.keys(ambiguous)).relations.filter((r) => r.kind === 'ffi')
    ).toEqual([]);

    const dynamic: Record<string, string> = {
      ...maturin,
      'native_pkg/user.py':
        '# from native_pkg._native import Session\n' +
        'import importlib\n' +
        'm = importlib.import_module("native_pkg._native")\n' +
        '"""\nfrom native_pkg._native import Other\n"""\n',
    };
    expect(
      buildSourceIndex(dynamic, Object.keys(dynamic)).relations.filter((r) => r.kind === 'ffi')
    ).toEqual([]);

    const unverifiableParent: Record<string, string> = {
      'crates/fast/Cargo.toml':
        '[lib]\nname = "fast_ext"\ncrate-type = ["cdylib"]\n[dependencies]\npyo3 = "0.29"\n',
      'crates/fast/src/lib.rs':
        '#[pymodule]\nfn fast_ext(m: &Bound<PyModule>) -> PyResult<()> { Ok(()) }\n',
      'elsewhere/main.py': 'import unknown_pkg.fast_ext\n',
    };
    expect(
      buildSourceIndex(unverifiableParent, Object.keys(unverifiableParent)).relations.filter(
        (r) => r.kind === 'ffi'
      )
    ).toEqual([]);
  });
});

describe('source-index fase 3: reexports Rust pub use', () => {
  it('emite el reexport de submódulos propios además del mod, sin doble conteo', () => {
    const files: Record<string, string> = {
      'src/approval.rs':
        'mod input;\n' +
        'mod options;\n' +
        'pub use input::{handle_key, KeyAction};\n' +
        'pub use options::{\n' +
        '  options,\n' +
        '  ApprovalOption,\n' +
        '};\n',
      'src/approval/input.rs': 'pub fn handle_key() {}\npub struct KeyAction;\n',
      'src/approval/options.rs': 'pub fn options() {}\npub struct ApprovalOption;\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));

    expect(result.relations).toContainEqual({
      fromPath: 'src/approval.rs', toPath: 'src/approval/input.rs', kind: 'module', line: 1,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'src/approval.rs', toPath: 'src/approval/input.rs', kind: 'import', line: 3,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'src/approval.rs', toPath: 'src/approval/options.rs', kind: 'import', line: 4,
    });
    expect(result.referencesByFile['src/approval.rs']).toEqual([
      'src/approval/input.rs',
      'src/approval/options.rs',
    ]);
    expect(result.inboundCounts['src/approval/input.rs']).toBe(1);
    expect(result.inboundCounts['src/approval/options.rs']).toBe(1);
  });

  it('resuelve pub use crate::/pub(crate)/super:: y alias o glob de submódulo', () => {
    const files: Record<string, string> = {
      'src/lib.rs': 'pub mod services;\npub mod config_fields;\npub mod util;\n',
      'src/config.rs':
        'pub use crate::config_fields::{ConfigField, Loaded};\n' +
        'pub(crate) use crate::util::helper;\n' +
        'use crate::util::other;\n',
      'src/config_fields.rs': 'pub struct ConfigField;\npub struct Loaded;\n',
      'src/util.rs': 'pub fn helper() {}\npub fn other() {}\n',
      'src/hooks/mod.rs': 'mod keys;\npub use keys::{handle_key as hk};\npub use keys::*;\n',
      'src/hooks/keys.rs': 'pub fn handle_key() {}\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const fromConfig = result.relations.filter((r) => r.fromPath === 'src/config.rs');

    expect(fromConfig).toContainEqual({
      fromPath: 'src/config.rs', toPath: 'src/config_fields.rs', kind: 'import', line: 1,
    });
    expect(fromConfig).toContainEqual({
      fromPath: 'src/config.rs', toPath: 'src/util.rs', kind: 'import', line: 2,
    });
    // El `use` plano posterior al mismo destino no duplica la relación.
    expect(fromConfig.filter((r) => r.toPath === 'src/util.rs')).toHaveLength(1);
    // lib.rs (`pub mod util`) + config.rs (reexport): dos archivos, un conteo cada uno.
    expect(result.inboundCounts['src/util.rs']).toBe(2);

    expect(result.relations).toContainEqual({
      fromPath: 'src/hooks/mod.rs', toPath: 'src/hooks/keys.rs', kind: 'import', line: 2,
    });
    expect(result.relations).toContainEqual({
      fromPath: 'src/hooks/mod.rs', toPath: 'src/hooks/keys.rs', kind: 'import', line: 3,
    });
    expect(result.referencesByFile['src/hooks/mod.rs']).toEqual(['src/hooks/keys.rs']);
  });

  it('no inventa reexports externos, inexistentes, comentados ni en cadenas', () => {
    const files: Record<string, string> = {
      'src/goal/mod.rs': 'pub mod format;\npub mod notice;\n',
      'src/goal/format.rs':
        'pub use super::notice::{\n' +
        '  notice_parts,\n' +
        '  NoticeTone,\n' +
        '};\n' +
        'pub use serde::Serialize;\n' +
        'pub use crate::missing::Thing;\n' +
        '// pub use super::notice::notice_parts;\n' +
        'pub const EXAMPLE: &str = "pub use super::notice::notice_parts;";\n',
      'src/goal/notice.rs': 'pub fn notice_parts() {}\npub struct NoticeTone;\n',
    };
    const result = buildSourceIndex(files, Object.keys(files));
    const fromFormat = result.relations.filter((r) => r.fromPath === 'src/goal/format.rs');

    expect(fromFormat).toEqual([
      { fromPath: 'src/goal/format.rs', toPath: 'src/goal/notice.rs', kind: 'import', line: 1 },
    ]);
    expect(result.inboundCounts['src/goal/notice.rs']).toBe(2);
  });
});
