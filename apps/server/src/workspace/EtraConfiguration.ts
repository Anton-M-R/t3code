import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

export const projectIds = Schema.fromJsonString(Schema.NonEmptyArray(Schema.NonEmptyString));
export const configured = Effect.map(
  HostProcess.Environment,
  (env) =>
    env.T3_ETRA_BRIDGE !== undefined ||
    env.T3_ETRA_REGISTRY !== undefined ||
    env.T3_ETRA_PROJECT_IDS !== undefined ||
    env.T3_ETRA_ISOLATE !== undefined ||
    env.T3_ETRA_MANAGED_ONLY !== undefined,
);

// The installer writes etra-required *before* the first server launch.
// Retain the expected set in the same database as the conversations, so
// losing the launch environment and the marker cannot silently opt out.
export const checkDatabase = Effect.fn("EtraConfiguration.checkDatabase")(
  function* (dbPath: string) {
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = yield* HostProcess.Environment;
    const marker = path.join(path.dirname(dbPath), "etra-required");
    const required = yield* fs.readFileString(marker).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    const existing = yield* sql`SELECT 1 FROM sqlite_schema WHERE name='etra_project_guard'`;
    if (!existing.length && required === undefined && !(yield* configured)) return;
    const ids = yield* Schema.decodeEffect(projectIds)(env.T3_ETRA_PROJECT_IDS ?? "");
    const exclusive = env.T3_ETRA_MANAGED_ONLY === "1";
    const expected: ReadonlyArray<string> =
      required === undefined ? [] : yield* Schema.decodeEffect(projectIds)(required);
    if (
      ids.some((id) => !id.trim() || id.trim() !== id) ||
      new Set(ids).size !== ids.length ||
      !path.isAbsolute(env.T3_ETRA_REGISTRY ?? "") ||
      !path.isAbsolute(env.T3_ETRA_BRIDGE ?? "") ||
      !path.isAbsolute(env.T3_ETRA_ISOLATE ?? "") ||
      (env.T3_ETRA_MANAGED_ONLY !== undefined && !exclusive) ||
      (required !== undefined &&
        (!exclusive ||
          ids.length !== expected.length ||
          ids.some((id) => !expected.includes(id)))) ||
      (exclusive && required === undefined)
    )
      return yield* Effect.fail("Missing or inconsistent ETRA configuration.");
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`CREATE TABLE IF NOT EXISTS etra_project_guard (project_id TEXT PRIMARY KEY, managed_only INTEGER NOT NULL)`;
        const previous = yield* sql<{
          project_id: string;
          managed_only: number;
        }>`SELECT project_id,managed_only FROM etra_project_guard`;
        if (
          previous.some(
            (row) => !ids.includes(row.project_id) || (row.managed_only !== 0 && !exclusive),
          )
        ) {
          return yield* Effect.fail("Missing managed project or isolation setting.");
        }
        for (const id of ids) {
          yield* sql`INSERT OR REPLACE INTO etra_project_guard VALUES (${id},${Number(exclusive)})`;
        }
      }),
    );
  },
  Effect.mapError(
    (cause) =>
      new SqlError.SqlError({
        reason: new SqlError.UnknownError({
          cause,
          operation: "open",
          message:
            "ETRA could not verify the project list. Restore the launch settings and etra-required before starting T3.",
        }),
      }),
  ),
);
