import {
  Container,
  type Focusable,
  fuzzyFilter,
  getKeybindings,
  getSelectPageIndex,
  Input,
  Spacer,
  Text,
  type TUI,
} from "#tui";

import { safeText } from "../../../core/messages.ts";
import type { Provider } from "../../../core/model-registry.ts";
import { getModelSelectorSearchText, modelSearchItem } from "../model-search.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, keyDisplayText } from "./keybinding-hints.ts";
type ModelScope = "all" | "scoped";
const MAX_VISIBLE = 10;

/**
 * Component that renders a model selector with search
 */
export class ModelSelectorComponent extends Container implements Focusable {
  readonly capturesViewportInput: boolean = true;
  private searchInput: Input;

  // Focusable implementation - propagate to searchInput for IME cursor positioning
  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }
  private listContainer: Container;

  private scope: ModelScope;
  private readonly scopeHeader = new Container();
  private activeModels: Provider[];
  private filteredModels: Provider[] = [];
  private selectedIndex = 0;
  constructor(
    tui: TUI,
    private readonly currentModel: string,
    private allModels: Provider[],
    private readonly onSelectCallback: (id: string) => void,
    private readonly onCancelCallback: () => void,
    initialSearchInput?: string,
    private scopedModelItems: Provider[] = [],
  ) {
    super();
    this.scope = scopedModelItems.length > 0 ? "scoped" : "all";
    this.activeModels = this.scope === "scoped" ? scopedModelItems : allModels;
    // Add top border
    this.addChild(new DynamicBorder());
    this.addChild(new Spacer(1));

    this.addChild(this.scopeHeader);
    this.updateScopeHeader();
    this.addChild(new Spacer(1));

    // Create search input
    this.searchInput = new Input();
    if (initialSearchInput) {
      this.searchInput.setValue(initialSearchInput);
    }
    this.searchInput.onSubmit = () => {
      // Enter on search input selects the first filtered item
      if (this.filteredModels[this.selectedIndex]) {
        this.onSelectCallback(this.filteredModels[this.selectedIndex]!.id);
      }
    };
    this.addChild(this.searchInput);

    this.addChild(new Spacer(1));

    // Create list container
    this.listContainer = new Container();
    this.addChild(this.listContainer);

    this.addChild(new Spacer(1));
    this.addChild(
      new Text(
        theme.fg(
          "dim",
          `  ${keyDisplayText("tui.select.confirm")} to select · ${keyDisplayText("tui.select.cancel")} to cancel`,
        ),
        0,
        0,
      ),
    );

    // Add bottom border

    this.addChild(new DynamicBorder());
    this.filterModels(initialSearchInput ?? "", initialSearchInput ? undefined : currentModel);
    tui.requestRender();
  }
  refreshModels(items: Provider[], scoped: Provider[]) {
    const selected = this.filteredModels[this.selectedIndex]?.id ?? this.currentModel;
    this.allModels = items;
    this.scopedModelItems = scoped;
    if (!scoped.length) this.scope = "all";
    this.activeModels = this.scope === "scoped" ? scoped : items;
    this.updateScopeHeader();
    this.filterModels(this.searchInput.getValue(), selected);
  }
  private updateScopeHeader() {
    this.scopeHeader.clear();
    if (this.scopedModelItems.length) {
      this.scopeHeader.addChild(new Text(this.getScopeText(), 0, 0));
      this.scopeHeader.addChild(new Text(this.getScopeHintText(), 0, 0));
    } else
      this.scopeHeader.addChild(new Text(theme.fg("warning", "Only showing models from configured providers."), 0, 0));
  }
  private getScopeText(): string {
    const allText = this.scope === "all" ? theme.fg("accent", "all") : theme.fg("muted", "all");
    const scopedText = this.scope === "scoped" ? theme.fg("accent", "scoped") : theme.fg("muted", "scoped");
    return `${theme.fg("muted", "Scope: ")}${allText}${theme.fg("muted", " | ")}${scopedText}`;
  }

  private getScopeHintText(): string {
    return keyHint("tui.input.tab", "scope") + theme.fg("muted", " (all/scoped)");
  }
  private isDefaultSearch(query: string): boolean {
    const normalized = query.trim().toLowerCase();
    return normalized.length > 0 && "default".startsWith(normalized);
  }

  private setScope(scope: ModelScope): void {
    if (this.scope === scope) return;
    this.scope = scope;
    this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
    const currentIndex = this.activeModels.findIndex((item) => this.currentModel === item.id);
    this.selectedIndex = currentIndex >= 0 ? currentIndex : 0;
    this.filterModels(this.searchInput.getValue());
    this.updateScopeHeader();
  }

  private filterModels(query: string, preferredModel?: string): void {
    if (query) {
      const filtered = fuzzyFilter(this.activeModels, query, (item) => {
        const defaultText = item.is_default ? " default" : "";
        return `${getModelSelectorSearchText(modelSearchItem(item))}${defaultText}`;
      });
      if (this.isDefaultSearch(query)) {
        const defaultItems = this.activeModels.filter((item) => item.is_default);
        const defaultKeys = new Set(defaultItems.map((item) => item.id));
        this.filteredModels = [...defaultItems, ...filtered.filter((item) => !defaultKeys.has(item.id))];
      } else {
        this.filteredModels = filtered;
      }
    } else {
      this.filteredModels = this.activeModels;
    }
    // Keep the preferred model selected if it is still listed. Otherwise, when filtering
    // by a query, move the selector to the top row so the best match is highlighted.
    // When the query is cleared, keep the current position clamped to the (restored) list length.
    const preferredIndex = preferredModel ? this.filteredModels.findIndex((item) => preferredModel === item.id) : -1;
    if (preferredIndex >= 0) this.selectedIndex = preferredIndex;
    else this.selectedIndex = query ? 0 : Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
    this.updateList();
  }

  private updateList(): void {
    this.listContainer.clear();

    const startIndex = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE / 2), this.filteredModels.length - MAX_VISIBLE),
    );
    const endIndex = Math.min(startIndex + MAX_VISIBLE, this.filteredModels.length);

    // Show visible slice of filtered models
    for (let i = startIndex; i < endIndex; i++) {
      const item = this.filteredModels[i];
      if (!item) continue;

      const isSelected = i === this.selectedIndex;
      const isCurrent = this.currentModel === item.id;
      const isDefault = item.is_default;
      const defaultBadge = isDefault ? theme.fg("muted", " · default") : "";

      const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
      const currentMarker = isCurrent ? theme.fg("accent", "✓ ") : "  ";
      const modelText = isSelected ? theme.fg("accent", safeText(item.model)) : safeText(item.model);

      const providerBadge = theme.fg("muted", `[${safeText(item.id)}]`);
      const line = `${cursor}${currentMarker}${modelText} ${providerBadge}${defaultBadge}`;
      this.listContainer.addChild(new Text(line, 0, 0));
    }

    // Add scroll indicator if needed
    if (startIndex > 0 || endIndex < this.filteredModels.length) {
      const scrollInfo = theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredModels.length})`);
      this.listContainer.addChild(new Text(scrollInfo, 0, 0));
    }

    if (this.filteredModels.length === 0) {
      this.listContainer.addChild(new Text(theme.fg("muted", "  No matching models"), 0, 0));
    } else {
      const selected = this.filteredModels[this.selectedIndex];
      this.listContainer.addChild(new Spacer(1));
      this.listContainer.addChild(new Text(theme.fg("muted", `  Model Name: ${safeText(selected!.model)}`), 0, 0));
    }
  }
  handleInput(keyData: string): void {
    const kb = getKeybindings();
    const pageIndex = getSelectPageIndex(kb, keyData, this.selectedIndex, this.filteredModels.length, MAX_VISIBLE);
    if (kb.matches(keyData, "tui.input.tab")) {
      if (this.scopedModelItems.length > 0) {
        const nextScope: ModelScope = this.scope === "all" ? "scoped" : "all";
        this.setScope(nextScope);
      }
      return;
    }
    // Up arrow - wrap to bottom when at top
    if (kb.matches(keyData, "tui.select.up")) {
      if (this.filteredModels.length === 0) return;
      this.selectedIndex = this.selectedIndex === 0 ? this.filteredModels.length - 1 : this.selectedIndex - 1;
      this.updateList();
    }
    // Down arrow - wrap to top when at bottom
    else if (kb.matches(keyData, "tui.select.down")) {
      if (this.filteredModels.length === 0) return;
      this.selectedIndex = this.selectedIndex === this.filteredModels.length - 1 ? 0 : this.selectedIndex + 1;
      this.updateList();
    }
    // Page up/down
    else if (pageIndex !== undefined) {
      if (this.filteredModels.length === 0) return;
      this.selectedIndex = pageIndex;
      this.updateList();
    }
    // Enter
    else if (kb.matches(keyData, "tui.select.confirm")) {
      const selectedModel = this.filteredModels[this.selectedIndex];
      if (selectedModel) {
        this.onSelectCallback(selectedModel.id);
      }
    }
    // Escape or Ctrl+C
    else if (kb.matches(keyData, "tui.select.cancel")) {
      this.onCancelCallback();
    }
    // Pass everything else to search input. Cursor keys leave the query as it is and must not move the selection.
    else {
      const previousQuery = this.searchInput.getValue();
      this.searchInput.handleInput(keyData);
      const query = this.searchInput.getValue();
      if (query !== previousQuery) this.filterModels(query);
    }
  }
}
