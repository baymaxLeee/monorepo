import { defineConfig } from "nitro";

// Worker-only build graph. Server and sandbox run their explicit cmd entrypoints;
// they must not be added to this bundle or inherit Workflow World configuration.
export default defineConfig({
  modules: ["workflow/nitro"],
  // The production launcher loads Nitro through tsx, so dependencies can be
  // resolved through both import and require conditions. Full-trace packages
  // whose conditional exports must remain complete in the worker image.
  traceDeps: ["@workflow/world-postgres*", "zod*"],
  routes: {
    "/**": "./src/cmd/worker/app.ts",
  },
});
