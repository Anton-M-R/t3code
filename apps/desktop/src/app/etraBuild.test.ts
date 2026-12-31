// oxlint-disable effecttsgo/node-builtin-import -- startScript runs before Electron is ready, without Effect.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, assert, beforeEach, it } from "@effect/vitest";

import * as EtraBuild from "./etraBuild.ts";

let home: string;
let script: string;
beforeEach(() => {
  home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3etra-start-"));
  script = NodePath.join(home, "Library/Application Support/t3etra/start");
  NodeFS.mkdirSync(NodePath.dirname(script), { recursive: true });
  NodeFS.writeFileSync(script, "#!/bin/sh\n", { mode: 0o700 });
});
afterEach(() => NodeFS.rmSync(home, { recursive: true, force: true }));

it("hands a plain start, as from the Dock, to the owner's start script", () => {
  assert.equal(EtraBuild.startScript("t3etra", home, {}), script);
});

it("starts itself when the launcher chose the profile, or without a start script", () => {
  // The start script runs the app again with T3CODE_HOME, so this also prevents a loop.
  assert.isNull(EtraBuild.startScript("t3etra", home, { T3CODE_HOME: "/private/etra" }));
  assert.isNull(EtraBuild.startScript("t3code", home, {}));
  NodeFS.rmSync(script);
  assert.isNull(EtraBuild.startScript("t3etra", home, {}));
});
