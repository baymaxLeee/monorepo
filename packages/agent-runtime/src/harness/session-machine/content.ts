// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import { fact } from "#harness/facts.js";
import type { Commit } from "#harness/types.js";
import type { FactOf } from "#protocol/session-events/facts.js";

import { commitOf } from "./commit.js";

export function completeParts(parts: readonly FactOf<"content.completed">["data"][]): Commit {
  return commitOf(parts.map((part) => fact("content.completed", part)));
}
