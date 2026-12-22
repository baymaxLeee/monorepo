import { randomBytes } from "node:crypto";

import { asSchema } from "ai";
import type { RunResolution } from "run";
import { z } from "zod";

import { canonicalDigest } from "#protocol/canonical.js";
import type { CallRow } from "#protocol/session-projection/tables.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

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

export function programMethod(name: string) {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? "tools." + name : "tools[" + JSON.stringify(name) + "]";
}

async function checkedInput(manifest: AgentToolManifest, raw: unknown) {
  let input;
  try {
    input = parseJsonObject(raw);
  } catch {
    return;
  }
  const schema = asSchema(manifest.tool!.inputSchema);
  const valid = schema.validate
    ? (await schema.validate(input)).success
    : z.fromJSONSchema((await schema.jsonSchema) as z.core.JSONSchema.JSONSchema).safeParse(input).success;
  return valid ? input : undefined;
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
    return (
      programMethod(m.name) + "(" + JSON.stringify(await asSchema(m.tool!.inputSchema).jsonSchema) + ")\n" + description
    );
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
  const { createRunner, createSignedContinuationCodec, getHostFunctionContext, RunError } = await import("run");
  const signingKey = cursor?.signingKey ?? randomBytes(32).toString("base64url");
  const steps = children.map((c) => c.capability.name);
  const runner = createRunner({
    continuationAudience: "runtime/workflow/v1",
    continuationCodec: createSignedContinuationCodec({ secret: signingKey, maxAgeMs: 365 * 24 * 60 * 60 * 1000 }),
  });
  const batch = first < 0 ? [] : children.slice(first);
  // The guest can catch admission errors. Only host-authored messages may reach a failed parent.
  const issues = new Set<string>();
  function rejectCall(message: string): never {
    issues.add(message);
    throw Object.assign(new RunError(message, "PROGRAM_TOOL_ERROR"), { name: "ToolError" });
  }
  type Request = { name: string; input: JsonObject } | { issue: string };
  const run = (continuation: string | undefined, resolutions: RunResolution[]) =>
    runner
      .run({
        abortSignal: signal,
        continuationContext: identity,
        continuation,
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
              const parsed = searchInput.safeParse(input);
              if (!parsed.success) rejectCall("Use await tools.tool_search({query}) with a non-empty string.");
              return search(parsed.data.query, parsed.data.limit);
            },
            async call(name: unknown, raw: unknown) {
              const context = getHostFunctionContext();
              if (context.resume) {
                const request = context.resume.payload as Request;
                if ("issue" in request) rejectCall(request.issue);
                return context.resume.resolution;
              }
              const manifest = typeof name === "string" && byName.get(name);
              if (!manifest) {
                const direct = manifests.find(
                  (m) => m.name === name && m.availability === "available" && isDeferred(m.exposure),
                );
                const issue = direct
                  ? direct.name +
                    " is only available directly. Find an alternative with await tools.tool_search({query})."
                  : "Unavailable tool. Use await tools.tool_search({query}) to find a callable name.";
                return context.interrupt({ issue });
              }
              const input = await checkedInput(manifest, raw);
              if (!input)
                return context.interrupt({
                  issue:
                    "Invalid input for " +
                    manifest.name +
                    ". Check its signature with await tools.tool_search({query}).",
                });
              return context.interrupt({ name: manifest.name, input });
            },
          },
        },
      })
      .catch((error: unknown) => {
        if (RunError.isInstance(error) && error.code === "PROGRAM_TOOL_ERROR" && issues.has(error.message))
          throw new ProgramError(error.message);
        throw error;
      });
  let outcome = await run(cursor?.continuation, batch.map(resolveChild));
  while (outcome.status === "interrupted") {
    const { interruptions, continuation } = outcome;
    if (interruptions.length > 32 || steps.length + interruptions.length > 1024)
      throw new ProgramError("Split this program into smaller batches of up to 32 calls.");
    // Check the entire batch before rejecting any sibling. Otherwise a parallel write
    // could appear to be the only request still pending and reach the executor.
    const rejected: RunResolution[] = [];
    const admitted = [];
    for (const { id, payload } of interruptions) {
      const request = payload as Request;
      if ("issue" in request) {
        rejected.push({ interruptionId: id, value: null });
        continue;
      }
      const manifest = byName.get(request.name)!;
      if (interruptions.length > 1 && manifest.policy.effect !== "read")
        throw new ProgramError("Await actions in order. Use Promise.all for independent reads only.");
      admitted.push({ id, manifest, input: request.input });
    }
    if (rejected.length) {
      // A partial resume delivers only ToolErrors. No cursor or child is committed yet.
      outcome = await run(continuation, rejected);
      continue;
    }
    const nextCursor = { callId: identity.callId, signingKey, continuation };
    const calls = admitted.map(({ id, manifest, input }, index) => ({
      manifest,
      input,
      ordinal: children.length + index,
      program: { interruptionId: id, ...(index === 0 && { cursorDigest: canonicalDigest(nextCursor) }) },
    }));
    return { status: outcome.status, calls, cursor: nextCursor };
  }
  return { status: outcome.status, data: { result: JSON.parse(String(outcome.value)) as unknown, steps } };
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
