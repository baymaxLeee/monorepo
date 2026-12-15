import { defineConfig } from "nitro";

export default defineConfig({
  modules: ["workflow/nitro"],
  // The standalone image loads World dynamically. Preserve migration files
  // and conditional exports alongside the HTTP server bundle.
  traceDeps: ["@workflow/world-postgres*", "zod*"],
  routes: {
    "/**": "./src/cmd/worker/app.ts",
  },
});
