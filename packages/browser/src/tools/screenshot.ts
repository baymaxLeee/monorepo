// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";
import type { ScreenshotOutput } from "../lib/screenshot.js";

/** Lets the agent capture a screenshot of the page. Small images are shown to the user inline, and the model gets the capture metadata instead of the image data. */
export default catalogTool<ScreenshotOutput>("screenshot", {
  description:
    "Capture and deliver a screenshot inline in this conversation. Choose ONE capture per requested view: viewport by default, fullPage only for a whole document, selector only for a crop. Every call sends a separate image. No file path or Markdown link is needed.",
  toModelOutput() {
    return {
      type: "json",
      value: {
        screenshot:
          "One screenshot already delivered inline. If this was the final view, reply now. Do not send another version or search for, copy or link a file.",
      },
    };
  },
});
