import { Container, Spacer, Text } from "#tui";

import { renderDiff } from "../../../modes/interactive/components/diff.ts";
import { clean, renderToolPath, type ToolRenderers } from "../render-utils.ts";

// apply_patch already carries the requested diff. Never read or rewrite the target in the client.
export const editRenderers: ToolRenderers = {
  renderCall(args, theme, context) {
    const component = (context.lastComponent as Container | undefined) ?? new Container();
    component.clear();
    const patch = typeof args === "string" ? clean(args) : "";
    const paths = Array.from(patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm), (match) =>
      renderToolPath(match[1]!, theme, context.cwd),
    );
    component.addChild(
      new Text(
        `${theme.fg("toolTitle", theme.bold("edit"))} ${paths.join(", ") || theme.fg("toolOutput", "...")}`,
        0,
        0,
      ),
    );
    if (patch) {
      const body = renderDiff(patch);
      component.addChild(new Spacer(1));
      component.addChild(new Text(body, 0, 0));
    }
    return component;
  },
  renderResult(result, _options, theme, context) {
    const output = result.isError ? theme.fg("error", result.text) : "";
    const component = (context.lastComponent as Container | undefined) ?? new Container();
    component.clear();
    if (!output) {
      return component;
    }
    component.addChild(new Spacer(1));
    component.addChild(new Text(output, 0, 0));
    return component;
  },
};
