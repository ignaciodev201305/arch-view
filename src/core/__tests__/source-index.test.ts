import { describe, it, expect } from 'vitest';
import { buildSourceIndex } from '../source-index';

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
    // El extractor Python previo resuelve relativo al directorio del
    // importador: solo main.py (raíz) referencia a db.py.
    expect(result.inboundCounts['db.py']).toBe(1);
  });
});
