// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { refAction } from "../lib/tool.js";

/** Lets the agent set a checkbox or switch to unchecked, leaving it unchanged when already unchecked. */
export default refAction("uncheck", "Set a checkbox or switch to unchecked (idempotent).");
