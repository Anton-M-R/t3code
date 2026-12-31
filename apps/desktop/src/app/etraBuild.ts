import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const ETRA_APP_ID = "local.etra.t3code";
/** Also the packaged app's `productName`, which is how a running build recognizes itself. */
export const ETRA_PRODUCT_NAME = "ETRA Workbench";

export class EtraHomeError extends Schema.TaggedError<EtraHomeError>()("EtraHomeError", {
  home: Schema.String,
}) {
  override get message(): string {
    return `${ETRA_PRODUCT_NAME} cannot use T3CODE_HOME '${this.home}'. Set an absolute path outside the official T3 Code data in ~/.t3.`;
  }
}

/** Returns null for a home that belongs to the official install, or that depends on the cwd. */
export function resolveEtraHome(
  path: Path.Path,
  homeDirectory: string,
  configured: Option.Option<string>,
): string | null {
  if (Option.isNone(configured)) {
    return path.join(homeDirectory, "Library", "Application Support", "ETRA Fork", "t3");
  }
  if (!path.isAbsolute(configured.value)) return null;
  const home = path.resolve(configured.value);
  const official = path.join(homeDirectory, ".t3");
  const officialState = path.join(official, "userdata");
  return home === official || home === officialState || home.startsWith(officialState + path.sep)
    ? null
    : home;
}
