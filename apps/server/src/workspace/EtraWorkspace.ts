import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { capMode, configured, normalProviders, projectIds } from "./EtraConfiguration.ts";
export { configured } from "./EtraConfiguration.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProcessRunner from "../processRunner.ts";

export class EtraWorkspaceError extends Schema.TaggedError<EtraWorkspaceError>()(
  "EtraWorkspaceError",
  { cause: Schema.optional(Schema.Defect()), detail: Schema.optional(Schema.String) },
) {
  override get message() {
    if (this.detail?.includes("the parent has no saved work"))
      return "ETRA has no saved parent. Open the parent conversation’s terminal first, then retry.";
    return this.detail
      ? "ETRA could not verify the writer folder. " + this.detail
      : "ETRA could not verify the writer folder. Check the owner registry and the ETRA service.";
  }
}

interface Thread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly lineage?: { readonly parentThreadId: ThreadId | null };
}

// Only internal server code can put this symbol on a terminal launch. null is a
// checked, unmanaged project. An absent key has not passed the bridge.
export const terminalWriter = Symbol("ETRA terminal writer");
export const terminalNotice = Symbol("ETRA terminal notice");

export const directoryIdentity = (stat: FileSystem.File.Info) =>
  stat.type === "Directory" && Option.isSome(stat.ino) ? `${stat.dev}:${stat.ino.value}` : null;

export const quoted = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const isWorkspaceError = Schema.is(EtraWorkspaceError);
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const response = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ managed: Schema.Literal(false) }),
    Schema.Struct({
      managed: Schema.Literal(true),
      cwd: Schema.NonEmptyString,
      checkpoint: Schema.NonEmptyString,
      brief: Schema.optional(Schema.NonEmptyString),
      changed: Schema.optional(Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(8))),
      changedCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      interrupted: Schema.optional(Schema.Boolean),
    }),
  ]),
);

// Only the server environment and persisted thread identity select a writer. The client
// may still name the original checkout (or any subdirectory of it) as the requested cwd.
export const writer = Effect.fn("EtraWorkspace.writer")(function* (
  thread: Thread | null,
  expectedId: string,
  operation?: "begin" | "resume" | { interrupted: boolean },
  query?: string,
) {
  if (!(yield* configured)) return;
  const env = yield* HostProcess.Environment;
  const {
    T3_ETRA_BRIDGE: command,
    T3_ETRA_REGISTRY: registry,
    T3_ETRA_ISOLATE: launcher,
    T3_ETRA_PROJECT_IDS: expected,
  } = env;
  if (
    !thread ||
    thread.id !== expectedId ||
    !thread.projectId.trim() ||
    !expectedId.trim() ||
    !command ||
    !registry ||
    !launcher ||
    !expected
  )
    return yield* new EtraWorkspaceError({});
  // A delegatedFrom thread lives on a different server. Only a local lineage
  // identifies a parent writer in this registry.
  const parent = thread.lineage?.parentThreadId;
  return yield* Effect.gen(function* () {
    const path = yield* Path.Path;
    if (!path.isAbsolute(command) || !path.isAbsolute(registry) || !path.isAbsolute(launcher))
      return yield* new EtraWorkspaceError({});
    const ids = yield* Schema.decodeEffect(projectIds)(expected);
    if (ids.some((id) => !id.trim() || id.trim() !== id)) return yield* new EtraWorkspaceError({});
    const managed = ids.includes(thread.projectId);
    if (!managed && env.T3_ETRA_MANAGED_ONLY !== undefined)
      return yield* new EtraWorkspaceError({
        detail: "This server only runs projects bound to ETRA.",
      });
    const runner = yield* ProcessRunner.make();
    const result = yield* runner.run({
      command,
      args: [],
      env,
      stdin: yield* encodeRequest({
        op: typeof operation === "object" ? "capture" : "prepare",
        project_id: thread.projectId,
        thread_id: thread.id,
        ...(parent == null ? {} : { parent_thread_id: parent }),
        // The bridge uses terminal:true for preparation without opening a
        // provider turn. This also applies to restore, launch and policy checks.
        ...(operation === "begin"
          ? {}
          : operation === "resume"
            ? {
                resume: true,
                ...(managed && query ? { query: query.slice(0, 500).toWellFormed() } : {}),
              }
            : (operation ?? { terminal: true })),
      }),
      maxOutputBytes: 65_536,
      outputMode: "truncate",
      truncatedMarker: "\n[ETRA output truncated]",
      timeout: "5 minutes", // The project lock alone may take two minutes.
    });
    const notice = result.stderr.trim();
    if (notice) yield* Effect.logWarning("ETRA bridge", { threadId: thread.id, notice });
    if (result.code !== 0 || result.stdoutInvalidUtf8 || result.stdoutTruncated)
      return yield* new EtraWorkspaceError({ cause: result.stderr, detail: notice });
    const parsed = yield* Schema.decodeEffect(response, { onExcessProperty: "error" })(
      result.stdout,
    );
    if (parsed.managed !== managed)
      return yield* new EtraWorkspaceError({
        detail: "The project registry and T3_ETRA_PROJECT_IDS disagree.",
      });
    if (!parsed.managed) return;
    const fs = yield* FileSystem.FileSystem;
    if (
      !path.isAbsolute(parsed.cwd) ||
      path.dirname(parsed.cwd) === parsed.cwd ||
      !parsed.checkpoint.trim()
    )
      return yield* new EtraWorkspaceError({});
    const program = yield* fs.stat(launcher);
    if (program.type !== "File" || !(program.mode & 0o111))
      return yield* new EtraWorkspaceError({ detail: "Check the ETRA isolation launcher." });
    const identity = directoryIdentity(yield* fs.lstat(parsed.cwd));
    if (identity === null) return yield* new EtraWorkspaceError({});
    return {
      ...parsed,
      cwd: yield* fs.realPath(parsed.cwd),
      launcher,
      identity,
      notice,
      normal: normalProviders(env),
    };
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.mapError((cause) =>
      isWorkspaceError(cause) ? cause : new EtraWorkspaceError({ cause }),
    ),
  );
});

export const beginTurn = Effect.fn("EtraWorkspace.beginTurn")(function* (
  thread: Thread,
  prepared: Pick<Writer, "cwd" | "identity" | "checkpoint">,
) {
  const active = yield* writer(thread, thread.id, "begin");
  if (
    active?.cwd !== prepared.cwd ||
    active.identity !== prepared.identity ||
    active.checkpoint !== prepared.checkpoint
  )
    return yield* new EtraWorkspaceError({
      detail: "The writer changed during session setup. Retry the turn.",
    });
});

export const notice = Effect.fn("EtraWorkspace.notice")(function* (
  ids: IdAllocator.IdAllocatorV2["Service"],
  run: OrchestrationV2Run,
  phase: "prepare" | "capture",
  message: string,
  level: "info" | "warning" = "warning",
) {
  const occurredAt = yield* DateTime.now;
  return {
    id: yield* ids.allocate.event({ threadId: run.threadId }),
    type: "turn-item.updated" as const,
    threadId: run.threadId,
    runId: run.id,
    occurredAt,
    payload: {
      id: ids.derive.runSignalTurnItem({ runId: run.id, signal: "etra-" + phase }),
      threadId: run.threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed" as const,
      title: "ETRA",
      startedAt: occurredAt,
      completedAt: occurredAt,
      updatedAt: occurredAt,
      type: "system_notice" as const,
      level,
      message,
    },
  };
});

type Writer = NonNullable<Effect.Success<ReturnType<typeof writer>>>;

/** Reports the files that ETRA opened or saved. It warns only about news in this conversation. */
export const receipt = Effect.fn("EtraWorkspace.receipt")(function* (
  ids: IdAllocator.IdAllocatorV2["Service"],
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">,
  run: OrchestrationV2Run,
  phase: "prepare" | "capture",
  writer: Writer,
) {
  const { turnItems } = yield* projections
    .getThreadRecords(run.threadId, ["turnItems"], { turnItemTypes: ["system_notice"] })
    .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
  // A retry writes the same item again and must keep its text.
  const id = ids.derive.runSignalTurnItem({ runId: run.id, signal: "etra-" + phase });
  const shown = new Set(
    turnItems.flatMap((item) =>
      item.type === "system_notice" && item.id !== id ? item.message.split("\n") : [],
    ),
  );
  const news = writer.notice
    .split("\n")
    .filter((line) => !(/^etra-t3: (not saved|check): /.test(line) && shown.has(line)))
    .join("\n");
  const message =
    phase === "capture"
      ? saved(writer)
      : [
          "ETRA opened " + writer.checkpoint + ".",
          run.ordinal === 1
            ? writer.normal
              ? "ETRA uses the selected provider’s permissions without the local trial sandbox. Setup and settle scripts and rewind are disabled."
              : "Setup and settle scripts, editor saves and rewind are disabled. Use this conversation’s terminal to edit files."
            : "",
        ]
          .filter(Boolean)
          .join("\n");
  return yield* notice(
    ids,
    run,
    phase,
    news ? message + "\n" + news : message,
    news || writer.interrupted ? "warning" : "info",
  );
});

function saved(writer: Writer) {
  const count = writer.changedCount;
  const paths = writer.changed?.map((path) => quoted(path)).join(", ");
  const summary =
    count === undefined
      ? ""
      : count === 0
        ? "No paths changed."
        : String(count) + (count === 1 ? " path changed." : " paths changed.");
  return [
    writer.interrupted ? "ETRA saved interrupted work." : "ETRA saved.",
    summary,
    paths,
    "Receipt " + writer.checkpoint + ".",
  ]
    .filter(Boolean)
    .join(" ");
}

export function turnPolicy(
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  { cwd, identity, launcher, normal }: Writer,
) {
  if (normal) {
    // Keep the selected adapter's native approvals. Only the local trial uses
    // the external sandbox and overrides its provider connection.
    return {
      etraNormalWriter: true as const,
      cwd,
      interactionMode: policy.interactionMode,
      runtimeMode: capMode(policy.runtimeMode),
      maxRuntimeMode: capMode(policy.maxRuntimeMode ?? "auto-accept-edits"),
    };
  }
  const { workspace: _workspace, environment: _environment, ...base } = policy;
  const sandbox = policy.sandboxPolicy;
  const writable =
    policy.runtimeMode !== "approval-required" &&
    (sandbox === undefined ||
      (typeof sandbox === "object" &&
        sandbox !== null &&
        "type" in sandbox &&
        (sandbox.type === "workspaceWrite" || sandbox.type === "dangerFullAccess")));
  return {
    ...base,
    etraWriter: { identity, launcher },
    cwd,
    runtimeMode: writable ? ("auto-accept-edits" as const) : ("approval-required" as const),
    approvalPolicy: "never",
    sandboxPolicy: writable
      ? {
          type: "workspaceWrite",
          writableRoots: [cwd],
          excludeSlashTmp: true,
          excludeTmpdirEnvVar: true,
          networkAccess: false,
        }
      : { type: "readOnly" },
  };
}

// The editor RPC has a path, but no conversation ID. A path cannot select
// among concurrent writers. Preserve ordinary projects and refuse ambiguous files.
export const blockedPath = Effect.fn("EtraWorkspace.blockedPath")(function* (
  store: ProjectStore.ProjectStoreV2["Service"] | undefined,
  ...targets: ReadonlyArray<string>
) {
  if (!(yield* configured)) return false;
  const env = yield* HostProcess.Environment;
  if (!store || env.T3_ETRA_MANAGED_ONLY !== undefined) return true;
  return yield* Effect.gen(function* () {
    const ids = yield* Schema.decodeEffect(projectIds)(env.T3_ETRA_PROJECT_IDS ?? "");
    const projects = yield* store.listShells();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const canonical = (file: string) =>
      fs.realPath(file).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(path.resolve(file)),
        ),
      );
    const files = yield* Effect.forEach(targets, canonical);
    for (const project of projects) {
      if (!ids.includes(project.id)) continue;
      for (const folder of [
        project.workspaceRoot,
        ...(project.trackedFolders ?? []).map((folder) => folder.path),
      ]) {
        const root = yield* canonical(folder);
        if (files.some((file) => file === root || file.startsWith(root + path.sep))) return true;
      }
    }
    return false;
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.orElseSucceed(() => true),
  );
});
