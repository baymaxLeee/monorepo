import { serviceDatabase } from "@backend/platform-node/database";
import { drizzle } from "drizzle-orm/postgres-js";

import { getWorkerSettings } from "../../config/worker.js";
import * as schema from "./task-schema.js";

export const { getSql, getDb, closeSql } = serviceDatabase((sql) => drizzle(sql, { schema }), getWorkerSettings);
