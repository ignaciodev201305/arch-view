export interface SelectionToken {
  readonly generation: number;
  readonly projectPath: string;
}

/**
 * Trackea la selección de proyecto vigente. Cada cambio de proyecto o de
 * raíz genera un token nuevo, incluso al volver a un proyecto anterior
 * (A→B→A), así los resultados async de selecciones previas se descartan
 * al comprobarlos antes de publicar estado. La generación nunca se
 * reutiliza, por lo que una ruta repetida no rehabilita tokens viejos.
 */
export class SelectionTracker {
  private generation = 0;
  private currentPath: string | null = null;

  select(projectPath: string): SelectionToken {
    this.generation += 1;
    this.currentPath = projectPath;
    return { generation: this.generation, projectPath };
  }

  clear(): void {
    this.generation += 1;
    this.currentPath = null;
  }

  token(): SelectionToken | null {
    if (this.currentPath === null) return null;
    return { generation: this.generation, projectPath: this.currentPath };
  }

  isCurrent(token: SelectionToken | null): boolean {
    return (
      token !== null &&
      token.generation === this.generation &&
      token.projectPath === this.currentPath
    );
  }
}
