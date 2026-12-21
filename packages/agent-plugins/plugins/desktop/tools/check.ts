// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { refAction } from "../lib/tool.js";

/** Lets the agent set a checkbox or switch to checked, leaving it unchanged when already checked. */
export default refAction("check", "Set a checkbox or switch to checked (idempotent).");
