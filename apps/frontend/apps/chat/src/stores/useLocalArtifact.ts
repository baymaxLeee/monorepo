import type { ReportImages } from "@repo/ai-elements/conversation/lib/report-images";
import { allowArtifactNavigation } from "@repo/ai-elements/conversation/store/artifactNavigationGuard";
import { create } from "zustand";

export type LocalArtifact = { sessionId: string; path: string; report?: ReportImages };

export const useLocalArtifact = create<{ selected: LocalArtifact | null }>(() => ({ selected: null }));

export async function selectLocalArtifact(selected: LocalArtifact | null) {
  if (await allowArtifactNavigation()) useLocalArtifact.setState({ selected });
}
