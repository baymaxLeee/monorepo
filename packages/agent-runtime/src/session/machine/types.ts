import type { Fact } from "#protocol/session-events/facts.js";

declare const committedBrand: unique symbol;

export type Commit = readonly Fact[] & { readonly [committedBrand]: true };
