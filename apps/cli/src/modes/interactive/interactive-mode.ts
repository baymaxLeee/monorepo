import type {
  LocalPendingInput,
  LocalContextUsage,
  LocalReasoningEffort,
  LocalInteractionBinding,
  LocalInteractionResponseCommand,
  LocalUserMessagePart,
} from "@repo/runtime-local/bridge";

import * as TuiLayouts from "#tui";
import {
  CombinedAutocompleteProvider,
  fuzzyFilter,
  type AutocompleteItem,
  Container,
  getNativeClipboard,
  Markdown,
  isAppleTerminalSession,
  setKeybindings,
  Spacer,
  Text,
  TruncatedText,
  TuiMainScreen,
  TuiAltScreen,
  type Component,
  type NativeClipboard,
  type TUI,
  type Keybinding,
  type SlashCommand,
  type AutocompleteProvider,
} from "#tui";

import manifest from "../../../package.json" with { type: "json" };
import { fileToken, pastedPaths } from "../../cli/file-processor.ts";
import { FooterDataProvider } from "../../core/footer-data-provider.ts";
import { KeybindingsManager, type AppKeybinding } from "../../core/keybindings.ts";
import { messageText, safeText } from "../../core/messages.ts";
import type { Provider } from "../../core/model-registry.ts";
import type { sessionTree, SessionDestination } from "../../core/session-manager.ts";
import type { TurnNotice, SessionMode, SessionMessage, SessionChunk } from "../../core/session-stream.ts";
import { SETTINGS_DEFAULTS, type TerminalSettings } from "../../core/settings-defaults.ts";
import type { SessionView } from "../../core/settings.ts";
import { efforts, type Cycle } from "../../core/settings.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../core/slash-commands.ts";
import { Clipboard } from "../../utils/clipboard.ts";
import { loadAllHighlightLanguages } from "../../utils/syntax-highlight.ts";
import { getToolPath } from "../../utils/tools-manager.ts";
import { createChatViewport } from "./chat-viewport.ts";
import { CustomEditor } from "./components/custom-editor.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { ExpandableText } from "./components/expandable-text.ts";
import { contextLabel, FooterComponent } from "./components/footer.ts";
import { InteractionInputComponent } from "./components/interaction-input.ts";
import { InteractionSelectorComponent, type Picker } from "./components/interaction-selector.ts";
import { keyHint, rawKeyHint, keyText, keyDisplayText } from "./components/keybinding-hints.ts";
import { ModelSelectorComponent } from "./components/model-selector.ts";
import { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.ts";
import { SessionSelectorComponent, type SessionMenu } from "./components/session-selector.ts";
import { SettingsSelectorComponent } from "./components/settings-selector.ts";
import {
  CompactionStatusIndicator,
  RetryStatusIndicator,
  WorkingStatusIndicator,
  type StatusIndicator,
} from "./components/status-indicator.ts";
import { ThemedText } from "./components/themed-text.ts";
import { ThinkingSelectorComponent } from "./components/thinking-selector.ts";
import { TreeSelectorComponent } from "./components/tree-selector.ts";
import { UserMessageSelectorComponent } from "./components/user-message-selector.ts";
import { WelcomeHeader } from "./components/welcome.ts";
import { editInExternalEditor } from "./external-editor.ts";
import { presentInteraction } from "./interactions.ts";
import { scopedModels, getModelSearchText, modelSearchItem } from "./model-search.ts";
import { ProgramStatusReporter } from "./program-status-reporter.ts";
import { InteractiveThemeController } from "./theme/theme-controller.ts";
import {
  theme,
  colorEnabled,
  getEditorTheme,
  getMarkdownTheme,
  loadCustomThemes,
  getAvailableThemes,
  SYSTEM_THEME_NAME,
} from "./theme/theme.ts";
import { Transcript } from "./transcript.ts";
import { createInteractiveTui, createInteractiveTuiReference } from "./tui-renderer.ts";
function createFuzzyAutocompleteItems<T>(
  items: T[],
  prefix: string,
  getSearchText: (item: T) => string,
  toAutocompleteItem: (item: T) => AutocompleteItem,
): AutocompleteItem[] | null {
  const filtered = fuzzyFilter(items, prefix, getSearchText);
  if (filtered.length === 0) return null;
  return filtered.map(toAutocompleteItem);
}

class AttachmentAutocompleteProvider extends CombinedAutocompleteProvider {
  override applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ) {
    if (prefix.startsWith("@") && !/^@"?(?:[.~]?\/|\.\.\/)/.test(item.value)) {
      const value = item.value.startsWith('@"') ? '@"./' + item.value.slice(2) : "@./" + item.value.slice(1);
      item = { ...item, value };
    }
    return super.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
  }
}
type SettingsFrame = Pick<SessionView, "providerId" | "reasoningEffort" | "authorizationMode"> & {
  settingsRevision: string;
  effectiveAt: "next-step" | "current-step";
};

export class InteractiveMode implements SessionMode {
  private renderer: TuiMainScreen | TuiAltScreen;
  private ui: TUI;
  private headerContainer: Container;
  private builtInHeader: ExpandableText;
  private welcome?: WelcomeHeader;
  readonly chatContainer: Transcript;
  private documentContainer: Container;
  private pendingMessagesContainer: Container;
  private readonly widgetContainerAbove = new Container();
  private statusContainer: Container;
  private editorContainer: Container;
  private editor: CustomEditor;
  private footer: FooterComponent;
  private fullscreenLayoutRoot: Component;
  private transcriptScrollView: TuiLayouts.ScrollView;
  private mainScreenRenderState?: ReturnType<TuiMainScreen["captureRenderState"]>;
  private themeController: InteractiveThemeController;
  private activeStatusIndicator?: StatusIndicator;
  private turnStartedAt?: number;
  private settingsFrame?: SettingsFrame;
  private compacting = false;
  private retry?: { attempt: number; maxAttempts: number };
  private activeSelectorToken?: object;
  private activeSelectorDispose?: () => void;
  private lastStatusSpacer?: Spacer;
  private lastStatusText?: ThemedText;
  private lastStatusMessage = "";
  private lastEscapeTime = 0;
  private lastSigintTime = 0;
  private isInitialized = false;
  private readonly keybindings = KeybindingsManager.create();
  private readonly clipboard = new Clipboard();
  private paste?: Promise<unknown>;
  private external?: AbortController;
  private readonly programStatus = new ProgramStatusReporter(
    () => this.ui.terminal,
    () => this.settings.showTerminalProgress,
  );
  private workspace = process.cwd();
  private snapshot?: SessionView;
  private pending: SessionView["pendingInputs"] = [];
  interaction?: string;
  onIdle?: () => void;
  onCycle?: (action: Cycle) => void;
  onResponse?: (command: LocalInteractionResponseCommand) => void;
  private footerData?: FooterDataProvider;
  private readonly fdPath = getToolPath("fd");
  models: Provider[] = [];
  private modelName(id: string) {
    return this.models.find((item) => item.id === id)?.model || id;
  }
  private readonly lifetime = new AbortController();
  private readonly onRightClickPaste = (): void => {
    void this.handleRightClickPaste();
  };
  constructor(
    private readonly submit: (line: string, mode?: LocalPendingInput["mode"]) => void,
    private readonly quit: () => void,
    private readonly getClipboard: () => NativeClipboard | undefined = getNativeClipboard,
    private readonly settings: TerminalSettings = { ...SETTINGS_DEFAULTS },
  ) {
    const { tuiMode, showHardwareCursor, editorPaddingX, autocompleteMaxVisible } = settings;
    loadCustomThemes();
    this.renderer = createInteractiveTui({
      tuiMode,
      showHardwareCursor,
      copyToClipboard: (text) => this.writeClipboard(text),
      onRightClickPaste: this.onRightClickPaste,
      fullscreenCopyOnSelect: this.settings.fullscreenCopyOnSelect,
      fullscreenWheelScrollLines: this.settings.fullscreenWheelScrollLines,
    });
    this.renderer.setClearOnShrink(settings.clearOnShrink);
    this.ui = createInteractiveTuiReference(() => this.renderer);
    this.themeController = new InteractiveThemeController(this.ui, {
      getThemeSetting: () => this.settings.currentTheme,
      showError: (message) => this.showError(message),
      onChanged: () => this.applyTheme(),
    });
    this.headerContainer = new Container();
    this.chatContainer = new Transcript(
      () => this.ui.requestRender(),
      () => this.fullscreen,
      () => this.workspace,
      settings,
    );
    this.documentContainer = new Container();
    this.documentContainer.addChild(this.headerContainer);
    this.documentContainer.addChild(this.chatContainer);
    this.pendingMessagesContainer = new Container();
    this.statusContainer = new Container();

    setKeybindings(this.keybindings);
    this.editor = new CustomEditor(this.ui, getEditorTheme(), this.keybindings, {
      paddingX: editorPaddingX,
      autocompleteMaxVisible,
      embedWorkingStatus: true,
    });
    this.editorContainer = new Container();
    this.editorContainer.addChild(this.editor);
    this.footer = new FooterComponent(
      () => this.snapshot,
      (id) => this.modelName(id),
      () => this.footerData?.getGitBranch(),
    );
    // Keep one component tree and remount it when changing renderers.
    this.renderWidgetContainer(this.widgetContainerAbove);
    const viewport = createChatViewport({
      document: this.documentContainer,
      onLeaveHeader: this.chatContainer.hoverHeader,
      pendingMessages: this.pendingMessagesContainer,
      status: this.statusContainer,
      widgetsAbove: this.widgetContainerAbove,
      editor: this.editorContainer,
      footer: this.footer,
      scrollbar: settings.fullscreenScrollbar,
      scrollbarTrackStyle: (text) => theme.fg("scrollbarTrack", text),
      scrollbarThumbStyle: (text) => theme.fg("scrollbarThumb", text),
    });
    this.fullscreenLayoutRoot = viewport.root;
    this.transcriptScrollView = viewport.transcript;
    this.mountInteractiveTui(this.renderer, [
      this.documentContainer,
      this.pendingMessagesContainer,
      this.statusContainer,
      this.widgetContainerAbove,
      this.editorContainer,
      this.footer,
    ]);

    this.chatContainer.onExpand = (event) => viewport.transcript.revealTurn(event);
    this.builtInHeader = this.createHeader();
    this.showHeader();
    this.setupAutocompleteProvider();
    this.setupKeyHandlers();
    this.setupEditorSubmitHandler();
    this.ui.setFocus(this.editor);
  }

  private showHeader() {
    this.headerContainer.clear();
    this.builtInHeader.invalidate();
    this.headerContainer.addChild(new Spacer(1));
    if (this.welcome) this.headerContainer.addChild(this.welcome);
    this.headerContainer.addChild(this.builtInHeader);
    this.headerContainer.addChild(new Spacer(1));
  }

  showWelcome() {
    if (this.welcome || !colorEnabled || isAppleTerminalSession()) return;
    this.welcome = new WelcomeHeader(this.ui, this.workspace);
    this.showHeader();
    this.ui.requestRender();
  }

  private createHeader() {
    // Build startup instructions using keybinding hint helpers
    const hint = (keybinding: AppKeybinding, description: string) => keyHint(keybinding, description);

    const expandedInstructions = () =>
      [
        hint("app.interrupt", "to interrupt"),
        hint("app.clear", "to clear"),
        rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
        hint("app.exit", "to exit (empty)"),
        hint("app.suspend", "to suspend"),
        keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
        hint("app.thinking.cycle", "to cycle thinking level"),
        rawKeyHint(`${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`, "to cycle models"),
        hint("app.model.select", "to select model"),
        hint("app.tools.expand", "to expand turns and tools"),
        hint("app.thinking.toggle", "to toggle thinking"),
        hint("app.editor.external", "for external editor"),
        rawKeyHint("/", "for commands"),
        hint("app.message.followUp", "to queue follow-up"),
        hint("app.clipboard.pasteImage", "to paste files on macOS, images, or text"),
        rawKeyHint("drop files", "to attach"),
      ].join("\n");
    const compactInstructions = () =>
      [
        hint("app.interrupt", "interrupt"),
        rawKeyHint(`${keyText("app.clear")}/${keyText("app.exit")}`, "clear/exit"),
        rawKeyHint("/", "commands"),
        hint("app.tools.expand", "more"),
      ].join(theme.fg("muted", " · "));

    const compactOnboarding = () => theme.fg("dim", `Press ${keyText("app.tools.expand")} to show full startup help.`);
    const title = () => `${theme.bold(theme.fg("accent", "Comer"))} ${theme.fg("dim", `v${manifest.version}`)}`;
    return new ExpandableText(
      () => (this.welcome ? compactInstructions() : `${title()}\n${compactInstructions()}\n${compactOnboarding()}`),
      () => (this.welcome ? expandedInstructions() : `${title()}\n${expandedInstructions()}`),
      false,
      1,
      0,
    );
  }
  private createBaseAutocompleteProvider(): AutocompleteProvider {
    // Define commands for autocomplete
    const slashCommands: SlashCommand[] = BUILTIN_SLASH_COMMANDS.map((command) => ({
      name: command.name,
      description: command.description,
      ...(command.argumentHint && { argumentHint: command.argumentHint }),
    }));

    const modelCommand = slashCommands.find((command) => command.name === "model");
    if (modelCommand) {
      modelCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
        const scoped = this.getScopedModels(this.models);
        const models = scoped.length ? scoped : this.models;
        return createFuzzyAutocompleteItems(
          [...models],
          prefix,
          (item) => getModelSearchText(modelSearchItem(item)),
          (model) => ({
            value: safeText(model.id),
            label: safeText(model.model),
            description: safeText(model.id),
          }),
        );
      };
    }

    const thinkingCommand = slashCommands.find((command) => command.name === "thinking");
    if (thinkingCommand) {
      thinkingCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
        return createFuzzyAutocompleteItems(
          efforts,
          prefix,
          (level) => level,
          (level) => ({
            value: level,
            label: level,
          }),
        );
      };
    }

    return new AttachmentAutocompleteProvider(slashCommands, this.workspace, this.fdPath);
  }
  private setupAutocompleteProvider() {
    this.editor.setAutocompleteProvider(this.createBaseAutocompleteProvider());
  }
  get fullscreen() {
    return this.renderer.mode === "fullscreen";
  }
  private mountInteractiveTui(tui: TuiMainScreen | TuiAltScreen, components: readonly Component[]): void {
    tui.addInputListener(this.handleTerminalInput);
    for (const component of components) tui.addChild(component);
    if (TuiLayouts.isViewportTUI(tui)) {
      if (!this.fullscreenLayoutRoot) throw new Error("Fullscreen layout is not initialized");
      tui.setLayoutRoot(this.fullscreenLayoutRoot);
    }
  }

  private stopInteractiveTui(): void {
    if (this.snapshot && this.renderer.mode === "fullscreen" && this.settings.fullscreenExitOutput === "transcript") {
      while (this.renderer.hasOverlayEntries) this.renderer.hideOverlay();
      this.switchTuiMode("regular", false);
      this.renderer.renderNow();
    }
    this.ui.stop({ preserveScreen: this.renderer.mode === "fullscreen" });
  }

  private switchTuiMode(mode: "regular" | "fullscreen", startRenderer = true): boolean {
    const previousUi = this.renderer;
    if (mode === previousUi.mode) return true;
    if (previousUi.hasOverlayEntries) return false;

    this.chatContainer.hoverHeader();
    const components = [...previousUi.children];
    const focus = previousUi.getFocusedComponent();
    const terminal = previousUi.terminal;
    const showHardwareCursor = previousUi.getShowHardwareCursor();
    const clearOnShrink = previousUi.getClearOnShrink();
    const onDebug = previousUi.onDebug;
    if (previousUi instanceof TuiMainScreen) {
      this.mainScreenRenderState = previousUi.captureRenderState();
    }

    this.themeController.dispose();
    previousUi.stop({ preserveScreen: true });
    previousUi.setFocus(null);
    previousUi.clear();
    if (TuiLayouts.isViewportTUI(previousUi)) previousUi.setLayoutRoot(undefined);

    const nextUi = createInteractiveTui({
      tuiMode: mode,
      showHardwareCursor,
      copyToClipboard: (text) => this.writeClipboard(text),
      terminal,
      onRightClickPaste: this.onRightClickPaste,
      fullscreenCopyOnSelect: this.settings.fullscreenCopyOnSelect,
      fullscreenWheelScrollLines: this.settings.fullscreenWheelScrollLines,
    });
    nextUi.setClearOnShrink(clearOnShrink);
    nextUi.onDebug = onDebug;
    nextUi.setSuspendSignalHandler(() => this.handleCtrlZ());
    if (nextUi instanceof TuiMainScreen && this.mainScreenRenderState) {
      nextUi.restoreRenderState(this.mainScreenRenderState);
    }
    this.renderer = nextUi;
    this.mountInteractiveTui(nextUi, components);
    nextUi.invalidate();
    nextUi.setFocus(focus);
    if (!startRenderer) return true;
    nextUi.start();
    this.themeController.rebindTui();

    this.programStatus.resume();
    return true;
  }
  start(workspace: string | null, showWelcome = false) {
    if (this.isInitialized) return;
    this.workspace = workspace ?? process.cwd();
    if (showWelcome) this.showWelcome();
    this.setupAutocompleteProvider();
    process.stdin.on("end", this.quit);
    process.on("exit", this.close);
    process.on("SIGTERM", this.quit);
    this.loading("正在登录…");
    this.ui.setSuspendSignalHandler(() => this.handleCtrlZ());
    this.ui.start();
    this.isInitialized = true;
    const keybindingsError = this.keybindings.getLoadError();
    if (keybindingsError) this.showError(keybindingsError);
    this.themeController.rebindTui();
    void loadAllHighlightLanguages().then(() => {
      if (!this.isInitialized) return;
      this.ui.invalidate();
      this.ui.requestRender();
    });
  }

  private applyTheme() {
    this.updateEditorBorderColor();
    this.updatePendingMessagesDisplay();
    this.ui.requestRender();
  }
  private updateEditorBorderColor() {
    this.editor.borderColor = theme.getThinkingBorderColor(this.snapshot?.reasoningEffort ?? "none");
  }
  private showStatusIndicator(indicator?: StatusIndicator): void {
    this.activeStatusIndicator?.dispose();
    this.activeStatusIndicator = indicator;
    this.editor.setWorkingStatusIndicator(indicator);
    this.ui.requestRender();
  }
  private updateStatusIndicator(): void {
    if (!this.isInitialized || this.external || this.snapshot?.status !== "running") return;
    const colorFn = (text: string) => this.editor.borderColor(text);
    if (this.retry) {
      this.showStatusIndicator(new RetryStatusIndicator(this.ui, this.retry.attempt, this.retry.maxAttempts));
    } else if (this.compacting) {
      this.showStatusIndicator(new CompactionStatusIndicator(this.ui, colorFn));
    } else {
      this.showStatusIndicator(new WorkingStatusIndicator(this.ui, "Working", colorFn, () => this.turnStartedAt));
    }
  }

  private report(status?: SessionView["status"]) {
    if (!this.programStatus.report(status)) return;
    if (status === "running") this.updateStatusIndicator();
    else this.showStatusIndicator(undefined);
  }

  private setupKeyHandlers(): void {
    this.editor.onEscape = () => {
      if (this.snapshot?.status === "running" || this.snapshot?.status === "waiting") this.submit("/stop");
      else if (!this.editor.getText().trim()) {
        // Double-escape with empty editor triggers /tree, /fork, or nothing based on setting
        const action = this.settings.doubleEscapeAction;
        if (action !== "none") {
          const now = Date.now();
          if (now - this.lastEscapeTime < 500) {
            if (action === "tree") {
              this.submit("/tree");
            } else {
              this.submit("/fork");
            }
            this.lastEscapeTime = 0;
          } else {
            this.lastEscapeTime = now;
          }
        }
      }
    };
    // Register app action handlers
    this.editor.onAction("app.clear", () => this.handleCtrlC());
    this.editor.onCtrlD = () => this.handleCtrlD();
    this.editor.onAction("app.suspend", () => this.handleCtrlZ());
    this.editor.onAction("app.thinking.cycle", () => this.cycleThinkingLevel());
    this.editor.onAction("app.model.cycleForward", () => this.cycleModel("forward"));
    this.editor.onAction("app.model.cycleBackward", () => this.cycleModel("backward"));

    this.editor.onAction("app.message.followUp", () => this.handleFollowUp());
    this.editor.onAction("app.model.select", () => this.submit("/model"));
    this.editor.onAction("app.tools.expand", () => this.toggleToolOutputExpansion());
    this.editor.onAction("app.thinking.toggle", () => this.toggleThinkingBlockVisibility());
    this.editor.onAction("app.editor.external", () => void this.handleOpenExternalEditor());
    this.editor.onAction(
      "app.message.copy",
      () => void this.handleCopyCommand({ flashConfirmation: true, preferSelection: true }),
    );
    this.editor.onAction("app.session.new", () => this.submit("/new"));
    this.editor.onAction("app.session.tree", () => this.submit("/tree"));
    this.editor.onAction("app.session.fork", () => this.submit("/fork"));
    this.editor.onAction("app.session.resume", () => this.submit("/resume"));

    // Handle clipboard paste (triggered on Ctrl+V). Copied files use their original paths,
    // images are attached via temporary files, and plain text is the final fallback.
    this.editor.onPasteImage = () => {
      void this.handleClipboardPaste();
    };
  }

  private async handleRightClickPaste(): Promise<void> {
    const target = this.renderer.getFocusedComponent();
    const handleInput = target?.handleInput;
    if (!target || !handleInput) return;
    try {
      const text = await this.getClipboard()?.getText();
      if (!text || this.lifetime.signal.aborted || this.renderer.getFocusedComponent() !== target) return;
      handleInput.call(target, `\x1b[200~${safeText(text)}\x1b[201~`);
      this.ui.requestRender();
    } catch {
      // Silently ignore clipboard errors (may not have permission, etc.)
    }
  }

  private readonly handleTerminalInput = (data: string) => {
    if (this.renderer.getFocusedComponent() !== this.editor) {
      if (this.keybindings.matches(data, "app.clear") && this.renderer.getFocusedComponent() instanceof ThemedText) {
        this.quit();
        return { consume: true };
      }
      return;
    }
    if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
      const paths = pastedPaths(data.slice(6, -6));
      if (paths?.length) {
        this.insertFiles(paths);
        return { consume: true };
      }
    }
    return undefined;
  };
  private insertFiles(filePaths: string[]) {
    const paths = filePaths.map((path) => fileToken(path, this.workspace)).join(" ");
    const cursor = this.editor.getCursor?.();
    const currentLine = cursor ? (this.editor.getText().split("\n")[cursor.line] ?? "") : "";
    const characterBeforeCursor = cursor && cursor.col > 0 ? currentLine[cursor.col - 1] : "";
    const characterAfterCursor = cursor ? currentLine[cursor.col] : "";
    const leadingSpace = characterBeforeCursor && !/\s/.test(characterBeforeCursor) ? " " : "";
    const trailingSpace = !characterAfterCursor || !/\s/.test(characterAfterCursor) ? " " : "";
    this.editor.insertTextAtCursor?.(`${leadingSpace}${paths}${trailingSpace}`);
    this.ui.requestRender();
  }
  private async handleClipboardPaste() {
    if (this.paste) return;
    const paste = this.clipboard.read(this.getClipboard());
    this.paste = paste;
    this.editor.disableSubmit = true;
    try {
      const value = await paste;
      if (this.paste !== paste) return;
      if (value.files) this.insertFiles(value.files);
      else if (value.image) this.insertFiles([this.clipboard.save(value.image)]);
      else this.editor.insertTextAtCursor(safeText(value.text));
    } catch (error) {
      if (this.paste === paste)
        this.showError(`Failed to paste from clipboard: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (this.paste === paste) this.cancelPaste();
      this.ui.requestRender();
    }
  }
  private cancelPaste() {
    this.paste = undefined;
    this.editor.disableSubmit = false;
  }
  private async writeClipboard(text: string) {
    const clipboard = this.getClipboard();
    if (!clipboard?.setText) throw new Error("无法写入剪贴板");
    await clipboard.setText(text);
  }
  private handleFollowUp(): void {
    if (this.editor.disableSubmit) return;
    const text = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
    if (!text) return;

    if (!text.startsWith("/") && (this.snapshot?.status === "running" || this.snapshot?.status === "waiting")) {
      this.editor.addToHistory(text);
      this.editor.setText("");
      this.submit(text, "next-turn");
    } else if (this.editor.onSubmit) {
      this.editor.setText("");
      this.editor.onSubmit(text);
    }
  }
  private setupEditorSubmitHandler(): void {
    this.editor.onSubmit = (text: string) => {
      text = text.trim();
      if (!text) return;

      this.editor.addToHistory(text);
      this.submit(text);
    };
  }
  private handleCtrlC(): void {
    const now = Date.now();
    if (now - this.lastSigintTime < 500) {
      this.quit();
    } else {
      this.clearEditor();
      this.lastSigintTime = now;
    }
  }

  private handleCtrlD(): void {
    // Only called when editor is empty (enforced by CustomEditor)
    this.quit();
  }

  private cycleThinkingLevel() {
    this.onCycle?.("effort");
  }
  private cycleModel(direction: "forward" | "backward") {
    this.onCycle?.(direction === "forward" ? "next" : "previous");
  }
  private handleCtrlZ(): void {
    // Keep the event loop alive while suspended. Without this, stopping the TUI
    // can leave Node with no ref'ed handles, causing the process to exit on fg
    // before the SIGCONT handler gets a chance to restore the terminal.
    const suspendKeepAlive = setInterval(() => {}, 2 ** 30);

    // Ignore SIGINT while suspended so Ctrl+C in the terminal does not
    // kill the backgrounded process. The handler is removed on resume.
    const ignoreSigint = () => {};
    process.on("SIGINT", ignoreSigint);

    // Set up handler to restore TUI when resumed
    process.once("SIGCONT", () => {
      clearInterval(suspendKeepAlive);
      process.removeListener("SIGINT", ignoreSigint);
      this.ui.start();
      this.themeController.rebindTui();
      this.programStatus.resume();
      this.ui.requestRender(true);
    });

    try {
      // Stop the TUI (restore terminal to normal mode)
      this.themeController.dispose();
      this.ui.stop();

      // Suspend this client while the host keeps running.
      process.kill(process.pid, "SIGTSTP");
    } catch (error) {
      clearInterval(suspendKeepAlive);
      process.removeListener("SIGINT", ignoreSigint);
      throw error;
    }
  }

  private toggleToolOutputExpansion() {
    this.chatContainer.toggleTools();
    const expanded = this.chatContainer.expanded;
    this.builtInHeader.setExpanded(expanded);
    this.showStatus(`Tool output: ${expanded ? "expanded" : "collapsed"}`);
  }
  private toggleThinkingBlockVisibility() {
    this.chatContainer.toggleThinking();
    this.showStatus(`Thinking blocks: ${this.chatContainer.showThinking ? "visible" : "hidden"}`);
  }
  private async handleOpenExternalEditor(): Promise<void> {
    if (!this.isInitialized || this.external) return;
    this.cancelPaste();
    const controller = (this.external = new AbortController());
    const editorCmd = process.env.VISUAL || process.env.EDITOR || "nano";
    const content = this.editor.getExpandedText?.() ?? this.editor.getText();
    this.report();
    this.themeController.dispose();
    this.ui.stop();
    try {
      const result = await editInExternalEditor({
        command: editorCmd,
        signal: controller.signal,
        content,
      });
      if (controller.signal.aborted) return;
      if (result.status === "complete") {
        this.editor.setText(safeText(result.content));
      } else {
        this.showStatus(result.message);
      }
    } finally {
      if (!controller.signal.aborted) {
        this.external = undefined;
        this.ui.start();
        this.themeController.rebindTui();
        this.report(this.snapshot?.status);
        this.ui.requestRender(true);
      }
    }
  }

  // =========================================================================
  // UI helpers
  // =========================================================================

  clearEditor(): void {
    this.cancelPaste();
    this.editor.setText("");
    this.ui.requestRender();
  }

  diagnostic(notice: TurnNotice): void {
    if (notice.level === "error") this.showError(notice.message);
    else this.showWarning(notice.message);
  }

  showError(errorMessage: string): void {
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(
      new ThemedText(() => theme.fg("error", `Error: ${safeText(errorMessage)}`), this.settings.outputPad, 0),
    );
    this.ui.requestRender();
  }

  showWarning(warningMessage: string): void {
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(
      new ThemedText(() => theme.fg("warning", `Warning: ${safeText(warningMessage)}`), 1, 0),
    );
    this.ui.requestRender();
  }

  private showStatus(message: string): void {
    const children = this.chatContainer.children;
    const last = children.length > 0 ? children[children.length - 1] : undefined;
    const secondLast = children.length > 1 ? children[children.length - 2] : undefined;

    if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
      this.lastStatusMessage = safeText(message);
      this.lastStatusText.invalidate();
      this.ui.requestRender();
      return;
    }

    const spacer = new Spacer(1);
    this.lastStatusMessage = safeText(message);
    const text = new ThemedText(() => theme.fg("dim", this.lastStatusMessage), 1, 0);
    this.chatContainer.addChild(spacer);
    this.chatContainer.addChild(text);
    this.lastStatusSpacer = spacer;
    this.lastStatusText = text;
    this.ui.requestRender();
  }

  private async handleCopyCommand(
    options: { flashConfirmation?: boolean; preferSelection?: boolean } = {},
  ): Promise<void> {
    if (
      options.preferSelection &&
      this.ui instanceof TuiAltScreen &&
      !this.ui.getCopyOnSelect() &&
      this.ui.hasActiveSelection()
    ) {
      await this.ui.copyActiveSelectionToClipboard();
      return;
    }

    const text = this.chatContainer.lastReply;
    if (!text) {
      this.showError("No agent messages to copy yet.");
      return;
    }

    try {
      await this.writeClipboard(text);
      if (options.flashConfirmation && this.ui instanceof TuiAltScreen) {
        this.ui.flash("Copied!");
      } else {
        this.showStatus("Copied last agent message to clipboard");
      }
    } catch (error) {
      this.showError(error instanceof Error ? error.message : String(error));
    }
  }

  private handleReloadCommand(): void {
    this.keybindings.reload();
    loadCustomThemes();
    const themes = getAvailableThemes();
    const missing = this.settings.currentTheme.split("/").find((name) => !themes.includes(name));
    if (missing) this.settings.currentTheme = SYSTEM_THEME_NAME;
    this.themeController.applyFromSettings();
    this.setupAutocompleteProvider();
    const keybindingsError = this.keybindings.getLoadError();
    if (keybindingsError) this.showError(keybindingsError);
    if (missing) this.showError(`Theme "${missing}" unavailable. Fell back to the system theme.`);
    if (!keybindingsError && !missing) this.showStatus("Reloaded keybindings and themes");
  }

  private getAppKeyDisplay(action: AppKeybinding): string {
    return keyDisplayText(action);
  }

  /**
   * Get capitalized display string for an editor keybinding action.
   */
  private getEditorKeyDisplay(action: Keybinding): string {
    return keyDisplayText(action);
  }

  private handleHotkeysCommand(): void {
    // Navigation keybindings
    const cursorUp = this.getEditorKeyDisplay("tui.editor.cursorUp");
    const cursorDown = this.getEditorKeyDisplay("tui.editor.cursorDown");
    const cursorLeft = this.getEditorKeyDisplay("tui.editor.cursorLeft");
    const cursorRight = this.getEditorKeyDisplay("tui.editor.cursorRight");
    const cursorWordLeft = this.getEditorKeyDisplay("tui.editor.cursorWordLeft");
    const cursorWordRight = this.getEditorKeyDisplay("tui.editor.cursorWordRight");
    const cursorLineStart = this.getEditorKeyDisplay("tui.editor.cursorLineStart");
    const cursorLineEnd = this.getEditorKeyDisplay("tui.editor.cursorLineEnd");
    const jumpForward = this.getEditorKeyDisplay("tui.editor.jumpForward");
    const jumpBackward = this.getEditorKeyDisplay("tui.editor.jumpBackward");
    const pageUp = this.getEditorKeyDisplay("tui.editor.pageUp");
    const pageDown = this.getEditorKeyDisplay("tui.editor.pageDown");

    // Editing keybindings
    const submit = this.getEditorKeyDisplay("tui.input.submit");
    const newLine = this.getEditorKeyDisplay("tui.input.newLine");
    const deleteWordBackward = this.getEditorKeyDisplay("tui.editor.deleteWordBackward");
    const deleteWordForward = this.getEditorKeyDisplay("tui.editor.deleteWordForward");
    const deleteToLineStart = this.getEditorKeyDisplay("tui.editor.deleteToLineStart");
    const deleteToLineEnd = this.getEditorKeyDisplay("tui.editor.deleteToLineEnd");
    const yank = this.getEditorKeyDisplay("tui.editor.yank");
    const yankPop = this.getEditorKeyDisplay("tui.editor.yankPop");
    const undo = this.getEditorKeyDisplay("tui.editor.undo");
    const tab = this.getEditorKeyDisplay("tui.input.tab");
    const cancelAutocomplete = this.getEditorKeyDisplay("tui.select.cancel");

    // App keybindings
    const interrupt = this.getAppKeyDisplay("app.interrupt");
    const clear = this.getAppKeyDisplay("app.clear");
    const exit = this.getAppKeyDisplay("app.exit");
    const suspend = this.getAppKeyDisplay("app.suspend");
    const cycleThinkingLevel = this.getAppKeyDisplay("app.thinking.cycle");
    const cycleModelForward = this.getAppKeyDisplay("app.model.cycleForward");
    const selectModel = this.getAppKeyDisplay("app.model.select");
    const expandTools = this.getAppKeyDisplay("app.tools.expand");
    const toggleThinking = this.getAppKeyDisplay("app.thinking.toggle");
    const externalEditor = this.getAppKeyDisplay("app.editor.external");
    const cycleModelBackward = this.getAppKeyDisplay("app.model.cycleBackward");
    const copyMessage = this.getAppKeyDisplay("app.message.copy");
    const followUp = this.getAppKeyDisplay("app.message.followUp");
    const pasteImage = this.getAppKeyDisplay("app.clipboard.pasteImage");

    let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${followUp}\` | Queue follow-up after the current turn |
| \`${newLine}\` | New line |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${cancelAutocomplete}\` | Cancel autocomplete |
| \`${interrupt}\` | Stop current turn |
| \`${clear}\` | Clear editor (first) / exit (second) |
| \`${exit}\` | Exit (when editor is empty) |
| \`${suspend}\` | Suspend to background |
| \`${cycleThinkingLevel}\` | Cycle thinking level |
| \`${cycleModelForward}\` / \`${cycleModelBackward}\` | Cycle models |
| \`${selectModel}\` | Open model selector |
| \`${expandTools}\` | Toggle turn and tool output expansion |
| \`${toggleThinking}\` | Toggle thinking block visibility |
| \`${externalEditor}\` | Edit message in external editor |
| \`${copyMessage}\` | Copy selection or last assistant message |
| \`${pasteImage}\` | Paste files on macOS, images, or text from clipboard |
| \`/\` | Slash commands |
`;

    for (const action of ["app.session.new", "app.session.tree", "app.session.fork", "app.session.resume"] as const) {
      const keyDisplay = this.getAppKeyDisplay(action);
      const description = this.keybindings.getDefinition(action).description;
      if (keyDisplay) hotkeys += `| \`${keyDisplay}\` | ${description} |\n`;
    }
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new DynamicBorder());
    this.chatContainer.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "Keyboard Shortcuts")), 1, 0));
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new Markdown(hotkeys.trim(), 1, 1, getMarkdownTheme()));
    this.chatContainer.addChild(new DynamicBorder());
    this.ui.requestRender();
  }

  command(text: string) {
    if (text === "/settings") this.showSettingsSelector();
    else if (text === "/reload") this.handleReloadCommand();
    else if (text === "/copy") void this.handleCopyCommand();
    else if (text === "/session" && this.snapshot) this.handleSessionCommand(this.snapshot);
    else if (text === "/hotkeys") this.handleHotkeysCommand();
    else return false;
    return true;
  }
  private updatePendingMessagesDisplay() {
    this.pendingMessagesContainer.clear();

    const preview = (input: LocalPendingInput) => safeText(input.parts ? messageText(input.parts) : input.text);
    const steeringMessages = this.pending.filter((input) => input.mode === "follow-up").map(preview);
    const followUpMessages = this.pending.filter((input) => input.mode === "next-turn").map(preview);
    if (steeringMessages.length > 0 || followUpMessages.length > 0) {
      this.pendingMessagesContainer.addChild(new Spacer(1));
      for (const message of steeringMessages) {
        const text = theme.fg("dim", `Steering: ${message}`);
        this.pendingMessagesContainer.addChild(new TruncatedText(text, this.settings.outputPad, 0));
      }
      for (const message of followUpMessages) {
        const text = theme.fg("dim", `Follow-up: ${message}`);
        this.pendingMessagesContainer.addChild(new TruncatedText(text, this.settings.outputPad, 0));
      }
    }
  }
  get busy() {
    return !!this.activeSelectorToken;
  }
  private disposeActiveSelector(): void {
    const dispose = this.activeSelectorDispose;
    this.activeSelectorToken = undefined;
    this.activeSelectorDispose = undefined;
    dispose?.();
  }

  /**
   * Shows a selector component in place of the editor.
   * @param create Factory that receives a `done` callback and returns the component and focus target
   */
  private showSelector(
    create: (done: (action?: () => void) => void) => { component: Component; focus: Component; dispose?: () => void },
  ): void {
    const token = {};
    this.cancelPaste();
    const done = (action?: () => void) => {
      if (this.activeSelectorToken !== token) return;
      const interaction = this.interaction;
      this.dismiss();
      action?.();
      if (this.busy) this.interaction = interaction;
      else this.onIdle?.();
    };
    const created = create(done);

    this.disposeActiveSelector();
    this.activeSelectorToken = token;
    this.activeSelectorDispose = created.dispose;
    this.editorContainer.clear();
    this.editorContainer.addChild(created.component);
    this.ui.setFocus(created.focus);
    this.ui.requestRender();
  }

  dismiss() {
    this.disposeActiveSelector();
    this.interaction = undefined;
    this.statusContainer.clear();
    this.editorContainer.clear();
    this.editorContainer.addChild(this.editor);
    this.ui.setFocus(this.editor);
    this.ui.requestRender();
  }
  loading(message: string) {
    this.showSelector(() => {
      const component = new ThemedText(() => theme.fg("muted", message), 0, 1);
      return { component, focus: component };
    });
  }
  setDraft(text: string) {
    this.editor.setText(safeText(text));
    this.ui.requestRender();
  }
  showUserMessageSelector(
    { prompts: userMessages }: ReturnType<typeof sessionTree>,
    navigate: (destination: SessionDestination) => void,
  ): void {
    if (userMessages.length === 0) {
      this.showStatus("No messages to fork from");
      return;
    }
    const initialSelectedId = userMessages.at(-1)?.id;
    this.showSelector((done) => {
      const selector = new UserMessageSelectorComponent(
        userMessages,
        (entryId) => {
          const { target, draft } = userMessages.find((entry) => entry.id === entryId)!;
          done(() => navigate(target ? { type: "fork", target, draft } : { type: "new", draft }));
        },
        () => {
          done();
          this.ui.requestRender();
        },
        initialSelectedId,
      );
      return { component: selector, focus: selector.getMessageList() };
    });
  }
  showTreeSelector(
    { roots: tree, leaf: realLeafId, nodes }: ReturnType<typeof sessionTree>,
    navigate: (destination: SessionDestination) => void,
  ): void {
    if (!realLeafId || !tree.length) {
      this.showStatus("No entries in session");
      return;
    }
    this.showSelector((done) => {
      const selector = new TreeSelectorComponent(
        tree,
        realLeafId,
        this.ui.terminal.rows,
        (entryId) => {
          const { target, draft } = nodes.get(entryId)!.entry;
          if (!target) {
            this.showStatus("Use /fork to start from the first prompt");
            return;
          }
          if (target === realLeafId) {
            done();
            this.showStatus("Already at this point");
            return;
          }
          done(() => navigate({ type: "select", expectedLeaf: realLeafId, target, draft }));
        },
        () => {
          done();
          this.ui.requestRender();
        },
        undefined,
        this.settings.treeFilterMode,
      );
      selector.onCopy = (text) => {
        if (!text) return;
        void this.writeClipboard(text).then(
          () => this.showStatus("Copied to clipboard"),
          (error: unknown) => this.showError(String(error)),
        );
      };
      return { component: selector, focus: selector };
    });
  }
  selectSession(menu: SessionMenu) {
    this.showSelector((done) => {
      const selector = new SessionSelectorComponent(
        { ...menu, choose: (id) => done(() => menu.choose(id)), cancel: () => done(menu.cancel) },
        this.workspace,
        () => this.ui.requestRender(),
      );
      return { component: selector, focus: selector, dispose: () => selector.dispose() };
    });
  }
  private enabledModelIds: string[] | null = null;
  getScopedModels(available: Provider[]) {
    return scopedModels(available, this.enabledModelIds);
  }
  showModelsSelector(availableModels: Provider[]) {
    this.models = availableModels;
    this.showSelector((done) => {
      const selector = new ScopedModelsSelectorComponent(
        {
          allModels: availableModels,
          enabledModelIds: this.enabledModelIds,
        },
        {
          onChange: (enabledIds) => {
            this.enabledModelIds = enabledIds;
            this.ui.requestRender();
          },
          onCancel: () => {
            done();
            this.ui.requestRender();
          },
        },
      );
      return { component: selector, focus: selector };
    });
  }
  selectModel(items: Provider[], current: string, choose: (id: string) => void, initialSearchInput = "") {
    this.showSelector((done) => {
      const selector = new ModelSelectorComponent(
        this.ui,
        current,
        items,
        (id) => done(() => choose(id)),
        () => done(),
        initialSearchInput,
        this.getScopedModels(items),
      );
      return { component: selector, focus: selector };
    });
  }
  selectThinking(
    current: LocalReasoningEffort,
    levels: LocalReasoningEffort[],
    choose: (level: LocalReasoningEffort) => void,
  ) {
    this.showSelector((done) => {
      const selector = new ThinkingSelectorComponent(
        current,
        levels,
        (level) => done(() => choose(level)),
        () => done(),
      );
      return { component: selector, focus: selector };
    });
  }
  private handleSessionCommand(stats: SessionView): void {
    const model = this.modelName(stats.providerId);
    const renderInfo = (): string => {
      let info = `${theme.bold("Session Info")}\n\n`;
      info += `${theme.fg("dim", "ID:")} ${safeText(stats.id ?? "首条消息发送后生成")}\n`;
      info += `${theme.fg("dim", "Workspace:")} ${safeText(stats.workspace)}\n`;
      info += `${theme.fg("dim", "Model:")} ${safeText(model)} • ${stats.reasoningEffort}\n\n`;
      info += `${theme.bold("Context")}\n${safeText(contextLabel(stats))}`;
      return info;
    };
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new ThemedText(renderInfo, this.settings.outputPad, 0));
    this.ui.requestRender();
  }
  private showSettingsSelector(): void {
    this.showSelector((done) => {
      const settings = this.settings;
      const selector = new SettingsSelectorComponent(
        { ...settings, terminalTheme: this.themeController.getTerminalTheme(), availableThemes: getAvailableThemes() },
        {
          onDoubleEscapeActionChange: (action) => {
            settings.doubleEscapeAction = action;
          },
          onTreeFilterModeChange: (mode) => {
            settings.treeFilterMode = mode;
          },
          onThemePreview: (themeName) => this.themeController.preview(themeName),
          onThemeChange: (name) => {
            settings.currentTheme = name;
            this.themeController.applyFromSettings();
          },
          onHideThinkingBlockChange: (hidden) => {
            if (settings.hideThinkingBlock !== hidden) this.chatContainer.toggleThinking();
          },
          onMermaidRenderingModeChange: (mode) => {
            settings.mermaidRenderingMode = mode;
            this.chatContainer.invalidate();
            this.ui.requestRender();
          },
          onShowImagesChange: (enabled) => {
            settings.showImages = enabled;
            this.ui.requestRender();
          },
          onImageWidthCellsChange: (width) => {
            settings.imageWidthCells = width;
            this.ui.requestRender();
          },
          onShowHardwareCursorChange: (enabled) => {
            settings.showHardwareCursor = enabled;
            this.ui.setShowHardwareCursor(enabled);
          },
          onEditorPaddingXChange: (padding) => {
            settings.editorPaddingX = padding;
            this.editor.setPaddingX(padding);
          },
          onOutputPadChange: (padding) => {
            this.chatContainer.setOutputPad(padding);
            this.updatePendingMessagesDisplay();
          },
          onAutocompleteMaxVisibleChange: (maxVisible) => {
            settings.autocompleteMaxVisible = maxVisible;
            this.editor.setAutocompleteMaxVisible(maxVisible);
          },
          onClearOnShrinkChange: (enabled) => {
            settings.clearOnShrink = enabled;
            this.ui.setClearOnShrink(enabled);
            if (!enabled && !this.activeStatusIndicator) {
              this.statusContainer.clear();
            }
          },
          onShowTerminalProgressChange: (enabled) => {
            settings.showTerminalProgress = enabled;
            this.programStatus.setProgress(enabled);
          },
          onTuiModeChange: (mode) => {
            if (!this.switchTuiMode(mode)) {
              selector.getSettingsList().updateValue("tui-mode", this.ui.mode);
              this.showStatus("Close active overlays before changing TUI mode");
              return;
            }
            settings.tuiMode = mode;
            if (!this.activeStatusIndicator) this.statusContainer.clear();
            this.showStatus(`TUI mode: ${mode}`);
          },
          onFullscreenExitOutputChange: (output) => {
            settings.fullscreenExitOutput = output;
          },
          onFullscreenScrollbarChange: (mode) => {
            settings.fullscreenScrollbar = mode;
            this.transcriptScrollView.setScrollbar(mode);
          },
          onFullscreenCopyOnSelectChange: (enabled) => {
            settings.fullscreenCopyOnSelect = enabled;
            if (this.renderer instanceof TuiAltScreen) this.renderer.setCopyOnSelect(enabled);
          },
          onFullscreenWheelScrollLinesChange: (lines) => {
            settings.fullscreenWheelScrollLines = lines;
            if (this.renderer instanceof TuiAltScreen) this.renderer.setWheelScrollLines(lines);
          },
          onCancel: () => {
            done();
            this.ui.requestRender();
          },
        },
      );
      return {
        component: selector,
        focus: selector.getSettingsList(),
        dispose: () => this.themeController.cancelPreview(),
      };
    });
  }
  select(picker: Picker) {
    this.showSelector((done) => {
      const selector = new InteractionSelectorComponent(
        picker,
        (index) => done(() => picker.choose(index)),
        () => done(picker.cancel),
        () => this.toggleToolOutputExpansion(),
      );
      if (picker.detail) this.statusContainer.addChild(new Text(safeText(picker.detail), 1, 0));
      return { component: selector, focus: selector };
    });
  }
  ask(title: string, submit: (value: string) => void, prompt?: string) {
    this.showSelector((done) => {
      const input = new InteractionInputComponent(
        safeText(title),
        (value) => done(() => submit(value)),
        () => done(),
        prompt ? safeText(prompt) : undefined,
      );
      return { component: input, focus: input };
    });
  }
  restore(text: string, error: string) {
    if (!this.editor.getText() && !/^\/(?:stop|steer|model)$/.test(text)) this.editor.setText(text);
    this.showError(error);
  }
  notice(message: string) {
    this.chatContainer.notice(message);
  }
  reportError(message: string) {
    this.showError(message);
  }
  onState(snapshot: SessionView, previous?: SessionView) {
    const { pendingInputs } = snapshot;
    for (const input of pendingInputs) {
      if (
        input.state === "not_delivered" &&
        !previous?.pendingInputs.some((item) => item.id === input.id && item.state === input.state)
      )
        this.notice(
          "补充未送达 · " +
            (input.parts ? messageText(input.parts) : input.text) +
            (input.reason ? " · " + input.reason : ""),
        );
    }
    this.update(snapshot);
  }
  resetHistory() {
    this.chatContainer.clear();
  }
  private clearOperationStatus() {
    this.retry = undefined;
    this.compacting = false;
    this.renderWidgets();
  }
  private renderWidgets() {
    this.renderWidgetContainer(this.widgetContainerAbove);
    this.ui.requestRender();
  }
  private renderWidgetContainer(container: Container) {
    container.clear();
    container.addChild(new Spacer(1));
    const add = (label: string) =>
      container.addChild(new ThemedText(() => theme.fg("muted", label), this.settings.outputPad, 0));
    if (this.settingsFrame?.effectiveAt === "next-step") add("配置已更新，将在下次模型调用时生效");
    // Retry takes over the editor border while compaction is still active.
    if (this.compacting && this.retry) add("正在压缩上下文");
  }
  private updateSettingsFrame(frame: SettingsFrame) {
    const previous = this.settingsFrame;
    if (previous) {
      if (BigInt(frame.settingsRevision) < BigInt(previous.settingsRevision)) return;
      if (frame.effectiveAt === "next-step" && frame.settingsRevision === previous.settingsRevision) return;
      if (
        frame.effectiveAt === "current-step" &&
        previous.effectiveAt === "next-step" &&
        (frame.settingsRevision !== previous.settingsRevision ||
          frame.providerId !== previous.providerId ||
          frame.reasoningEffort !== previous.reasoningEffort ||
          frame.authorizationMode !== previous.authorizationMode)
      )
        return;
    }
    this.settingsFrame = frame;
    this.renderWidgets();
  }
  onSegmentStart() {
    this.settingsFrame = undefined;
    this.turnStartedAt = undefined;
    this.clearOperationStatus();
    this.updateStatusIndicator();
    this.chatContainer.finish();
  }
  onUser(parts: LocalUserMessagePart[]) {
    this.chatContainer.user(messageText(parts));
  }
  onHistory(message: SessionMessage) {
    if (message.role === "assistant") this.chatContainer.history(message);
    else if (message.role === "user") {
      const text = messageText(message.parts);
      this.chatContainer.user(text);
      // A history preview cannot reconstruct an attachment reference.
      if (message.parts.every((part) => part.type === "text")) this.editor.addToHistory(safeText(text));
    } else this.notice(messageText(message.parts));
  }
  dismissInteraction(id: string) {
    if (this.interaction === id) this.dismiss();
  }
  presentInteraction(binding: LocalInteractionBinding, input: unknown) {
    if (this.onResponse && presentInteraction(this, binding, input, this.onResponse))
      this.interaction = binding.interactionId;
    else this.notice(binding.request.prompt + " · 请在桌面端处理");
  }
  onChunk(chunk: SessionChunk) {
    if (chunk.type === "start") {
      const metadata = chunk.messageMetadata;
      const start =
        metadata && typeof metadata === "object" && "startedAt" in metadata && typeof metadata.startedAt === "string"
          ? Date.parse(metadata.startedAt)
          : NaN;
      this.turnStartedAt = Number.isFinite(start) ? start : undefined;
      this.ui.requestRender();
    } else if (chunk.type === "data-session-settings") {
      this.updateSettingsFrame(chunk.data as SettingsFrame);
    } else if (chunk.type === "data-model-retry") {
      const data = chunk.data as { state: string; attempt: number; maxAttempts: number };
      this.retry = data.state === "retrying" ? data : undefined;
      this.renderWidgets();
      this.updateStatusIndicator();
    } else if (chunk.type === "data-context-compaction") {
      this.compacting = (chunk.data as { state: string }).state === "started";
      this.renderWidgets();
      this.updateStatusIndicator();
    } else if (chunk.type === "data-context-usage" && this.snapshot) {
      const contextUsage = chunk.data as LocalContextUsage;
      this.snapshot = { ...this.snapshot, contextUsage };
      this.ui.requestRender();
    } else if (chunk.type === "start-step") this.chatContainer.step();
    else if (chunk.type === "reset-step") this.chatContainer.resetStep();
    else if (chunk.type === "finish") {
      this.turnStartedAt = undefined;
      this.settingsFrame = undefined;
      this.clearOperationStatus();
      this.showStatusIndicator();
      this.chatContainer.complete(chunk.messageMetadata);
    } else if (chunk.type === "data-file") this.chatContainer.file(chunk.id, chunk.data);
    else if (chunk.type === "source-url" || chunk.type === "source-document") this.chatContainer.source(chunk);
    else if (chunk.type === "file") this.chatContainer.attachment(chunk.url, messageText([chunk]), chunk.mediaType);
    else if ("toolCallId" in chunk || chunk.type === "tool-approval-response") {
      this.chatContainer.tool(chunk);
    } else if (chunk.type === "reasoning-delta") this.chatContainer.thinking(chunk.delta, chunk.id);
    else if (chunk.type === "reasoning-end") this.chatContainer.endThinking(chunk.id);
    else if (chunk.type === "text-delta") this.chatContainer.assistant(chunk.delta, chunk.id);
    else if (chunk.type === "text-end") this.chatContainer.finish(chunk.id);
    else if (chunk.type === "steering-message") this.delivered(chunk.id, messageText(chunk.parts));
  }

  update(snapshot: SessionView) {
    if (this.snapshot?.turnId !== snapshot.turnId || (snapshot.status !== "running" && snapshot.status !== "waiting")) {
      this.turnStartedAt = undefined;
      this.settingsFrame = undefined;
      this.clearOperationStatus();
    } else if (snapshot.status === "waiting") this.clearOperationStatus();
    if (!this.snapshot) this.dismiss();
    if (this.workspace !== snapshot.workspace) {
      this.workspace = snapshot.workspace;
      this.setupAutocompleteProvider();
    }
    if (this.isInitialized && !this.footerData) {
      this.footerData = new FooterDataProvider(snapshot.workspace);
      this.footerData.onBranchChange(() => this.ui.requestRender());
    }
    this.snapshot = snapshot;
    this.updateEditorBorderColor();
    if (this.isInitialized && !this.external) this.report(snapshot.status);
    this.pending = snapshot.pendingInputs.filter((input) => input.state === "accepted");
    this.updatePendingMessagesDisplay();
    this.ui.requestRender();
  }
  delivered(id: string, text: string) {
    this.pending = this.pending.filter((input) => input.id !== id);
    this.updatePendingMessagesDisplay();
    this.chatContainer.supplement(text);
  }
  leaveSession() {
    this.snapshot = undefined;
    this.close();
  }
  close = () => {
    if (this.welcome) {
      this.welcome = undefined;
      this.showHeader();
    }
    this.lifetime.abort();
    this.cancelPaste();
    this.disposeActiveSelector();
    this.clipboard.close();
    this.footerData?.dispose();
    if (!this.isInitialized) return;
    this.isInitialized = false;
    this.report();
    this.external?.abort();
    this.themeController.dispose();
    process.stdin.off("end", this.quit);
    process.off("exit", this.close);
    process.off("SIGTERM", this.quit);
    this.editorContainer.clear();
    this.statusContainer.clear();
    this.editorContainer.addChild(new Spacer(1));
    if (!this.external) this.stopInteractiveTui();
    if (this.snapshot?.id)
      process.stderr.write(theme.fg("dim", "继续对话  ") + "comer resume " + safeText(this.snapshot.id) + "\n");
  };
}
