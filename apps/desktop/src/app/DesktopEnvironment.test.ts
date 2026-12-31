import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopUserData from "./DesktopUserData.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3/userdata");
    }),
  );

  it.effect("keeps every ETRA Workbench path away from the official install", () =>
    Effect.gen(function* () {
      const etra = { isPackaged: true, appName: "ETRA Workbench" };
      const paths = Effect.fnUntraced(function* (
        overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput>,
        env?: Record<string, string>,
      ) {
        const environment = yield* makeEnvironment(overrides, env);
        return {
          name: environment.displayName,
          stateDir: environment.stateDir,
          appDataDirectory: environment.appDataDirectory,
          profile: yield* DesktopUserData.resolveUserDataPath(environment),
        };
      }, Effect.provide(NodeServices.layer));

      assert.deepEqual(yield* paths(etra), {
        name: "ETRA Workbench",
        stateDir: "/Users/alice/Library/Application Support/ETRA Fork/t3/userdata",
        appDataDirectory: "/Users/alice/Library/Application Support/ETRA Fork/t3/desktop",
        profile: "/Users/alice/Library/Application Support/ETRA Fork/t3/desktop/t3code-v2",
      });
      assert.deepEqual(yield* paths(etra, { T3CODE_HOME: "/private/etra" }), {
        name: "ETRA Workbench",
        stateDir: "/private/etra/userdata",
        appDataDirectory: "/private/etra/desktop",
        profile: "/private/etra/desktop/t3code-v2",
      });
      assert.deepEqual(yield* paths({ isPackaged: true, appName: "t3code" }), {
        name: "T3 Code (Beta)",
        stateDir: "/Users/alice/.t3/userdata",
        appDataDirectory: "/Users/alice/Library/Application Support",
        profile: "/Users/alice/Library/Application Support/t3code-v2",
      });

      for (const home of [
        "/Users/alice/.t3",
        "/Users/alice/.t3/",
        "/Users/alice/etra/../.t3",
        "/Users/alice/.t3/userdata",
        "/Users/alice/.t3/userdata/etra",
        "relative/home",
      ]) {
        const exit = yield* Effect.exit(makeEnvironment(etra, { T3CODE_HOME: home }));
        assert.isTrue(Exit.isFailure(exit), home);
      }
    }),
  );
});
