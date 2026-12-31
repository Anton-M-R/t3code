// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pre-ready startup must not yield, and Effect's Node FileSystem is async.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Same pre-ready startup.
import * as NodePath from "node:path";

import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const ETRA_APP_ID = "local.etra.t3code";
/** Also the packaged app's `productName`, which is how a running build recognizes itself. */
export const ETRA_PRODUCT_NAME = "t3etra";

export class EtraHomeError extends Schema.TaggedError<EtraHomeError>()("EtraHomeError", {
  home: Schema.String,
}) {
  override get message(): string {
    return `${ETRA_PRODUCT_NAME} cannot use T3CODE_HOME '${this.home}'. Set an absolute path that does not lead to the official T3 Code data in ~/.t3 or its app profile.`;
  }
}

const fileId = (target: string) => {
  const { dev, ino } = NodeFS.statSync(target, { bigint: true });
  return `${dev}:${ino}`;
};

/**
 * Identifies a path, then each of its ancestors, by file rather than by spelling: symlinks and
 * case-insensitive volumes give one directory many names. Names that do not exist yet compare
 * without case. Returns null when the path cannot be resolved, as for a dangling symlink.
 */
function identify(path: Path.Path, target: string): ReadonlyArray<string> | null {
  const missing: string[] = [];
  let existing = target;
  for (;;) {
    try {
      existing = NodeFS.realpathSync.native(existing);
      break;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return null;
      if (NodeFS.lstatSync(existing, { throwIfNoEntry: false }) !== undefined) return null;
      missing.unshift(path.basename(existing).toLowerCase());
      existing = path.dirname(existing);
    }
  }
  const base = fileId(existing);
  const ids = missing.map((_, index) => [base, ...missing.slice(0, index + 1)].join("/")).reverse();
  for (let directory = existing; ; directory = path.dirname(directory)) {
    ids.push(fileId(directory));
    if (directory === path.dirname(directory)) return ids;
  }
}

/** Returns null for a home that reaches the official install's data, or that depends on the cwd. */
export function resolveEtraHome(
  path: Path.Path,
  homeDirectory: string,
  configured: Option.Option<string>,
): string | null {
  const applicationSupport = path.join(homeDirectory, "Library", "Application Support");
  const configuredHome = Option.getOrElse(configured, () =>
    path.join(applicationSupport, "ETRA Fork", "t3"),
  );
  if (!path.isAbsolute(configuredHome)) return null;
  const home = path.resolve(configuredHome);

  const officialHome = path.join(homeDirectory, ".t3");
  const officialHomeId = identify(path, officialHome)?.[0];
  const officialDataIds = [
    ...["userdata", "dev", "bin"].map((name) => path.join(officialHome, name)),
    ...["t3code-v2", "t3code", "T3 Code (Alpha)"].map((name) =>
      path.join(applicationSupport, name),
    ),
  ].map((directory) => identify(path, directory)?.[0]);

  for (const name of ["", "userdata", "bin", "desktop", "desktop/t3code-v2"]) {
    const ids = identify(path, path.join(home, name));
    if (ids === null || ids[0] === officialHomeId) return null;
    if (officialDataIds.some((id) => id !== undefined && ids.includes(id))) return null;
  }
  return home;
}

/**
 * A start from the Dock or Finder carries no ETRA settings. The owner's start script checks the
 * profile and runs this app again with them and with T3CODE_HOME.
 */
export function startScript(
  appName: string,
  homeDirectory: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (appName !== ETRA_PRODUCT_NAME || env.T3CODE_HOME) return null;
  const script = NodePath.join(homeDirectory, "Library/Application Support/t3etra/start");
  return NodeFS.existsSync(script) ? script : null;
}
