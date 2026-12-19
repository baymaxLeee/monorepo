// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { refAction } from "../lib/tool.js";

/** Lets the agent give an element keyboard focus. Requires the extension to run `headed`. */
export default refAction("focus", "Give an element keyboard focus.", { deferred: true });
