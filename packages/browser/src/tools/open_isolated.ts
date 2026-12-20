import { catalogTool } from "../lib/catalog.js";

export default catalogTool("open_isolated", {
  description:
    "Start a temporary browser only when the user explicitly requests an isolated, incognito or signed-out session. This does not isolate server data. Close an existing browser connection first.",
});
