import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const layers = new Set(["api", "application", "bootstrap", "domain", "infrastructure"]);
const forbiddenTargets = {
  api: new Set(["bootstrap", "infrastructure"]),
  application: new Set(["api", "bootstrap", "infrastructure"]),
  bootstrap: new Set(),
  domain: new Set(["api", "application", "bootstrap", "infrastructure"]),
  infrastructure: new Set(["api", "bootstrap"]),
};

function walk(path) {
  if (!existsSync(path)) return [];
  const files = [];
  for (const entry of readdirSync(path)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const child = resolve(path, entry);
    const stat = lstatSync(child);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) files.push(...walk(child));
    else if (/\.(go|[cm]?ts|py)$/.test(entry) && !/(?:^test_.*\.py|_test\.py|\.(?:test|spec|d)\.ts)$/.test(entry))
      files.push(child);
  }
  return files;
}

function goImports(source) {
  const imports = new Set();
  const single = /^\s*import\s+(?:[\w.]+\s+)?["`]([^"`]+)["`]/gm;
  const block = /^\s*import\s*\(([^]*?)\)/gm;
  for (const match of source.matchAll(single)) imports.add(match[1]);
  for (const match of source.matchAll(block)) {
    for (const item of match[1].matchAll(/^\s*(?:[\w.]+\s+)?["`]([^"`]+)["`]/gm)) imports.add(item[1]);
  }
  return imports;
}

function tsImports(file) {
  const imports = new Set();
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
    else if (ts.isExternalModuleReference(node)) specifier = node.expression;
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    )
      specifier = node.arguments[0];
    if (specifier && ts.isStringLiteralLike(specifier)) imports.add(specifier.text);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return imports;
}

// Parse the entire batch in one isolated interpreter. Never import service code.
function pythonImports(files) {
  if (!files.length) return {};
  const script = `
import ast, json, pathlib, sys
result = {}
for name in json.load(sys.stdin):
    targets = set()
    for node in ast.walk(ast.parse(pathlib.Path(name).read_bytes(), filename=name)):
        if isinstance(node, ast.Import):
            targets.update(item.name for item in node.names)
        elif isinstance(node, ast.ImportFrom):
            prefix = "." * node.level
            if node.module == "src" and not node.level:
                targets.update("src." + item.name for item in node.names)
            elif node.module:
                targets.add(prefix + node.module)
            else:
                targets.update(prefix + item.name for item in node.names)
    result[name] = sorted(targets)
print(json.dumps(result))
`;
  return JSON.parse(execFileSync("python3", ["-I", "-c", script], { input: JSON.stringify(files), encoding: "utf8" }));
}

function sourceLayer(path) {
  const layer = path.match(/(?:^|\/)apps\/backend\/services\/[^/]+\/(?:internal|src)\/([^/]+)/)?.[1];
  return layers.has(layer) ? layer : undefined;
}

function dependencyLayer(file, target, layer, aliases = {}) {
  const aliased = aliases[target];
  if (typeof aliased === "string") return sourceLayer(resolve(file.split("/src/")[0], aliased).split(sep).join("/"));
  const inner = (layer === "application" || layer === "domain") && !file.endsWith("_test.go");
  if (file.endsWith(".go")) {
    if (
      inner &&
      /^(?:net\/http|database\/sql|google\.golang\.org\/grpc|github\.com\/(?:jackc\/pgx|redis\/go-redis)|.+\/inner-api-go\/runtime)(?:\/|$)/.test(
        target,
      )
    )
      return "infrastructure";
    return targetLayer(target);
  }
  if (file.endsWith(".py")) {
    if (inner && /^(?:sqlalchemy|asyncpg|psycopg2?|httpx|requests|grpc|redis|fastapi)(?:\.|$)/.test(target))
      return "infrastructure";
    const [dots] = target.match(/^\.*/) ?? [""];
    const name = target.slice(dots.length).replaceAll(".", "/");
    if (!dots) {
      const first = name.replace(/^src\//, "").split("/")[0];
      return layers.has(first) ? first : undefined;
    }
    return sourceLayer(
      resolve(dirname(file), "../".repeat(dots.length - 1), name)
        .split(sep)
        .join("/"),
    );
  }
  if (
    inner &&
    /^(?:drizzle-orm|pg|postgres|ioredis|redis|workflow|@backend\/inner-api|@backend\/platform-node\/(?:storage|database|provider-url)|node:https?|(?:node:)?process|undici)(?:\/|$)/.test(
      target,
    )
  )
    return "infrastructure";
  if (target.startsWith("#runtime/")) return "infrastructure";
  if (!target.startsWith(".")) return target.match(/^src\/([^/]+)/)?.[1];
  return sourceLayer(resolve(dirname(file), target).split(sep).join("/"));
}

function targetLayer(path) {
  const match = path.match(/\/internal\/(api|application|bootstrap|domain|infrastructure)(?:\/|$)/);
  return match?.[1];
}

function loadExceptions(root) {
  const path = resolve(root, "apps/backend/architecture-import-exceptions.json");
  if (!existsSync(path)) return new Set();
  const entries = JSON.parse(readFileSync(path, "utf8"));
  const allowed = new Set();
  for (const { source, targets } of entries) {
    if (!Array.isArray(targets) || !targets.length) throw new Error(`empty import exception for ${source}`);
    for (const target of targets) {
      const key = `${source}\0${target}`;
      if (allowed.has(key)) throw new Error(`duplicate import exception for ${source} -> ${target}`);
      allowed.add(key);
    }
  }
  return allowed;
}

export function backendArchitectureErrors(root) {
  const backend = resolve(root, "apps/backend/services");
  const exceptions = loadExceptions(root);
  const usedExceptions = new Set();
  const errors = [];

  const files = walk(backend).filter((file) =>
    /^[^/]+\/(?:internal|cmd|src)\//.test(relative(backend, file).split(sep).join("/")),
  );
  const python = pythonImports(files.filter((file) => file.endsWith(".py")));
  const manifests = new Map();
  for (const file of files) {
    const source = relative(root, file).split(sep).join("/");
    const layer = sourceLayer(source);
    const service = resolve(backend, source.split("/")[3]);
    if (!manifests.has(service)) {
      const manifest = resolve(service, "package.json");
      manifests.set(service, existsSync(manifest) ? (JSON.parse(readFileSync(manifest, "utf8")).imports ?? {}) : {});
    }
    const aliases = manifests.get(service);
    const imports = file.endsWith(".go")
      ? goImports(readFileSync(file, "utf8"))
      : file.endsWith(".py")
        ? python[file]
        : tsImports(file);

    for (const target of imports) {
      if (/\.[cm]?ts$/.test(source) && (target.startsWith(".") || typeof aliases[target] === "string")) {
        const path =
          typeof aliases[target] === "string" ? resolve(service, aliases[target]) : resolve(dirname(file), target);
        if (relative(service, path).startsWith(".." + sep))
          errors.push(source + ": cannot import source outside the service: " + target);
      }
      if (
        layer === "api" &&
        /^(?:database\/sql|github\.com\/(?:redis\/go-redis|jackc\/pgx\/v5\/pgxpool)|asyncpg|sqlalchemy|psycopg2?|redis|ioredis|pg|postgres|drizzle-orm)(?:[/.]|$)/.test(
          target,
        )
      )
        errors.push(source + ": api must not depend on a concrete database client " + target);
      const targetName = dependencyLayer(file, target, layer, aliases);
      if (layer && targetName && forbiddenTargets[layer].has(targetName)) {
        const key = `${source}\0${target}`;
        if (exceptions.has(key)) usedExceptions.add(key);
        else errors.push(`${source}: ${layer} must not import outer ${targetName} package ${target}`);
      }
    }

    const role =
      source.match(/\/cmd\/(server|worker|sandbox|seed)\/(?:[^/]+\.go|(?:main|app|production)\.[cm]?ts)$/)?.[1] ??
      source.match(/\/src\/cmd\/(server|worker|seed)\.py$/)?.[1] ??
      (source.endsWith("/src/main.py") ? "server" : undefined);
    if (role) {
      for (const target of imports) {
        const targetName = dependencyLayer(file, target, layer, aliases);
        if (targetName && targetName !== "bootstrap") {
          errors.push(`${source}: ${role} entrypoint may only import the service bootstrap layer, got ${target}`);
        }
      }
    }
  }

  for (const exception of exceptions) {
    if (!usedExceptions.has(exception)) {
      const [source, target] = exception.split("\0");
      errors.push(`stale backend architecture exception: ${source} -> ${target}`);
    }
  }
  return errors.sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const errors = backendArchitectureErrors(root);
  if (errors.length) {
    for (const error of errors) console.error(`✗ ${error}`);
    process.exitCode = 1;
  } else {
    console.log("✓ backend Go, TypeScript and Python imports follow the canonical dependency direction");
  }
}
