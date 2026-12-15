import { serviceDatabase } from "@backend/platform-node/database";
import { drizzle } from "drizzle-orm/postgres-js";

import { getServerSettings } from "../../config/server.js";
import * as schema from "./schema.js";

export const { getSql, getDb, closeSql } = serviceDatabase((sql) => drizzle(sql, { schema }), getServerSettings);
