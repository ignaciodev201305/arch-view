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
- **Integración con agentes de coding (`arch-view-cli`, MCP y Skill)**: binario Rust de solo lectura sobre la caché SQLite (`~/.local/share/diagram-projects/cache.db`) que expone subcomandos CLI (`projects`, `map`, `component`, `wiki`, `flows`, `health`), un servidor MCP JSON-RPC 2.0 sobre `stdio` (`arch-view-cli mcp`) con seis herramientas, incluida `arch_health` para el mismo informe determinista de salud estructural (`--god-threshold`, por defecto 10), y la skill lista en [`skills/arch-view/SKILL.md`](skills/arch-view/SKILL.md).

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
arch-view-cli wiki [group_id] .
arch-view-cli flows [flow_key] . [--format markdown|mermaid]
arch-view-cli health [ruta] [--format markdown|json] [--god-threshold N]
arch-view-cli mcp    # servidor MCP JSON-RPC 2.0 sobre stdio (6 herramientas, incl. arch_health)
```

Para que tus agentes de coding usen el CLI automáticamente, enlaza la skill incluida:

```bash
ln -s "$(pwd)/skills/arch-view" ~/.agents/skills/arch-view
```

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

skills/arch-view/
└── SKILL.md                 # Skill para agentes de coding (CLI arch-view-cli)

src-tauri/src/
├── lib.rs                   # Comandos Tauri y punto de entrada del backend
├── main.rs
├── bin/arch_view_cli.rs     # Binario CLI + servidor MCP stdio
├── arch_query.rs            # Motor de consultas de solo lectura sobre cache.db
├── mcp.rs                   # Servidor MCP JSON-RPC 2.0 sobre stdio
├── scanner.rs               # Escaneo y búsqueda de código respetando .gitignore
├── cache.rs                 # Caché SQLite, historial de chat y memoria compacta
├── files.rs                 # Acceso a archivos y apertura en editor externo
└── models.rs                # Modelos de datos Rust
```

## Licencia

[MIT](LICENSE)
