try {
  process.loadEnvFile(".env.sandbox");
} catch {}

const { run } = await import("../../bootstrap/sandbox.js");
await run();
