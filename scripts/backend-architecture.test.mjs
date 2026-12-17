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

test("checks TS type imports, re-exports, aliases, dynamic imports and each executable role", (t) => {
  const { root, write } = fixture(t);
  const service = "apps/backend/services/demo";
  write(service + "/package.json", JSON.stringify({ imports: { "#demo/db": "./src/infrastructure/db.ts" } }));
  write(
    service + "/src/application/service.ts",
    'import type { Row } from "#demo/db";\nexport { router } from "../api/http.js";',
  );
  write(service + "/src/api/http.ts", 'const db=await import("../infrastructure/db.js");');
  write(service + "/src/cmd/sandbox/main.ts", 'require("../../application/service.js");');
  write(service + "/src/cmd/worker/main.ts", 'await import("../../bootstrap/worker.js");');
  write(service + "/src/application/service.test.ts", 'import "../bootstrap/worker.js";');
  const problems = backendArchitectureErrors(root);
  assert.equal(problems.length, 4, problems.join("\n"));
  assert.match(problems.join("\n"), /application must not import outer infrastructure/);
  assert.match(problems.join("\n"), /application must not import outer api/);
  assert.match(problems.join("\n"), /api must not import outer infrastructure/);
  assert.match(problems.join("\n"), /sandbox entrypoint/);
});

test("checks Python absolute and relative imports, including the ASGI entrypoint", (t) => {
  const { root, write } = fixture(t);
  const src = "apps/backend/services/demo/src/";
  write(src + "application/service.py", "from infrastructure.db import query\nfrom .. import bootstrap\n");
  write(src + "api/routes.py", "from ..infrastructure import storage\n");
  write(src + "main.py", "import api.routes\n");
  write(src + "infrastructure/db.py", "from application.service import Store\n");
  write(src + "bootstrap/server.py", "from infrastructure.db import query\n");
  const problems = backendArchitectureErrors(root);
  assert.equal(problems.length, 4, problems.join("\n"));
  assert.match(problems.join("\n"), /server entrypoint/);
  assert.match(problems.join("\n"), /application must not import outer bootstrap/);
  assert.match(problems.join("\n"), /application must not import outer infrastructure/);
  assert.match(problems.join("\n"), /api must not import outer infrastructure/);
});

test("rejects direct database clients in inner layers", (t) => {
  const { root, write } = fixture(t);
  const base = "apps/backend/services/demo/";
  write(base + "internal/application/service.go", 'package application\nimport "github.com/redis/go-redis/v9"');
  write(base + "src/application/tasks.ts", 'import {sql} from "drizzle-orm";');
  write(base + "src/api/routes.py", "import asyncpg\n");
  const problems = backendArchitectureErrors(root);
  assert.equal(problems.length, 3, problems.join("\n"));
  for (const problem of problems) assert.match(problem, /concrete database client|outer infrastructure/);
});

for (const [file, source, failure] of [
  [
    "internal/api/db.go",
    'package api\nimport db "database/sql"\nfunc open() { db.Open("db", "") }',
    /database client database\/sql/,
  ],
  [
    "src/application/work.py",
    "from src import infrastructure as adapters",
    /outer infrastructure package src\.infrastructure/,
  ],
  [
    "src/domain/account.ts",
    'import { env } from "node:process"; export const account = env.ACCOUNT;',
    /outer infrastructure package node:process/,
  ],
]) {
  test("rejects direct outer dependencies in " + file, (t) => {
    const { root, write } = fixture(t);
    write("apps/backend/services/demo/" + file, source);
    assert.match(backendArchitectureErrors(root).join("\n"), failure);
  });
}

test("allows Python peer imports and keeps process and database access in adapters", (t) => {
  const { root, write } = fixture(t);
  const service = "apps/backend/services/demo/";
  write(service + "src/application/use.py", "from src import domain as model, application\n");
  write(service + "src/bootstrap/config.ts", 'import { env } from "node:process";');
  write(service + "internal/infrastructure/db.go", 'package infrastructure\nimport "database/sql"\n');
  assert.deepEqual(backendArchitectureErrors(root), []);
});
