// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { refAction } from "../lib/tool.js";

/** Lets the agent physically triple-click an element. Requires the extension to run `headed`. */
export default refAction("triple-click", "Physically triple-click an element.", { deferred: true });
