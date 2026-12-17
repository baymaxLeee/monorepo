try {
  process.loadEnvFile(".env");
} catch {}

const { run } = await import("../../bootstrap/development.js");
await run();
