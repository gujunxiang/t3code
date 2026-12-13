import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { snapshotCookieDatabase, snapshotPinnedCookieDatabase } from "./CookieDatabase.ts";

const runNode = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => effect.pipe(Effect.provide(NodeServices.layer));

describe("snapshotCookieDatabase", () => {
  it.effect("snapshots a database through its validated identity", () =>
    runNode(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-pinned-snapshot-",
        });
        const source = path.join(directory, "Cookies");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE cookies(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO cookies(name) VALUES (${"pinned"})`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
        const info = yield* fileSystem.stat(source);
        const snapshot = yield* snapshotPinnedCookieDatabase(source, {
          device: info.dev,
          inode: Option.getOrUndefined(info.ino),
          directory: path.dirname(yield* fileSystem.realPath(source)),
        });
        const rows = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly name: string }>`SELECT name FROM cookies`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: snapshot, readonly: true })));
        expect(rows).toEqual([{ name: "pinned" }]);
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "rejects a database whose parent directory was replaced after validation",
    () =>
      runNode(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-pinned-swap-",
          });
          const profileRoot = path.join(directory, "root", "Default");
          const outsideRoot = path.join(directory, "outside");
          const source = path.join(profileRoot, "Cookies");
          const external = path.join(outsideRoot, "Cookies");
          yield* fileSystem.makeDirectory(profileRoot, { recursive: true });
          yield* fileSystem.makeDirectory(outsideRoot, { recursive: true });
          for (const [file, value] of [
            [source, "inside"],
            [external, "outside"],
          ] as const) {
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`CREATE TABLE cookies(name TEXT NOT NULL)`;
              yield* sql`INSERT INTO cookies(name) VALUES (${value})`;
            }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: file })));
          }
          const info = yield* fileSystem.stat(source);
          const identity = {
            device: info.dev,
            inode: Option.getOrUndefined(info.ino),
            directory: path.dirname(yield* fileSystem.realPath(source)),
          };
          yield* fileSystem.rename(profileRoot, path.join(directory, "root", "Default-old"));
          yield* fileSystem.symlink(outsideRoot, profileRoot);
          const error = yield* snapshotPinnedCookieDatabase(source, identity).pipe(Effect.flip);
          expect(error._tag).toBe("PinnedCookieDatabaseError");
          expect(error.reason).toBe("changed");
        }),
      ),
  );

  it.effect("includes committed WAL data in one consistent database", () =>
    runNode(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-cookie-source-",
        });
        const source = path.join(sourceDirectory, "Cookies");
        const snapshot = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`PRAGMA wal_autocheckpoint = 0`;
          yield* sql`CREATE TABLE cookies(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO cookies(name) VALUES (${"committed-in-wal"})`;
          expect(yield* fileSystem.exists(`${source}-wal`)).toBe(true);
          return yield* snapshotCookieDatabase(source);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
        const rows = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly name: string }>`SELECT name FROM cookies`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: snapshot, readonly: true })));
        expect(rows).toEqual([{ name: "committed-in-wal" }]);
      }),
    ),
  );

  it.effect("copies a database another connection holds exclusively, as Firefox does", () =>
    runNode(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-cookie-exclusive-source-",
        });
        const source = path.join(sourceDirectory, "cookies.sqlite");
        const snapshot = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA locking_mode = EXCLUSIVE`;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`PRAGMA wal_autocheckpoint = 0`;
          yield* sql`CREATE TABLE moz_cookies(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO moz_cookies(name) VALUES (${"committed-in-wal"})`;
          // Exclusive WAL keeps its index in memory, so no other connection can open the file.
          expect(yield* fileSystem.exists(`${source}-shm`)).toBe(false);
          return yield* snapshotCookieDatabase(source);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
        const rows = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly name: string }>`SELECT name FROM moz_cookies`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: snapshot, readonly: true })));
        expect(rows).toEqual([{ name: "committed-in-wal" }]);
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "refuses a WAL symlink that redirects the copy outside the database directory",
    () =>
      runNode(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-wal-containment-",
          });
          const sourceDirectory = path.join(directory, "source");
          const outsideDirectory = path.join(directory, "outside");
          yield* fileSystem.makeDirectory(sourceDirectory, { recursive: true });
          yield* fileSystem.makeDirectory(outsideDirectory, { recursive: true });
          const source = path.join(sourceDirectory, "cookies.sqlite");
          const error = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA locking_mode = EXCLUSIVE`;
            yield* sql`PRAGMA journal_mode = WAL`;
            yield* sql`PRAGMA wal_autocheckpoint = 0`;
            yield* sql`CREATE TABLE moz_cookies(name TEXT NOT NULL)`;
            yield* sql`INSERT INTO moz_cookies(name) VALUES (${"committed-in-wal"})`;
            const wal = `${source}-wal`;
            const externalWal = path.join(outsideDirectory, "cookies.sqlite-wal");
            yield* fileSystem.rename(wal, externalWal);
            yield* fileSystem.symlink(externalWal, wal);
            return yield* snapshotCookieDatabase(source).pipe(Effect.flip);
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
          expect(error._tag).toBe("LockedCookieDatabaseCopyError");
        }),
      ),
  );

  it.effect("retries the copy when the WAL disappears while it is copied", () =>
    runNode(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-cookie-vanishing-wal-",
        });
        const source = path.join(sourceDirectory, "cookies.sqlite");
        let walCopies = 0;
        const racingFileSystem: FileSystem.FileSystem = {
          ...fileSystem,
          copyFile: (from, to) =>
            from.endsWith("-wal") && walCopies++ === 0
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "copyFile",
                    pathOrDescriptor: from,
                  }),
                )
              : fileSystem.copyFile(from, to),
        };
        const snapshot = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA locking_mode = EXCLUSIVE`;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`PRAGMA wal_autocheckpoint = 0`;
          yield* sql`CREATE TABLE moz_cookies(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO moz_cookies(name) VALUES (${"committed-in-wal"})`;
          return yield* snapshotCookieDatabase(source).pipe(
            Effect.provideService(FileSystem.FileSystem, racingFileSystem),
          );
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
        const rows = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly name: string }>`SELECT name FROM moz_cookies`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: snapshot, readonly: true })));
        expect(walCopies).toBe(2);
        expect(rows).toEqual([{ name: "committed-in-wal" }]);
      }),
    ),
  );

  it.effect("fails clearly when the locked copy never stabilizes", () =>
    runNode(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "{{SECRET_ah7po2th}}",
        });
        const source = path.join(sourceDirectory, "cookies.sqlite");
        let tick = 1;
        const changingFileSystem: FileSystem.FileSystem = {
          ...fileSystem,
          copyFile: (from, to) =>
            fileSystem.copyFile(from, to).pipe(
              Effect.andThen(() => {
                if (!from.endsWith("-wal")) return Effect.void;
                tick += 1;
                return fileSystem.utimes(
                  from,
                  DateTime.toDate(DateTime.makeUnsafe(0)),
                  DateTime.toDate(DateTime.makeUnsafe(tick * 1_000)),
                );
              }),
            ),
        };
        const error = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA locking_mode = EXCLUSIVE`;
          yield* sql`PRAGMA journal_mode = WAL`;
          yield* sql`PRAGMA wal_autocheckpoint = 0`;
          yield* sql`CREATE TABLE moz_cookies(name TEXT NOT NULL)`;
          yield* sql`INSERT INTO moz_cookies(name) VALUES (${"committed-in-wal"})`;
          return yield* snapshotCookieDatabase(source).pipe(
            Effect.provideService(FileSystem.FileSystem, changingFileSystem),
            Effect.flip,
          );
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
        expect(error.message).toContain("kept changing while it was copied");
      }),
    ),
  );
});
