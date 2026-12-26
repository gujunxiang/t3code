import {
  type BrowserImportCookiesPayload,
  type BrowserImportInput,
  type BrowserImportResult,
  type BrowserImportSource,
  type BrowserImportUnavailableReason,
  BrowserImportFailureReason,
} from "@t3tools/contracts/browserImport";
import {
  type ManagedPolicyDocument,
  managedPolicyDeniedMessage,
} from "@t3tools/contracts/managedPolicy";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import type { Session } from "electron";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";

import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as BrowserSession from "../BrowserSession.ts";
import { ChromiumCookieReadError, readChromiumCookies } from "./ChromiumCookies.ts";
import { windowsLocalStateUsesAppBoundEncryption } from "./ChromiumKeys.ts";
import {
  snapshotPinnedCookieDatabase,
  type CookieDatabaseIdentity,
  type CookieReadResult,
} from "./CookieDatabase.ts";
import { FirefoxCookieReadError, readFirefoxCookies } from "./FirefoxCookies.ts";
import { readSafariCookies, safariAccessDenied, SafariCookieReadError } from "./SafariCookies.ts";
import {
  BROWSER_IMPORT_SOURCES,
  discoverBrowserImportSources,
  resolveCookieDatabase,
  resolveDiscoveredCookieDatabase,
  resolveChromiumLocalState,
  isSourceInstalled,
  isSourceRunning,
  listSourceProfiles,
  sourcePathContext,
  type BrowserImportPathContext,
  type BrowserImportSourceDefinition,
} from "./Sources.ts";

export type BrowserImportReadInput = Omit<BrowserImportInput, "targetProfileId">;

export class BrowserImportFailedError extends Schema.TaggedError<BrowserImportFailedError>()(
  "BrowserImportFailedError",
  {
    sourceId: Schema.String,
    reason: BrowserImportFailureReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // IPC preserves only the message; the renderer needs its reason token for user-facing copy.
  override get message(): string {
    return `Importing cookies from ${this.sourceId} failed: ${this.reason}.`;
  }
}

/** An administrator's policy forbids the import, or the policy file could not be checked. */
export class BrowserImportPolicyError extends Schema.TaggedError<BrowserImportPolicyError>()(
  "BrowserImportPolicyError",
  {
    policyPath: Schema.String,
    /** Absent when the policy could not be read or decoded. */
    organization: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.organization === undefined
      ? `The managed policy at ${this.policyPath} could not be read, so importing browser cookies is not allowed.`
      : managedPolicyDeniedMessage(this.organization, "importing browser cookies");
  }
}

/**
 * A policy that cannot be read or decoded denies the import: cookies are credentials, and the
 * server refuses to start on the same policy anyway.
 */
export const checkBrowserImportPolicy = Effect.fn("BrowserImport.checkPolicy")(function* <R>(
  readPolicy: Effect.Effect<
    { readonly source: string; readonly document: ManagedPolicyDocument } | undefined,
    ManagedPolicyFileError,
    R
  >,
) {
  const policy = yield* readPolicy.pipe(
    Effect.mapError((cause) => new BrowserImportPolicyError({ policyPath: cause.path, cause })),
  );
  if (policy?.document.limits?.browserCookieImport === false) {
    return yield* new BrowserImportPolicyError({
      policyPath: policy.source,
      organization: policy.document.organization,
    });
  }
});

class BrowserCookieFlushError extends Schema.TaggedError<BrowserCookieFlushError>()(
  "BrowserCookieFlushError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Imported cookies could not be flushed to disk.";
  }
}

export class BrowserCookieWriteError extends Schema.TaggedError<BrowserCookieWriteError>()(
  "BrowserCookieWriteError",
  {
    url: Schema.String,
    cookieName: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not write imported cookie ${this.cookieName} for ${this.url}.`;
  }
}

export class BrowserImport extends Context.Service<
  BrowserImport,
  {
    readonly listSources: (options?: {
      readonly scan?: boolean | undefined;
    }) => Effect.Effect<
      ReadonlyArray<BrowserImportSource>,
      BrowserImportPolicyError | PlatformError.PlatformError
    >;
    readonly readCookies: (
      input: BrowserImportReadInput,
    ) => Effect.Effect<
      BrowserImportCookiesPayload,
      BrowserImportFailedError | BrowserImportPolicyError
    >;
    readonly importCookies: (input: {
      readonly input: BrowserImportInput;
      readonly scope: string;
      readonly persistent: boolean;
      readonly namespace?: BrowserSession.BrowserSessionPartitionNamespace;
    }) => Effect.Effect<BrowserImportResult, BrowserImportFailedError | BrowserImportPolicyError>;
  }
>()("@t3tools/desktop/preview/BrowserImport/BrowserImport") {}

const unavailableReason = Effect.fn("BrowserImport.unavailableReason")(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
): Effect.fn.Return<BrowserImportUnavailableReason | undefined, never, FileSystem.FileSystem> {
  if (!definition.platforms.includes(context.platform)) return "unsupportedPlatform";
  if (!(yield* isSourceInstalled(definition, context))) return "notInstalled";
  if (context.platform === "win32" && definition.engine === "chromium") {
    const localStatePath = yield* resolveChromiumLocalState(definition, context);
    if (localStatePath !== undefined) {
      const fileSystem = yield* FileSystem.FileSystem;
      const contents = yield* fileSystem
        .readFileString(localStatePath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (
        contents !== undefined &&
        (yield* windowsLocalStateUsesAppBoundEncryption(contents).pipe(
          Effect.orElseSucceed(() => false),
        ))
      ) {
        return "appBoundEncryption";
      }
    }
  }
  if (yield* isSourceRunning(definition, context)) return "browserRunning";
  // TCC permits stat without Full Disk Access, so a listed Safari jar may still be unreadable.
  if (definition.engine === "safari") {
    const jar = yield* resolveCookieDatabase(definition, context, ".");
    if (jar !== undefined && (yield* safariAccessDenied(jar))) return "needsFullDiskAccess";
  }
  return undefined;
});

const cookieHost = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

const writeCookies = Effect.fn("BrowserImport.writeCookies")(function* (
  session: { readonly cookies: Pick<Session["cookies"], "set" | "flushStore"> },
  read: CookieReadResult,
) {
  let imported = 0;
  let skipped = read.undecryptable;
  const skippedDomains = new Set(read.undecryptableHosts);
  for (const cookie of read.cookies) {
    const written = yield* Effect.tryPromise({
      try: () =>
        session.cookies.set({
          url: cookie.url,
          name: cookie.name,
          value: cookie.value,
          // Electron widens any supplied domain; omit it for host-only cookies.
          ...(cookie.domain === undefined ? {} : { domain: cookie.domain }),
          path: cookie.path,
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          sameSite: cookie.sameSite,
          ...(cookie.expirationDate === undefined ? {} : { expirationDate: cookie.expirationDate }),
        }),
      catch: (cause) =>
        new BrowserCookieWriteError({ url: cookie.url, cookieName: cookie.name, cause }),
    }).pipe(
      Effect.as(true),
      Effect.tapError((error) => Effect.logDebug(error.message, { cause: error.cause })),
      Effect.catchTags({ BrowserCookieWriteError: () => Effect.succeed(false) }),
    );
    if (written) {
      imported += 1;
    } else {
      skipped += 1;
      skippedDomains.add(cookieHost(cookie.url));
    }
  }
  // Cookie writes settle in memory; flush to disk before reporting a durable import.
  if (imported > 0) {
    yield* Effect.tryPromise({
      try: () => session.cookies.flushStore(),
      catch: (cause) => new BrowserCookieFlushError({ cause }),
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Imported cookies could not be flushed to disk", { cause: error.cause }),
      ),
      Effect.ignore,
    );
  }
  return { imported, skipped, skippedDomains: [...skippedDomains].slice(0, 20) };
});

/** @public */
export const make = Effect.gen(function* BrowserImportMake() {
  const browserSession = yield* BrowserSession.BrowserSession;
  const managedPolicy = yield* DesktopManagedPolicy.DesktopManagedPolicy;
  const platform = yield* HostProcess.Platform;
  const executablePath = yield* HostProcess.ExecutablePath;
  const platformServices = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Digest.Digest
  >();
  const pathContext = yield* sourcePathContext;

  // Unlisted browser roots are populated only after an explicit user-triggered scan.
  const scannedDefinitions = yield* Ref.make<ReadonlyArray<BrowserImportSourceDefinition>>([]);

  const listSources = Effect.fn("BrowserImport.listSources")(function* (options?: {
    readonly scan?: boolean | undefined;
  }) {
    if (options?.scan) {
      yield* checkBrowserImportPolicy(managedPolicy.read);
    }
    const definitions: ReadonlyArray<BrowserImportSourceDefinition> = options?.scan
      ? yield* discoverBrowserImportSources(pathContext).pipe(
          Effect.tap((all) =>
            Ref.set(
              scannedDefinitions,
              all.filter((definition) => definition.id.startsWith("discovered:")),
            ),
          ),
          Effect.provide(platformServices),
        )
      : [...BROWSER_IMPORT_SOURCES, ...(yield* Ref.get(scannedDefinitions))];

    return yield* Effect.forEach(
      definitions,
      Effect.fnUntraced(function* (definition) {
        const unavailable = yield* unavailableReason(definition, pathContext);
        return {
          id: definition.id,
          name: definition.name,
          profiles:
            unavailable === undefined ? yield* listSourceProfiles(definition, pathContext) : [],
          ...(unavailable === undefined ? {} : { unavailable }),
        } satisfies BrowserImportSource;
      }),
    ).pipe(Effect.provide(platformServices));
  });

  const readSourceCookies = Effect.fn("BrowserImport.readSourceCookies")(function* (input: {
    readonly input: BrowserImportReadInput;
  }) {
    yield* checkBrowserImportPolicy(managedPolicy.read);
    const definition =
      BROWSER_IMPORT_SOURCES.find((candidate) => candidate.id === input.input.sourceId) ??
      (yield* Ref.get(scannedDefinitions)).find(
        (candidate) => candidate.id === input.input.sourceId,
      );
    if (!definition) {
      return yield* new BrowserImportFailedError({
        sourceId: input.input.sourceId,
        reason: "unknownSource",
      });
    }

    if (definition.id.startsWith("discovered:")) {
      const rootIsPinned = yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = definition.userDataDirectory(pathContext);
        return (
          root !== undefined &&
          (yield* fileSystem.realPath(root).pipe(
            Effect.map((realRoot) => realRoot === root),
            Effect.orElseSucceed(() => false),
          ))
        );
      }).pipe(Effect.provide(platformServices));
      if (!rootIsPinned) {
        return yield* new BrowserImportFailedError({
          sourceId: definition.id,
          reason: "unknownSource",
        });
      }
    }

    const blocked = yield* unavailableReason(definition, pathContext).pipe(
      Effect.provide(platformServices),
    );
    if (blocked !== undefined) {
      return yield* new BrowserImportFailedError({ sourceId: definition.id, reason: blocked });
    }

    if (platform === "darwin" && definition.engine === "chromium") {
      // macOS attributes Keychain prompts and ACL grants to the executable, which differs in dev and packaged builds.
      yield* Effect.logInfo("Reading browser cookie key from the keychain", {
        sourceId: definition.id,
        executablePath,
      });
    }

    // IPC profile paths must match the source's listing to prevent traversal outside browser user-data.
    const sourceProfiles = yield* listSourceProfiles(definition, pathContext).pipe(
      Effect.provide(platformServices),
    );
    const requestedProfile = sourceProfiles.find(
      (profile) => profile.directory === input.input.sourceProfileDirectory,
    );
    if (requestedProfile === undefined) {
      return yield* new BrowserImportFailedError({
        sourceId: definition.id,
        reason: "unknownSourceProfile",
      });
    }

    // Re-resolve listed paths because Chromium jars may be under Network/.
    const discoveredDefinition = definition.id.startsWith("discovered:");
    const resolvedDatabase = yield* (
      discoveredDefinition
        ? resolveDiscoveredCookieDatabase(definition, pathContext, requestedProfile.directory).pipe(
            Effect.map(
              (
                resolved,
              ): { path: string; identity: CookieDatabaseIdentity | undefined } | undefined =>
                resolved === undefined
                  ? undefined
                  : { path: resolved.path, identity: resolved.identity },
            ),
          )
        : resolveCookieDatabase(definition, pathContext, requestedProfile.directory).pipe(
            Effect.map(
              (path): { path: string; identity: CookieDatabaseIdentity | undefined } | undefined =>
                path === undefined ? undefined : { path, identity: undefined },
            ),
          )
    ).pipe(Effect.provide(platformServices));
    if (resolvedDatabase === undefined) {
      return yield* new BrowserImportFailedError({ sourceId: definition.id, reason: "readFailed" });
    }
    const databasePath = resolvedDatabase.path;

    const windowsLocalStatePath =
      platform === "win32" && definition.engine === "chromium"
        ? yield* resolveChromiumLocalState(definition, pathContext).pipe(
            Effect.provide(platformServices),
          )
        : undefined;
    if (
      platform === "win32" &&
      definition.engine === "chromium" &&
      windowsLocalStatePath === undefined
    ) {
      return yield* new BrowserImportFailedError({ sourceId: definition.id, reason: "readFailed" });
    }
    const read: Effect.Effect<
      CookieReadResult,
      | ChromiumCookieReadError
      | FirefoxCookieReadError
      | SafariCookieReadError
      | BrowserImportFailedError,
      FileSystem.FileSystem | Path.Path | Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
    > = Effect.gen(function* () {
      // A validated discovered path can still be redirected by swapping a parent directory.
      const databasePathForRead =
        resolvedDatabase.identity === undefined
          ? databasePath
          : yield* snapshotPinnedCookieDatabase(databasePath, resolvedDatabase.identity).pipe(
              Effect.mapError(
                (cause) =>
                  new BrowserImportFailedError({
                    sourceId: definition.id,
                    reason: "readFailed",
                    cause,
                  }),
              ),
            );
      return yield* definition.engine === "safari"
        ? readSafariCookies(databasePathForRead).pipe(
            Effect.map((cookies) => ({ cookies, undecryptable: 0, undecryptableHosts: [] })),
          )
        : definition.engine === "firefox"
          ? readFirefoxCookies(databasePathForRead).pipe(
              Effect.map((cookies) => ({ cookies, undecryptable: 0, undecryptableHosts: [] })),
            )
          : readChromiumCookies({
              cookieDatabasePath: databasePathForRead,
              keychainService: definition.keychainService,
              keychainAccount: definition.keychainAccount,
              keychainCandidates: definition.keychainCandidates,
              linuxSecretApplication: definition.linuxSecretApplication,
              linuxSecretApplications: definition.linuxSecretApplications,
              ...(windowsLocalStatePath !== undefined ? { windowsLocalStatePath } : {}),
              platform,
            });
    });

    const result = yield* read.pipe(
      Effect.scoped,
      Effect.provide(platformServices),
      Effect.catchTags({
        ChromiumCookieReadError: (cause) =>
          Effect.fail(
            new BrowserImportFailedError({ sourceId: definition.id, reason: cause.reason, cause }),
          ),
        FirefoxCookieReadError: (cause) =>
          Effect.fail(
            new BrowserImportFailedError({ sourceId: definition.id, reason: "readFailed", cause }),
          ),
        SafariCookieReadError: (cause) =>
          Effect.fail(
            new BrowserImportFailedError({ sourceId: definition.id, reason: cause.reason, cause }),
          ),
      }),
    );

    return result;
  });

  const readCookies = Effect.fn("BrowserImport.readCookies")(function* (
    input: BrowserImportReadInput,
  ) {
    const result = yield* readSourceCookies({ input });
    return {
      cookies: result.cookies,
      skipped: result.undecryptable,
      skippedDomains: result.undecryptableHosts.slice(0, 20),
    } satisfies BrowserImportCookiesPayload;
  });

  const importCookies = Effect.fn("BrowserImport.importCookies")(function* (input: {
    readonly input: BrowserImportInput;
    readonly scope: string;
    readonly persistent: boolean;
    readonly namespace?: BrowserSession.BrowserSessionPartitionNamespace;
  }) {
    const result = yield* readSourceCookies({ input: input.input });
    const session = yield* browserSession
      .getSession(input.scope, input.persistent, input.namespace)
      .pipe(
        Effect.mapError(
          (cause) =>
            new BrowserImportFailedError({
              sourceId: input.input.sourceId,
              reason: "sessionUnavailable",
              cause,
            }),
        ),
      );

    // Chromium serializes writes; a rejected cookie should not prevent the others.
    return yield* writeCookies(session, result);
  });

  return BrowserImport.of({ listSources, readCookies, importCookies });
});

export const layer = Layer.effect(BrowserImport, make);
