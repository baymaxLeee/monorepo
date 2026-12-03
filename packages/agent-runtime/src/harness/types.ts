import type { ModelMessage } from "ai";

import type { Fact, Progress } from "#protocol/session-events/facts.js";

declare const committedBrand: unique symbol;

export type Commit = readonly Fact[] & { readonly [committedBrand]: true };
export type SessionPublication = Commit | Progress;

export type PublishSession = (publication: SessionPublication, messages?: readonly ModelMessage[]) => Promise<void>;
