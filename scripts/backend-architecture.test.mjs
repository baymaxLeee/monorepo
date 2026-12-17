import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { backendArchitectureErrors } from "./backend-architecture.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "backend-architecture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, value) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), value);
  };
  return { root, write };
}

test("rejects inward layers importing concrete outer adapters", (t) => {
  const { root, write } = fixture(t);
  write(
    "apps/backend/services/demo/internal/application/service.go",
    'package application\nimport "example.com/demo/internal/infrastructure/persistence"\n',
  );
  assert.match(backendArchitectureErrors(root).join("\n"), /application must not import outer infrastructure/);
});

test("accepts adapters implementing application-owned ports", (t) => {
  const { root, write } = fixture(t);
  write("apps/backend/services/demo/internal/application/ports.go", "package application\n");
  write(
    "apps/backend/services/demo/internal/infrastructure/persistence/repository.go",
    'package persistence\nimport "example.com/demo/internal/application"\n',
  );
  write(
    "apps/backend/services/demo/cmd/server/main.go",
    'package main\nimport "example.com/demo/internal/bootstrap"\n',
  );
  assert.deepEqual(backendArchitectureErrors(root), []);
});

test("requires architecture exceptions to stay exact and in use", (t) => {
  const { root, write } = fixture(t);
  write("apps/backend/services/demo/internal/application/service.go", "package application\n");
  write(
    "apps/backend/architecture-import-exceptions.json",
    JSON.stringify([
      {
        source: "apps/backend/services/demo/internal/application/service.go",
        targets: ["example.com/demo/internal/infrastructure/persistence"],
      },
    ]),
  );
  assert.match(backendArchitectureErrors(root).join("\n"), /stale backend architecture exception/);
});

test("rejects concrete dependencies across service languages and accepts bootstrap wiring", (t) => {
  const { root, write } = fixture(t);
  const base = "apps/backend/services/demo/";
  write(
    base + "src/application/deep/task.ts",
    `import type { Store } from "../../infrastructure/db.js";
    const workflow = await import("workflow/api");
    export { x } from "../../bootstrap/config.js";`,
  );
  write(
    base + "src/application/search.py",
    "from infrastructure.clients import storage\nimport sqlalchemy as db\nfrom bootstrap.config import settings\n",
  );
  write(base + "internal/application/service.go", 'package application\nimport "net/http"\n');
  write(base + "src/bootstrap/app.ts", 'import { storage } from "../infrastructure/db.js";');
  write(base + "src/bootstrap/app.py", "import sqlalchemy\n");
  write(base + "src/application/helper.ts", '// import { db } from "../infrastructure/db.js";');
  const failures = backendArchitectureErrors(root);
  assert.equal(failures.length, 7, failures.join("\n"));
  for (const name of [
    "infrastructure/db",
    "workflow/api",
    "bootstrap/config",
    "infrastructure.clients",
    "sqlalchemy",
    "bootstrap.config",
    "net/http",
  ])
    assert.ok(
      failures.some((line) => line.includes(name)),
      name,
    );
});

test("entrypoints only wire service code through bootstrap", (t) => {
  const { root, write } = fixture(t);
  const base = "apps/backend/services/demo/";
  write(base + "src/cmd/server/main.ts", 'import { db } from "../../infrastructure/store.js";');
  write(base + "src/main.py", "from fastapi import FastAPI\nfrom application.api import app\n");
  write(base + "src/cmd/worker.py", "from bootstrap.worker import run\n");
  write(base + "cmd/server/main.go", 'package main\nimport "demo/internal/application"\n');
  const errors = backendArchitectureErrors(root);
  assert.equal(errors.length, 3, errors.join("\n"));
  assert.ok(errors.every((error) => error.includes("entrypoint")));
});

test("checks type-only, relative and driver imports without double-counting Go import blocks", (t) => {
  const { root, write } = fixture(t);
  const base = "apps/backend/services/demo/";
  write(base + "src/domain/policy.ts", 'type A=import("#runtime/transport").A; const orm = require("drizzle-orm");');
  write(base + "src/application/task.py", "from .. import infrastructure\nfrom . import helper\n");
  write(
    base + "internal/application/adapter.go",
    'package application\nimport (\n http "net/http"\n // "database/sql"\n)\n',
  );
  write(base + "src/application/task.test.ts", 'import "drizzle-orm";');
  const errors = backendArchitectureErrors(root);
  assert.equal(errors.length, 4, errors.join("\n"));
});
