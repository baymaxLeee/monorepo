import { catalogTool } from "../lib/catalog.js";

/** Lets the agent wait for a fixed number of milliseconds. */
export default catalogTool("wait_ms", { hiddenArguments: ["timeoutMs"] });
