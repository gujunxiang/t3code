import * as NodeOS from "node:os";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeSqlite from "node:sqlite";

import type { BrowserImportPathContext } from "./Sources.ts";
import {
  BROWSER_IMPORT_SOURCES,
  discoveredChromiumKeychainCandidates,
  discoverBrowserImportSources,
  resolveCookieDatabase,
  isSourceInstalled,
  isSourceRunning,
  listSourceProfiles,
  parseFirefoxProfiles,
  sourcePathContext,
} from "./Sources.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const helium = BROWSER_IMPORT_SOURCES.find((source) => source.id === "helium")!;

const withSourceHome = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-sources-" });
  const context = yield* sourcePathContext.pipe(
    Effect.provideService(HostProcess.Environment, { HOME: home }),
    Effect.provideService(HostProcess.Platform, "darwin"),
  );
  yield* fileSystem.makeDirectory(userDataDirectory(context), { recursive: true });
  return context;
});

const userDataDirectory = (context: BrowserImportPathContext) => {
  const root = helium.userDataDirectory(context);
  if (root === undefined) throw new Error("Helium has no macOS user-data directory");
  return root;
};

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
    | ChildProcessSpawner.ChildProcessSpawner
    | Digest.Digest
  >,
) => effect.pipe(Effect.provide([NodeServices.layer, NodeCrypto.layerDigest]));

const writeCookieDatabase = (file: string, count: number) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(file);
    database.exec("create table cookies (host_key text, name text)");
    const insert = database.prepare("insert into cookies (host_key, name) values (?, ?)");
    for (let index = 0; index < count; index += 1) insert.run("example.test", `c${index}`);
    database.close();
  });

const writeFirefoxCookieDatabase = (
  file: string,
  defaultContainerCount: number,
  containerCount: number,
) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(file);
    database.exec("create table moz_cookies (originAttributes text not null)");
    const insert = database.prepare("insert into moz_cookies (originAttributes) values (?)");
    for (let index = 0; index < defaultContainerCount; index += 1) insert.run("");
    for (let index = 0; index < containerCount; index += 1) insert.run("^userContextId=2");
    database.close();
  });

describe("isSourceInstalled", () => {
  it.effect.each([["chrome", "google-chrome", undefined]] as const)(
    "discovers Linux %s profiles in %s with config home %s",
    ([sourceId, directory, configHome]) =>
      run(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-sources-xdg-" });
          const xdgConfigHome =
            configHome === "relocated" || configHome === "chrome-override"
              ? path.join(home, "config")
              : configHome;
          const chromeConfigHome =
            configHome === "chrome-override" ? path.join(home, "chrome-config") : undefined;
          const context = yield* sourcePathContext.pipe(
            Effect.provideService(HostProcess.Environment, {
              HOME: home,
              XDG_CONFIG_HOME: xdgConfigHome,
              CHROME_CONFIG_HOME: chromeConfigHome,
            }),
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          const configRoot =
            chromeConfigHome ??
            (configHome === "relocated" ? path.join(home, "config") : path.join(home, ".config"));
          const source = BROWSER_IMPORT_SOURCES.find((source) => source.id === sourceId)!;
          const root = path.join(configRoot, directory);
          const database = path.join(root, "Default", "Network", "Cookies");
          assert.isFalse(yield* isSourceInstalled(source, context));
          yield* fileSystem.makeDirectory(path.dirname(database), { recursive: true });
          yield* writeCookieDatabase(database, 2);
          yield* fileSystem.writeFileString(
            path.join(root, "Local State"),
            '{"browser":{},"profile":{"info_cache":{"Default":{"name":"Fixture"}}}}',
          );

          assert.isTrue(yield* isSourceInstalled(source, context));
          assert.deepEqual(yield* listSourceProfiles(source, context), [
            { directory: "Default", name: "Fixture", cookieCount: 2 },
          ]);
          assert.equal(yield* resolveCookieDatabase(source, context, "Default"), database);
        }),
      ),
  );
});

describe("ego lite profiles", () => {
  const egoLite = BROWSER_IMPORT_SOURCES.find((source) => source.id === "egolite")!;

  it.effect("discovers profiles that keep Cookies beside the profile directory", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-egolite-" });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const root = egoLite.userDataDirectory(context)!;
        const directory = "Profile 1";
        const profile = path.join(root, directory);
        yield* fileSystem.makeDirectory(profile, { recursive: true });
        yield* writeCookieDatabase(path.join(profile, "Cookies"), 3);
        yield* fileSystem.writeFileString(
          path.join(root, "Local State"),
          JSON.stringify({
            browser: {},
            profile: { info_cache: { [directory]: { name: "Mike" } } },
          }),
        );

        assert.isTrue(yield* isSourceInstalled(egoLite, context));
        assert.deepEqual(yield* listSourceProfiles(egoLite, context), [
          { directory, name: "Mike", cookieCount: 3 },
        ]);
        assert.equal(
          yield* resolveCookieDatabase(egoLite, context, directory),
          path.join(profile, "Cookies"),
        );
        assert.isFalse(yield* isSourceRunning(egoLite, context));
      }),
    ),
  );
});

describe("Ardia and Dia known sources", () => {
  it.effect("registers their macOS paths and Keychain coordinates", () =>
    run(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const darwinContext = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: "/Users/browser-user" }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const linuxContext = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: "/home/browser-user" }),
          Effect.provideService(HostProcess.Platform, "linux"),
        );

        const dia = BROWSER_IMPORT_SOURCES.find((candidate) => candidate.id === "dia")!;
        assert.equal(dia.name, "Dia");
        assert.equal(dia.keychainService, "Dia Safe Storage");
        assert.equal(dia.keychainAccount, "Dia");
        assert.deepEqual(dia.platforms, ["darwin"]);
        assert.equal(
          dia.userDataDirectory(darwinContext),
          path.join(darwinContext.home, "Library", "Application Support", "Dia", "User Data"),
        );
        assert.isUndefined(dia.userDataDirectory(linuxContext));

        const ardia = BROWSER_IMPORT_SOURCES.find((candidate) => candidate.id === "ardia")!;
        assert.equal(ardia.name, "Ardia");
        assert.equal(ardia.keychainService, "Ardia Safe Storage");
        assert.equal(ardia.keychainAccount, "Ardia");
        assert.deepEqual(ardia.platforms, ["darwin", "linux"]);
        assert.equal(
          ardia.userDataDirectory(darwinContext),
          path.join(
            darwinContext.home,
            "Library",
            "Application Support",
            "com.ardia.browser",
            "Chromium",
          ),
        );
        assert.equal(
          ardia.userDataDirectory(linuxContext),
          path.join(linuxContext.home, ".config", "ardia"),
        );
        assert.deepEqual(ardia.linuxSecretApplications, ["ardia", "chromium", "chrome"]);
      }),
    ),
  );
});

const firefox = BROWSER_IMPORT_SOURCES.find((source) => source.id === "firefox")!;

const zen = BROWSER_IMPORT_SOURCES.find((source) => source.id === "zen")!;

describe("isSourceRunning", () => {
  it.effect.skipIf(!symlinksSupported)(
    "does not block running Chromium, Firefox, or Zen profiles on macOS and Linux",
    () =>
      run(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          for (const platform of ["darwin", "linux"] as const) {
            const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-running-" });
            const context = yield* sourcePathContext.pipe(
              Effect.provideService(HostProcess.Environment, { HOME: home }),
              Effect.provideService(HostProcess.Platform, platform),
            );
            // Live locks as each browser leaves them while it runs.
            const chromiumRoot = helium.userDataDirectory(context)!;
            yield* fileSystem.makeDirectory(`${chromiumRoot}/Default`, { recursive: true });
            yield* writeCookieDatabase(`${chromiumRoot}/Default/Cookies`, 1);
            yield* fileSystem.symlink(
              `${NodeOS.hostname()}-${process.pid}`,
              `${chromiumRoot}/SingletonLock`,
            );
            assert.isFalse(yield* isSourceRunning(helium, context));
            for (const source of [firefox, zen]) {
              const profile = `${source.userDataDirectory(context)!}/live.default`;
              yield* fileSystem.makeDirectory(profile, { recursive: true });
              yield* writeFirefoxCookieDatabase(`${profile}/cookies.sqlite`, 1, 0);
              yield* fileSystem.symlink(`127.0.0.1:+${process.pid}`, `${profile}/lock`);
              assert.isFalse(yield* isSourceRunning(source, context));
            }
          }
        }),
      ),
  );

  it.effect("keeps blocking running Chromium and Firefox profiles on Windows", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-running-win32-" });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, {
            HOME: home,
            APPDATA: path.join(home, "Roaming"),
            LOCALAPPDATA: path.join(home, "Local"),
          }),
          Effect.provideService(HostProcess.Platform, "win32"),
        );
        const chromiumRoot = helium.userDataDirectory(context)!;
        yield* fileSystem.makeDirectory(path.join(chromiumRoot, "Default"), { recursive: true });
        yield* writeCookieDatabase(path.join(chromiumRoot, "Default", "Cookies"), 1);
        yield* fileSystem.writeFileString(
          path.join(chromiumRoot, "Local State"),
          JSON.stringify({
            browser: {},
            profile: { info_cache: { Default: { name: "Personal" } } },
          }),
        );
        const firefoxRoot = firefox.userDataDirectory(context)!;
        const firefoxProfile = path.join(firefoxRoot, "Profiles", "live.default");
        yield* fileSystem.makeDirectory(firefoxProfile, { recursive: true });
        yield* writeFirefoxCookieDatabase(path.join(firefoxProfile, "cookies.sqlite"), 1, 0);
        yield* fileSystem.writeFileString(
          path.join(firefoxRoot, "profiles.ini"),
          "[Profile0]\nName=Personal\nIsRelative=1\nPath=Profiles/live.default\n",
        );
        yield* fileSystem.writeFileString(path.join(firefoxProfile, "parent.lock"), "");

        const busyFileSystem = FileSystem.FileSystem.of({
          ...fileSystem,
          open: (lockPath, options) =>
            lockPath.endsWith("Cookies") || lockPath.endsWith("parent.lock")
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Busy",
                    module: "FileSystem",
                    method: "open",
                    pathOrDescriptor: lockPath,
                  }),
                )
              : fileSystem.open(lockPath, options),
        });
        const { chromiumHeld, firefoxHeld } = yield* Effect.gen(function* () {
          return {
            chromiumHeld: yield* isSourceRunning(helium, context),
            firefoxHeld: yield* isSourceRunning(firefox, context),
          };
        }).pipe(Effect.provideService(FileSystem.FileSystem, busyFileSystem));

        assert.isTrue(chromiumHeld);
        assert.isTrue(firefoxHeld);
      }),
    ),
  );
});

describe("Firefox Snap profiles", () => {
  it.effect("finds Snap profiles with or without profiles.ini", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-firefox-snap-",
        });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        const root = context.path.join(home, "snap", "firefox", "common", ".mozilla", "firefox");
        const directory = context.path.join(root, "abcd.default");
        yield* fileSystem.makeDirectory(directory, { recursive: true });
        yield* writeFirefoxCookieDatabase(`${directory}/cookies.sqlite`, 2, 1);
        yield* fileSystem.writeFileString(
          `${root}/profiles.ini`,
          "[Profile0]\nName=Personal\nIsRelative=1\nPath=abcd.default\n",
        );

        assert.isTrue(yield* isSourceInstalled(firefox, context));
        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          { directory, name: "Personal", cookieCount: 2 },
        ]);
        assert.equal(
          yield* resolveCookieDatabase(firefox, context, directory),
          context.path.join(directory, "cookies.sqlite"),
        );
        yield* fileSystem.remove(`${root}/profiles.ini`);
        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          { directory, name: "abcd.default", cookieCount: 2 },
        ]);
      }),
    ),
  );
});

describe("listSourceProfiles Firefox fallback", () => {
  it.effect("counts only importable cookies for declared and fallback profiles", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-firefox-counts-",
        });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const root = firefox.userDataDirectory(context)!;
        const declaredDirectory = path.join(root, "Profiles", "declared.default");
        yield* fileSystem.makeDirectory(declaredDirectory, { recursive: true });
        yield* writeFirefoxCookieDatabase(path.join(declaredDirectory, "cookies.sqlite"), 2, 3);
        yield* fileSystem.writeFileString(
          path.join(root, "profiles.ini"),
          ["[Profile0]", "Name=Declared", "IsRelative=1", "Path=Profiles/declared.default"].join(
            "\n",
          ),
        );

        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          {
            directory: path.join("Profiles", "declared.default"),
            name: "Declared",
            cookieCount: 2,
          },
        ]);

        yield* fileSystem.remove(path.join(root, "profiles.ini"));
        const fallbackDirectory = path.join(root, "Profiles", "fallback.default");
        yield* fileSystem.makeDirectory(fallbackDirectory, { recursive: true });
        yield* writeFirefoxCookieDatabase(path.join(fallbackDirectory, "cookies.sqlite"), 1, 4);

        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          {
            directory: path.join("Profiles", "declared.default"),
            name: "declared.default",
            cookieCount: 2,
          },
          {
            directory: path.join("Profiles", "fallback.default"),
            name: "fallback.default",
            cookieCount: 1,
          },
        ]);
      }),
    ),
  );

  it.effect("keeps external profiles for known Firefox sources", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-firefox-external-",
        });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const root = firefox.userDataDirectory(context)!;
        const declaredDirectory = path.join(root, "Profiles", "declared.default");
        const externalDirectory = path.join(home, "external-profile");
        yield* fileSystem.makeDirectory(declaredDirectory, { recursive: true });
        yield* fileSystem.makeDirectory(externalDirectory, { recursive: true });
        yield* writeFirefoxCookieDatabase(path.join(declaredDirectory, "cookies.sqlite"), 1, 0);
        yield* writeFirefoxCookieDatabase(path.join(externalDirectory, "cookies.sqlite"), 2, 0);
        yield* fileSystem.writeFileString(
          path.join(root, "profiles.ini"),
          [
            "[Profile0]",
            "Name=Declared",
            "IsRelative=1",
            "Path=Profiles/declared.default",
            "[Profile1]",
            "Name=External",
            "IsRelative=0",
            `Path=${externalDirectory}`,
          ].join("\n"),
        );

        assert.deepEqual(yield* listSourceProfiles(firefox, context), [
          {
            directory: path.join("Profiles", "declared.default"),
            name: "Declared",
            cookieCount: 1,
          },
          { directory: externalDirectory, name: "External", cookieCount: 2 },
        ]);
      }),
    ),
  );
});

describe("discoverBrowserImportSources", () => {
  const legacyWindowsWrappedKey = Buffer.from(`DPAPI${"k".repeat(32)}`).toString("base64");
  const seedChromium = (
    root: string,
    path: Path.Path,
    fileSystem: FileSystem.FileSystem,
    profiles: Readonly<Record<string, string>>,
    count: number,
    options?: {
      readonly appBound?: boolean;
      readonly electron?: boolean;
      readonly browser?: Readonly<Record<string, unknown>>;
    },
  ) =>
    Effect.gen(function* () {
      yield* fileSystem.makeDirectory(root, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(root, "Local State"),
        JSON.stringify({
          ...(options?.electron
            ? {}
            : { browser: options?.browser ?? { first_run_finished: true } }),
          ...(options?.appBound
            ? {
                os_crypt: {
                  encrypted_key: "DPAPI-wrapped",
                  app_bound_encrypted_key: "app-bound",
                },
              }
            : { os_crypt: { encrypted_key: legacyWindowsWrappedKey } }),
          profile: {
            info_cache: Object.fromEntries(
              Object.entries(profiles).map(([directory, name]) => [directory, { name }]),
            ),
          },
        }),
      );
      for (const directory of Object.keys(profiles)) {
        const database = path.join(root, directory, "Network", "Cookies");
        yield* fileSystem.makeDirectory(path.dirname(database), { recursive: true });
        yield* writeCookieDatabase(database, count);
      }
    });

  const seedFirefox = (
    root: string,
    profileDirectory: string,
    path: Path.Path,
    fileSystem: FileSystem.FileSystem,
    options?: {
      readonly iniPath?: string;
      readonly name?: string;
      readonly defaultContainerCount?: number;
      readonly containerCount?: number;
    },
  ) =>
    Effect.gen(function* () {
      const fullProfile = path.join(root, profileDirectory);
      yield* fileSystem.makeDirectory(fullProfile, { recursive: true });
      yield* writeFirefoxCookieDatabase(
        path.join(fullProfile, "cookies.sqlite"),
        options?.defaultContainerCount ?? 1,
        options?.containerCount ?? 0,
      );
      yield* fileSystem.writeFileString(
        path.join(root, "profiles.ini"),
        [
          "[Profile0]",
          `Name=${options?.name ?? "Main"}`,
          "IsRelative=1",
          `Path=${options?.iniPath ?? profileDirectory}`,
        ].join("\n"),
      );
    });

  it.effect(
    "finds unlisted macOS Chromium roots, dedupes known roots, and skips unsafe entries",
    () =>
      run(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-discovery-" });
          const context = yield* sourcePathContext.pipe(
            Effect.provideService(HostProcess.Environment, { HOME: home }),
            Effect.provideService(HostProcess.Platform, "darwin"),
          );
          const appSupport = path.join(home, "Library", "Application Support");
          const knownRoot = path.join(appSupport, "Google", "Chrome");
          const canaryRoot = path.join(appSupport, "Google", "Chrome Canary");
          yield* seedChromium(knownRoot, path, fileSystem, { Default: "Personal" }, 1);
          yield* seedChromium(
            path.join(appSupport, "Dia", "User Data"),
            path,
            fileSystem,
            { Default: "Personal" },
            1,
          );
          yield* seedChromium(
            path.join(appSupport, "com.ardia.browser", "Chromium"),
            path,
            fileSystem,
            { Default: "Work" },
            1,
          );
          yield* seedChromium(
            path.join(appSupport, "Ardia", "Chromium"),
            path,
            fileSystem,
            { Default: "Legacy" },
            1,
          );
          yield* seedChromium(canaryRoot, path, fileSystem, { "Profile 1": "Canary" }, 2);
          yield* seedChromium(
            path.join(appSupport, "Electron"),
            path,
            fileSystem,
            { Default: "Electron" },
            1,
          );
          yield* seedChromium(
            path.join(appSupport, "AddressBook"),
            path,
            fileSystem,
            { Default: "Contacts" },
            1,
          );
          if (symlinksSupported) {
            const externalRoot = path.join(home, "External", "Google", "Chrome Beta");
            yield* seedChromium(externalRoot, path, fileSystem, { Default: "External" }, 1);
            yield* fileSystem.symlink(externalRoot, path.join(appSupport, "Google", "Chrome Beta"));
          }
          yield* seedChromium(
            path.join(appSupport, "Mystery Browser"),
            path,
            fileSystem,
            { Default: "Mystery" },
            1,
          );
          yield* seedFirefox(
            path.join(appSupport, "Thunderbird"),
            path.join("Profiles", "mail.default"),
            path,
            fileSystem,
          );
          yield* seedFirefox(
            path.join(appSupport, "Firefox"),
            path.join("Profiles", "known.default"),
            path,
            fileSystem,
          );

          const first = yield* discoverBrowserImportSources(context);
          const discovered = first.filter((source) => source.id.startsWith("discovered:"));
          assert.deepEqual(
            discovered.map((source) => source.name),
            ["Chrome Canary", "Mystery Browser"],
          );
          assert.equal(first.filter((source) => source.id === "chrome").length, 1);
          assert.equal(first.filter((source) => source.id === "dia").length, 1);
          assert.equal(first.filter((source) => source.id === "ardia").length, 1);
          assert.equal(first.filter((source) => source.name === "Ardia").length, 1);
          assert.equal(first.filter((source) => source.id === "firefox").length, 1);
          assert.equal(discovered[0]!.keychainService, "Chrome Safe Storage");
          assert.equal(discovered[0]!.keychainAccount, "Chrome");
          assert.deepEqual(discovered[0]!.keychainCandidates, [
            { service: "Chrome Safe Storage", account: "Chrome" },
          ]);
          assert.deepEqual(discovered[1]!.keychainCandidates, [
            { service: "Mystery Browser Safe Storage", account: "Mystery Browser" },
            { service: "Mystery Browser Safe Storage", account: "Chrome" },
            { service: "Mystery Browser Storage Key", account: "Mystery Browser" },
            { service: "Chromium Safe Storage", account: "Chromium" },
          ]);
          assert.deepEqual(discoveredChromiumKeychainCandidates("Chrome Canary"), [
            { service: "Chrome Canary Safe Storage", account: "Chrome Canary" },
            { service: "Chrome Canary Safe Storage", account: "Chrome" },
            { service: "Chrome Canary Storage Key", account: "Chrome Canary" },
            { service: "Chrome Safe Storage", account: "Chrome" },
            { service: "Chromium Safe Storage", account: "Chromium" },
          ]);
          assert.deepEqual(yield* listSourceProfiles(discovered[0]!, context), [
            { directory: "Profile 1", name: "Canary", cookieCount: 2 },
          ]);

          const second = yield* discoverBrowserImportSources(context);
          assert.equal(
            second.find((source) => source.name === "Chrome Canary")?.id,
            discovered[0]!.id,
          );

          const linuxContext = yield* sourcePathContext.pipe(
            Effect.provideService(HostProcess.Environment, { HOME: home }),
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          yield* seedChromium(
            path.join(home, ".config", "thorium"),
            path,
            fileSystem,
            { Default: "Personal" },
            1,
          );
          yield* seedFirefox(
            path.join(home, ".mozilla", "waterfox"),
            "abc.default",
            path,
            fileSystem,
          );
          const linuxSources = yield* discoverBrowserImportSources(linuxContext);
          assert.isFalse(linuxSources.some((source) => source.id.startsWith("discovered:")));
        }),
      ),
  );

  it.effect("keeps the legacy Ardia root discoverable when the current install is absent", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-ardia-legacy-",
        });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        yield* seedChromium(
          path.join(home, "Library", "Application Support", "Ardia", "Chromium"),
          path,
          fileSystem,
          { Default: "Legacy" },
          2,
        );

        const sources = yield* discoverBrowserImportSources(context);
        const ardiaSources = sources.filter(
          (source) => source.name === "Ardia" && source.id.startsWith("discovered:"),
        );
        assert.equal(ardiaSources.length, 1);
        assert.match(ardiaSources[0]!.id, /^discovered:chromium:[0-9a-f]{16}$/);
        assert.deepEqual(yield* listSourceProfiles(ardiaSources[0]!, context), [
          { directory: "Default", name: "Legacy", cookieCount: 2 },
        ]);
      }),
    ),
  );

  it.effect("skips Electron apps that still write browser metadata", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-electron-discovery-",
        });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        yield* seedChromium(
          path.join(home, "Library", "Application Support", "Codex"),
          path,
          fileSystem,
          { Default: "Codex" },
          1,
          { browser: { whats_new: { enabled_order: ["SyncAccountSettings"] } } },
        );

        const sources = yield* discoverBrowserImportSources(context);
        assert.isFalse(
          sources.some((source) => source.name === "Codex" && source.id.startsWith("discovered:")),
        );
      }),
    ),
  );

  it.effect("finds macOS Chromium roots nested under User Data", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-user-data-discovery-",
        });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        yield* seedChromium(
          path.join(home, "Library", "Application Support", "Vendor", "Product", "User Data"),
          path,
          fileSystem,
          { Default: "Nested" },
          1,
        );

        const sources = yield* discoverBrowserImportSources(context);
        const discovered = sources.filter((source) => source.id.startsWith("discovered:"));
        assert.deepEqual(
          discovered.map((source) => [source.name, source.engine]),
          [["Product", "chromium"]],
        );
        assert.deepEqual(yield* listSourceProfiles(discovered[0]!, context), [
          { directory: "Default", name: "Nested", cookieCount: 1 },
        ]);
      }),
    ),
  );

  it.effect(
    "discovers macOS Firefox-family roots alongside known Chromium sources with stable IDs",
    () =>
      run(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-firefox-discovery-",
          });
          const context = yield* sourcePathContext.pipe(
            Effect.provideService(HostProcess.Environment, { HOME: home }),
            Effect.provideService(HostProcess.Platform, "darwin"),
          );
          const appSupport = path.join(home, "Library", "Application Support");
          yield* seedChromium(
            path.join(appSupport, "Google", "Chrome"),
            path,
            fileSystem,
            { Default: "Personal" },
            1,
          );
          yield* seedFirefox(
            path.join(appSupport, "LibreWolf"),
            path.join("Profiles", "main.default"),
            path,
            fileSystem,
            { name: "Personal", defaultContainerCount: 2, containerCount: 3 },
          );
          yield* seedFirefox(
            path.join(appSupport, "Waterfox"),
            path.join("Profiles", "work.default"),
            path,
            fileSystem,
            { name: "Work" },
          );

          const first = yield* discoverBrowserImportSources(context);
          const discovered = first.filter((source) => source.id.startsWith("discovered:"));
          assert.equal(first.filter((source) => source.id === "chrome").length, 1);
          assert.deepEqual(
            discovered.map((source) => [source.name, source.engine]),
            [
              ["LibreWolf", "firefox"],
              ["Waterfox", "firefox"],
            ],
          );
          const librewolf = discovered[0]!;
          assert.match(librewolf.id, /^discovered:firefox:[0-9a-f]{16}$/);
          assert.deepEqual(yield* listSourceProfiles(librewolf, context), [
            {
              directory: path.join("Profiles", "main.default"),
              name: "Personal",
              cookieCount: 2,
            },
          ]);

          const second = yield* discoverBrowserImportSources(context);
          assert.equal(second.find((source) => source.name === "LibreWolf")?.id, librewolf.id);
        }),
      ),
  );

  it.effect("does not discover Chromium roots under Windows APPDATA", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-firefox-discovery-win32-",
        });
        const appData = path.join(home, "AppData", "Roaming");
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, {
            HOME: home,
            APPDATA: appData,
            LOCALAPPDATA: path.join(home, "AppData", "Local"),
          }),
          Effect.provideService(HostProcess.Platform, "win32"),
        );
        yield* seedFirefox(
          path.join(appData, "Floorp"),
          path.join("Profiles", "main.default"),
          path,
          fileSystem,
          { name: "Default", defaultContainerCount: 4, containerCount: 2 },
        );
        yield* seedFirefox(
          path.join(appData, "Waterfox"),
          path.join("Profiles", "work.default"),
          path,
          fileSystem,
        );
        yield* seedFirefox(
          path.join(appData, "Thunderbird"),
          path.join("Profiles", "mail.default"),
          path,
          fileSystem,
        );
        yield* seedFirefox(
          path.join(appData, "Mozilla", "Firefox"),
          path.join("Profiles", "known.default"),
          path,
          fileSystem,
        );
        yield* seedChromium(
          path.join(appData, "UnlistedChromium"),
          path,
          fileSystem,
          { Default: "Personal" },
          1,
        );

        const sources = yield* discoverBrowserImportSources(context);
        const discovered = sources.filter((source) => source.id.startsWith("discovered:"));
        assert.deepEqual(
          discovered.map((source) => [source.name, source.engine]),
          [
            ["Floorp", "firefox"],
            ["Waterfox", "firefox"],
          ],
        );
        assert.equal(sources.filter((source) => source.id === "firefox").length, 1);
        assert.deepEqual(yield* listSourceProfiles(discovered[0]!, context), [
          {
            directory: path.join("Profiles", "main.default"),
            name: "Default",
            cookieCount: 4,
          },
        ]);
      }),
    ),
  );

  it.effect(
    "discovers Windows LocalAppData Chromium roots and omits app-bound, WebView2, and Electron data",
    () =>
      run(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-chromium-discovery-win32-",
          });
          const appData = path.join(home, "AppData", "Roaming");
          const localAppData = path.join(home, "AppData", "Local");
          const context = yield* sourcePathContext.pipe(
            Effect.provideService(HostProcess.Environment, {
              HOME: home,
              APPDATA: appData,
              LOCALAPPDATA: localAppData,
            }),
            Effect.provideService(HostProcess.Platform, "win32"),
          );

          yield* seedChromium(
            path.join(localAppData, "Google", "Chrome", "User Data"),
            path,
            fileSystem,
            { Default: "Personal" },
            1,
          );
          yield* seedChromium(
            path.join(localAppData, "Microsoft", "Edge", "User Data"),
            path,
            fileSystem,
            { Default: "Work" },
            1,
          );
          yield* seedChromium(
            path.join(localAppData, "Acme", "Chrome Canary", "User Data"),
            path,
            fileSystem,
            { "Profile 1": "Canary" },
            2,
          );
          yield* seedChromium(
            path.join(localAppData, "Acme", "AppBound Browser", "User Data"),
            path,
            fileSystem,
            { Default: "Personal" },
            1,
            { appBound: true },
          );
          for (const excluded of [
            path.join(localAppData, "EBWebView", "User Data"),
            path.join(localAppData, "Microsoft", "EdgeWebView", "User Data"),
            path.join(localAppData, "Acme", "Electron", "User Data"),
            path.join(localAppData, "Acme", "WebView2", "User Data"),
          ]) {
            yield* seedChromium(excluded, path, fileSystem, { Default: "Excluded" }, 1);
          }
          yield* seedChromium(
            path.join(localAppData, "Acme", "AppShell", "User Data"),
            path,
            fileSystem,
            { Default: "Electron" },
            1,
            { electron: true },
          );
          yield* seedChromium(
            path.join(localAppData, "imput", "Helium", "User Data"),
            path,
            fileSystem,
            { Default: "Personal" },
            1,
          );
          yield* seedFirefox(
            path.join(appData, "Mozilla", "Firefox"),
            path.join("Profiles", "known.default"),
            path,
            fileSystem,
          );
          yield* seedFirefox(
            path.join(appData, "zen"),
            path.join("Profiles", "zen.default"),
            path,
            fileSystem,
          );
          yield* seedFirefox(
            path.join(appData, "Floorp"),
            path.join("Profiles", "main.default"),
            path,
            fileSystem,
            { name: "Personal" },
          );

          const sources = yield* discoverBrowserImportSources(context);
          const discovered = sources.filter((source) => source.id.startsWith("discovered:"));
          assert.deepEqual(
            discovered.map((source) => [source.name, source.engine]),
            [
              ["Chrome Canary", "chromium"],
              ["Floorp", "firefox"],
            ],
          );
          assert.equal(sources.filter((source) => source.id === "chrome").length, 1);
          assert.equal(sources.filter((source) => source.id === "edge").length, 1);
          assert.equal(sources.filter((source) => source.id === "helium").length, 1);
          for (const excluded of [
            "AppBound Browser",
            "EBWebView",
            "EdgeWebView",
            "Electron",
            "AppShell",
            "WebView2",
          ]) {
            assert.isUndefined(sources.find((source) => source.name === excluded));
          }
          assert.deepEqual(yield* listSourceProfiles(discovered[0]!, context), [
            { directory: "Profile 1", name: "Canary", cookieCount: 2 },
          ]);
          assert.deepEqual(yield* listSourceProfiles(discovered[1]!, context), [
            {
              directory: path.join("Profiles", "main.default"),
              name: "Personal",
              cookieCount: 1,
            },
          ]);
          for (const sourceId of ["firefox", "zen", "helium"]) {
            assert.isTrue(
              yield* isSourceInstalled(
                BROWSER_IMPORT_SOURCES.find((source) => source.id === sourceId)!,
                context,
              ),
            );
          }
        }),
      ),
  );

  it.effect(
    "honors discovered profiles.ini entries, rejects outside-root paths, and scans fallbacks",
    () =>
      run(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-firefox-profiles-",
          });
          const context = yield* sourcePathContext.pipe(
            Effect.provideService(HostProcess.Environment, { HOME: home }),
            Effect.provideService(HostProcess.Platform, "darwin"),
          );
          const appSupport = path.join(home, "Library", "Application Support");
          const root = path.join(appSupport, "LibreWolf");
          const declaredDirectory = path.join("Profiles", "main.default");
          yield* seedFirefox(root, declaredDirectory, path, fileSystem, {
            name: "Main",
            defaultContainerCount: 2,
            containerCount: 2,
          });

          const outsideProfile = path.join(home, "outside-profile");
          yield* fileSystem.makeDirectory(outsideProfile, { recursive: true });
          yield* writeFirefoxCookieDatabase(path.join(outsideProfile, "cookies.sqlite"), 3, 0);
          yield* fileSystem.writeFileString(
            path.join(root, "profiles.ini"),
            [
              "[Profile0]",
              "Name=Main",
              "IsRelative=1",
              `Path=${declaredDirectory}`,
              "[Profile1]",
              "Name=External",
              "IsRelative=0",
              `Path=${outsideProfile}`,
              "[Profile2]",
              "Name=Escaped",
              "IsRelative=1",
              "Path=../../outside-profile",
            ].join("\n"),
          );

          const escapeRoot = path.join(appSupport, "EscapeFox");
          yield* fileSystem.makeDirectory(escapeRoot, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(escapeRoot, "profiles.ini"),
            `[Profile0]\nName=External\nIsRelative=0\nPath=${outsideProfile}\n`,
          );

          const sources = yield* discoverBrowserImportSources(context);
          const librewolf = sources.find((source) => source.name === "LibreWolf");
          assert.isDefined(librewolf);
          assert.isUndefined(sources.find((source) => source.name === "EscapeFox"));
          assert.deepEqual(yield* listSourceProfiles(librewolf!, context), [
            { directory: declaredDirectory, name: "Main", cookieCount: 2 },
          ]);
          assert.isUndefined(yield* resolveCookieDatabase(librewolf!, context, outsideProfile));

          yield* fileSystem.remove(path.join(root, declaredDirectory, "cookies.sqlite"));
          const fallbackDirectory = path.join("Profiles", "fallback.default");
          yield* fileSystem.makeDirectory(path.join(root, fallbackDirectory), {
            recursive: true,
          });
          yield* writeFirefoxCookieDatabase(
            path.join(root, fallbackDirectory, "cookies.sqlite"),
            1,
            4,
          );
          assert.deepEqual(yield* listSourceProfiles(librewolf!, context), [
            { directory: fallbackDirectory, name: "fallback.default", cookieCount: 1 },
          ]);
        }),
      ),
  );

  it.effect("reports an unreadable application-support root as a failed scan", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-scan-fail-" });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        yield* fileSystem.makeDirectory(path.join(home, "Library"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(home, "Library", "Application Support"),
          "not a directory",
        );

        const error = yield* discoverBrowserImportSources(context).pipe(Effect.flip);
        assert.instanceOf(error, PlatformError.PlatformError);
      }),
    ),
  );

  it.effect("keeps scanning below a directory with a stale browser marker", () =>
    run(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-scan-nested-" });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const appSupport = path.join(home, "Library", "Application Support");
        const vendorRoot = path.join(appSupport, "Vendor");
        yield* fileSystem.makeDirectory(vendorRoot, { recursive: true });
        yield* fileSystem.writeFileString(path.join(vendorRoot, "profiles.ini"), "");
        yield* seedFirefox(
          path.join(vendorRoot, "Product"),
          path.join("Profiles", "main.default"),
          path,
          fileSystem,
        );

        const sources = yield* discoverBrowserImportSources(context);
        assert.deepEqual(
          sources
            .filter((source) => source.id.startsWith("discovered:"))
            .map((source) => source.name),
          ["Product"],
        );
      }),
    ),
  );

  it.effect("rejects discovered profiles whose directory escapes the browser root", () =>
    run(
      Effect.gen(function* () {
        if (!symlinksSupported) return;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-profile-symlink-",
        });
        const context = yield* sourcePathContext.pipe(
          Effect.provideService(HostProcess.Environment, { HOME: home }),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        const root = path.join(home, "Library", "Application Support", "LibreWolf");
        yield* fileSystem.makeDirectory(path.join(root, "Profiles"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(root, "profiles.ini"),
          `[Profile0]\nName=Main\nIsRelative=1\nPath=Profiles/main.default\n`,
        );
        const insideCookies = path.join(root, "inside-cookies.sqlite");
        yield* writeFirefoxCookieDatabase(insideCookies, 1, 0);
        const externalProfile = path.join(home, "external-profile");
        yield* fileSystem.makeDirectory(externalProfile, { recursive: true });
        yield* fileSystem.symlink(insideCookies, path.join(externalProfile, "cookies.sqlite"));
        yield* fileSystem.symlink(externalProfile, path.join(root, "Profiles", "main.default"));

        const source = (yield* discoverBrowserImportSources(context)).find(
          (candidate) => candidate.name === "LibreWolf",
        );
        assert.isDefined(source);
        assert.deepEqual(yield* listSourceProfiles(source!, context), []);
      }),
    ),
  );

  it.effect("compares Windows Firefox profile roots case-insensitively", () =>
    Effect.gen(function* () {
      const winPath = yield* Path.Path.pipe(Effect.provide(NodePath.layerWin32));
      const root = "C:\\Users\\Mike\\AppData\\Roaming\\Floorp";
      const absolute = "c:\\users\\mike\\appdata\\roaming\\floorp\\Profiles\\main.default";
      const ini = `[Profile0]\nName=Main\nIsRelative=0\nPath=${absolute}\n`;

      assert.deepEqual(parseFirefoxProfiles(ini, winPath, root, false, true), [
        { directory: winPath.normalize(absolute), name: "Main" },
      ]);
      assert.deepEqual(parseFirefoxProfiles(ini, winPath, root, false, false), []);
    }),
  );
});

describe("discoveredChromiumKeychainCandidates", () => {
  it("requires a product-name boundary before adding a brand mapping", () => {
    const candidates = discoveredChromiumKeychainCandidates("ChromeCast");
    assert.deepEqual(
      candidates.map((candidate) => [candidate.service, candidate.account]),
      [
        ["ChromeCast Safe Storage", "ChromeCast"],
        ["ChromeCast Safe Storage", "Chrome"],
        ["ChromeCast Storage Key", "ChromeCast"],
        ["Chromium Safe Storage", "Chromium"],
      ],
    );
  });
});

describe("Safari profiles", () => {
  const safari = BROWSER_IMPORT_SOURCES.find((source) => source.id === "safari")!;
  const workUuid = "C561D071-67AD-4537-866F-54F65FB8E8DD";
  const otherUuid = "2875EB19-B938-4E38-BE92-5AE97C256BDD";

  const fixture = Effect.fnUntraced(function* () {
    const context = yield* withSourceHome();
    const fileSystem = yield* FileSystem.FileSystem;
    const root = safari.userDataDirectory(context)!;
    const library = context.path.dirname(root);
    yield* fileSystem.makeDirectory(root, { recursive: true });
    yield* fileSystem.writeFileString(context.path.join(root, "Cookies.binarycookies"), "default");
    const store = (uuid: string) =>
      context.path.join(library, "WebKit", "WebsiteDataStore", uuid.toLowerCase(), "Cookies");
    for (const uuid of [workUuid, otherUuid]) {
      yield* fileSystem.makeDirectory(store(uuid), { recursive: true });
      yield* fileSystem.writeFileString(
        context.path.join(store(uuid), "Cookies.binarycookies"),
        uuid,
      );
    }
    yield* fileSystem.makeDirectory(context.path.join(library, "Safari"), { recursive: true });
    const metadata = context.path.join(library, "Safari", "SafariTabs.db");
    return { context, root, store, metadata };
  });

  it.effect("discovers named profiles and resolves only the selected profile's cookies", () =>
    run(
      Effect.gen(function* () {
        const { context, root, store, metadata } = yield* fixture();
        yield* Effect.sync(() => {
          const database = new NodeSqlite.DatabaseSync(metadata);
          try {
            database.exec(`CREATE TABLE bookmarks (
            title TEXT, external_uuid TEXT, parent INTEGER DEFAULT 0,
            type INTEGER DEFAULT 1, subtype INTEGER DEFAULT 2,
            deleted INTEGER DEFAULT 0, order_index INTEGER DEFAULT 0
          )`);
            const insert = database.prepare(
              "INSERT INTO bookmarks (title, external_uuid, deleted) VALUES (?, ?, ?)",
            );
            insert.run("", "DefaultProfile", 0);
            insert.run("Ping", workUuid, 0);
            insert.run("Deleted", otherUuid, 1);
            insert.run("Unsafe", "../../outside", 0);
            database.exec(
              "INSERT INTO bookmarks (title, external_uuid, subtype) VALUES ('Tab group', 'group', 1)",
            );
          } finally {
            database.close();
          }
        });
        const profiles = yield* listSourceProfiles(safari, context);
        assert.deepEqual(profiles, [
          { directory: ".", name: "Personal" },
          { directory: store(workUuid), name: "Ping" },
        ]);
        assert.strictEqual(
          yield* resolveCookieDatabase(safari, context, "."),
          context.path.join(root, "Cookies.binarycookies"),
        );
        const selected = yield* resolveCookieDatabase(safari, context, profiles[1]!.directory);
        assert.strictEqual(selected, context.path.join(store(workUuid), "Cookies.binarycookies"));
        const fileSystem = yield* FileSystem.FileSystem;
        assert.strictEqual(yield* fileSystem.readFileString(selected!), workUuid);
        yield* fileSystem.remove(selected!);
        assert.isUndefined(yield* resolveCookieDatabase(safari, context, profiles[1]!.directory));
        assert.deepEqual(yield* listSourceProfiles(safari, context), profiles);
      }),
    ),
  );
});
