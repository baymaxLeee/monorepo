import type { ImageGenerationInput } from "../../../workflows/image-generation.js";
import type { TaskProgress } from "../tasks/types.js";

export function cancelImageGeneration(
  _input: ImageGenerationInput,
  _progress: TaskProgress | null,
  _context: { taskId: string },
): Promise<void> {
  return Promise.resolve();
}
