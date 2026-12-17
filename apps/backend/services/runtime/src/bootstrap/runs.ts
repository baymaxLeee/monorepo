import { createRuns } from "../application/agent/runs/run.js";
import * as controllers from "../infrastructure/host/runs/lease.js";
import * as delegations from "../infrastructure/persistence/delegation.js";
import { assertRunLease } from "../infrastructure/persistence/ownership.js";
import * as attempts from "../infrastructure/persistence/physical.js";
import { sessions } from "./sessions.js";
export const runs = createRuns(sessions, { ...attempts, assertRunLease }, controllers, delegations);
