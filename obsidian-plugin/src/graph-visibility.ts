interface GraphSearchControlLike {
  getValue(): unknown;
  setValue(value: string): void;
}

interface GraphEngineLike {
  filterOptions?: { search?: GraphSearchControlLike };
  updateSearch?(): void;
}

interface GraphViewLike {
  _loaded?: boolean;
  dataEngine?: GraphEngineLike;
  engine?: GraphEngineLike;
  getState?(): Record<string, unknown>;
  setState?(state: unknown, result: { history: boolean }): Promise<void>;
}

interface GraphPluginOptionsLike {
  search?: string;
  [key: string]: unknown;
}

interface GraphPluginInstanceLike {
  options?: GraphPluginOptionsLike;
  saveOptions?(): void | Promise<void>;
}

interface GraphAppLike {
  workspace: {
    getLeavesOfType(viewType: string): Array<{ view: GraphViewLike }>;
  };
  internalPlugins?: {
    plugins?: {
      graph?: { instance?: GraphPluginInstanceLike };
    };
  };
}

interface AppliedFilter {
  folder: string;
}

const GRAPH_VIEW_TYPES = ["graph", "localgraph"] as const;

function quoteSearchValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function graphVisibilityFilter(folder: string): string {
  return `-path:"${quoteSearchValue(folder)}"`;
}

function hasBalancedOuterParentheses(value: string): boolean {
  if (!value.startsWith("(") || !value.endsWith(")")) return false;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (character === "(") depth += 1;
    if (character === ")") {
      depth -= 1;
      if (depth === 0 && index !== value.length - 1) return false;
      if (depth < 0) return false;
    }
  }
  return depth === 0 && !quoted;
}

export function appendGraphVisibilityFilter(
  search: string,
  folder: string,
): string {
  const filter = graphVisibilityFilter(folder);
  const current = search.trim();
  if (!current) return filter;
  if (stripGraphVisibilityFilter(current, folder) !== null) return current;
  return `(${current}) ${filter}`;
}

export function stripGraphVisibilityFilter(
  search: string,
  folder: string,
): string | null {
  const current = search.trim();
  const filter = graphVisibilityFilter(folder);
  if (current === filter) return "";
  const suffix = ` ${filter}`;
  if (!current.endsWith(suffix)) return null;
  const wrappedSearch = current.slice(0, -suffix.length).trim();
  if (!hasBalancedOuterParentheses(wrappedSearch)) return null;
  return wrappedSearch.slice(1, -1).trim();
}

function graphPluginInstance(
  app: GraphAppLike,
): GraphPluginInstanceLike | null {
  return app.internalPlugins?.plugins?.graph?.instance ?? null;
}

function searchControl(view: GraphViewLike): GraphSearchControlLike | null {
  return (
    view.dataEngine?.filterOptions?.search ??
    view.engine?.filterOptions?.search ??
    null
  );
}

function viewSearch(view: GraphViewLike): string | null {
  const controlValue = searchControl(view)?.getValue();
  if (typeof controlValue === "string") return controlValue;
  const state = view.getState?.();
  if (!state) return null;
  if (typeof state.search === "string") return state.search;
  const options = state.options;
  if (
    typeof options === "object" &&
    options !== null &&
    "search" in options &&
    typeof options.search === "string"
  ) {
    return options.search;
  }
  return null;
}

function isLocalGraph(view: GraphViewLike): boolean {
  return Boolean(view.engine && !view.dataEngine);
}

export class GraphVisibilityController {
  private readonly applied = new Map<GraphViewLike, AppliedFilter>();
  private readonly app: GraphAppLike;
  private globalApplied: AppliedFilter | undefined;
  private pending: Promise<{ updated: number; failed: number }> =
    Promise.resolve({ updated: 0, failed: 0 });

  constructor(app: GraphAppLike) {
    this.app = app;
  }

  apply(
    enabled: boolean,
    folder: string,
  ): Promise<{ updated: number; failed: number }> {
    this.pending = this.pending
      .catch(() => ({ updated: 0, failed: 0 }))
      .then(() => this.applyNow(enabled, folder));
    return this.pending;
  }

  private async applyNow(
    enabled: boolean,
    folder: string,
  ): Promise<{ updated: number; failed: number }> {
    const views = new Set<GraphViewLike>();
    for (const viewType of GRAPH_VIEW_TYPES) {
      for (const leaf of this.app.workspace.getLeavesOfType(viewType)) {
        views.add(leaf.view);
      }
    }

    const globalViews = [...views].filter((view) => !isLocalGraph(view));
    const localViews = [...views].filter(isLocalGraph);
    let updated = 0;
    let failed = 0;

    const globalResult = await this.applyGlobal(enabled, folder, globalViews);
    updated += globalResult.updated;
    failed += globalResult.failed;

    for (const view of localViews) {
      if (view._loaded === false) continue;
      try {
        const currentSearch = viewSearch(view);
        if (currentSearch === null) continue;
        const previous = this.applied.get(view);
        const nextSearch = this.nextSearch(
          enabled,
          currentSearch,
          folder,
          previous,
        );
        if (nextSearch === currentSearch) {
          if (enabled) {
            this.applied.set(view, {
              folder,
            });
          } else {
            this.applied.delete(view);
          }
          continue;
        }

        await this.setLocalGraphSearch(view, nextSearch);
        if (viewSearch(view) !== nextSearch) {
          failed += 1;
          this.applied.delete(view);
          continue;
        }
        if (enabled) {
          this.applied.set(view, {
            folder,
          });
        } else {
          this.applied.delete(view);
        }
        updated += 1;
      } catch {
        failed += 1;
      }
    }

    return { updated, failed };
  }

  private async applyGlobal(
    enabled: boolean,
    folder: string,
    views: GraphViewLike[],
  ): Promise<{ updated: number; failed: number }> {
    let updated = 0;
    let failed = 0;
    const instance = graphPluginInstance(this.app);
    const optionSearch = instance?.options?.search;
    const currentSearch =
      views.map(viewSearch).find((value) => value !== null) ??
      (typeof optionSearch === "string" ? optionSearch : null);

    if (currentSearch !== null) {
      const nextSearch = this.nextSearch(
        enabled,
        currentSearch,
        folder,
        this.globalApplied,
      );
      if (nextSearch !== currentSearch) {
        if (instance) {
          try {
            if (!instance.options || !instance.saveOptions) {
              throw new Error("Graph settings are not writable.");
            }
            instance.options = { ...instance.options, search: nextSearch };
            await instance.saveOptions();
            updated += 1;
          } catch {
            failed += 1;
          }
        }

        for (const view of views) {
          if (view._loaded === false) continue;
          try {
            this.setGlobalGraphSearch(view, nextSearch);
            if (viewSearch(view) !== nextSearch) {
              failed += 1;
              continue;
            }
            updated += 1;
          } catch {
            failed += 1;
          }
        }
      }

      if (enabled) {
        this.globalApplied = { folder };
      } else {
        this.globalApplied = undefined;
      }
    } else if (enabled && typeof optionSearch === "string") {
      const nextSearch = appendGraphVisibilityFilter(optionSearch, folder);
      if (
        nextSearch !== optionSearch &&
        instance?.options &&
        instance.saveOptions
      ) {
        try {
          instance.options = { ...instance.options, search: nextSearch };
          await instance.saveOptions();
          this.globalApplied = {
            folder,
          };
          updated += 1;
        } catch {
          failed += 1;
        }
      }
    }

    return { updated, failed };
  }

  private nextSearch(
    enabled: boolean,
    currentSearch: string,
    folder: string,
    previous: AppliedFilter | undefined,
  ): string {
    if (!enabled) {
      const previousFolder = previous?.folder ?? folder;
      return (
        stripGraphVisibilityFilter(currentSearch, previousFolder) ??
        (previousFolder === folder
          ? currentSearch
          : (stripGraphVisibilityFilter(currentSearch, folder) ??
            currentSearch))
      );
    }

    let baseSearch = currentSearch;
    if (previous) {
      baseSearch =
        stripGraphVisibilityFilter(currentSearch, previous.folder) ??
        currentSearch;
    } else {
      baseSearch =
        stripGraphVisibilityFilter(currentSearch, folder) ?? currentSearch;
    }
    return appendGraphVisibilityFilter(baseSearch, folder);
  }

  private async setLocalGraphSearch(
    view: GraphViewLike,
    search: string,
  ): Promise<void> {
    const state = view.getState?.();
    const options = state?.options;
    if (
      state &&
      view.setState &&
      typeof options === "object" &&
      options !== null
    ) {
      await view.setState(
        { ...state, options: { ...options, search } },
        { history: false },
      );
      return;
    }
    const engine = view.engine;
    const control = engine?.filterOptions?.search;
    if (!engine || !control?.setValue || !engine.updateSearch) {
      throw new Error("Local graph search is unavailable.");
    }
    control.setValue(search);
    engine.updateSearch();
  }

  private setGlobalGraphSearch(view: GraphViewLike, search: string): void {
    const engine = view.dataEngine ?? view.engine;
    const control = engine?.filterOptions?.search;
    if (!engine || !control?.setValue || !engine.updateSearch) {
      throw new Error("Global graph search is unavailable.");
    }
    control.setValue(search);
    engine.updateSearch();
  }
}
