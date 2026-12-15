import postgres from "postgres";

import { envOr, positiveInt, type Environment } from "./env.js";

export interface DatabaseSettings {
  postgresHost: string;
  postgresPort: number;
  postgresUser: string;
  postgresPassword: string;
  postgresDatabase: string;
}

export function parseDatabaseSettings(
  name: string,
  environment: Environment,
  env: NodeJS.ProcessEnv,
): DatabaseSettings {
  const postgresPassword = envOr(env, "POSTGRES_PASSWORD", name);
  const postgresHost = envOr(env, "POSTGRES_HOST", "localhost");
  if (environment !== "development" && (!postgresPassword || postgresPassword === name)) {
    throw new Error("POSTGRES_PASSWORD must be set explicitly outside development");
  }
  if (environment !== "development" && ["localhost", "127.0.0.1"].includes(postgresHost)) {
    throw new Error("POSTGRES_HOST must be set explicitly outside development");
  }
  return {
    postgresHost,
    postgresPort: positiveInt(env, "POSTGRES_PORT", 5432),
    postgresUser: envOr(env, "POSTGRES_USER", name),
    postgresPassword,
    postgresDatabase: envOr(env, "POSTGRES_DATABASE", name),
  };
}

// Each owner holds its own lazy pool. Only configuration and lifecycle are shared.
export function serviceDatabase<Database extends object>(
  connect: (sql: postgres.Sql) => Database,
  settings: () => DatabaseSettings,
) {
  let sql: postgres.Sql | null = null;
  let db: Database | null = null;

  function getSql(): postgres.Sql {
    if (!sql) {
      const s = settings();
      sql = postgres({
        host: s.postgresHost,
        port: s.postgresPort,
        user: s.postgresUser,
        password: s.postgresPassword,
        database: s.postgresDatabase,
        max: 8,
      });
    }
    return sql;
  }

  function getDb(): Database {
    if (!db) {
      db = connect(getSql());
    }
    return db;
  }

  async function closeSql(): Promise<void> {
    const current = sql;
    sql = null;
    db = null;
    if (current) await current.end({ timeout: 5 });
  }

  return { getSql, getDb, closeSql };
}
