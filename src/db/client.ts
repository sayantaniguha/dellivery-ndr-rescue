import { mkdirSync } from "node:fs";
import path from "node:path";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema.js";

/** Same query API whether we run on real Postgres or embedded PGlite. */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface Database {
  db: Db;
  kind: "postgres" | "pglite";
  close(): Promise<void>;
}

// src/db → ../../drizzle and dist/db → ../../drizzle both land on the project's migrations.
const migrationsFolder = path.resolve(import.meta.dirname, "../../drizzle");

/**
 * Open the database and apply pending migrations.
 * - `postgres://` / `postgresql://` → real Postgres (Neon, Supabase, local).
 * - `pglite:memory` → throwaway in-process Postgres (tests, offline eval).
 * - `pglite:<dir>` or unset → PGlite persisted to a local folder (development without a DB server).
 */
export async function openDatabase(url = "pglite:./.data/pglite"): Promise<Database> {
  if (/^postgres(ql)?:\/\//.test(url)) {
    const { Pool } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const pool = new Pool({ connectionString: url, max: 5 });
    const db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder });
    return { db: db as unknown as Db, kind: "postgres", close: () => pool.end() };
  }

  if (url.startsWith("pglite:")) {
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    const target = url.slice("pglite:".length);
    let client;
    if (target === "memory") {
      client = new PGlite();
    } else {
      mkdirSync(target, { recursive: true });
      client = new PGlite(target);
    }
    const db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder });
    return { db: db as unknown as Db, kind: "pglite", close: () => client.close() };
  }

  throw new Error("DATABASE_URL must start with postgres://, postgresql:// or pglite:");
}
