import type { VideoGenerationInput } from "../../../workflows/video-generation.js";
import { deleteArkVideoTask } from "../../infrastructure/clients/ark.js";
import { validateMediaProviderCapability } from "../../infrastructure/provider/capability-validation.js";
import type { TaskProgress } from "../tasks/types.js";

export async function cancelVideoGeneration(
  input: VideoGenerationInput,
  progress: TaskProgress | null,
  _context: { taskId: string },
): Promise<void> {
  const externalIds = progress?.externalTaskIds ?? [];
  const cleanup: Array<Promise<unknown>> = [];
  const providerTaskIds = externalIds.flatMap((value) => (value.startsWith("provider:") ? [value.slice(9)] : []));
  if (providerTaskIds.length > 0) {
    const provider = await validateMediaProviderCapability(input.provider, "video", true);
    cleanup.push(
      ...providerTaskIds.map((taskId) =>
        deleteArkVideoTask({
          baseUrl: provider.baseUrl,
          accessToken: provider.accessToken,
          taskId,
          signal: AbortSignal.timeout(30_000),
        }),
      ),
    );
  }
  const results = await Promise.allSettled(cleanup);
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      "Video cancellation cleanup is incomplete",
    );
}
