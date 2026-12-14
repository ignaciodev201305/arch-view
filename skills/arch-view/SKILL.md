---
name: arch-view
description: Consulta la arquitectura cacheada de un proyecto antes de explorar su código.
---

Antes de leer muchos archivos, consulta la caché local con `arch-view-cli` desde el proyecto. Si es necesario, define `ARCHVIEW_DB_PATH` con la ruta a `cache.db`.

- `arch-view-cli projects`: lista proyectos y contenido disponible.
- `arch-view-cli map [ruta]`: muestra el mapa y las conexiones; usa `--format mermaid` o `--format json` para otros formatos.
- `arch-view-cli component <consulta> [ruta]`: busca por ruta, ID o nombre y muestra conexiones y evidencia.
- `arch-view-cli wiki [grupo] [ruta]`: lista subsistemas con wiki o consulta uno por su ID.
- `arch-view-cli flows [clave] [ruta]`: lista flujos o muestra sus participantes y pasos; añade `--format mermaid` para el diagrama.

La ruta predeterminada es el directorio actual; también se aceptan subdirectorios del proyecto. La caché puede estar desactualizada: verifica en los archivos las rutas y relaciones relevantes antes de modificarlos.
