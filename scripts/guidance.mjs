import { existsSync, globSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix, sep } from "node:path";

const decisionIndex = "docs/ADR/README.md";

function topics(root) {
  return globSync("docs/ADR/*.md", { cwd: root, exclude: [decisionIndex, "docs/ADR/AGENTS{,.override}.md"] }).sort();
}

// Only read local Markdown. A link to an implementation is evidence of ownership,
// never a reason to open the referenced source, configuration or credentials.
function markdown(root, file) {
  const path = join(root, file);
  if (!realpathSync(path).startsWith(realpathSync(root) + sep) || !statSync(path).isFile()) {
    throw new Error(`Invalid documentation path: ${file}`);
  }
  return readFileSync(path, "utf8");
}

function prose(root, file) {
  return markdown(root, file).replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*\r?$/gm, "");
}

function* links(root, file) {
  for (const [, destination] of prose(root, file).matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
    if (/^(?:[a-z]+:|\/\/)/i.test(destination)) continue;
    const [path, anchor] = destination.split("#");
    const target = path ? posix.join(posix.dirname(file), decodeURIComponent(path)) : file;
    yield { destination, target, anchor: anchor && decodeURIComponent(anchor) };
  }
}

export function decisionCandidates(root, path, ownerPath, instructions) {
  const current = topics(root);
  const local = new Set();
  // A stack guide may link to several languages. Only the project's own
  // instructions (or a closer scope) can nominate topics for this owner.
  if (ownerPath) {
    for (const file of instructions.toReversed()) {
      if (!file.startsWith(ownerPath + "/")) continue;
      for (const { target } of links(root, file)) {
        if (current.includes(target)) local.add(target);
      }
      if (local.size) break;
    }
  }
  if (path === ownerPath && local.size) return [...local];

  const direct = new Set();
  const related = new Set();
  for (const file of current) {
    for (const { target } of links(root, file)) {
      if (target === path || target.startsWith(path + "/")) direct.add(file);
      else if (ownerPath && (target === ownerPath || target.startsWith(ownerPath + "/"))) related.add(file);
    }
  }
  for (const file of local) direct.add(file);
  return [...(direct.size ? direct : related)];
}

// Routed sections use plain ATX headings with stable, unique anchors.
function headings(root, file) {
  const result = new Set();
  for (const [, title] of prose(root, file).matchAll(/^#{1,6}[ \t]+(.+)$/gm)) {
    const slug = title
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "")
      .replaceAll(" ", "-");
    let id = slug;
    for (let suffix = 1; result.has(id); suffix++) id = `${slug}-${suffix}`;
    result.add(id);
  }
  return result;
}

export function navigationErrors(root, files) {
  const errors = [];
  const sections = new Map();
  for (const file of files) {
    for (const { destination, target, anchor } of links(root, file)) {
      if (target === ".." || target.startsWith("../") || !existsSync(join(root, target))) {
        errors.push(`${file}: broken link ${destination}`);
      } else if (anchor && target.endsWith(".md")) {
        if (!sections.has(target)) sections.set(target, headings(root, target));
        if (!sections.get(target).has(anchor)) errors.push(`${file}: broken link ${destination}`);
      }
    }
  }
  return errors;
}

function skillErrors(root) {
  const errors = [];
  const names = new Map();
  const { parse } = createRequire(import.meta.url)("yaml");
  for (const dir of globSync(".agents/skills/*", { cwd: root }).sort()) {
    if (!statSync(join(root, dir)).isDirectory()) continue;
    const file = dir + "/SKILL.md";
    if (!existsSync(join(root, file))) {
      errors.push(`${file}: missing entry`);
      continue;
    }
    const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*)$/.exec(markdown(root, file));
    if (!match) {
      errors.push(`${file}: missing YAML front matter`);
      continue;
    }
    let metadata;
    try {
      metadata = parse(match[1]);
    } catch {
      errors.push(`${file}: invalid YAML front matter`);
      continue;
    }
    if (typeof metadata?.description !== "string" || !metadata.description.trim())
      errors.push(`${file}: missing description`);
    if (!match[2].trim()) errors.push(`${file}: missing skill instructions`);
    const name = metadata?.name;
    if (typeof name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
      errors.push(`${file}: use a lowercase hyphenated name`);
      continue;
    }
    if (name !== posix.basename(dir)) errors.push(`${file}: name must match directory`);
    if (["skill-creator", "skill-installer"].includes(name)) errors.push(`${file}: shadows built-in skill ${name}`);
    if (names.has(name)) errors.push(`${file}: duplicate skill ${name} in ${names.get(name)}`);
    names.set(name, file);
  }
  return errors;
}

export function guidanceErrors(root) {
  const files = globSync(
    [
      "**/AGENTS{,.override}.md",
      "DESIGN.md",
      "README.md",
      "scripts/README.md",
      "{apps,packages}/**/README.md",
      ".agents/**/*.md",
      "docs/**/*.md",
      "schemas/**/*.md",
    ],
    {
      cwd: root,
      exclude: ["**/{node_modules,.venv,dist,build,coverage,vendor,.git}/**", "docs/baselines/**"],
    },
  );
  const errors = [...navigationErrors(root, new Set(files)), ...skillErrors(root)];
  const indexed = new Map();
  if (existsSync(join(root, decisionIndex))) {
    for (const { target } of links(root, decisionIndex)) indexed.set(target, (indexed.get(target) ?? 0) + 1);
  }
  for (const topic of topics(root)) {
    if (!indexed.has(topic)) errors.push(`${topic}: not indexed in ${decisionIndex}`);
    if (indexed.get(topic) > 1) errors.push(`${topic}: duplicate entries in ${decisionIndex}`);
  }
  return errors;
}
