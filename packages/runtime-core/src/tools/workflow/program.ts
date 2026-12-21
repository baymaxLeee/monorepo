import { randomBytes } from "node:crypto";

import { asSchema } from "ai";
import { z } from "zod";

import { canonicalDigest } from "#protocol/canonical.js";
import type { CallRow } from "#protocol/session-projection/tables.js";
import { parseJsonObject } from "#shared/json.js";

import type { ProgramCursor } from "../../hosts/fenced/storage.js";
import { isToolOutcome } from "../core/outcome.js";
import type { AgentToolManifest } from "../core/types.js";
import { createToolSearch, isDeferred } from "../discovery/tool-search.js";
import { programInput } from "./manifest.js";

class ProgramError extends Error {}

const prelude = `const tools = new Proxy(Object.freeze({}), {
  get(_, name) {
    if (typeof name !== "string" || name === "then" || name === "toJSON") return;
    if (name === "tool_search") return input => __bridge.search(input);
    return (input = {}) => __bridge.call(name, input);
  }
});`;

const searchInput = z.strictObject({
  query: z.string().trim().min(1),
  limit: z.number().int().min(1).max(50).optional(),
});

export function programEntry(manifest: AgentToolManifest) {
  return (
    manifest.availability === "available" &&
    manifest.policy.callableByCodeMode &&
    (manifest.exposure === "direct" || manifest.exposure === "deferred" || manifest.exposure === "code-mode-only") &&
    !!manifest.tool?.execute
  );
}

export type Child = Pick<CallRow, "program" | "capability" | "outcome" | "output" | "ordinal">;

export interface ProgramContext {
  callId: string;
  sessionId: string;
  catalogRevision: string;
  cursor?: ProgramCursor;
  signal?: AbortSignal;
}

function resolveChild(child: Child) {
  const output = child.output;
  if (child.outcome !== "completed" || !isToolOutcome(output) || output.status !== "completed") {
    const reason =
      isToolOutcome(output) && output.status === "blocked"
        ? output.error.message
        : "Check the current state before continuing.";
    throw new ProgramError(child.capability.name + " did not complete. " + reason);
  }
  return { interruptionId: child.program!.interruptionId, value: output.data ?? null };
}

// Only issue requests here. The regular call executor owns authorization, effects and receipts.
export async function runProgramStep(
  value: unknown,
  manifests: readonly AgentToolManifest[],
  children: readonly Child[],
  { cursor, signal, ...identity }: ProgramContext,
) {
  const { js } = programInput.parse(value);
  const available = manifests.filter(programEntry);
  const byName = new Map(available.map((m) => [m.name, m]));
  const search = createToolSearch(available, async (m, description) => {
    const method = /^[A-Za-z_$][\w$]*$/.test(m.name) ? "tools." + m.name : "tools[" + JSON.stringify(m.name) + "]";
    return method + "(" + JSON.stringify(await asSchema(m.tool!.inputSchema).jsonSchema) + ")\n" + description;
  });
  const first = children.findLastIndex((c) => !!c.program?.cursorDigest);
  if (children.length || cursor) {
    if (
      !cursor ||
      cursor.callId !== identity.callId ||
      children[first]?.program?.cursorDigest !== canonicalDigest(cursor)
    ) {
      throw new ProgramError("Program checkpoint unavailable or changed. Verify completed actions before continuing.");
    }
  }
  const { createRunner, createSignedContinuationCodec, getHostFunctionContext } = await import("run");
  const signingKey = cursor?.signingKey ?? randomBytes(32).toString("base64url");
  const steps = children.map((c) => c.capability.name);
  const runner = createRunner({
    continuationAudience: "runtime/workflow/v1",
    continuationCodec: createSignedContinuationCodec({ secret: signingKey, maxAgeMs: 365 * 24 * 60 * 60 * 1000 }),
  });
  const batch = first < 0 ? [] : children.slice(first);
  const resolutions = batch.map(resolveChild);
  const outcome = await runner.run({
    abortSignal: signal,
    continuationContext: identity,
    continuation: cursor?.continuation,
    // Each step replaces the previous cursor. The VM never holds an execution permit.
    limits: {
      cpuTimeoutMs: 30_000,
      timeoutMs: 300_000,
      memoryLimitBytes: 64 * 1024 * 1024,
      maxStackSizeBytes: 1024 * 1024,
      maxSourceBytes: 256 * 1024 + Buffer.byteLength(prelude) + 128,
      maxContinuationBytes: 8 * 1024 * 1024,
      maxBridgeRequests: 2048,
      maxInFlightBridgeRequests: 2048,
      maxHostFunctionArgumentsBytes: 1024 * 1024,
      maxHostFunctionOutputBytes: 4 * 1024 * 1024,
      maxResultBytes: 1024 * 1024,
    },
    resolutions: resolutions.length ? resolutions : undefined,
    source: prelude + "\nreturn JSON.stringify((await (async () => {\n" + js + "\n})()) ?? null);",
    hostFunctions: {
      __bridge: {
        async search(input: unknown) {
          const { query, limit } = searchInput.parse(input);
          return search(query, limit);
        },
        async call(name: unknown, input: unknown) {
          const context = getHostFunctionContext();
          if (context.resume) return context.resume.resolution;
          return context.interrupt({ name, input });
        },
      },
    },
  });
  if (outcome.status === "completed") {
    return { status: outcome.status, data: { result: JSON.parse(String(outcome.value)) as unknown, steps } };
  }
  const nextCursor = { callId: identity.callId, signingKey, continuation: outcome.continuation };
  if (outcome.interruptions.length > 32 || steps.length + outcome.interruptions.length > 1024)
    throw new ProgramError("Split this program into smaller batches of up to 32 calls.");
  const calls = await Promise.all(
    outcome.interruptions.map(async ({ id, payload }, index) => {
      const { name, input: raw } = payload as { name: string; input: unknown };
      const manifest = byName.get(name);
      if (!manifest) {
        const direct = manifests.find(
          (m) => m.name === name && m.availability === "available" && isDeferred(m.exposure),
        );
        if (direct)
          throw new ProgramError(direct.name + " is only available directly. Use tool_search outside this program.");
        throw new ProgramError("Unavailable tool. Use await tools.tool_search({query}) to find a callable name.");
      }
      const invalid = new ProgramError(
        "Invalid input for " + name + ". Check its signature with await tools.tool_search({query}).",
      );
      let input;
      try {
        input = parseJsonObject(raw);
      } catch {
        throw invalid;
      }
      const schema = asSchema(manifest.tool!.inputSchema);
      const valid = schema.validate
        ? (await schema.validate(input)).success
        : z.fromJSONSchema((await schema.jsonSchema) as z.core.JSONSchema.JSONSchema).safeParse(input).success;
      if (!valid) throw invalid;
      return {
        manifest,
        input,
        ordinal: children.length + index,
        program: { interruptionId: id, ...(index === 0 && { cursorDigest: canonicalDigest(nextCursor) }) },
      };
    }),
  );
  if (calls.length > 1 && calls.some(({ manifest }) => manifest.policy.effect !== "read"))
    throw new ProgramError("Await actions in order. Use Promise.all for independent reads only.");
  return { status: outcome.status, calls, cursor: nextCursor };
}

export function programFailure(error: unknown, steps: readonly string[]) {
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string" && /^RUN_[A-Z_]+$/.test(error.code)
      ? error.code
      : "PROGRAM_FAILED";
  const guidance: Record<string, string> = {
    RUN_TIMEOUT:
      "Reduce the number of sources, use Promise.all for independent reads, or split discovery and document reading.",
    RUN_CPU_TIMEOUT: "Simplify local computation and reduce loops.",
    RUN_DETACHED_BRIDGE_REQUEST: "Await every tool call before returning.",
    RUN_BRIDGE_LIMIT: "Reduce the number of tool calls.",
    RUN_SOURCE_TOO_LARGE: "Shorten the JavaScript body.",
  };
  const message =
    guidance[code] ??
    (error instanceof ProgramError
      ? error.message
      : "Program failed. Check available methods with await tools.tool_search({query}) and use ordinary string operations or regular expressions for local parsing.");
  return {
    code,
    source: "workflow",
    retryable: false,
    message: [
      message,
      steps.length
        ? "Completed " +
          steps.length +
          " actions: " +
          steps.slice(0, 32).join(", ") +
          ". Verify state before repeating any action."
        : "",
    ]
      .filter(Boolean)
      .join(" "),
  };
}
