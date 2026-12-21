import { PluginUnavailableError, ToolBlockedError } from "@repo/runtime-core";

export class BrowserUnavailableError extends PluginUnavailableError {
  constructor(reason: string) {
    super(
      "browser",
      reason +
        " Browser session ended for this turn. Do not retry, sleep, reload the plugin or delegate browser work. Report any gaps using the evidence already collected.",
    );
  }
}

export function lostConnection(isolated: boolean) {
  const open = isolated ? "browser__open_isolated" : "browser__open";
  return new ToolBlockedError({
    code: "BROWSER_CONNECTION_LOST",
    source: "browser",
    message:
      "Browser connection lost. The last action may have run. Do not repeat it. Call " +
      open +
      " once with the authorized URL and inspect the fresh page before continuing.",
    retryable: false,
  });
}
