import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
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
    env.T3_ETRA_PROVIDER_MODE !== undefined ||
    env.T3_ETRA_MANAGED_ONLY !== undefined,
);

export const normalProviders = (env: NodeJS.ProcessEnv) =>
  env.T3_ETRA_PROVIDER_MODE === "normal" && env.T3_ETRA_MANAGED_ONLY === undefined;

export const capMode = (mode: RuntimeMode): RuntimeMode =>
  isRuntimeModeAbove(mode, "auto-accept-edits") ? "auto-accept-edits" : mode;

export const normalProject = Effect.fn("EtraConfiguration.normalProject")(function* (id: string) {
  const env = yield* HostProcess.Environment;
  if (!normalProviders(env)) return false;
  return yield* Schema.decodeEffect(projectIds)(env.T3_ETRA_PROJECT_IDS ?? "").pipe(
    Effect.map((ids) => ids.includes(id)),
    // Keep the cap if the list is unreadable. The writer check will reject startup.
    Effect.orElseSucceed(() => true),
  );
});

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
    const normal = normalProviders(env);
    const mode = normal ? "normal" : "trial";
    const expected: ReadonlyArray<string> =
      required === undefined ? [] : yield* Schema.decodeEffect(projectIds)(required);
    if (
      ids.some((id) => !id.trim() || id.trim() !== id) ||
      new Set(ids).size !== ids.length ||
      !path.isAbsolute(env.T3_ETRA_REGISTRY ?? "") ||
      !path.isAbsolute(env.T3_ETRA_BRIDGE ?? "") ||
      !path.isAbsolute(env.T3_ETRA_ISOLATE ?? "") ||
      (env.T3_ETRA_MANAGED_ONLY !== undefined && !exclusive) ||
      (env.T3_ETRA_PROVIDER_MODE !== undefined && !normal) ||
      (exclusive || normal) !== (required !== undefined) ||
      (required !== undefined &&
        (ids.length !== expected.length || ids.some((id) => !expected.includes(id))))
    )
      return yield* Effect.fail("Missing or inconsistent ETRA configuration.");
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`CREATE TABLE IF NOT EXISTS etra_project_guard (project_id TEXT PRIMARY KEY, managed_only INTEGER NOT NULL)`;
        const columns = yield* sql<{ name: string }>`PRAGMA table_info(etra_project_guard)`;
        if (!columns.some((column) => column.name === "provider_mode")) {
          // All guards that predate this column used the isolated local trial.
          yield* sql`ALTER TABLE etra_project_guard ADD COLUMN provider_mode TEXT NOT NULL DEFAULT 'trial'`;
        }
        const previous = yield* sql<{
          project_id: string;
          managed_only: number;
          provider_mode: string;
        }>`SELECT project_id,managed_only,provider_mode FROM etra_project_guard`;
        if (
          previous.some(
            (row) =>
              !ids.includes(row.project_id) ||
              (row.managed_only !== 0 && !exclusive) ||
              row.provider_mode !== mode,
          )
        ) {
          return yield* Effect.fail("Missing managed project or isolation setting.");
        }
        for (const id of ids) {
          yield* sql`INSERT OR REPLACE INTO etra_project_guard (project_id,managed_only,provider_mode) VALUES (${id},${Number(exclusive)},${mode})`;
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
