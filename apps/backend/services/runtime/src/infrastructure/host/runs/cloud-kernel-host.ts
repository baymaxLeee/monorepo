import { prepareProductInstructions } from "@repo/agent-product";
import {
  canonicalDigest,
  resolveAgentInstructionRole,
  type TurnInstructionSnapshot,
  type InstructionRecoveryBoundary,
  type SessionView,
  type ContextProjectionBinding,
  modelAttachmentProjection,
  type ContextCompactionEvent,
  type ModelRetryEvent,
  type SessionRuntimeHost,
  type ProcessManager,
} from "@repo/runtime-core";
import type { UIMessageChunk } from "ai";

import { sessionFileUrl } from "../../../application/agent/context/file-parts.js";
import type { RuntimeProviderCapability, TurnCapabilities } from "../../../application/agent/runs/capabilities.js";
import type { RunLeaseToken } from "../../../application/agent/runs/ports.js";
import type { ModelRunSettings } from "../../../application/model-run-settings.js";
import { isCanvasSession } from "../../../application/product.js";
import { chatMemory } from "../../clients/memory.js";
import type { createCloudPlugins } from "../../clients/plugin-capabilities.js";
import { resolveStepProvider } from "../../clients/step-provider.js";
import { canvasTurnActor, delegationRootSessionId } from "../../persistence/delegation.js";
import { currentModelRunSettings, parkTurnAttempt } from "../../persistence/physical.js";
import { getSessionAttachment } from "../../persistence/session-files.js";
import { createInferenceModel } from "../../provider/provider.js";
import { RunSandbox } from "../adapters/cloud-sandbox.js";
import { loadContextCheckpoint, workspaceContentDigest } from "../context/model-context.js";
import { transformFilePartsForModel } from "../context/model-files.js";
import { publishNativeFile } from "../streams/native-parts.js";
import type { ToolCatalog } from "../tools/catalog.js";

type ResolvedCatalog = Awaited<ReturnType<ToolCatalog["resolve"]>>;
type CloudToolOptions = ReturnType<SessionRuntimeHost["executionOptions"]>;
type CloudToolContext = CloudToolOptions["context"] & Pick<TurnCapabilities, "toolGrant"> & { runId: string };

import type { CloudKernelHostInput } from "../../../application/agent/runs/turn-host.js";

/** Cloud owns transports and resources only. Every semantic decision and fact
 * is delegated to the shared SessionExecution and kernel. */
export class CloudKernelHost implements SessionRuntimeHost {
  readonly #input: CloudKernelHostInput;
  readonly #catalog: ResolvedCatalog;
  readonly #sandbox: RunSandbox;
  readonly #toolContext: CloudToolContext;
  #provider: RuntimeProviderCapability;
  #binding: ReturnType<typeof createInferenceModel>;
  #preparedSettings: ModelRunSettings;
  #instructions: ReturnType<typeof prepareProductInstructions>;
  #disposed = false;

  private constructor(
    input: CloudKernelHostInput,
    catalog: ResolvedCatalog,
    sandbox: RunSandbox,
    instructions: ReturnType<typeof prepareProductInstructions>,
    toolContext: CloudToolContext,
  ) {
    this.#input = input;
    this.#catalog = catalog;
    this.#sandbox = sandbox;
    this.#instructions = instructions;
    this.#toolContext = toolContext;
    this.#provider = input.capabilities.provider;
    this.#preparedSettings = input.initialSettings;
    this.#binding = createInferenceModel(this.#provider, this.#preparedSettings.reasoningEffort);
  }

  static async create(
    input: CloudKernelHostInput,
    catalogProvider: ToolCatalog,
    mount: ReturnType<typeof createCloudPlugins>["mount"],
  ): Promise<CloudKernelHost> {
    const skills = input.capabilities.skills.map((skill) => ({
      revision: canonicalDigest(skill),
      name: skill.name,
      description: skill.description,
      loadBody: async () => {
        const files = Object.keys(skill.files).sort();
        return files.length === 0 ? skill.body : `${skill.body}\n\nAvailable skill files:\n${files.join("\n")}`;
      },
      loadFile: async (path: string) => {
        const file = Object.hasOwn(skill.files, path) ? skill.files[path] : undefined;
        if (file === undefined) throw new Error(`skill ${skill.id} file ${path} is unavailable`);
        return file;
      },
    }));
    const memory =
      input.capabilities.memory &&
      !isCanvasSession(input.lease.sessionId) &&
      resolveAgentInstructionRole(input.initial) === "root"
        ? chatMemory(input.lease.sessionId)
        : undefined;
    const catalog = await catalogProvider.resolve(
      {
        extensions: mount(
          input.pluginSnapshot,
          {
            start: (signal, options) => sandbox.startBrowser(signal, options),
            publishScreenshot: (capture, signal) => sandbox.publishScreenshot(capture, signal),
            uploadFiles: (files, signal) => sandbox.browserUploads(files, signal),
          },
          {
            sessionId: input.lease.sessionId,
            read: (relative, signal) =>
              sandbox.readBinaryFile({ path: "/workspace/work/" + relative, abortSignal: signal }),
          },
        ),
        turnId: input.lease.runId,
        sessionId: input.lease.sessionId,
        signal: input.signal,
      },
      {
        toolGrant: input.capabilities.toolGrant,
        memory: memory ? { backend: memory, topics: input.capabilities.memory?.topics ?? [] } : undefined,
        delegation: {
          ...input.delegation,
          async spawn(command, signal) {
            await sandbox.ensure(signal);
            return input.delegation.spawn(command, signal);
          },
          async send(command, signal) {
            if (command.target !== "parent") await sandbox.ensure(signal);
            return input.delegation.send(command, signal);
          },
        },
      },
      input.pluginSnapshot,
      { activeSkillName: input.activeSkillName, skills, history: { view: input.initial, turnId: input.lease.runId } },
      input.initialSettings.authorizationMode,
    );
    const toolContext = {
      runId: input.lease.runId,
      attemptEpoch: input.lease.attemptEpoch.toString(),
      sessionId: input.lease.sessionId,
      toolGrant: input.capabilities.toolGrant,
    };
    const sandbox = new RunSandbox(toolContext, undefined, input.signal, catalog.permissionProfile, input.processes);
    try {
      await sandbox.observeWorkspaceBaseline();
      const initialView = input.initial;
      if (Object.values(initialView.tasks).some((task) => task.status === "running")) {
        await sandbox.ensure(input.signal);
      }
      const instructions = prepareProductInstructions(
        {
          view: initialView,
          memory: memory ? input.capabilities.memory : null,
          activatedSkill: catalog.activatedSkill,
          skills: catalog.skills,
          extensionInstructions: catalog.extensionInstructions,
          environment: catalog.environment,
        },
        initialView.turns[input.lease.runId]!.startedAt,
        input.expectedContextGeneration,
      );
      return new CloudKernelHost(input, catalog, sandbox, instructions, toolContext);
    } catch (error) {
      await catalog.dispose().catch(() => {});
      await sandbox.dispose().catch(() => {});
      throw error;
    }
  }

  async #settingsAt(revision: number | undefined) {
    if (revision !== undefined && BigInt(revision) === this.#preparedSettings.revision) return this.#preparedSettings;
    return currentModelRunSettings(this.#input.lease, revision);
  }

  get expectedBoundary() {
    return this.#input.expectedContextGeneration;
  }

  workspaceDigest() {
    return workspaceContentDigest(this.#input.lease.sessionId);
  }

  async environment(revision: number | undefined) {
    const { authorizationMode } = await this.#settingsAt(revision);
    return this.#catalog.executionEnvironment(authorizationMode);
  }

  runReviewCommand(command: string, signal: AbortSignal) {
    return this.#sandbox.runReviewCommand(command, this.frozenSettings.workspacePermissionProfile, signal);
  }

  get workspaceAttached() {
    return this.#sandbox.attached;
  }

  get frozenSettings() {
    return this.#catalog.runtimeSettings;
  }

  get frozenCatalog() {
    return this.#catalog;
  }

  executionOptions({
    callId,
    messages,
    signal,
  }: Parameters<SessionRuntimeHost["executionOptions"]>[0]): CloudToolOptions {
    return {
      abortSignal: signal,
      context: this.#toolContext,
      experimental_sandbox: this.#sandbox,
      messages,
      toolCallId: callId,
    };
  }

  saveBoundary(input: Parameters<SessionRuntimeHost["saveBoundary"]>[0]) {
    return this.#input.persistModelRunBoundary({
      ...input,
      provider: this.#provider,
      instructions: this.#instructions.snapshot,
    });
  }

  park(binding: ContextProjectionBinding) {
    return parkTurnAttempt(this.#input.lease, binding);
  }

  get currentModel() {
    return {
      model: this.#binding.model,
      modelId: this.#provider.model,
      providerId: this.#provider.id,
      reasoningEffort: this.#preparedSettings.reasoningEffort,
      remoteCompaction: this.#binding.remoteCompaction,
      settingsRevision: Number(this.#preparedSettings.revision),
      authorizationMode: this.#preparedSettings.authorizationMode,
      limits: this.#provider,
      instructions: this.#instructions.text,
    };
  }

  async prepareModel(revision: number, signal: AbortSignal) {
    const cached = this.#input.latestSettings();
    const selected = cached.revision === BigInt(revision) ? cached : await this.#settingsAt(revision);
    const { sessionId, runId } = this.#input.lease;
    const changed = this.#provider.id !== selected.providerId || this.#provider.model !== selected.model;
    const root = changed ? await delegationRootSessionId(sessionId) : sessionId;
    const provider = await resolveStepProvider(
      root,
      selected,
      this.#provider,
      signal,
      changed ? await canvasTurnActor(root, sessionId, runId) : undefined,
    );
    if (selected.authorizationMode !== this.#preparedSettings.authorizationMode) {
      this.#sandbox.setHelperPermissionProfile(
        await this.#catalog.activateAuthorizationMode(selected.authorizationMode),
      );
      this.#instructions = this.#instructions.withEnvironment(this.#catalog.environment);
    }
    if (provider !== this.#provider || selected.reasoningEffort !== this.#preparedSettings.reasoningEffort) {
      this.#binding = createInferenceModel(provider, selected.reasoningEffort);
      this.#provider = provider;
    }
    this.#input.capturedSettings(selected);
    this.#preparedSettings = selected;
  }

  loadCheckpoint() {
    return loadContextCheckpoint(this.#input.lease.sessionId);
  }

  onUsage(tokens: number, compacted: boolean) {
    this.#input.emitContextUsage?.(tokens, this.#provider, compacted);
  }

  onCompaction(event: ContextCompactionEvent) {
    this.#input.emitContextCompaction?.(event);
  }

  onRetry(event: ModelRetryEvent) {
    this.#input.emitModelRetry(event);
  }

  async publishFile(
    file: Extract<UIMessageChunk, { type: "file" | "reasoning-file" }>,
    { stepNumber, index, signal }: { stepNumber: number; index: number; signal: AbortSignal },
  ) {
    const { lease } = this.#input;
    return publishNativeFile(file, {
      index,
      modelRunOrdinal: stepNumber,
      runId: lease.runId,
      attemptEpoch: lease.attemptEpoch.toString(),
      sessionId: lease.sessionId,
      signal,
      stageWorkspaceFile: (publishedFile, content, active) =>
        this.#sandbox.stagePublishedFile(publishedFile, content, active),
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    // Release extension handles before the workspace lease. Only a clean browser disconnect can be retained.
    const failures: unknown[] = [];
    for (const resource of [this.#catalog, this.#sandbox]) {
      try {
        await resource.dispose();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "Cloud Kernel Host cleanup failed");
  }

  fileOptions(signal: AbortSignal): ReturnType<typeof modelAttachmentProjection> {
    const sessionId = this.#input.lease.sessionId;
    return modelAttachmentProjection(
      (messages) =>
        transformFilePartsForModel(
          messages,
          {
            sessionId,
            supportsImageInput: this.#provider.supportsImageInput,
            signal,
          },
          undefined,
          undefined,
          async (id, ref) => {
            const file = await getSessionAttachment(id, ref);
            await this.#sandbox.stageAttachment(file, signal);
            return file;
          },
        ),
      (ref) => sessionFileUrl(sessionId, ref),
      this.#provider.supportsImageInput,
    );
  }
}
