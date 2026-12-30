// Copyright 2026 Vercel, Inc. and contributors. Apache-2.0, see NOTICE.
// Pin each discovered manifest to its activation receipt, including across restarts.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { MCPClient } from "@ai-sdk/mcp";
import { canonicalDigest, type SkillReference } from "@repo/runtime-core";
import { parse } from "yaml";
import { z } from "zod";

function decodeSkillPath(rest: string): string[] | undefined {
  if (/[?#\\\s]/u.test(rest)) return undefined;
  const segments: string[] = [];
  for (const raw of rest.split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (!isSafeSkillSegment(segment)) return undefined;
    segments.push(segment);
  }
  return segments;
}

function isSafeSkillSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !/\p{Cc}/u.test(segment)
  );
}

const extension = "io.modelcontextprotocol/skills";
const maxTextBytes = 512 * 1024;
const maxTotalBytes = 16 * 1024 * 1024;
const skillName = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const resource = z.object({
  uri: z.string().max(2048),
  size: z.number().int().nonnegative().max(maxTotalBytes),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
});
const manifest = z.object({
  uri: z.string().max(2048),
  frontmatter: z.looseObject({
    name: skillName,
    description: z
      .string()
      .max(1024)
      .refine((value) => value.trim().length > 0),
  }),
  resources: z.array(resource).min(1).max(512),
});
type SkillManifest = z.infer<typeof manifest>;
const lookup = z.object({ skill: manifest, ttlMs: z.number().int().nonnegative().optional() });

const page = z.object({
  resultType: z.literal("complete").optional(),
  skills: z.array(z.unknown()).max(512),
  nextCursor: z.string().min(1).max(2048).optional(),
  ttlMs: z.number().int().nonnegative().optional(),
  cacheScope: z.enum(["public", "private"]).optional(),
});

function supportsSkills(client: MCPClient): boolean {
  return client.initializeResult?.capabilities.extensions?.[extension] != null;
}

function skillIdentity(uri: string) {
  if (uri.length > 2048 || !uri.startsWith("skill://") || !uri.endsWith("/SKILL.md")) return;
  const name = uri.slice("skill://".length, -"/SKILL.md".length);
  const leaf = decodeSkillPath(name)?.at(-1);
  if (!leaf || !skillName.safeParse(leaf).success || /[:@]/u.test(name.split("/")[0]!)) return;
  return { name, leaf };
}

function safePath(path: string): boolean {
  return path.length <= 2048 && path.split("/").every(isSafeSkillSegment);
}

function validateManifest(skill: z.infer<typeof manifest>) {
  const identity = skillIdentity(skill.uri);
  if (!identity || identity.leaf !== skill.frontmatter.name) {
    throw new Error("MCP skill name does not match its URI.");
  }
  const root = skill.uri.slice(0, -"SKILL.md".length);
  const files = new Map<string, z.infer<typeof resource>>();
  let total = 0;
  for (const file of skill.resources) {
    const path = file.uri.startsWith(root) ? decodeSkillPath(file.uri.slice(root.length))?.join("/") : undefined;
    total += file.size;
    if (!path || files.has(path) || total > maxTotalBytes) {
      throw new Error("Invalid MCP skill resource manifest.");
    }
    files.set(path, file);
  }
  if (files.get("SKILL.md")?.uri !== skill.uri) throw new Error("Resource not listed by this skill.");
  return { name: identity.name, files };
}

export async function listMcpSkills(client: MCPClient, signal: AbortSignal, checkGrant: () => void) {
  const entries: SkillReference[] = [];
  if (!supportsSkills(client) || !client.initializeResult?.capabilities.resources) return entries;
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const params: Record<string, string> = {};
    if (cursor !== undefined) params.cursor = cursor;
    checkGrant();
    const result = page.parse(await client.requestSkills("skills/list", params, { signal }));
    for (const item of result.skills) {
      const parsed = manifest.safeParse(item);
      if (!parsed.success) continue;
      let name: string;
      try {
        name = validateManifest(parsed.data).name;
      } catch {
        // Reject only the malformed entry. Other skills on the page remain usable.
        continue;
      }
      if (seen.has(parsed.data.uri)) continue;
      if (entries.length >= 512) throw new Error("MCP skill catalog exceeds 512 supported skills.");
      seen.add(parsed.data.uri);
      entries.push({
        name: encodeURIComponent(name),
        description: parsed.data.frontmatter.description,
        revision: canonicalDigest(parsed.data),
      });
    }
    cursor = result.nextCursor;
    if (cursor === undefined) return entries;
    if (cursors.has(cursor)) throw new Error("Repeated skills/list cursor.");
    cursors.add(cursor);
  }
  throw new Error("MCP skills/list exceeded 100 pages.");
}

function resourceBytes(item: { text?: string; blob?: string }): Buffer {
  if (typeof item.text === "string" && item.blob === undefined) {
    if (item.text.length > maxTextBytes || Buffer.byteLength(item.text) > maxTextBytes) {
      throw new Error("MCP skill text resource exceeds 512 KiB.");
    }
    if (!item.text.isWellFormed()) throw new Error("MCP skill resource is not UTF-8 text.");
    return Buffer.from(item.text);
  }
  if (typeof item.blob === "string" && item.text === undefined) {
    if (item.blob.length > Math.ceil(maxTextBytes / 3) * 4) throw new Error("MCP skill text resource exceeds 512 KiB.");
    if (item.blob.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(item.blob)) {
      throw new Error("Invalid MCP skill resource base64.");
    }
    const bytes = Buffer.from(item.blob, "base64");
    if (bytes.length > maxTextBytes) throw new Error("MCP skill text resource exceeds 512 KiB.");
    return bytes;
  }
  throw new Error("Expected one matching MCP text resource.");
}

export async function readMcpSkill(
  client: MCPClient,
  ref: SkillReference,
  path: string,
  signal: AbortSignal,
  checkGrant: () => void,
): Promise<string> {
  if (!supportsSkills(client) || !client.initializeResult?.capabilities.resources)
    throw new Error("This MCP server does not advertise readable skills.");
  const uri = `skill://${decodeURIComponent(ref.name)}/SKILL.md`;
  if (!skillIdentity(uri) || !safePath(path)) throw new Error("Invalid MCP skill name or path.");
  checkGrant();
  const { skill } = lookup.parse(await client.requestSkills("skills/get", { uri }, { signal }));
  if (skill.uri !== uri || canonicalDigest(skill) !== ref.revision)
    throw new Error("MCP skill manifest changed during the turn.");
  return readSkillText(client, skill, path, signal, checkGrant);
}

async function readSkillText(
  client: MCPClient,
  skill: SkillManifest,
  path: string,
  signal: AbortSignal,
  checkGrant: () => void,
): Promise<string> {
  const { files } = validateManifest(skill);
  const file = files.get(path);
  if (!file) throw new Error("Resource not listed by this skill.");
  if (file.size > maxTextBytes) throw new Error("MCP skill text resource exceeds 512 KiB.");
  checkGrant();
  const { contents } = await client.readResource({ uri: file.uri, options: { signal } });
  const item = contents[0];
  if (contents.length !== 1 || item?.uri !== file.uri) throw new Error("Expected one matching MCP text resource.");
  const bytes = resourceBytes(item);
  if (bytes.length !== file.size || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== file.digest) {
    throw new Error("MCP skill resource changed during the turn.");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("MCP skill resource is not UTF-8 text.");
  }
  if (text.includes("\0")) {
    throw new Error("MCP skill resource is not a supported text resource.");
  }
  if (path !== "SKILL.md") return text;
  const header = /^\uFEFF?---[ \t]*(?:yaml)?[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/iu.exec(text);
  if (!header || !isDeepStrictEqual(parse(header[1]!, { maxAliasCount: 0 }), skill.frontmatter)) {
    throw new Error("MCP skill frontmatter changed during the turn.");
  }
  const related = [...files]
    .filter(([path, file]) => path !== "SKILL.md" && file.size <= maxTextBytes)
    .map(([path]) => path);
  if (related.length === 0) return text;
  return `${text}\n\nRelated files (text only; load with read_skill_file using the same name and a path): ${JSON.stringify(related)}`;
}
