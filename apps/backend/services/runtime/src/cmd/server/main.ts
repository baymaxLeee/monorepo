try {
  process.loadEnvFile();
} catch {}

const { run } = await import("../../bootstrap/server.js");
await run();
