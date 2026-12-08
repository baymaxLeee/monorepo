import { existsSync, globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { consumersOf, discoverProjects, graphErrors, instructionChain, ownerOf } from "./repository.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Keep ordinary repository navigation available before workspace dependencies are installed.
function wireContext(root, path, projects) {
  const rpc = /^schemas\/proto\/([^/]+)\/.+\.proto$/.exec(path);
  if (!rpc && !/^schemas\/openapi\/[^/]+\.json$/.test(path)) return null;
  const { parse } = createRequire(import.meta.url)("yaml");
  const read = (file) => readFileSync(join(root, file), "utf8");
  const { services } = parse(read("services.yaml"));
  const role = /^schemas\/openapi\/runtime-(worker|sandbox)\.json$/.exec(path)?.[1];
  const service = rpc
    ? rpc[1].replaceAll("_", "-")
    : role
      ? "runtime"
      : Object.keys(services).find((name) => services[name].openapi === path);
  const provider = services[service];
  if (!provider && !rpc) return null;
  const owner = provider ? ownerOf(projects, root, provider.root)?.id : null;
  const consumers = new Set();
  // Shared proto packages can flow through several providers. Include all declared RPC edges.
  for (const config of role ? [] : Object.values(services)) {
    for (const bindings of [config.bindings, config.capabilityBindings]) {
      for (const [target, transports] of Object.entries(bindings ?? {})) {
        if ((provider && target !== service) || !transports.includes(rpc ? "rpc" : "http")) continue;
        const caller = ownerOf(projects, root, config.root);
        if (caller) consumers.add(caller.id);
        if (!provider) consumers.add(ownerOf(projects, root, services[target].root).id);
      }
    }
  }
  let source = path;
  let generated;
  const testOwners = new Set();
  if (rpc) {
    const { plugins } = parse(read("schemas/proto/buf.gen.yaml"));
    generated = [...new Set(plugins.map((plugin) => posix.normalize(posix.join("schemas/proto", plugin.out))))];
    for (const path of generated) {
      const sdk = ownerOf(projects, root, path);
      if (sdk) testOwners.add(sdk.id);
    }
  } else {
    const designFirst = Object.values(JSON.parse(read("schemas/codegen/admin-server-codegen.json"))).some(
      (target) => target.source === path,
    );
    generated = designFirst ? [provider.root + "/internal/api/generated/"] : [path];
    if (!designFirst) {
      const entry = { go: "internal/api/openapi", python: "src/main.py", node: "src/gen-openapi.ts" };
      source =
        provider.root +
        "/" +
        (service === "runtime" ? `src/cmd/${role ?? "server"}/openapi.ts` : entry[provider.runtime]);
    }
    if (role) generated.push(`${provider.root}/src/infrastructure/transport/schema/runtime-${role}.ts`);
    const api = projects.find((p) => p.id === "frontend/@repo/api");
    if (api) {
      const output = JSON.parse(read(api.path + "/package.json")).exports?.["./" + service];
      if (typeof output === "string") {
        generated.push(posix.join(api.path, output));
        for (const id of consumersOf(projects, [api.id])) consumers.add(id);
      }
    }
  }
  consumers.delete(owner);
  const tests = [...new Set([owner, ...consumers, ...testOwners])].filter(Boolean).sort();
  return {
    owner: owner ?? null,
    source,
    generated,
    consumers: [...consumers].sort(),
    commands: {
      generate: rpc ? "just gen-proto" : "just sync",
      check: "just sync-check",
      test: tests.length ? tests.map((id) => `just test ${id}`).join(" && ") : "just test-affected HEAD all",
    },
  };
}

export function contextFor(root, input, projects = discoverProjects(root)) {
  const target = projects.find((p) => p.id === input);
  if (!target && /^(frontend|backend)\//.test(input)) throw new Error(`Unknown target: ${input}. Run just repo-map.`);
  const path = target?.path ?? input;
  const instructions = instructionChain(root, path);
  const owner = target ?? ownerOf(projects, root, path);
  const routes = ["docs/index.md"];
  if (owner?.area === "frontend") routes.push("apps/frontend/AGENTS.md", "DESIGN.md");
  if (owner?.area === "backend") routes.push("services.yaml", "apps/backend/AGENTS.md");
  const relativePath = relative(root, resolve(root, path)).split("\\").join("/") || ".";
  const wire = wireContext(root, relativePath, projects);
  if (wire)
    routes.push(
      "services.yaml",
      "schemas/codegen/README.md",
      ...instructionChain(root, projects.find((p) => p.id === wire.owner)?.path ?? "."),
    );
  return {
    path: relativePath,
    owner: owner?.id ?? null,
    instructions,
    routes: routes.filter((p) => existsSync(join(root, p)) && !instructions.includes(p)),
    dependencies: owner?.dependencies ?? [],
    consumers: owner ? consumersOf(projects, [owner.id]).filter((id) => id !== owner.id) : [],
    commands: owner
      ? { test: `just test ${owner.id}`, affected: `just test-affected HEAD ${owner.area} --list` }
      : { check: "just check-repo", test: "just test tooling" },
    dependencyErrors: owner?.dependencyErrors ?? [],
    ...wire,
  };
}

export function navigationErrors(root, files) {
  const errors = [];
  for (const file of files) {
    const content = readFileSync(join(root, file), "utf8");
    for (const [, destination] of content.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
      if (/^(?:[a-z]+:|#)/i.test(destination)) continue;
      const path = decodeURIComponent(destination.split("#")[0]);
      if (!existsSync(resolve(root, dirname(file), path))) errors.push(`${file}: broken link ${destination}`);
    }
  }
  return errors;
}

export function checkRepository(root) {
  const files = globSync(
    [
      "AGENTS.md",
      "DESIGN.md",
      "README.md",
      "scripts/{AGENTS,README}.md",
      ".agents/**/*.md",
      "apps/{backend,frontend}/AGENTS.md",
      "apps/{backend,frontend}/{services,libs,apps,packages}/*/AGENTS.md",
      "docs/**/*.md",
    ],
    {
      cwd: root,
      exclude: [".agents/tasks/**", "docs/plans/**", "docs/baselines/**", "docs/阶段性进展/**", "docs/**/*-plan.md"],
    },
  );
  return [...graphErrors(discoverProjects(root)), ...navigationErrors(root, files)];
}

export function main(args, root = ROOT) {
  const json = args.includes("--json");
  const positional = args.filter((arg) => arg !== "--json");
  const [command, input] = positional;
  if (
    positional.length > (command === "context" ? 2 : 1) ||
    args.some((arg) => arg.startsWith("--") && arg !== "--json")
  )
    throw new Error("Usage: just repo-map [--json] | just context <path-or-target> [--json] | just check-repo");
  if (command === "check") {
    const errors = checkRepository(root);
    if (errors.length) throw new Error(errors.join("\n"));
    console.log("Repository graph and navigation checks passed.");
  } else if (command === "map") {
    const projects = discoverProjects(root).map(({ id, path, runtime, dependencies }) => ({
      id,
      path,
      runtime,
      dependencies,
    }));
    console.log(
      json
        ? JSON.stringify(projects, null, 2)
        : projects.map((p) => `${p.id}\t${p.path}\t${p.runtime}\t${p.dependencies.join(", ") || "—"}`).join("\n"),
    );
  } else if (command === "context" && input) {
    const context = contextFor(root, input);
    console.log(
      json
        ? JSON.stringify(context, null, 2)
        : [
            `Path: ${context.path}`,
            `Owner: ${context.owner ?? "repository / directory guidance"}`,
            ...(context.source ? [`Source: ${context.source}`, `Generated: ${context.generated.join(", ")}`] : []),
            `Instructions: ${context.instructions.join(" -> ") || "none"}`,
            `Read when relevant: ${context.routes.join(", ")}`,
            `Dependencies: ${context.dependencies.join(", ") || "none declared"}`,
            `Consumers: ${context.consumers.join(", ") || "none declared"}`,
            ...Object.values(context.commands),
            ...context.dependencyErrors,
          ].join("\n"),
    );
  } else throw new Error("Usage: just repo-map [--json] | just context <path-or-target> [--json] | just check-repo");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
