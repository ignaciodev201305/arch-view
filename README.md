# ArchView (`arch-view`)

Aplicación de escritorio **local y privada** para generar diagramas de arquitectura interactivos, flujos de secuencia y mini-wikis de tus proyectos locales, sin subir código a GitHub. Construida con **Tauri 2 + React + TypeScript + Rust + Mermaid**.

## Características principales

- **Explorador de carpeta raíz**: admite tanto una carpeta contenedora con múltiples proyectos como la raíz de un único proyecto.
- **Pipeline determinista + IA**: escaneo de código respetando `.gitignore`, `SOURCE INDEX` de imports, grafo JSON validado con Zod y compilador determinista a Mermaid (`layout: "elk"`).
- **Proveedores de IA y buscador de modelos en vivo**: soporta **Mistral AI** y **OpenRouter** con combobox de búsqueda en tiempo real sobre los modelos disponibles de cada proveedor. Las claves se guardan localmente por proveedor en `~/.local/share/diagram-projects/.mistral_key` y `~/.local/share/diagram-projects/.openrouter_key` con permisos `0600`; nunca se almacenan en SQLite ni en el repositorio, y todas las peticiones salen por proxy Rust sin exponer la clave al WebView.
- **Panel lateral interactivo**: resumen del proyecto, instrucciones personalizadas por proyecto, vista previa de código con Shiki y apertura directa del archivo en tu editor (`code`, `cursor`, etc.).
- **Drill-down / Mini-Wiki por subsistema**: sub-diagrama más documentación Markdown cacheada en SQLite.
- **Modo Diagrama de Secuencia ("Trazar flujo")**: recorre paso a paso el flujo de un proceso concreto.
- **Chat con agente local (`src/harness/`)**: pestaña **Preguntar** en el panel derecho con herramientas locales de solo lectura (`search_code`, `read_file`, `get_references`), selector rápido de proveedor/modelo (**Mistral AI** / **OpenRouter**) en el propio chat, ventana de 3 turnos con memoria compacta persistida en SQLite, citas clicables al editor y drawer **Traza** con métricas locales (herramientas, latencia, archivos leídos, secretos redactados y tokens).
- **Auditoría previa de privacidad**: `AuditModal` con pestañas del payload exacto y redacción automática de secretos (`redactSecrets`). Caché SQLite con invalidación automática por `tree_hash`.
- **Buscador rápido `Ctrl+K`** con zoom automático al nodo, exportación a PNG y copia del código `.mmd`.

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
npm test             # 95 tests Vitest
cd src-tauri && cargo test  # 19 tests Rust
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
│                            #   sequence-diagram, scoring, etc.
├── harness/                 # Mini-agente local: runner, tools, types y memoria compacta
├── hooks/                   # use-diagram, use-project-chat, use-viewport
└── types.ts

src-tauri/src/
├── lib.rs                   # Comandos Tauri y punto de entrada del backend
├── main.rs
├── scanner.rs               # Escaneo y búsqueda de código respetando .gitignore
├── cache.rs                 # Caché SQLite, historial de chat y memoria compacta
├── files.rs                 # Acceso a archivos y apertura en editor externo
└── models.rs                # Modelos de datos Rust
```

## Licencia

[MIT](LICENSE)
