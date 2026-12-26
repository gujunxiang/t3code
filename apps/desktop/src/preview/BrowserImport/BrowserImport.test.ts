import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BrowserImportSource,
  DesktopPreviewImportCookiesInputSchema,
} from "@t3tools/contracts/browserImport";
import { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { Session } from "electron";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Cipher from "effect/crypto/Cipher";
import * as Digest from "effect/crypto/Digest";
import * as Kdf from "effect/crypto/Kdf";
import { beforeEach, vi } from "vite-plus/test";

import * as BrowserSession from "../BrowserSession.ts";
import { readManagedPolicyFile } from "@t3tools/shared/managedPolicyFile";
import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as BrowserImport from "./BrowserImport.ts";
import { LinuxBrowserSecretPath } from "./LinuxBrowserSecret.ts";
import { BROWSER_IMPORT_SOURCES, sourcePathContext } from "./Sources.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const helium = BROWSER_IMPORT_SOURCES.find((source) => source.id === "helium")!;
const encodeImportSource = Schema.encodeSync(BrowserImportSource);
const decodeDesktopImportInput = Schema.decodeUnknownSync(DesktopPreviewImportCookiesInputSchema);
const decodeManagedPolicyDocument = Schema.decodeSync(ManagedPolicyDocument);

const keychainState = vi.hoisted(() => {
  const reads: Array<readonly [service: string, account: string]> = [];
  const overrides = new Map<string, string | Error>();
  const key = (service: string, account: string) => `${service}\0${account}`;
  return {
    defaultSecret: "fixture-chromium-keychain-secret",
    reads,
    set(service: string, account: string, value: string | Error) {
      overrides.set(key(service, account), value);
    },
    read(service: string, account: string) {
      reads.push([service, account]);
      return overrides.get(key(service, account));
    },
    reset() {
      reads.length = 0;
      overrides.clear();
    },
  };
});
const chromiumKeychainSecret = keychainState.defaultSecret;

vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    readonly getPassword: () => Promise<string | undefined>;

    constructor(service: string, account: string) {
      this.getPassword = async () => {
        const override = keychainState.read(service, account);
        if (override instanceof Error) throw override;
        if (override !== undefined) return override;
        return (service === "Chromium Safe Storage" && account === "Chromium") ||
          (service === "Chrome Safe Storage" && account === "Chrome")
          ? keychainState.defaultSecret
          : undefined;
      };
    }
  },
}));

beforeEach(() => {
  keychainState.reset();
});

const writeChromiumCookie = (
  file: string,
  host: string,
  name: string,
  encryptedValue: Buffer,
  schemaVersion = 23,
) =>
  Effect.sync(() => {
    using database = new NodeSqlite.DatabaseSync(file);
    database.exec(`
      create table meta (key text primary key, value text not null);
      insert into meta values ('version', ${schemaVersion});
      create table cookies (
        host_key text, name text, value text, encrypted_value blob, path text,
        expires_utc integer, is_secure integer, is_httponly integer, samesite integer,
        top_frame_site_key text not null default ''
      );
    `);
    database
      .prepare("insert into cookies values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(host, name, "", encryptedValue, "/", 0, 1, 1, 1, "");
  });

const legacyWindowsWrappedKey = Buffer.from(`DPAPI${"k".repeat(32)}`).toString("base64");
const windowsLocalStateContents = (appBound: boolean, profileName = "Personal") =>
  JSON.stringify({
    browser: { first_run_finished: true },
    os_crypt: appBound
      ? {
          encrypted_key: "DPAPI-wrapped",
          app_bound_encrypted_key: "app-bound",
        }
      : { encrypted_key: legacyWindowsWrappedKey },
    profile: { info_cache: { Default: { name: profileName } } },
  });

const appendChromiumCookie = (file: string, host: string, name: string, encryptedValue: Buffer) =>
  Effect.sync(() => {
    using database = new NodeSqlite.DatabaseSync(file);
    database
      .prepare("insert into cookies values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(host, name, "", encryptedValue, "/", 0, 1, 1, 1, "");
  });

const encryptMacChromiumValue = (value: string, secret = chromiumKeychainSecret, domain?: string) =>
  Effect.gen(function* () {
    const keyBytes = yield* (yield* Kdf.Kdf).derive(
      Kdf.pbkdf2({ hash: Digest.sha1, iterations: 1003 }),
      Buffer.from(secret),
      { salt: Buffer.from("saltysalt"), length: 16 },
    );
    const plaintext =
      domain === undefined
        ? Buffer.from(value)
        : Buffer.concat([
            yield* (yield* Digest.Digest).digest(Digest.sha256, new TextEncoder().encode(domain)),
            Buffer.from(value),
          ]);
    const ciphertext = yield* (yield* Cipher.Cipher).encrypt(
      yield* Cipher.key(Cipher.aes128Cbc, keyBytes),
      plaintext,
      { iv: Buffer.alloc(16, 0x20) },
    );
    return Buffer.concat([Buffer.from("v10"), ciphertext]);
  });

const seedDiscoveredChromium = Effect.fnUntraced(function* (
  home: string,
  name: string,
  encryptedValue: Buffer,
  schemaVersion = 23,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(home, "Library", "Application Support", name);
  const host = `${name.toLowerCase().replace(/\s+/g, "-")}.example`;
  yield* fileSystem.makeDirectory(path.join(root, "Default", "Network"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(root, "Local State"),
    JSON.stringify({
      browser: { first_run_finished: true },
      profile: { info_cache: { Default: { name: "Personal" } } },
    }),
  );
  yield* writeChromiumCookie(
    path.join(root, "Default", "Network", "Cookies"),
    host,
    "sid",
    encryptedValue,
    schemaVersion,
  );
  return { root, host };
});

const importerForSession = (home: string, session: Session, platform: NodeJS.Platform = "darwin") =>
  BrowserImport.BrowserImport.pipe(
    Effect.provide(
      BrowserImport.layer.pipe(
        Layer.provide(
          Layer.succeed(BrowserSession.BrowserSession, {
            getPartition: () => Effect.die("unused"),
            isPartition: () => false,
            getSession: () => Effect.succeed(session),
            clearCookies: () => Effect.die("unused"),
            cookiesCleared: () => Effect.die("unused"),
            clearCache: () => Effect.die("unused"),
          }),
        ),
        Layer.provide(DesktopManagedPolicy.layerTest()),
        Layer.provide(Layer.succeed(HostProcess.Environment, { HOME: home })),
        Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
        Layer.provide(Layer.succeed(HostProcess.ExecutablePath, "/fixture/t3code")),
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

const layerRejectedBeforeSession = Layer.succeed(
  BrowserSession.BrowserSession,
  BrowserSession.BrowserSession.of({
    getPartition: () => Effect.die("getPartition must not be reached"),
    isPartition: () => false,
    getSession: () => Effect.die("getSession must not be reached"),
    clearCookies: () => Effect.die("clearCookies must not be reached"),
    cookiesCleared: () => Effect.die("cookiesCleared must not be reached"),
    clearCache: () => Effect.die("clearCache must not be reached"),
  }),
);

const windowsImporter = (home: string, appData: string, localAppData: string) =>
  BrowserImport.BrowserImport.pipe(
    Effect.provide(
      BrowserImport.layer.pipe(
        Layer.provide(layerRejectedBeforeSession),
        Layer.provide(DesktopManagedPolicy.layerTest()),
        Layer.provide(
          Layer.succeed(HostProcess.Environment, {
            HOME: home,
            APPDATA: appData,
            LOCALAPPDATA: localAppData,
          }),
        ),
        Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
        Layer.provide(Layer.succeed(HostProcess.ExecutablePath, "/fixture/t3code")),
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

const withImporter = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-import-" });
  const layerEnvironment = Layer.succeed(HostProcess.Environment, { HOME: home });
  const context = yield* sourcePathContext.pipe(
    Effect.provideService(HostProcess.Environment, { HOME: home }),
    Effect.provideService(HostProcess.Platform, "darwin"),
  );
  const root = helium.userDataDirectory(context);
  if (root === undefined) throw new Error("Helium has no macOS user-data directory");
  yield* fileSystem.makeDirectory(`${root}/Default`, { recursive: true });
  yield* fileSystem.writeFileString(`${root}/Default/Cookies`, "db");

  const importer = yield* BrowserImport.BrowserImport.pipe(
    Effect.provide(
      BrowserImport.layer.pipe(
        Layer.provide(layerRejectedBeforeSession),
        Layer.provide(DesktopManagedPolicy.layerTest()),
        Layer.provide(layerEnvironment),
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        Layer.provide(Layer.succeed(HostProcess.ExecutablePath, "/Applications/T3 Code.app")),
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
  return { importer, home, root };
});

describe("BrowserImport.importCookies", () => {
  it.effect.each([
    { platform: "linux", cookiePath: "Network/Cookies", directory: "Default" },
    { platform: "darwin", cookiePath: "Network/Cookies", directory: "Default" },
  ] as const)(
    "discovers and imports Chromium cookies on $platform from $cookiePath in '$directory'",
    ({ platform, cookiePath, directory }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-chromium-" });
        const root =
          platform === "darwin"
            ? `${home}/Library/Application Support/Chromium`
            : `${home}/.config/chromium`;
        yield* fileSystem.makeDirectory(`${root}/${directory}/Network`, { recursive: true });
        yield* fileSystem.writeFileString(
          `${root}/Local State`,
          JSON.stringify({
            browser: { first_run_finished: true },
            profile: { info_cache: { [directory]: { name: "Personal" } } },
          }),
        );
        const kdf = yield* Kdf.Kdf;
        const cipher = yield* Cipher.Cipher;
        const keyBytes = yield* kdf.derive(
          Kdf.pbkdf2({ hash: Digest.sha1, iterations: platform === "darwin" ? 1003 : 1 }),
          Buffer.from(platform === "darwin" ? chromiumKeychainSecret : "peanuts"),
          { salt: Buffer.from("saltysalt"), length: 16 },
        );
        const key = yield* Cipher.key(Cipher.aes128Cbc, keyBytes);
        const ciphertext = yield* cipher.encrypt(key, Buffer.from("fixture-session"), {
          iv: Buffer.alloc(16, 0x20),
        });
        const value = Buffer.concat([Buffer.from("v10"), ciphertext]);
        yield* Effect.sync(() => {
          using database = new NodeSqlite.DatabaseSync(`${root}/${directory}/${cookiePath}`);
          database.exec(`
            create table meta (key text primary key, value text not null);
            insert into meta values ('version', '23');
            create table cookies (
              host_key text, name text, value text, encrypted_value blob, path text,
              expires_utc integer, is_secure integer, is_httponly integer, samesite integer,
              top_frame_site_key text not null default ''
            );
          `);
          database
            .prepare("insert into cookies values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run("chromium.example", "session", "", value, "/", 0, 1, 1, 1, "");
        });

        const written: Electron.CookiesSetDetails[] = [];
        let flushed = false;
        const session = {
          cookies: {
            set: (cookie: Electron.CookiesSetDetails) => {
              written.push(cookie);
              return Promise.resolve();
            },
            flushStore: () => {
              flushed = true;
              return Promise.resolve();
            },
          },
        } as unknown as Session;
        const importer = yield* BrowserImport.BrowserImport.pipe(
          Effect.provide(
            BrowserImport.layer.pipe(
              Layer.provide(
                Layer.succeed(BrowserSession.BrowserSession, {
                  getPartition: () => Effect.die("getPartition must not be reached"),
                  isPartition: () => false,
                  getSession: () => Effect.succeed(session),
                  clearCookies: () => Effect.die("clearCookies must not be reached"),
                  cookiesCleared: () => Effect.die("cookiesCleared must not be reached"),
                  clearCache: () => Effect.die("clearCache must not be reached"),
                }),
              ),
              Layer.provide(DesktopManagedPolicy.layerTest()),
              Layer.provide(Layer.succeed(HostProcess.Environment, { HOME: home })),
              Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
              Layer.provide(Layer.succeed(HostProcess.ExecutablePath, "/fixture/t3code")),
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(NodeServices.layer),
            ),
          ),
        );
        const source = (yield* importer.listSources()).find(
          (candidate) => candidate.id === "chromium",
        );
        assert.isDefined(source);
        const listed = encodeImportSource(source!);
        const input = decodeDesktopImportInput({
          environmentId: "env1",
          sourceId: listed.id,
          sourceProfileDirectory: listed.profiles[0]!.directory,
          targetProfileId: "default",
        });
        assert.deepEqual(
          yield* importer.readCookies({
            sourceId: listed.id,
            sourceProfileDirectory: listed.profiles[0]!.directory,
          }),
          {
            cookies: [
              {
                url: "https://chromium.example/",
                name: "session",
                value: "fixture-session",
                domain: undefined,
                path: "/",
                secure: true,
                httpOnly: true,
                expirationDate: undefined,
                sameSite: "lax",
              },
            ],
            skipped: 0,
            skippedDomains: [],
          },
        );
        assert.deepEqual(
          yield* importer.importCookies({
            input,
            scope: "persist:t3code-preview-test",
            persistent: true,
          }),
          { imported: 1, skipped: 0, skippedDomains: [] },
        );
        assert.deepEqual(listed, {
          id: "chromium",
          name: "Chromium",
          profiles: [{ directory, name: "Personal", cookieCount: 1 }],
        });
        assert.deepEqual(written, [
          {
            url: "https://chromium.example/",
            name: "session",
            value: "fixture-session",
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "lax",
          },
        ]);
        assert.isTrue(flushed);
      }).pipe(
        Effect.provideService(LinuxBrowserSecretPath, undefined),
        Effect.provide([
          NodeServices.layer,
          NodeCrypto.layerDigest,
          NodeCrypto.layerKdf,
          NodeCrypto.layerCipher,
        ]),
        Effect.scoped,
      ),
  );

  it.effect("reports app-bound encryption for installed Windows Chrome and Edge", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-app-bound-" });
      const appData = path.join(home, "AppData", "Roaming");
      const localAppData = path.join(home, "AppData", "Local");
      for (const segments of [
        ["Google", "Chrome", "User Data"],
        ["Microsoft", "Edge", "User Data"],
      ]) {
        const root = path.join(localAppData, ...segments);
        yield* fileSystem.makeDirectory(path.join(root, "Default", "Network"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(root, "Local State"),
          windowsLocalStateContents(true),
        );
        yield* writeChromiumCookie(
          path.join(root, "Default", "Network", "Cookies"),
          "example.test",
          "sid",
          Buffer.alloc(0),
        );
      }

      const importer = yield* windowsImporter(home, appData, localAppData);
      const sources = yield* importer.listSources();
      for (const sourceId of ["chrome", "edge"]) {
        const source = sources.find((candidate) => candidate.id === sourceId);
        assert.isDefined(source);
        assert.equal(source!.unavailable, "appBoundEncryption");
        assert.deepEqual(source!.profiles, []);
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("lists installed Windows Chrome and Edge without app-bound encryption", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3code-windows-standalone-",
      });
      const appData = path.join(home, "AppData", "Roaming");
      const localAppData = path.join(home, "AppData", "Local");
      for (const segments of [
        ["Google", "Chrome", "User Data"],
        ["Microsoft", "Edge", "User Data"],
        ["imput", "Helium", "User Data"],
      ]) {
        const root = path.join(localAppData, ...segments);
        yield* fileSystem.makeDirectory(path.join(root, "Default", "Network"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(root, "Local State"),
          windowsLocalStateContents(false),
        );
        yield* writeChromiumCookie(
          path.join(root, "Default", "Network", "Cookies"),
          "example.test",
          "sid",
          Buffer.alloc(0),
        );
      }

      const importer = yield* windowsImporter(home, appData, localAppData);
      const sources = yield* importer.listSources();
      for (const sourceId of ["chrome", "edge", "helium"]) {
        const source = sources.find((candidate) => candidate.id === sourceId);
        assert.isDefined(source);
        assert.isUndefined(source!.unavailable);
        assert.deepEqual(source!.profiles, [
          { directory: "Default", name: "Personal", cookieCount: 1 },
        ]);
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("scans Windows LocalAppData and omits app-bound Chromium sources", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3code-windows-scan-",
      });
      const appData = path.join(home, "AppData", "Roaming");
      const localAppData = path.join(home, "AppData", "Local");
      const seed = Effect.fnUntraced(function* (
        segments: ReadonlyArray<string>,
        appBound: boolean,
      ) {
        const root = path.join(localAppData, ...segments, "User Data");
        yield* fileSystem.makeDirectory(path.join(root, "Default", "Network"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(root, "Local State"),
          windowsLocalStateContents(appBound, segments[1] ?? "Personal"),
        );
        yield* writeChromiumCookie(
          path.join(root, "Default", "Network", "Cookies"),
          "example.test",
          "sid",
          Buffer.alloc(0),
        );
      });
      yield* seed(["Acme", "Chrome Canary"], false);
      yield* seed(["Acme", "AppBound Browser"], true);
      yield* seed(["Acme", "Electron"], false);
      yield* seed(["Microsoft", "EdgeWebView"], false);

      const importer = yield* windowsImporter(home, appData, localAppData);
      const sources = yield* importer.listSources({ scan: true });
      assert.isDefined(sources.find((source) => source.name === "Chrome Canary"));
      assert.isUndefined(sources.find((source) => source.name === "AppBound Browser"));
      assert.isUndefined(sources.find((source) => source.name === "Electron"));
      assert.isUndefined(sources.find((source) => source.name === "EdgeWebView"));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "scans only on request and imports a discovered Chromium browser with a known key",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-discovered-" });
        const appSupport = path.join(home, "Library", "Application Support");
        const knownRoot = path.join(appSupport, "Google", "Chrome");
        const discoveredRoot = path.join(appSupport, "Google", "Chrome Canary");

        const writeCookieDatabase = (file: string, encryptedValue: Buffer | undefined) =>
          Effect.sync(() => {
            using database = new NodeSqlite.DatabaseSync(file);
            database.exec(`
            create table meta (key text primary key, value text not null);
            insert into meta values ('version', '23');
            create table cookies (
              host_key text, name text, value text, encrypted_value blob, path text,
              expires_utc integer, is_secure integer, is_httponly integer, samesite integer,
              top_frame_site_key text not null default ''
            );
          `);
            database
              .prepare("insert into cookies values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
              .run(
                "canary.example",
                encryptedValue === undefined ? "known" : "session",
                "",
                encryptedValue ?? null,
                "/",
                0,
                1,
                1,
                1,
                "",
              );
          });

        yield* fileSystem.makeDirectory(path.join(knownRoot, "Default", "Network"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(knownRoot, "Local State"),
          JSON.stringify({
            browser: { first_run_finished: true },
            profile: { info_cache: { Default: { name: "Personal" } } },
          }),
        );
        yield* writeCookieDatabase(
          path.join(knownRoot, "Default", "Network", "Cookies"),
          undefined,
        );

        const kdf = yield* Kdf.Kdf;
        const cipher = yield* Cipher.Cipher;
        const keyBytes = yield* kdf.derive(
          Kdf.pbkdf2({ hash: Digest.sha1, iterations: 1003 }),
          Buffer.from(chromiumKeychainSecret),
          { salt: Buffer.from("saltysalt"), length: 16 },
        );
        const key = yield* Cipher.key(Cipher.aes128Cbc, keyBytes);
        const encryptedValue = Buffer.concat([
          Buffer.from("v10"),
          yield* cipher.encrypt(key, Buffer.from("canary-session"), { iv: Buffer.alloc(16, 0x20) }),
        ]);

        for (const directory of ["Default", "Work"]) {
          yield* fileSystem.makeDirectory(path.join(discoveredRoot, directory, "Network"), {
            recursive: true,
          });
          yield* writeCookieDatabase(
            path.join(discoveredRoot, directory, "Network", "Cookies"),
            encryptedValue,
          );
        }
        yield* fileSystem.writeFileString(
          path.join(discoveredRoot, "Local State"),
          JSON.stringify({
            browser: { first_run_finished: true },
            profile: {
              info_cache: {
                Default: { name: "Personal" },
                Work: { name: "Work" },
              },
            },
          }),
        );

        const written: Electron.CookiesSetDetails[] = [];
        const session = {
          cookies: {
            set: (cookie: Electron.CookiesSetDetails) => {
              written.push(cookie);
              return Promise.resolve();
            },
            flushStore: () => Promise.resolve(),
          },
        } as unknown as Session;
        const importer = yield* BrowserImport.BrowserImport.pipe(
          Effect.provide(
            BrowserImport.layer.pipe(
              Layer.provide(
                Layer.succeed(BrowserSession.BrowserSession, {
                  getPartition: () => Effect.die("unused"),
                  isPartition: () => false,
                  getSession: () => Effect.succeed(session),
                  clearCookies: () => Effect.die("unused"),
                  cookiesCleared: () => Effect.die("unused"),
                  clearCache: () => Effect.die("unused"),
                }),
              ),
              Layer.provide(DesktopManagedPolicy.layerTest()),
              Layer.provide(Layer.succeed(HostProcess.Environment, { HOME: home })),
              Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
              Layer.provide(Layer.succeed(HostProcess.ExecutablePath, "/fixture/t3code")),
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(NodeServices.layer),
            ),
          ),
        );

        const beforeScan = yield* importer.listSources();
        assert.isDefined(beforeScan.find((source) => source.id === "chrome"));
        assert.isUndefined(beforeScan.find((source) => source.name === "Chrome Canary"));

        const unscanned = yield* importer
          .importCookies({
            input: {
              sourceId: "discovered:chromium:0123456789abcdef",
              sourceProfileDirectory: "Default",
              targetProfileId: "default",
            },
            scope: "persist:t3code-preview-test",
            persistent: true,
          })
          .pipe(Effect.flip);
        assert.instanceOf(unscanned, BrowserImport.BrowserImportFailedError);
        assert.equal(unscanned.reason, "unknownSource");
        assert.deepEqual(keychainState.reads, []);

        const scanned = yield* importer.listSources({ scan: true });
        assert.equal(scanned.filter((source) => source.id === "chrome").length, 1);
        const canary = scanned.find((source) => source.name === "Chrome Canary");
        assert.isDefined(canary);
        assert.match(canary!.id, /^discovered:chromium:[0-9a-f]{16}$/);
        assert.deepEqual(canary!.profiles, [
          { directory: "Default", name: "Personal", cookieCount: 1 },
          { directory: "Work", name: "Work", cookieCount: 1 },
        ]);

        const listed = encodeImportSource(canary!);
        const input = decodeDesktopImportInput({
          environmentId: "env1",
          sourceId: listed.id,
          sourceProfileDirectory: "Default",
          targetProfileId: "default",
        });
        assert.deepEqual(
          yield* importer.importCookies({
            input,
            scope: "persist:t3code-preview-test",
            persistent: true,
          }),
          { imported: 1, skipped: 0, skippedDomains: [] },
        );
        assert.deepEqual(written, [
          {
            url: "https://canary.example/",
            name: "session",
            value: "canary-session",
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "lax",
          },
        ]);

        assert.equal(
          (yield* importer.listSources()).find((source) => source.name === "Chrome Canary")?.id,
          canary!.id,
        );

        if (symlinksSupported) {
          const outsideWork = path.join(home, "outside-work");
          const workRoot = path.join(discoveredRoot, "Work");
          yield* fileSystem.rename(workRoot, outsideWork);
          yield* fileSystem.symlink(outsideWork, workRoot);
          const linkedProfile = yield* importer
            .importCookies({
              input: { ...input, sourceProfileDirectory: "Work" },
              scope: "persist:t3code-preview-test",
              persistent: true,
            })
            .pipe(Effect.flip);
          assert.instanceOf(linkedProfile, BrowserImport.BrowserImportFailedError);
          assert.equal(linkedProfile.reason, "unknownSourceProfile");
          yield* fileSystem.remove(workRoot);
          yield* fileSystem.rename(outsideWork, workRoot);
        }

        yield* fileSystem.remove(path.join(discoveredRoot, "Work", "Network", "Cookies"));
        const unknownProfile = yield* importer
          .importCookies({
            input: { ...input, sourceProfileDirectory: "Work" },
            scope: "persist:t3code-preview-test",
            persistent: true,
          })
          .pipe(Effect.flip);
        assert.instanceOf(unknownProfile, BrowserImport.BrowserImportFailedError);
        assert.equal(unknownProfile.reason, "unknownSourceProfile");

        if (symlinksSupported) {
          const movedRoot = path.join(home, "moved-chrome-canary");
          yield* fileSystem.rename(discoveredRoot, movedRoot);
          yield* fileSystem.symlink(movedRoot, discoveredRoot);
          const staleSource = yield* importer
            .importCookies({
              input,
              scope: "persist:t3code-preview-test",
              persistent: true,
            })
            .pipe(Effect.flip);
          assert.instanceOf(staleSource, BrowserImport.BrowserImportFailedError);
          assert.equal(staleSource.reason, "unknownSource");
        }
      }).pipe(
        Effect.provide([
          NodeServices.layer,
          NodeCrypto.layerDigest,
          NodeCrypto.layerKdf,
          NodeCrypto.layerCipher,
        ]),
        Effect.scoped,
      ),
  );

  it.effect("selects a discovered Chromium key by successful cookie decryption", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-key-probe-" });
      const encryptedValue = yield* encryptMacChromiumValue("comet-session");
      const { host } = yield* seedDiscoveredChromium(home, "Comet", encryptedValue);
      keychainState.set("Comet Storage Key", "Comet", "wrong-secret");

      const written: Electron.CookiesSetDetails[] = [];
      const session = {
        cookies: {
          set: (cookie: Electron.CookiesSetDetails) => {
            written.push(cookie);
            return Promise.resolve();
          },
          flushStore: () => Promise.resolve(),
        },
      } as unknown as Session;
      const importer = yield* importerForSession(home, session);

      const comet = (yield* importer.listSources({ scan: true })).find(
        (source) => source.name === "Comet",
      );
      assert.isDefined(comet);
      const input = decodeDesktopImportInput({
        environmentId: "env1",
        sourceId: comet!.id,
        sourceProfileDirectory: "Default",
        targetProfileId: "default",
      });
      assert.deepEqual(
        yield* importer.importCookies({
          input,
          scope: "persist:t3code-preview-test",
          persistent: true,
        }),
        { imported: 1, skipped: 0, skippedDomains: [] },
      );
      assert.deepEqual(written, [
        {
          url: `https://${host}/`,
          name: "sid",
          value: "comet-session",
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax",
        },
      ]);
      assert.deepEqual(keychainState.reads, [
        ["Comet Safe Storage", "Comet"],
        ["Comet Safe Storage", "Chrome"],
        ["Comet Storage Key", "Comet"],
        ["Chromium Safe Storage", "Chromium"],
      ]);
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCrypto.layerDigest,
        NodeCrypto.layerKdf,
        NodeCrypto.layerCipher,
      ]),
      Effect.scoped,
    ),
  );

  it.effect("imports valid rows from an exact discovered mapping and skips corrupt rows", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3code-exact-partial-",
      });
      const encryptedValue = yield* encryptMacChromiumValue("canary-session");
      const { root, host } = yield* seedDiscoveredChromium(home, "Chrome Canary", encryptedValue);
      yield* appendChromiumCookie(
        path.join(root, "Default", "Network", "Cookies"),
        host,
        "corrupt",
        Buffer.concat([Buffer.from("v10"), Buffer.alloc(17, 0)]),
      );

      const written: Electron.CookiesSetDetails[] = [];
      const session = {
        cookies: {
          set: (cookie: Electron.CookiesSetDetails) => {
            written.push(cookie);
            return Promise.resolve();
          },
          flushStore: () => Promise.resolve(),
        },
      } as unknown as Session;
      const importer = yield* importerForSession(home, session);
      const source = (yield* importer.listSources({ scan: true })).find(
        (candidate) => candidate.name === "Chrome Canary",
      );
      assert.isDefined(source);

      assert.deepEqual(
        yield* importer.importCookies({
          input: {
            sourceId: source!.id,
            sourceProfileDirectory: "Default",
            targetProfileId: "default",
          },
          scope: "persist:t3code-preview-test",
          persistent: true,
        }),
        { imported: 1, skipped: 1, skippedDomains: [host] },
      );
      assert.deepEqual(
        written.map((cookie) => [cookie.name, cookie.value]),
        [["sid", "canary-session"]],
      );
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCrypto.layerDigest,
        NodeCrypto.layerKdf,
        NodeCrypto.layerCipher,
      ]),
      Effect.scoped,
    ),
  );

  it.effect("picks the best partial candidate when no key decrypts every row", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3code-best-partial-",
      });
      const host = "comet.example";
      const firstValue = yield* encryptMacChromiumValue("first-session", "first-secret", host);
      const bestValue = yield* encryptMacChromiumValue("best-session", "best-secret", host);
      const { root } = yield* seedDiscoveredChromium(home, "Comet", firstValue, 24);
      const database = path.join(root, "Default", "Network", "Cookies");
      yield* appendChromiumCookie(database, host, "best-a", bestValue);
      yield* appendChromiumCookie(database, host, "best-b", bestValue);
      yield* appendChromiumCookie(
        database,
        host,
        "corrupt",
        Buffer.concat([Buffer.from("v10"), Buffer.alloc(17, 0)]),
      );
      keychainState.set("Comet Safe Storage", "Comet", "first-secret");
      keychainState.set("Comet Storage Key", "Comet", "best-secret");

      const written: Electron.CookiesSetDetails[] = [];
      const session = {
        cookies: {
          set: (cookie: Electron.CookiesSetDetails) => {
            written.push(cookie);
            return Promise.resolve();
          },
          flushStore: () => Promise.resolve(),
        },
      } as unknown as Session;
      const importer = yield* importerForSession(home, session);
      const source = (yield* importer.listSources({ scan: true })).find(
        (candidate) => candidate.name === "Comet",
      );
      assert.isDefined(source);

      assert.deepEqual(
        yield* importer.importCookies({
          input: {
            sourceId: source!.id,
            sourceProfileDirectory: "Default",
            targetProfileId: "default",
          },
          scope: "persist:t3code-preview-test",
          persistent: true,
        }),
        { imported: 2, skipped: 2, skippedDomains: [host] },
      );
      assert.deepEqual(
        written.map((cookie) => [cookie.name, cookie.value]),
        [
          ["best-a", "best-session"],
          ["best-b", "best-session"],
        ],
      );
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCrypto.layerDigest,
        NodeCrypto.layerKdf,
        NodeCrypto.layerCipher,
      ]),
      Effect.scoped,
    ),
  );

  it.effect("fails without importing when no discovered Chromium key decrypts the database", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-key-no-match-" });
      const encryptedValue = yield* encryptMacChromiumValue(
        "unmatched-session",
        "unmatched-secret",
      );
      yield* seedDiscoveredChromium(home, "Mystery Browser", encryptedValue);

      const written: Electron.CookiesSetDetails[] = [];
      const session = {
        cookies: {
          set: (cookie: Electron.CookiesSetDetails) => {
            written.push(cookie);
            return Promise.resolve();
          },
          flushStore: () => Promise.resolve(),
        },
      } as unknown as Session;
      const importer = yield* importerForSession(home, session);
      const source = (yield* importer.listSources({ scan: true })).find(
        (candidate) => candidate.name === "Mystery Browser",
      );
      assert.isDefined(source);

      const error = yield* importer
        .importCookies({
          input: {
            sourceId: source!.id,
            sourceProfileDirectory: "Default",
            targetProfileId: "default",
          },
          scope: "persist:t3code-preview-test",
          persistent: true,
        })
        .pipe(Effect.flip);
      assert.instanceOf(error, BrowserImport.BrowserImportFailedError);
      assert.equal(error.reason, "keyMismatch");
      assert.deepEqual(written, []);
      assert.deepEqual(keychainState.reads, [
        ["Mystery Browser Safe Storage", "Mystery Browser"],
        ["Mystery Browser Safe Storage", "Chrome"],
        ["Mystery Browser Storage Key", "Mystery Browser"],
        ["Chromium Safe Storage", "Chromium"],
      ]);
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCrypto.layerDigest,
        NodeCrypto.layerKdf,
        NodeCrypto.layerCipher,
      ]),
      Effect.scoped,
    ),
  );

  it.effect("stops candidate probing when the Keychain denies access", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-key-denied-" });
      const encryptedValue = yield* encryptMacChromiumValue("denied-session");
      yield* seedDiscoveredChromium(home, "Denied Browser", encryptedValue);
      keychainState.set(
        "Denied Browser Safe Storage",
        "Denied Browser",
        new Error("User denied access"),
      );

      const written: Electron.CookiesSetDetails[] = [];
      const session = {
        cookies: {
          set: (cookie: Electron.CookiesSetDetails) => {
            written.push(cookie);
            return Promise.resolve();
          },
          flushStore: () => Promise.resolve(),
        },
      } as unknown as Session;
      const importer = yield* importerForSession(home, session);
      const source = (yield* importer.listSources({ scan: true })).find(
        (candidate) => candidate.name === "Denied Browser",
      );
      assert.isDefined(source);

      const error = yield* importer
        .importCookies({
          input: {
            sourceId: source!.id,
            sourceProfileDirectory: "Default",
            targetProfileId: "default",
          },
          scope: "persist:t3code-preview-test",
          persistent: true,
        })
        .pipe(Effect.flip);
      assert.instanceOf(error, BrowserImport.BrowserImportFailedError);
      assert.equal(error.reason, "needsKeychainApproval");
      assert.deepEqual(written, []);
      assert.deepEqual(keychainState.reads, [["Denied Browser Safe Storage", "Denied Browser"]]);
    }).pipe(
      Effect.provide([
        NodeServices.layer,
        NodeCrypto.layerDigest,
        NodeCrypto.layerKdf,
        NodeCrypto.layerCipher,
      ]),
      Effect.scoped,
    ),
  );

  it.effect("scans and imports a discovered Firefox browser", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3code-discovered-firefox-",
      });
      const root = path.join(home, "Library", "Application Support", "LibreWolf");
      const profileDirectory = path.join("Profiles", "main.default");
      const profilePath = path.join(root, profileDirectory);
      yield* fileSystem.makeDirectory(profilePath, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(root, "profiles.ini"),
        ["[Profile0]", "Name=Personal", "IsRelative=1", `Path=${profileDirectory}`].join("\n"),
      );
      yield* Effect.sync(() => {
        using database = new NodeSqlite.DatabaseSync(path.join(profilePath, "cookies.sqlite"));
        database.exec(`
          pragma user_version = 15;
          create table moz_cookies (
            host text, name text, value text, path text, expiry integer,
            isSecure integer, isHttpOnly integer, sameSite integer,
            originAttributes text not null default ''
          );
        `);
        const insert = database.prepare(
          "insert into moz_cookies values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        insert.run("librewolf.example", "session", "default-container", "/", 0, 1, 1, 1, "");
        insert.run(
          "librewolf.example",
          "session",
          "work-container",
          "/",
          0,
          1,
          1,
          1,
          "^userContextId=2",
        );
      });

      const written: Electron.CookiesSetDetails[] = [];
      const session = {
        cookies: {
          set: (cookie: Electron.CookiesSetDetails) => {
            written.push(cookie);
            return Promise.resolve();
          },
          flushStore: () => Promise.resolve(),
        },
      } as unknown as Session;
      const importer = yield* BrowserImport.BrowserImport.pipe(
        Effect.provide(
          BrowserImport.layer.pipe(
            Layer.provide(
              Layer.succeed(BrowserSession.BrowserSession, {
                getPartition: () => Effect.die("unused"),
                isPartition: () => false,
                getSession: () => Effect.succeed(session),
                clearCookies: () => Effect.die("unused"),
                cookiesCleared: () => Effect.die("unused"),
                clearCache: () => Effect.die("unused"),
              }),
            ),
            Layer.provide(DesktopManagedPolicy.layerTest()),
            Layer.provide(Layer.succeed(HostProcess.Environment, { HOME: home })),
            Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
            Layer.provide(Layer.succeed(HostProcess.ExecutablePath, "/fixture/t3code")),
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );

      assert.isUndefined(
        (yield* importer.listSources()).find((source) => source.name === "LibreWolf"),
      );
      const sources = yield* importer.listSources({ scan: true });
      const librewolf = sources.find((source) => source.name === "LibreWolf");
      assert.isDefined(librewolf);
      assert.match(librewolf!.id, /^discovered:firefox:[0-9a-f]{16}$/);
      assert.deepEqual(librewolf!.profiles, [
        { directory: profileDirectory, name: "Personal", cookieCount: 1 },
      ]);

      const input = decodeDesktopImportInput({
        environmentId: "env1",
        sourceId: librewolf!.id,
        sourceProfileDirectory: profileDirectory,
        targetProfileId: "default",
      });
      assert.deepEqual(
        yield* importer.importCookies({
          input,
          scope: "persist:t3code-preview-test",
          persistent: true,
        }),
        { imported: 1, skipped: 0, skippedDomains: [] },
      );
      assert.deepEqual(written, [
        {
          url: "https://librewolf.example/",
          name: "session",
          value: "default-container",
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax",
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("rejects a source profile the browser never reported", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { importer, home } = yield* withImporter();

      yield* fileSystem.makeDirectory(`${home}/secrets`, { recursive: true });
      yield* fileSystem.writeFileString(`${home}/secrets/Cookies`, "not-a-db");

      const error = yield* importer
        .importCookies({
          input: {
            sourceId: "helium",
            sourceProfileDirectory: "../../../../secrets",
            targetProfileId: "default",
          },
          scope: "persist:t3code-preview-test",
          persistent: true,
        })
        .pipe(Effect.flip);

      assert.instanceOf(error, BrowserImport.BrowserImportFailedError);
      assert.equal(error.reason, "unknownSourceProfile");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BrowserImport.checkBrowserImportPolicy", () => {
  it.effect("allows imports unless a readable policy turns them off, and fails closed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-import-policy-" });
      const outcome = (contents: string | undefined) =>
        Effect.gen(function* () {
          const policyPath = `${dir}/policy.json`;
          yield* fileSystem.remove(policyPath, { force: true });
          if (contents !== undefined) yield* fileSystem.writeFileString(policyPath, contents);
          const readPolicy = readManagedPolicyFile(policyPath).pipe(
            Effect.map((document) => document && { source: policyPath, document }),
          );
          return yield* BrowserImport.checkBrowserImportPolicy(readPolicy).pipe(
            Effect.match({ onFailure: (error) => error.message, onSuccess: () => "allowed" }),
          );
        });
      const policy = (limits?: object) =>
        JSON.stringify({ schemaVersion: 1, organization: "Example Corp", limits });

      assert.equal(yield* outcome(undefined), "allowed");
      assert.equal(yield* outcome(policy()), "allowed");
      assert.equal(yield* outcome(policy({ browserCookieImport: true })), "allowed");
      assert.equal(
        yield* outcome(policy({ browserCookieImport: false })),
        "Example Corp's policy does not allow importing browser cookies.",
      );
      for (const unreadable of ["{ not json", policy({ notALimit: false })]) {
        assert.include(yield* outcome(unreadable), "could not be read");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("applies the managed policy to explicit discovery scans", () =>
    Effect.gen(function* () {
      const importer = yield* BrowserImport.BrowserImport.pipe(
        Effect.provide(
          BrowserImport.layer.pipe(
            Layer.provide(layerRejectedBeforeSession),
            Layer.provide(
              DesktopManagedPolicy.layerTest(
                decodeManagedPolicyDocument({
                  schemaVersion: 1,
                  organization: "Example Corp",
                  limits: { browserCookieImport: false },
                }),
              ),
            ),
            Layer.provide(
              Layer.succeed(HostProcess.Environment, {
                HOME: "/tmp/t3code-policy-scan",
              }),
            ),
            Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
            Layer.provide(Layer.succeed(HostProcess.ExecutablePath, "/fixture/t3code")),
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );

      assert.isArray(yield* importer.listSources());
      const error = yield* importer.listSources({ scan: true }).pipe(Effect.flip);
      assert.instanceOf(error, BrowserImport.BrowserImportPolicyError);
      assert.include(
        error.message,
        "Example Corp's policy does not allow importing browser cookies.",
      );
    }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layerDigest]), Effect.scoped),
  );
});
