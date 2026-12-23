**[English](README.md) | Español**

# ArchView (`arch-view`)

Aplicación de escritorio **local y privada** para generar diagramas de arquitectura interactivos, flujos de secuencia y mini-wikis de tus proyectos locales, sin subir código a GitHub. Construida con **Tauri 2 + React + TypeScript + Rust + Mermaid**.

## Características principales

- **Explorador de carpeta raíz**: admite tanto una carpeta contenedora con múltiples proyectos como la raíz de un único proyecto.
- **Pipeline determinista + IA**: escaneo de código respetando `.gitignore`, `SOURCE INDEX` de imports, grafo JSON validado con Zod y compilador determinista a Mermaid (`layout: "elk"`).
- **Proveedores de IA y buscador de modelos en vivo**: soporta **Mistral AI** y **OpenRouter** con combobox de búsqueda en tiempo real sobre los modelos disponibles de cada proveedor. Las claves se guardan localmente por proveedor en `~/.local/share/diagram-projects/.mistral_key` y `~/.local/share/diagram-projects/.openrouter_key` con permisos `0600`; nunca se almacenan en SQLite ni en el repositorio, y todas las peticiones salen por proxy Rust sin exponer la clave al WebView.
- **Panel lateral interactivo**: resumen del proyecto, instrucciones personalizadas por proyecto, botón discreto para copiar contexto estructurado al portapapeles, vista previa de código con Shiki y apertura directa del archivo en tu editor (`code`, `cursor`, etc.).
- **Drill-down / Mini-Wiki por subsistema**: sub-diagrama más documentación Markdown cacheada en SQLite.
- **Modo Diagrama de Secuencia ("Trazar flujo")**: recorre paso a paso el flujo de un proceso concreto.
- **Modo Salud estructural**: diagnóstico determinista sobre el grafo cacheado (sin LLM): dependencias circulares vía componentes fuertemente conexos de Tarjan, módulos god por alto grado de acoplamiento y nodos huérfanos, mostrados directamente en el canvas React Flow con insignias y una tarjeta de hallazgos clicable que enfoca cada nodo o grupo de ciclo; localizada EN/ES.
- **Chat con agente local (`src/harness/`)**: pestaña **Preguntar** en el panel derecho con herramientas locales de solo lectura (`search_code`, `read_file`, `get_references`), selector rápido de proveedor/modelo (**Mistral AI** / **OpenRouter**) en el propio chat, ventana de 3 turnos con memoria compacta persistida en SQLite, citas clicables al editor y drawer **Traza** con métricas locales (herramientas, latencia, archivos leídos, secretos redactados y tokens).
- **Auditoría previa de privacidad**: `AuditModal` con pestañas del payload exacto y redacción automática de secretos (`redactSecrets`). Caché SQLite con invalidación automática por `tree_hash`.
- **Buscador rápido `Ctrl+K`** con zoom automático al nodo, exportación a PNG y copia del código `.mmd`.
- **Integración con agentes de coding (`arch-view-cli`, MCP y Skills)**: binario Rust sobre la caché SQLite (`~/.local/share/diagram-projects/cache.db`) con consultas de solo lectura (`projects`, `map`, `component`, `locate`, `wiki`, `flows`, `health`) y mantenimiento determinista (`cache status/diff/validate/create/update`). El servidor MCP JSON-RPC 2.0 sobre `stdio` (`arch-view-cli mcp`) sigue siendo de solo lectura con siete herramientas, entre ellas `arch_health` y `arch_locate`. Skills independientes para [consultas arquitectónicas](skills/arch-view/SKILL.md) y [mantenimiento incremental por el agente](skills/arch-view-cache/SKILL.md), sin llamadas a LLM externos para mantener la caché.

## Requisitos

- Node.js ≥ 20
- Rust estable (`rustup`)
- Librerías de sistema de Tauri 2

Ejemplo rápido:

```bash
# Fedora
sudo dnf install webkit2gtk4.1-devel gtk3-devel libappindicator-gtk3-devel librsvg2-devel

# Ubuntu / Debian
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libappindicator3-dev librsvg2-dev
```

## Instalación y uso

```bash
npm install
npm run tauri dev    # desarrollo
npm run tauri build  # compilar binario/instalador
npm test             # 208 tests Vitest
cd src-tauri && cargo test  # 85 tests Rust
```

## CLI, MCP y Skill para agentes

Compila e instala el binario auxiliar (sin dependencias GTK/WebKit):

```bash
cd src-tauri && cargo build --release --bin arch-view-cli
cp target/release/arch-view-cli ~/.local/bin/arch-view-cli
```

Uso por CLI (acepta `ARCHVIEW_DB_PATH` para apuntar a otra `cache.db`):

```bash
arch-view-cli projects
arch-view-cli map . [--format markdown|mermaid|json]
arch-view-cli component <ruta_o_nombre> .
arch-view-cli locate "Exportar PNG" . --limit 5
arch-view-cli locate save_png_file . --format json
arch-view-cli locate save_png_file . --live   # fallback acotado al código vivo (opt-in)
arch-view-cli wiki [group_id] .
arch-view-cli flows [flow_key] . [--format markdown|mermaid]
arch-view-cli health [ruta] [--format markdown|json] [--god-threshold N]
arch-view-cli cache status [ruta]
arch-view-cli cache diff [ruta]
arch-view-cli cache validate [ruta] --input graph.json [--mermaid] [--graph]
arch-view-cli cache create [ruta] --input request.json
arch-view-cli cache update [ruta] --input request.json
arch-view-cli mcp    # servidor MCP JSON-RPC 2.0 de solo lectura sobre stdio (7 herramientas)
```

Usa `locate` para buscar una funcionalidad por palabras clave o símbolo. Ordena coincidencias en nombres, rutas, resúmenes, grupos, conexiones y definiciones indexadas, incluso en archivos fuera del grafo principal. Usa `component` para consultar un nodo conocido y sus vecinos. La herramienta MCP de solo lectura `arch_locate` recibe `project_path`, `query` y, opcionalmente, `format` (Markdown o JSON), `limit` y `live_fallback`. Comprueba las líneas sugeridas en el código antes de editar. Los informes JSON también exponen la frescura estructurada de la caché (`cacheStatus`, `baselineRequired`, `changedFiles`) y un `source`/`verification` por resultado, para que una caché desactualizada nunca se confunda con el código vivo.

El índice local de símbolos se mantiene al guardar la caché. Las cachés antiguas aún pueden devolver coincidencias del grafo. El extractor reconoce declaraciones habituales de Rust, TypeScript/JavaScript (incluidos JSX y TSX) y Python. Indexa hasta 5000 definiciones por archivo y omite archivos de más de 1 MiB. `locate` devuelve hasta 20 candidatos por defecto, con un máximo de 100. Las consultas nunca modifican la caché. Con `--live` (o `live_fallback: true`), `locate` además extrae símbolos del código actual con topes explícitos (200 archivos / 4 MiB leídos), leyendo primero los archivos cambiados desde el último snapshot y luego los que coinciden con la consulta por ruta, y los marca con `source: "live"`. El informe en vivo expone `liveScanTruncated`, `liveFilesScanned` y `liveFilesSkipped`; cuando el escaneo corta por tope, `liveScanTruncated` es `true` y el aviso deja claro que los resultados en vivo no son exhaustivos — refina la consulta o actualiza la caché en lugar de concluir ausencia. Un resultado vacío en caché significa «no mapeado», no «no existe».

Para que tus agentes de coding usen el CLI automáticamente, enlaza la skill incluida:

```bash
ln -s "$(pwd)/skills/arch-view" ~/.agents/skills/arch-view
ln -s "$(pwd)/skills/arch-view-cache" ~/.agents/skills/arch-view-cache
```

### Cachés creadas por agentes y actualización incremental

El agente de coding realiza el análisis arquitectónico; ArchView aporta escaneo determinista, snapshots SHA-256 por archivo, diffs acotados, validación del grafo, generación Mermaid y escrituras SQLite transaccionales. Estos comandos no llaman a un LLM ni leen credenciales de proveedores.

```bash
# 1. Consulta el estado y conserva el token review devuelto.
arch-view-cli cache status . > /tmp/arch-status.json

# 2a. Para una caché nueva, analiza el proyecto y envía un ArchitectureGraph
# completo envuelto con el token review exacto (ver skills/arch-view-cache/SKILL.md).
arch-view-cli cache validate . --input graph.json --mermaid
arch-view-cli cache create . --input create-request.json

# 2b. Para una caché existente, inspecciona solo el impacto relevante.
arch-view-cli cache diff . > /tmp/arch-diff.json
arch-view-cli component api .

# 3. Valida y persiste un patch pequeño, un grafo completo revisado o
# snapshotOnly tras verificar que no hay impacto arquitectónico.
arch-view-cli cache validate . --input update-request.json
arch-view-cli cache update . --input update-request.json
arch-view-cli cache status .
arch-view-cli health . --format json
```

`create` nunca sobrescribe una caché existente. `update` acepta `graph`, `patch` o un `snapshotOnly` / `mode: "snapshot"` explícito; campos desconocidos, parches sin cambios efectivos y eliminaciones no revisadas de IDs existentes de nodos/grupos (declara bajas intencionales en `removeIds`) se rechazan sin mutar SQLite. Toda escritura exige el `review` exacto devuelto por `status`/`diff`. La escritura vuelve a escanear dentro de `BEGIN IMMEDIATE` y rechaza cambios del proyecto o escrituras concurrentes de caché/artefactos en lugar de sobrescribirlos. Grafo, generación, snapshot e invalidaciones se confirman o revierten juntos.

Los snapshots guardan ruta relativa, tamaño, mtime en nanosegundos y SHA-256 del contenido —nunca texto fuente— y reutilizan las protecciones de `.gitignore`, archivos sensibles, directorios gestionados y symlinks. Funcionan con o sin Git. `treeHash` conserva compatibilidad legacy; `contentHash` detecta edición real y `scanHash` protege la revisión. Las cachés anteriores siguen leyéndose: `baselineRequired: true` indica que hace falta una revisión inicial con `$arch-view-cache` antes de diffs incrementales fiables.

Las wikis y los flujos se marcan selectivamente como invalidados sin borrarlos, y los artefactos obsoletos se señalizan en las salidas CLI y MCP de `wiki` y `flows` sin romper Markdown ni Mermaid. Los artefactos no afectados o revisados válidos pueden conservarse con `artifacts.preserve` (no se pueden marcar como vigentes artefactos ya obsoletos o sin evidencia); consulta la skill de mantenimiento para `patch`, `removeIds`, `snapshotOnly`, `baselineReviewed`, esquemas de entrada/salida y limitaciones. MCP permanece en solo lectura en esta versión.

## Estructura del proyecto

```
src/
├── App.tsx                  # Componente raíz
├── components/              # UI: Sidebar, DiagramCanvas, AuditModal,
│                            #   SettingsModal, QuickSearchModal, CodeDrawer,
│                            #   ProjectSummaryPanel, ProjectChatPanel,
│                            #   SubsystemWikiPanel, SequenceFlowPanel
├── core/                    # Lógica: source-index, graph-schema (Zod),
│                            #   mermaid-compiler, mistral-client,
│                            #   sequence-diagram, scoring, agent-context,
│                            #   arch-health, etc.
├── harness/                 # Mini-agente local: runner, tools, types y memoria compacta
├── hooks/                   # use-diagram, use-project-chat, use-viewport
└── types.ts

skills/
├── arch-view/SKILL.md       # Consultas arquitectónicas de solo lectura
└── arch-view-cache/SKILL.md # Creación y actualización incremental por agentes

src-tauri/src/
├── lib.rs                   # Comandos Tauri y punto de entrada del backend
├── main.rs
├── bin/arch_view_cli.rs     # Binario CLI + servidor MCP stdio
├── cache_maintenance.rs     # Snapshots, diff, validación y escrituras atómicas
├── arch_query.rs            # Motor de consultas de solo lectura sobre cache.db
├── mcp.rs                   # Servidor MCP JSON-RPC 2.0 sobre stdio
├── scanner.rs               # Escaneo y búsqueda de código respetando .gitignore
├── cache.rs                 # Caché SQLite, historial de chat y memoria compacta
├── files.rs                 # Acceso a archivos y apertura en editor externo
└── models.rs                # Modelos de datos Rust
```

## Licencia

[MIT](LICENSE)
