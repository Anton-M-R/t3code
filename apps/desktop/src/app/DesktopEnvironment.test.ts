import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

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
        "/Users/alice/.T3",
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

  it.effect("refuses an ETRA home that reaches official data through another path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const user = yield* fs.makeTempDirectoryScoped({ prefix: "t3-etra-home-" });
      const official = path.join(user, ".t3");
      const support = path.join(user, "Library", "Application Support");
      yield* fs.makeDirectory(path.join(official, "userdata"), { recursive: true });
      yield* fs.makeDirectory(path.join(official, "bin"));
      yield* fs.makeDirectory(path.join(support, "t3code-v2"), { recursive: true });
      const start = (T3CODE_HOME?: string) =>
        Effect.exit(
          makeEnvironment(
            { isPackaged: true, appName: "ETRA Workbench", homeDirectory: user },
            { T3CODE_HOME },
          ),
        );
      const link = Effect.fnUntraced(function* (target: string, from: string) {
        yield* fs.makeDirectory(path.dirname(from), { recursive: true });
        yield* fs.symlink(target, from);
      });

      yield* link(official, path.join(user, "alias"));
      yield* link(path.join(official, "userdata"), path.join(user, "state-link/userdata"));
      yield* link(path.join(official, "bin"), path.join(user, "bin-link/bin"));
      yield* link(support, path.join(user, "desktop-link/desktop"));
      yield* link(path.join(support, "t3code-v2"), path.join(user, "profile/desktop/t3code-v2"));
      yield* link(path.join(user, "gone"), path.join(user, "dangling/userdata"));
      const refused = ["alias", "alias/userdata/new", "state-link", "bin-link", "desktop-link"];
      refused.push("profile", "dangling");
      // Only a case-insensitive volume finds the official home under this name.
      if (yield* fs.exists(path.join(user, ".T3"))) refused.push(".T3", ".T3/USERDATA/new");
      for (const home of refused) {
        assert.isTrue(Exit.isFailure(yield* start(path.join(user, home))), home);
      }

      // Moving the private state to another disk stays possible.
      yield* fs.makeDirectory(path.join(user, "disk"));
      yield* link(path.join(user, "disk"), path.join(user, "moved/userdata"));
      assert.isTrue(Exit.isSuccess(yield* start(path.join(user, "moved"))));

      assert.isTrue(Exit.isSuccess(yield* start()));
      yield* link(official, path.join(support, "ETRA Fork/t3"));
      assert.isTrue(Exit.isFailure(yield* start()));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores development overrides in a packaged ETRA build", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment(
        { isPackaged: true, appName: "ETRA Workbench" },
        {
          T3CODE_HOME: "/private/etra",
          VITE_DEV_SERVER_URL: "http://localhost:5173",
          T3CODE_DESKTOP_USER_DATA_DIR: "/Users/alice/Library/Application Support/t3code-v2",
        },
      );

      assert.isFalse(environment.isDevelopment);
      assert.isTrue(Option.isNone(environment.devServerUrl));
      assert.equal(
        yield* DesktopUserData.resolveUserDataPath(environment),
        "/private/etra/desktop/t3code-v2",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
