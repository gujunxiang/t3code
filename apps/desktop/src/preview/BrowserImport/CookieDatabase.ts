import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

export interface ImportedCookie {
  readonly url: string;
  readonly name: string;
  readonly value: string;
  /** Leave host-only cookies undefined; Electron widens any supplied domain and rejects __Host- cookies with one. */
  readonly domain: string | undefined;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly expirationDate: number | undefined;
  readonly sameSite: "unspecified" | "no_restriction" | "lax" | "strict";
}

export interface CookieReadResult {
  readonly cookies: ReadonlyArray<ImportedCookie>;
  readonly undecryptable: number;
  readonly undecryptableHosts: ReadonlyArray<string>;
}

export const cookieScope = (
  host: string,
  path: string,
  secure: boolean,
): { readonly url: string; readonly domain: string | undefined } => {
  const isDomainCookie = host.startsWith(".");
  const unwrappedHost = bareHost(host);
  const authority =
    unwrappedHost.includes(":") && !(unwrappedHost.startsWith("[") && unwrappedHost.endsWith("]"))
      ? `[${unwrappedHost}]`
      : unwrappedHost;
  return {
    url: `${secure ? "https" : "http"}://${authority}${path}`,
    domain: isDomainCookie ? host : undefined,
  };
};

export const bareHost = (host: string): string => (host.startsWith(".") ? host.slice(1) : host);

const vacuumInto = Effect.fn("CookieDatabase.vacuumInto")(
  function* (_source: string, target: string, _readonly: boolean) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`VACUUM INTO ${target}`;
  },
  (effect, source, _target, readonly) =>
    effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: source, readonly }))),
);

const SQLITE_BUSY = 5;

const isDatabaseLocked = (error: unknown) =>
  SqlError.isSqlError(error) &&
  Predicate.hasProperty(error.reason.cause, "errcode") &&
  error.reason.cause.errcode === SQLITE_BUSY;

/** Cookie writes come in short bursts, so a copy that raced one is retried. */
const LOCKED_COPY_ATTEMPTS = 5;

class LockedCookieDatabaseCopyError extends Schema.TaggedError<LockedCookieDatabaseCopyError>()(
  "LockedCookieDatabaseCopyError",
  { cookiePath: Schema.String },
) {
  override get message(): string {
    return `${this.cookiePath} kept changing while it was copied.`;
  }
}

export interface CookieDatabaseIdentity {
  readonly device: bigint;
  readonly inode: bigint | undefined;
  readonly directory: string;
}

export class PinnedCookieDatabaseError extends Schema.TaggedError<PinnedCookieDatabaseError>()(
  "PinnedCookieDatabaseError",
  {
    reason: Schema.Literals(["changed", "readFailed"]),
    cookiePath: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "changed"
      ? `${this.cookiePath} changed after it was validated.`
      : `${this.cookiePath} could not be read.`;
  }
}

const PINNED_COPY_ATTEMPTS = 5;

const fileFingerprint = (info: FileSystem.File.Info): string =>
  [
    info.dev,
    Option.getOrUndefined(info.ino) ?? "missing",
    info.size,
    Option.getOrUndefined(info.mtime)?.getTime() ?? "missing",
  ].join(":");

const copyFileHandle = Effect.fnUntraced(function* (file: FileSystem.File, target: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const targetFile = yield* fileSystem.open(target, { flag: "w" });
  let position = 0n;
  while (true) {
    const chunk = yield* file.readAlloc(1024 * 1024, { position });
    if (Option.isNone(chunk)) return;
    yield* targetFile.writeAll(chunk.value);
    position += BigInt(chunk.value.length);
  }
});

/**
 * Copy a discovered browser's database through an open handle before SQLite
 * reads it. The inode check rejects a profile directory swapped after the
 * containment check, and the copy keeps the validated file pinned.
 */
export const snapshotPinnedCookieDatabase = Effect.fn(
  "CookieDatabase.snapshotPinnedCookieDatabase",
)(function* (
  cookiePath: string,
  identity: CookieDatabaseIdentity,
  tempPrefix = "t3code-cookie-import-",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: tempPrefix });
  const target = path.join(directory, path.basename(cookiePath));
  const walPath = `${cookiePath}-wal`;

  for (let attempt = 0; attempt < PINNED_COPY_ATTEMPTS; attempt++) {
    const result = yield* Effect.gen(function* () {
      const source = yield* fileSystem
        .open(cookiePath, { flag: "r" })
        .pipe(
          Effect.mapError(
            (cause) => new PinnedCookieDatabaseError({ reason: "readFailed", cookiePath, cause }),
          ),
        );
      const sourceInfo = yield* source.stat;
      if (
        sourceInfo.dev !== identity.device ||
        (identity.inode !== undefined && Option.getOrUndefined(sourceInfo.ino) !== identity.inode)
      ) {
        return yield* new PinnedCookieDatabaseError({ reason: "changed", cookiePath });
      }

      let wal:
        | { readonly handle: FileSystem.File; readonly info: FileSystem.File.Info }
        | undefined;
      const walStat = yield* fileSystem.stat(walPath).pipe(Effect.orElseSucceed(() => undefined));
      if (walStat !== undefined) {
        const realWal = yield* fileSystem
          .realPath(walPath)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (realWal === undefined || path.dirname(realWal) !== identity.directory) {
          return yield* new PinnedCookieDatabaseError({ reason: "changed", cookiePath });
        }
        const handle = yield* fileSystem
          .open(walPath, { flag: "r" })
          .pipe(
            Effect.mapError(
              (cause) => new PinnedCookieDatabaseError({ reason: "readFailed", cookiePath, cause }),
            ),
          );
        wal = { handle, info: yield* handle.stat };
      }

      const before = `${fileFingerprint(sourceInfo)}|${wal ? fileFingerprint(wal.info) : "missing"}`;
      yield* fileSystem.remove(target, { force: true });
      yield* copyFileHandle(source, target);
      if (wal !== undefined) {
        yield* copyFileHandle(wal.handle, `${target}-wal`);
      } else {
        yield* fileSystem.remove(`${target}-wal`, { force: true });
      }
      const afterSource = yield* source.stat;
      const afterWal = wal === undefined ? undefined : yield* wal.handle.stat;
      const after = `${fileFingerprint(afterSource)}|${afterWal ? fileFingerprint(afterWal) : "missing"}`;
      return before === after ? target : undefined;
    }).pipe(Effect.scoped);
    if (result !== undefined) return result;
  }
  return yield* new PinnedCookieDatabaseError({ reason: "changed", cookiePath });
});

/**
 * Firefox holds `cookies.sqlite` in exclusive locking mode, so no connection
 * can read it, but its bytes can be copied. The main file and WAL are copied
 * as a pair, and the copy counts only if neither changed meanwhile.
 */
const copyLockedDatabase = Effect.fn("CookieDatabase.copyLockedDatabase")(function* (
  source: string,
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const walSource = `${source}-wal`;
  const files = [source, walSource];
  const fingerprint = Effect.forEach(files, (file) =>
    fileSystem.stat(file).pipe(
      Effect.map((info) => `${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}`),
      Effect.orElseSucceed(() => "missing"),
    ),
  ).pipe(Effect.map((parts) => parts.join("|")));
  for (let attempt = 0; attempt < LOCKED_COPY_ATTEMPTS; attempt++) {
    const before = yield* fingerprint;
    let complete = true;
    for (const file of files) {
      const target = path.join(directory, path.basename(file));
      yield* fileSystem.remove(target, { force: true });
      if (!(yield* fileSystem.exists(file))) continue;
      let copySource = file;
      if (file === walSource) {
        // A WAL must sit beside its database; refuse a symlink that redirects the copy elsewhere.
        const realSource = yield* fileSystem
          .realPath(source)
          .pipe(Effect.orElseSucceed(() => undefined));
        const realWal = yield* fileSystem
          .realPath(file)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (
          realSource === undefined ||
          realWal === undefined ||
          path.dirname(realWal) !== path.dirname(realSource)
        ) {
          return yield* new LockedCookieDatabaseCopyError({ cookiePath: source });
        }
        copySource = realWal;
      }
      // SQLite deletes the WAL when the browser's last connection closes.
      const copied = yield* fileSystem.copyFile(copySource, target).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(false),
        ),
      );
      complete &&= copied;
    }
    if (complete && (yield* fingerprint) === before) {
      return path.join(directory, path.basename(source));
    }
  }
  return yield* new LockedCookieDatabaseCopyError({ cookiePath: source });
});

/** Copy before reading to avoid live WAL writes and never open the source browser database for writing. */
export const snapshotCookieDatabase = Effect.fn("CookieDatabase.snapshotCookieDatabase")(function* (
  cookiePath: string,
  tempPrefix = "t3code-cookie-import-",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: tempPrefix });
  const target = path.join(directory, path.basename(cookiePath));
  yield* vacuumInto(cookiePath, target, true).pipe(
    Effect.catchIf(isDatabaseLocked, () =>
      Effect.gen(function* () {
        const copyDirectory = path.join(directory, "locked");
        yield* fileSystem.makeDirectory(copyDirectory);
        const copy = yield* copyLockedDatabase(cookiePath, copyDirectory);
        yield* vacuumInto(copy, target, false);
      }),
    ),
  );
  return target;
});
