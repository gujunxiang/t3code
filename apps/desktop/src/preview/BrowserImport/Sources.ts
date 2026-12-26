import type {
  BrowserImportSourceId,
  BrowserImportSourceProfile,
} from "@t3tools/contracts/browserImport";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  windowsLocalStateUsesAppBoundEncryption,
  type KeychainCredentialCandidate,
} from "./ChromiumKeys.ts";
import type { CookieDatabaseIdentity } from "./CookieDatabase.ts";

export type BrowserImportEngine = "chromium" | "firefox" | "safari";

export interface BrowserImportPathContext {
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly linuxConfigHome: string;
  readonly linuxChromeConfigHome: string;
  readonly appData: string | undefined;
  readonly localAppData: string | undefined;
}

export interface BrowserImportSourceDefinition {
  readonly id: BrowserImportSourceId;
  readonly name: string;
  readonly engine: BrowserImportEngine;
  readonly platforms: ReadonlyArray<NodeJS.Platform>;
  readonly userDataDirectory: (context: BrowserImportPathContext) => string | undefined;
  readonly alternateLinuxRoots?: (context: BrowserImportPathContext) => ReadonlyArray<string>;
  readonly keychainService?: string;
  readonly keychainAccount?: string;
  readonly keychainCandidates?: ReadonlyArray<KeychainCredentialCandidate>;
  readonly linuxSecretApplication?: string;
  readonly linuxSecretApplications?: ReadonlyArray<string>;
}

const isDiscoveredSource = (definition: BrowserImportSourceDefinition): boolean =>
  definition.id.startsWith("discovered:");

const macApplicationSupport = (
  context: BrowserImportPathContext,
  ...segments: ReadonlyArray<string>
) => context.path.join(context.home, "Library", "Application Support", ...segments);

const chromiumSource = (input: {
  readonly id: BrowserImportSourceId;
  readonly name: string;
  readonly keychainService: string;
  readonly keychainAccount: string;
  readonly macSegments: ReadonlyArray<string>;
  readonly linuxSegments?: ReadonlyArray<string>;
  readonly linuxSecretApplication?: string;
  readonly linuxSecretApplications?: ReadonlyArray<string>;
  readonly windowsSegments?: ReadonlyArray<string>;
}): BrowserImportSourceDefinition => ({
  id: input.id,
  name: input.name,
  engine: "chromium",
  platforms: [
    "darwin" as NodeJS.Platform,
    ...(input.linuxSegments ? ["linux" as NodeJS.Platform] : []),
    ...(input.windowsSegments ? ["win32" as NodeJS.Platform] : []),
  ],
  keychainService: input.keychainService,
  keychainAccount: input.keychainAccount,
  ...(input.linuxSecretApplication === undefined
    ? {}
    : { linuxSecretApplication: input.linuxSecretApplication }),
  ...(input.linuxSecretApplications === undefined
    ? {}
    : { linuxSecretApplications: input.linuxSecretApplications }),
  userDataDirectory: (context) => {
    if (context.platform === "darwin") return macApplicationSupport(context, ...input.macSegments);
    if (context.platform === "win32") {
      return input.windowsSegments && context.localAppData
        ? context.path.join(context.localAppData, ...input.windowsSegments)
        : undefined;
    }
    return input.linuxSegments
      ? context.path.join(
          input.id === "chrome" || input.id === "chromium"
            ? context.linuxChromeConfigHome
            : context.linuxConfigHome,
          ...input.linuxSegments,
        )
      : undefined;
  },
});

export const BROWSER_IMPORT_SOURCES: ReadonlyArray<BrowserImportSourceDefinition> = [
  // Chrome 127+ App-Bound Encryption prevents other processes from reading Windows Chromium cookies.
  chromiumSource({
    id: "chrome",
    name: "Chrome",
    keychainService: "Chrome Safe Storage",
    keychainAccount: "Chrome",
    macSegments: ["Google", "Chrome"],
    linuxSegments: ["google-chrome"],
    linuxSecretApplication: "chrome",
    windowsSegments: ["Google", "Chrome", "User Data"],
  }),
  chromiumSource({
    id: "chromium",
    name: "Chromium",
    keychainService: "Chromium Safe Storage",
    keychainAccount: "Chromium",
    macSegments: ["Chromium"],
    linuxSegments: ["chromium"],
    linuxSecretApplication: "chromium",
  }),
  chromiumSource({
    id: "edge",
    name: "Microsoft Edge",
    keychainService: "Microsoft Edge Safe Storage",
    keychainAccount: "Microsoft Edge",
    macSegments: ["Microsoft Edge"],
    linuxSegments: ["microsoft-edge"],
    linuxSecretApplication: "msedge",
    windowsSegments: ["Microsoft", "Edge", "User Data"],
  }),
  chromiumSource({
    id: "brave",
    name: "Brave",
    keychainService: "Brave Safe Storage",
    keychainAccount: "Brave",
    macSegments: ["BraveSoftware", "Brave-Browser"],
    linuxSegments: ["BraveSoftware", "Brave-Browser"],
    linuxSecretApplication: "brave",
  }),
  chromiumSource({
    id: "vivaldi",
    name: "Vivaldi",
    keychainService: "Vivaldi Safe Storage",
    keychainAccount: "Vivaldi",
    macSegments: ["Vivaldi"],
    linuxSegments: ["vivaldi"],
    // Vivaldi stores its Linux libsecret key under Chrome's application name.
    linuxSecretApplication: "chrome",
  }),
  chromiumSource({
    id: "opera",
    name: "Opera",
    keychainService: "Opera Safe Storage",
    keychainAccount: "Opera",
    macSegments: ["com.operasoftware.Opera"],
    linuxSegments: ["opera"],
    linuxSecretApplication: "opera",
  }),
  chromiumSource({
    id: "arc",
    name: "Arc",
    keychainService: "Arc Safe Storage",
    keychainAccount: "Arc",
    macSegments: ["Arc", "User Data"],
  }),
  chromiumSource({
    id: "dia",
    name: "Dia",
    keychainService: "Dia Safe Storage",
    keychainAccount: "Dia",
    macSegments: ["Dia", "User Data"],
  }),
  chromiumSource({
    id: "ardia",
    name: "Ardia",
    keychainService: "Ardia Safe Storage",
    keychainAccount: "Ardia",
    macSegments: ["com.ardia.browser", "Chromium"],
    linuxSegments: ["ardia"],
    linuxSecretApplication: "ardia",
    linuxSecretApplications: ["ardia", "chromium", "chrome"],
  }),
  chromiumSource({
    id: "helium",
    name: "Helium",
    keychainService: "Helium Storage Key",
    keychainAccount: "Helium",
    macSegments: ["net.imput.helium"],
    linuxSegments: ["net.imput.helium"],
    windowsSegments: ["imput", "Helium", "User Data"],
    // Helium retains Chromium's libsecret application name on Linux.
    linuxSecretApplication: "chromium",
  }),
  chromiumSource({
    id: "egolite",
    name: "ego lite",
    keychainService: "ego safe storage",
    keychainAccount: "ego",
    macSegments: ["Citro Labs", "ego lite"],
  }),
  {
    id: "safari",
    name: "Safari",
    engine: "safari",
    platforms: ["darwin"],
    userDataDirectory: (context) =>
      context.platform === "darwin"
        ? context.path.join(
            context.home,
            "Library",
            "Containers",
            "com.apple.Safari",
            "Data",
            "Library",
            "Cookies",
          )
        : undefined,
  },
  {
    id: "firefox",
    name: "Firefox",
    engine: "firefox",
    platforms: ["darwin", "win32", "linux"],
    userDataDirectory: (context) => {
      if (context.platform === "darwin") return macApplicationSupport(context, "Firefox");
      if (context.platform === "win32") {
        return context.appData
          ? context.path.join(context.appData, "Mozilla", "Firefox")
          : undefined;
      }
      return context.path.join(context.home, ".mozilla", "firefox");
    },
    alternateLinuxRoots: (context) => [
      context.path.join(context.home, "snap", "firefox", "common", ".mozilla", "firefox"),
    ],
  },
  {
    id: "zen",
    name: "Zen",
    engine: "firefox",
    platforms: ["darwin", "win32", "linux"],
    userDataDirectory: (context) => {
      if (context.platform === "darwin") return macApplicationSupport(context, "zen");
      if (context.platform === "win32") {
        return context.appData ? context.path.join(context.appData, "zen") : undefined;
      }
      return context.path.join(context.linuxConfigHome, "zen");
    },
    alternateLinuxRoots: (context) => [
      context.path.join(context.home, ".zen"),
      context.path.join(context.home, ".var", "app", "app.zen_browser.zen", "zen"),
    ],
  },
];

const cookieDatabaseCandidatePaths = (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
  profileDirectory: string,
): ReadonlyArray<string> => {
  const root = definition.userDataDirectory(context);
  if (root === undefined) return [];
  const profilePath = context.path.isAbsolute(profileDirectory)
    ? profileDirectory
    : context.path.join(root, profileDirectory);
  if (definition.engine === "firefox") {
    return [context.path.join(profilePath, "cookies.sqlite")];
  }
  if (definition.engine === "safari") {
    return [context.path.join(profilePath, "Cookies.binarycookies")];
  }
  // Prefer Chromium 96+'s Network/Cookies; upgrades leave the pre-96 Cookies file behind.
  return [
    context.path.join(profilePath, "Network", "Cookies"),
    context.path.join(profilePath, "Cookies"),
  ];
};

// Prefix check on resolved paths preserves case on Windows too (unlike path.win32.relative).
const isWithinRoot = (
  path: Path.Path,
  root: string,
  candidate: string,
  caseInsensitive = false,
): boolean => {
  const resolveCase = (value: string) => (caseInsensitive ? value.toLowerCase() : value);
  const resolvedRoot = resolveCase(path.resolve(root));
  const resolvedCandidate = resolveCase(path.resolve(resolvedRoot, candidate));
  if (resolvedCandidate === resolvedRoot) return true;
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
};

const resolveFileWithinRootIdentity = Effect.fnUntraced(function* (
  root: string,
  candidate: string,
  context: BrowserImportPathContext,
  requirePinnedRoot: boolean,
) {
  const caseInsensitive = context.platform === "win32";
  if (!isWithinRoot(context.path, root, candidate, caseInsensitive)) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.stat(candidate).pipe(
    Effect.map((value) => (value.type === "File" ? value : undefined)),
    Effect.orElseSucceed(() => undefined),
  );
  if (info === undefined) return undefined;
  return yield* Effect.gen(function* () {
    const [realRoot, realCandidate] = yield* Effect.all([
      fileSystem.realPath(root),
      fileSystem.realPath(candidate),
    ]);
    if (requirePinnedRoot && realRoot !== root) return undefined;
    if (!isWithinRoot(context.path, realRoot, realCandidate, caseInsensitive)) {
      return undefined;
    }
    const realInfo = yield* fileSystem
      .stat(realCandidate)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (
      realInfo === undefined ||
      realInfo.dev !== info.dev ||
      Option.getOrUndefined(realInfo.ino) !== Option.getOrUndefined(info.ino)
    ) {
      return undefined;
    }
    return {
      path: realCandidate,
      identity: {
        device: info.dev,
        inode: Option.getOrUndefined(info.ino),
        directory: context.path.dirname(realCandidate),
      } satisfies CookieDatabaseIdentity,
    };
  }).pipe(Effect.orElseSucceed(() => undefined));
});

const resolveFileWithinRoot = (
  root: string,
  candidate: string,
  context: BrowserImportPathContext,
  requirePinnedRoot: boolean,
) =>
  resolveFileWithinRootIdentity(root, candidate, context, requirePinnedRoot).pipe(
    Effect.map((resolved) => resolved?.path),
  );

const isPinnedRootUnchanged = Effect.fnUntraced(function* (root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.realPath(root).pipe(
    Effect.map((realRoot) => realRoot === root),
    Effect.orElseSucceed(() => false),
  );
});

export const resolveChromiumLocalState = Effect.fnUntraced(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
) {
  const root = definition.userDataDirectory(context);
  if (root === undefined) return undefined;
  const candidate = context.path.join(root, "Local State");
  if (!isDiscoveredSource(definition)) return candidate;
  return yield* resolveFileWithinRoot(root, candidate, context, true);
});

export const resolveDiscoveredCookieDatabase = Effect.fnUntraced(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
  profileDirectory: string,
) {
  const root = definition.userDataDirectory(context);
  if (root === undefined) return undefined;
  for (const candidate of cookieDatabaseCandidatePaths(definition, context, profileDirectory)) {
    const resolved = yield* resolveFileWithinRootIdentity(root, candidate, context, true);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
});

export const resolveCookieDatabase = Effect.fnUntraced(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
  profileDirectory: string,
) {
  if (isDiscoveredSource(definition)) {
    return (yield* resolveDiscoveredCookieDatabase(definition, context, profileDirectory))?.path;
  }
  const root = definition.userDataDirectory(context);
  if (root === undefined) return undefined;
  for (const candidate of cookieDatabaseCandidatePaths(definition, context, profileDirectory)) {
    if (yield* databaseFileExists(candidate)) {
      return candidate;
    }
  }
  return undefined;
});

/** Install* sections select defaults, not profiles; only ProfileN blocks describe profiles. */
export function parseFirefoxProfiles(
  ini: string,
  path: Path.Path,
  root: string,
  allowExternalProfiles = true,
  caseInsensitivePaths = false,
): ReadonlyArray<BrowserImportSourceProfile> {
  const profiles: BrowserImportSourceProfile[] = [];
  let current: { name?: string; path?: string; isRelative?: string } | null = null;

  const flush = () => {
    if (current?.path) {
      const candidate = current.path;
      const isRelative = current.isRelative === undefined || current.isRelative === "1";
      const validIsRelative = current.isRelative === undefined || /^[01]$/.test(current.isRelative);
      if (!validIsRelative || candidate.includes("\u0000")) {
        current = null;
        return;
      }

      let directory: string | undefined;
      if (isRelative) {
        if (
          !path.isAbsolute(candidate) &&
          isWithinRoot(path, root, candidate, caseInsensitivePaths)
        ) {
          directory = path.normalize(candidate);
        }
      } else if (
        path.isAbsolute(candidate) &&
        (allowExternalProfiles || isWithinRoot(path, root, candidate, caseInsensitivePaths))
      ) {
        // IsRelative=0 permits custom roots outside Firefox's standard directory for known sources.
        directory = path.normalize(candidate);
      }

      if (directory !== undefined) {
        profiles.push({ directory, name: current.name?.trim() || directory });
      }
    }
    current = null;
  };

  for (const rawLine of ini.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      flush();
      current = /^\[Profile\d+\]$/i.test(line) ? {} : null;
      continue;
    }
    if (!current) continue;
    const separator = line.indexOf("=");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === "name") current.name = value;
    if (key === "path") current.path = value;
    if (key === "isrelative") current.isRelative = value;
  }
  flush();
  return profiles;
}

export const sourcePathContext = Effect.gen(function* () {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = environment.HOME ?? environment.USERPROFILE ?? "";
  const xdgConfigHome = environment.XDG_CONFIG_HOME;
  const linuxConfigHome =
    xdgConfigHome && path.isAbsolute(xdgConfigHome) ? xdgConfigHome : path.join(home, ".config");
  const chromeConfigHome = environment.CHROME_CONFIG_HOME;
  return {
    path,
    platform,
    home,
    linuxConfigHome,
    linuxChromeConfigHome:
      chromeConfigHome && path.isAbsolute(chromeConfigHome) ? chromeConfigHome : linuxConfigHome,
    appData: environment.APPDATA,
    localAppData: environment.LOCALAPPDATA,
  } satisfies BrowserImportPathContext;
});

const LocalState = Schema.Struct({
  browser: Schema.optional(Schema.Unknown),
  profile: Schema.optional(
    Schema.Struct({
      info_cache: Schema.optional(
        Schema.Record(Schema.String, Schema.Struct({ name: Schema.optional(Schema.String) })),
      ),
    }),
  ),
});
const decodeLocalState = Schema.decodeUnknownEffect(Schema.fromJsonString(LocalState));

// Electron writes Local State and info_cache too; only Chrome's browser UI prefs distinguish a browser.
const BROWSER_UI_PREF_KEYS = new Set([
  "first_run_finished",
  "last_redirect_origin",
  "window_placement",
  "pdf_infobar_last_shown",
  "pdf_infobar_times_shown",
  "enabled_labs_experiments",
  "has_seen_welcome_page",
  "default_browser_setting_enabled",
  "show_home_button",
]);

const hasBrowserUiPreferences = (browser: unknown): boolean =>
  typeof browser === "object" &&
  browser !== null &&
  !Array.isArray(browser) &&
  Object.keys(browser).some((key) => BROWSER_UI_PREF_KEYS.has(key));

const isSafeProfileDirectory = (directory: string): boolean =>
  directory.length > 0 &&
  directory !== "." &&
  directory !== ".." &&
  !/[\\/]/.test(directory) &&
  !directory.includes("\u0000");

const CookieCountRow = Schema.Struct({ count: Schema.Number });
const decodeCookieCount = Schema.decodeUnknownEffect(Schema.Array(CookieCountRow));

// Count only default-container cookies because Electron cannot represent Firefox containers.
const countProfileCookies = Effect.fnUntraced(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
  directory: string,
): Effect.fn.Return<number | undefined, never, FileSystem.FileSystem> {
  const database = yield* resolveCookieDatabase(definition, context, directory);
  if (database === undefined) return undefined;
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // readChromiumCookieDatabase imports a razed jar as empty; Firefox has no such reader guard.
    if (definition.engine !== "firefox") {
      const tables =
        yield* sql`select 1 from sqlite_master where type = 'table' and name = 'cookies'`;
      if (tables.length === 0) return 0;
    }
    const rows =
      definition.engine === "firefox"
        ? yield* sql`select count(*) as count from moz_cookies where originAttributes = ''`
        : yield* sql`select count(*) as count from cookies`;
    const [row] = yield* decodeCookieCount(rows);
    return row?.count;
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: database, readonly: true })),
    Effect.orElseSucceed(() => undefined),
  );
});

const withCookieCounts = (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
  profiles: ReadonlyArray<BrowserImportSourceProfile>,
) =>
  Effect.forEach(profiles, (profile) =>
    countProfileCookies(definition, context, profile.directory).pipe(
      Effect.map((cookieCount) =>
        cookieCount === undefined ? profile : { ...profile, cookieCount },
      ),
    ),
  );

const SafariProfileRows = Schema.Array(
  Schema.Struct({ title: Schema.NullOr(Schema.String), external_uuid: Schema.String }),
);
const decodeSafariProfiles = Schema.decodeUnknownEffect(SafariProfileRows);
const isSafariProfileUuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

const listSafariProfiles = Effect.fnUntraced(function* (
  context: BrowserImportPathContext,
  root: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const library = context.path.dirname(root);
  const metadata = context.path.join(library, "Safari", "SafariTabs.db");
  const declared = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* decodeSafariProfiles(
      yield* sql`
      select title, external_uuid from bookmarks
      where parent = 0 and type = 1 and subtype = 2 and deleted = 0
      order by order_index
    `,
    );
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: metadata, readonly: true })),
    Effect.orElseSucceed(() => []),
  );
  const defaultProfile = declared.find((profile) => profile.external_uuid === "DefaultProfile");
  const profiles: Array<BrowserImportSourceProfile> = [
    {
      directory: ".",
      name: defaultProfile ? defaultProfile.title?.trim() || "Personal" : "Safari",
    },
  ];
  const stores = context.path.join(library, "WebKit", "WebsiteDataStore");
  const profileDirectory = (uuid: string) =>
    context.path.join(stores, uuid.toLowerCase(), "Cookies");
  for (const profile of declared) {
    if (!isSafariProfileUuid(profile.external_uuid)) continue;
    profiles.push({
      directory: profileDirectory(profile.external_uuid),
      name: profile.title?.trim() || profile.external_uuid,
    });
  }
  // With readable metadata, avoid resurrecting deleted profiles left on disk.
  if (declared.length === 0) {
    const entries = yield* fileSystem.readDirectoryEntries(stores).pipe(
      Effect.map(directoryCandidateNames),
      Effect.orElseSucceed(() => []),
    );
    for (const entry of entries.filter(isSafariProfileUuid).sort()) {
      const directory = context.path.join(stores, entry, "Cookies");
      if (yield* databaseFileExists(context.path.join(directory, "Cookies.binarycookies"))) {
        profiles.push({ directory, name: entry });
      }
    }
  }
  return profiles;
});

const listSourceProfilesInDirectory = Effect.fnUntraced(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
): Effect.fn.Return<ReadonlyArray<BrowserImportSourceProfile>, never, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = definition.userDataDirectory(context);
  if (root === undefined) return [];

  if (definition.engine === "safari") {
    return yield* listSafariProfiles(context, root);
  }

  if (isDiscoveredSource(definition) && !(yield* isPinnedRootUnchanged(root))) return [];

  if (definition.engine === "firefox") {
    const profilesIniPath = isDiscoveredSource(definition)
      ? yield* resolveFileWithinRoot(root, context.path.join(root, "profiles.ini"), context, true)
      : context.path.join(root, "profiles.ini");
    const declared =
      profilesIniPath === undefined
        ? ([] as ReadonlyArray<BrowserImportSourceProfile>)
        : yield* fileSystem.readFileString(profilesIniPath).pipe(
            Effect.map((ini) =>
              parseFirefoxProfiles(
                ini,
                context.path,
                root,
                !isDiscoveredSource(definition),
                context.platform === "win32",
              ),
            ),
            Effect.orElseSucceed(() => [] as ReadonlyArray<BrowserImportSourceProfile>),
          );
    // Declared profiles may be stale or never launched; scan for unlisted stores if none has a cookie database.
    if (declared.length > 0) {
      const found = yield* Effect.forEach(declared, (profile) =>
        (isDiscoveredSource(definition)
          ? resolveProfileDirectoryWithinRoot(root, profile.directory, context)
          : Effect.succeed(root)
        ).pipe(
          Effect.flatMap((validDirectory) =>
            validDirectory === undefined
              ? Effect.undefined
              : resolveCookieDatabase(definition, context, profile.directory).pipe(
                  Effect.map((database) => (database === undefined ? undefined : profile)),
                ),
          ),
        ),
      );
      const withDatabase = found.filter((profile) => profile !== undefined);
      if (withDatabase.length > 0) {
        return yield* withCookieCounts(definition, context, withDatabase);
      }
    }

    const fallbackDirectory =
      context.platform === "linux" ? root : context.path.join(root, "Profiles");
    const fallbackDirectoryIsSafe =
      !isDiscoveredSource(definition) || (yield* isNonSymlinkDirectory(fallbackDirectory));
    const scanned = fallbackDirectoryIsSafe
      ? yield* fileSystem.readDirectoryEntries(fallbackDirectory).pipe(
          Effect.map(directoryCandidateNames),
          Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
        )
      : [];
    const found = yield* Effect.forEach(scanned, (entry) => {
      const directory = context.platform === "linux" ? entry : context.path.join("Profiles", entry);
      return (
        isDiscoveredSource(definition)
          ? resolveProfileDirectoryWithinRoot(root, directory, context)
          : Effect.succeed(root)
      ).pipe(
        Effect.flatMap((validDirectory) =>
          validDirectory === undefined
            ? Effect.undefined
            : resolveCookieDatabase(definition, context, directory).pipe(
                Effect.map((database) =>
                  database === undefined ? undefined : { directory, name: entry },
                ),
              ),
        ),
      );
    });
    return yield* withCookieCounts(
      definition,
      context,
      found.filter((profile) => profile !== undefined),
    );
  }

  const localStatePath = yield* resolveChromiumLocalState(definition, context);
  const declared =
    localStatePath === undefined
      ? ([] as ReadonlyArray<BrowserImportSourceProfile>)
      : yield* fileSystem.readFileString(localStatePath).pipe(
          Effect.flatMap(decodeLocalState),
          Effect.map((state) => Object.entries(state.profile?.info_cache ?? {})),
          // Browser metadata is user-writable; reject traversal segments before resolving cookie database paths.
          Effect.map((entries) =>
            entries.filter(([directory]) => isSafeProfileDirectory(directory)),
          ),
          Effect.map((entries) =>
            entries.map(([directory, info]) => ({
              directory,
              name: info.name?.trim() || directory,
            })),
          ),
          Effect.orElseSucceed(() => [] as ReadonlyArray<BrowserImportSourceProfile>),
        );
  if (declared.length > 0) {
    if (!isDiscoveredSource(definition)) {
      return yield* withCookieCounts(definition, context, declared);
    }
    const valid = (yield* Effect.forEach(declared, (profile) =>
      resolveProfileDirectoryWithinRoot(root, profile.directory, context).pipe(
        Effect.flatMap((validDirectory) =>
          validDirectory === undefined
            ? Effect.undefined
            : resolveCookieDatabase(definition, context, profile.directory).pipe(
                Effect.map((database) => (database === undefined ? undefined : profile)),
              ),
        ),
      ),
    )).filter((profile) => profile !== undefined);
    return yield* withCookieCounts(definition, context, valid);
  }

  const entries = yield* fileSystem.readDirectoryEntries(root).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
  );
  const found = yield* Effect.forEach(entries.filter(isSafeProfileDirectory), (directory) =>
    (isDiscoveredSource(definition)
      ? resolveProfileDirectoryWithinRoot(root, directory, context)
      : Effect.succeed(root)
    ).pipe(
      Effect.flatMap((validDirectory) =>
        validDirectory === undefined
          ? Effect.undefined
          : resolveCookieDatabase(definition, context, directory).pipe(
              Effect.map((database) =>
                database === undefined ? undefined : { directory, name: directory },
              ),
            ),
      ),
    ),
  );
  return yield* withCookieCounts(
    definition,
    context,
    found.filter((profile) => profile !== undefined),
  );
});

/** Keep alternate-root profile paths absolute so cookie reads and locks use the correct installation. */
export const listSourceProfiles = Effect.fn("BrowserImportSources.listSourceProfiles")(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
): Effect.fn.Return<ReadonlyArray<BrowserImportSourceProfile>, never, FileSystem.FileSystem> {
  if (definition.engine !== "firefox" || context.platform !== "linux") {
    return yield* listSourceProfilesInDirectory(definition, context);
  }

  const root = definition.userDataDirectory(context);
  if (root === undefined) return [];
  const roots = [root, ...(definition.alternateLinuxRoots?.(context) ?? [])];
  const profiles = new Map<string, BrowserImportSourceProfile>();
  for (const directory of roots) {
    const found = yield* listSourceProfilesInDirectory(
      { ...definition, userDataDirectory: () => directory },
      context,
    );
    for (const profile of found) {
      const absolute = context.path.resolve(directory, profile.directory);
      if (!profiles.has(absolute)) {
        profiles.set(absolute, directory === root ? profile : { ...profile, directory: absolute });
      }
    }
  }
  return [...profiles.values()];
});

const databaseFileExists = Effect.fnUntraced(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.stat(path).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
});

/** Windows sharing and lock violations are translated by libuv to `Busy`. */
const isWindowsLockHeldError = (error: PlatformError.PlatformError): boolean =>
  error.reason._tag === "Busy";

/** Windows leaves parent.lock after exit; only opening it for write reveals a live holder as Busy. */
const windowsLockIsHeld = Effect.fnUntraced(function* (lockPath: string) {
  // Permission failures do not prove a running browser owns the lock.
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.open(lockPath, { flag: "r+" }).pipe(
    Effect.as(false),
    Effect.catchIf(isWindowsLockHeldError, () => Effect.succeed(true)),
    Effect.orElseSucceed(() => false),
    Effect.scoped,
  );
});

type WindowsLockProbe = (path: string) => Effect.Effect<boolean, never, FileSystem.FileSystem>;

/** Windows Chromium locks cookie databases without sharing instead of creating POSIX SingletonLock symlinks. */
const windowsChromiumCookiesAreHeld = Effect.fnUntraced(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
  lockIsHeld: WindowsLockProbe = windowsLockIsHeld,
) {
  const profiles = yield* listSourceProfiles(definition, context);
  const held = yield* Effect.forEach(profiles, (profile) =>
    resolveCookieDatabase(definition, context, profile.directory).pipe(
      Effect.flatMap((database) =>
        database === undefined ? Effect.succeed(false) : lockIsHeld(database),
      ),
    ),
  );
  return held.some(Boolean);
});

/**
 * Only Windows blocks a running browser. Elsewhere `snapshotCookieDatabase`
 * reads a live database, including Firefox's exclusively locked one, and
 * Safari writes its jar atomically. Windows reads of a held profile are
 * unverified, so it keeps the quit-first check.
 */
export const isSourceRunning = Effect.fn("BrowserImportSources.isSourceRunning")(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem> {
  if (context.platform !== "win32" || definition.engine === "safari") return false;
  if (definition.engine === "chromium") {
    return yield* windowsChromiumCookiesAreHeld(definition, context);
  }
  const root = definition.userDataDirectory(context);
  if (root === undefined) return false;
  const profiles = yield* listSourceProfiles(definition, context);
  const held = yield* Effect.forEach(profiles, (profile) => {
    const directory = context.path.isAbsolute(profile.directory)
      ? profile.directory
      : context.path.join(root, profile.directory);
    return windowsLockIsHeld(context.path.join(directory, "parent.lock"));
  });
  return held.some(Boolean);
});

/** Require a cookie database; installers create empty directories. Safari stat needs no Full Disk Access. */
export const isSourceInstalled = Effect.fn("BrowserImportSources.isSourceInstalled")(function* (
  definition: BrowserImportSourceDefinition,
  context: BrowserImportPathContext,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem> {
  const profiles = yield* listSourceProfiles(definition, context);
  const found = yield* Effect.forEach(profiles, (profile) =>
    resolveCookieDatabase(definition, context, profile.directory).pipe(
      Effect.map((database) => database !== undefined),
    ),
  );
  return found.some(Boolean);
});

const MAX_NESTED_SCAN_ENTRIES = 64;

// Skip macOS TCC-protected folders, T3 Code itself, and non-browser Chromium containers.
const IGNORED_DISCOVERY_NAMES = new Set([
  "addressbook",
  "apple",
  "caches",
  "callhistorydb",
  "callhistorytransactions",
  "clouddocs",
  "crashdumps",
  "crashreporter",
  "d3dscache",
  "elevateddiagnostics",
  "ebwebview",
  "edgewebview",
  "electron",
  "facetime",
  "fileprovider",
  "icloud",
  "knowledge",
  "logs",
  "mobilesync",
  "node_modules",
  "npm-cache",
  "nuget",
  "packages",
  "pnpm",
  "programs",
  "squirreltemp",
  "syncservices",
  "t3 code",
  "t3 code (beta)",
  "t3 code (nightly)",
  "t3-code",
  "t3code",
  "temp",
  "thunderbird",
  "betterbird",
  "postbox",
  "interlink",
  "ubiquity",
  "webview2",
]);

const GENERIC_SEGMENTS = new Set([
  "browser",
  "chromium",
  "config",
  "data",
  "profile",
  "profiles",
  "user data",
]);
const GENERIC_BUNDLE_TAILS = new Set(["app", "browser", "client", "desktop", "mac", "macos"]);
const REVERSE_DNS_TLDS = new Set(["app", "com", "dev", "io", "net", "org"]);

const shouldSkipDirectoryName = (name: string): boolean => {
  const lower = name.toLowerCase();
  return (
    name.startsWith(".") ||
    lower.startsWith("com.apple.") ||
    lower.startsWith("com.t3tools.") ||
    IGNORED_DISCOVERY_NAMES.has(lower)
  );
};

const stripReverseDns = (segment: string): string => {
  const parts = segment.split(".").filter(Boolean);
  if (parts.length < 3 || !REVERSE_DNS_TLDS.has(parts[0]!.toLowerCase())) return segment;
  const last = parts[parts.length - 1]!;
  return GENERIC_BUNDLE_TAILS.has(last.toLowerCase()) ? parts[parts.length - 2]! : last;
};

function deriveDiscoveredBrowserName(segments: ReadonlyArray<string>): string | undefined {
  const cleaned = segments.map((segment) => segment.trim()).filter(Boolean);
  while (cleaned.length > 1 && GENERIC_SEGMENTS.has(cleaned[cleaned.length - 1]!.toLowerCase())) {
    cleaned.pop();
  }
  const leaf = cleaned[cleaned.length - 1]?.replace(/^\.+/, "");
  if (!leaf) return undefined;
  const name = stripReverseDns(leaf)
    .replace(/[-_]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => (word === word.toLowerCase() ? word[0]!.toUpperCase() + word.slice(1) : word))
    .join(" ");
  return !name || IGNORED_DISCOVERY_NAMES.has(name.toLowerCase()) ? undefined : name;
}

interface ChromiumKeychainMapping {
  readonly service: string;
  readonly account: string;
}

// Only variants whose macOS Keychain coordinates are already known may import without probing.
const DISCOVERED_CHROMIUM_KEYCHAIN_MAPPINGS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly mapping: ChromiumKeychainMapping;
}> = [
  {
    pattern: /^(?:google )?chrome(?:\s|$)/i,
    mapping: { service: "Chrome Safe Storage", account: "Chrome" },
  },
  {
    pattern: /^microsoft edge(?:\s|$)/i,
    mapping: { service: "Microsoft Edge Safe Storage", account: "Microsoft Edge" },
  },
  {
    pattern: /^brave(?:\s|$)/i,
    mapping: { service: "Brave Safe Storage", account: "Brave" },
  },
  {
    pattern: /^vivaldi(?:\s|$)/i,
    mapping: { service: "Vivaldi Safe Storage", account: "Vivaldi" },
  },
  {
    pattern: /^opera(?:\s|$)/i,
    mapping: { service: "Opera Safe Storage", account: "Opera" },
  },
  {
    pattern: /^arc(?:\s|$)/i,
    mapping: { service: "Arc Safe Storage", account: "Arc" },
  },
  {
    pattern: /^helium(?:\s|$)/i,
    mapping: { service: "Helium Storage Key", account: "Helium" },
  },
  {
    pattern: /^chromium(?:\s|$)/i,
    mapping: { service: "Chromium Safe Storage", account: "Chromium" },
  },
  {
    pattern: /^ego lite$/i,
    mapping: { service: "ego safe storage", account: "ego" },
  },
];

function exactDiscoveredChromiumKeychainMapping(name: string): ChromiumKeychainMapping | undefined {
  return DISCOVERED_CHROMIUM_KEYCHAIN_MAPPINGS.find(({ pattern }) => pattern.test(name))?.mapping;
}

const KEYCHAIN_BRAND_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["chrome", "Chrome"],
  ["brave", "Brave"],
  ["edge", "Microsoft Edge"],
  ["microsoft edge", "Microsoft Edge"],
  ["opera", "Opera"],
  ["vivaldi", "Vivaldi"],
];

export function discoveredChromiumKeychainCandidates(
  name: string,
): ReadonlyArray<KeychainCredentialCandidate> {
  const candidates: Array<KeychainCredentialCandidate> = [];
  const seen = new Set<string>();
  const push = (service: string, account: string) => {
    const key = `${service}\0${account}`;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push({ service, account });
    }
  };
  push(`${name} Safe Storage`, name);
  push(`${name} Safe Storage`, "Chrome");
  push(`${name} Storage Key`, name);
  const lower = name.toLowerCase();
  for (const [prefix, brand] of KEYCHAIN_BRAND_PREFIXES) {
    if ((lower === prefix || lower.startsWith(`${prefix} `)) && brand.toLowerCase() !== lower) {
      push(`${brand} Safe Storage`, brand);
    }
  }
  push("Chromium Safe Storage", "Chromium");
  return candidates;
}

// Deduplicate aliases by inode where possible; case-insensitive filesystems can resolve to different spellings.
const rootDedupeKey = Effect.fnUntraced(function* (
  context: BrowserImportPathContext,
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const inodeKey = yield* fileSystem.stat(directory).pipe(
    Effect.map((info) =>
      Option.isSome(info.ino) && info.ino.value > 0n
        ? `ino:${info.dev}:${info.ino.value}`
        : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
  if (inodeKey !== undefined) return inodeKey;
  return yield* fileSystem
    .realPath(directory)
    .pipe(Effect.orElseSucceed(() => context.path.resolve(directory)));
});

const isNonSymlinkDirectory = Effect.fnUntraced(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const isSymlink = yield* fileSystem.readLink(directory).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (isSymlink) return false;
  return yield* fileSystem.stat(directory).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
});

const resolveProfileDirectoryWithinRoot = Effect.fnUntraced(function* (
  root: string,
  directory: string,
  context: BrowserImportPathContext,
) {
  const caseInsensitive = context.platform === "win32";
  const absolute = context.path.isAbsolute(directory)
    ? directory
    : context.path.join(root, directory);
  if (!isWithinRoot(context.path, root, absolute, caseInsensitive)) return undefined;
  if (!(yield* isNonSymlinkDirectory(absolute))) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.all([fileSystem.realPath(root), fileSystem.realPath(absolute)]).pipe(
    Effect.map(([realRoot, realDirectory]) =>
      isWithinRoot(context.path, realRoot, realDirectory, caseInsensitive)
        ? realDirectory
        : undefined,
    ),
    Effect.orElseSucceed(() => undefined),
  );
});

const readSubdirectories = Effect.fnUntraced(function* (
  base: string,
  context: BrowserImportPathContext,
  maxEntries?: number,
  strict = false,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const entries = yield* fileSystem.readDirectory(base).pipe(
    Effect.catchIf(
      (error) => !strict || error.reason._tag === "NotFound",
      () => Effect.succeed([] as ReadonlyArray<string>),
    ),
  );
  const directories: Array<{ readonly name: string; readonly fullPath: string }> = [];
  for (const entry of entries) {
    if (shouldSkipDirectoryName(entry)) continue;
    const fullPath = context.path.join(base, entry);
    if (yield* isNonSymlinkDirectory(fullPath)) {
      directories.push({ name: entry, fullPath });
      if (maxEntries !== undefined && directories.length > maxEntries) return undefined;
    }
  }
  return directories;
});

type RootDetection = "chromium" | "firefox" | undefined;

const detectBrowserEngineAtRoot = Effect.fnUntraced(function* (
  root: string,
  context: BrowserImportPathContext,
  options: {
    readonly allowChromium: boolean;
    readonly allowFirefox: boolean;
  },
): Effect.fn.Return<RootDetection, never, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;

  if (options.allowFirefox) {
    const profilesIniPath = yield* resolveFileWithinRoot(
      root,
      context.path.join(root, "profiles.ini"),
      context,
      false,
    );
    if (profilesIniPath !== undefined) {
      const ini = yield* fileSystem
        .readFileString(profilesIniPath)
        .pipe(Effect.orElseSucceed(() => ""));
      for (const profile of parseFirefoxProfiles(
        ini,
        context.path,
        root,
        false,
        context.platform === "win32",
      )) {
        const directory = context.path.isAbsolute(profile.directory)
          ? profile.directory
          : context.path.join(root, profile.directory);
        if (
          (yield* resolveFileWithinRoot(
            root,
            context.path.join(directory, "cookies.sqlite"),
            context,
            false,
          )) !== undefined
        ) {
          return "firefox";
        }
      }

      const fallbackDirectory =
        context.platform === "linux" ? root : context.path.join(root, "Profiles");
      const entries = (yield* isNonSymlinkDirectory(fallbackDirectory))
        ? yield* fileSystem
            .readDirectory(fallbackDirectory)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>))
        : [];
      for (const entry of entries) {
        const profileDirectory = context.path.join(fallbackDirectory, entry);
        if (!(yield* isNonSymlinkDirectory(profileDirectory))) continue;
        if (
          (yield* resolveFileWithinRoot(
            root,
            context.path.join(profileDirectory, "cookies.sqlite"),
            context,
            false,
          )) !== undefined
        ) {
          return "firefox";
        }
      }
    }
  }

  if (options.allowChromium) {
    const localStatePath = yield* resolveFileWithinRoot(
      root,
      context.path.join(root, "Local State"),
      context,
      false,
    );
    if (localStatePath !== undefined) {
      const state = yield* fileSystem.readFileString(localStatePath).pipe(
        Effect.flatMap(decodeLocalState),
        Effect.orElseSucceed(() => undefined),
      );
      // Electron embeds Chromium but does not carry Chrome's browser UI prefs.
      if (!hasBrowserUiPreferences(state?.browser)) return undefined;
      const profileDirectories = Object.keys(state?.profile?.info_cache ?? {}).filter(
        isSafeProfileDirectory,
      );
      for (const directory of profileDirectories) {
        for (const database of [
          context.path.join(root, directory, "Network", "Cookies"),
          context.path.join(root, directory, "Cookies"),
        ]) {
          if ((yield* resolveFileWithinRoot(root, database, context, false)) !== undefined) {
            return "chromium";
          }
        }
      }
    }
  }

  return undefined;
});

const windowsChromiumRootUsesAppBoundEncryption = Effect.fnUntraced(function* (
  root: string,
  context: BrowserImportPathContext,
) {
  if (context.platform !== "win32") return false;
  const localStatePath = yield* resolveFileWithinRoot(
    root,
    context.path.join(root, "Local State"),
    context,
    false,
  );
  if (localStatePath === undefined) return true;
  const fileSystem = yield* FileSystem.FileSystem;
  const contents = yield* fileSystem
    .readFileString(localStatePath)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (contents === undefined) return true;
  return yield* windowsLocalStateUsesAppBoundEncryption(contents).pipe(
    Effect.orElseSucceed(() => true),
  );
});

interface DiscoveredCandidate {
  readonly engine: "chromium" | "firefox";
  readonly root: string;
  readonly segments: ReadonlyArray<string>;
}

const scanBaseDirectory = Effect.fnUntraced(function* (
  base: string,
  context: BrowserImportPathContext,
  knownRoots: ReadonlySet<string>,
  seenRoots: Set<string>,
  options: {
    readonly allowChromium: boolean;
    readonly allowFirefox: boolean;
    readonly checkUserDataSubdirectory?: boolean;
  },
): Effect.fn.Return<
  ReadonlyArray<DiscoveredCandidate>,
  PlatformError.PlatformError,
  FileSystem.FileSystem
> {
  const candidates: Array<DiscoveredCandidate> = [];
  const tryRoot = Effect.fnUntraced(function* (
    root: string,
    segments: ReadonlyArray<string>,
  ): Effect.fn.Return<boolean, never, FileSystem.FileSystem> {
    const key = yield* rootDedupeKey(context, root);
    if (knownRoots.has(key) || seenRoots.has(key)) return true;
    const detected = yield* detectBrowserEngineAtRoot(root, context, options);
    if (detected === undefined) return false;
    seenRoots.add(key);
    if (
      detected === "chromium" &&
      (yield* windowsChromiumRootUsesAppBoundEncryption(root, context))
    ) {
      return true;
    }
    if (
      (detected === "chromium" && !options.allowChromium) ||
      (detected === "firefox" && !options.allowFirefox)
    ) {
      return true;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const canonicalRoot = yield* fileSystem
      .realPath(root)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (canonicalRoot !== undefined) {
      candidates.push({ engine: detected, root: canonicalRoot, segments });
    }
    return true;
  });

  // A missing browser-data root is empty, but an unreadable one must surface as a failed scan.
  const level1 = (yield* readSubdirectories(base, context, undefined, true)) ?? [];
  for (const directory of level1) {
    if (yield* tryRoot(directory.fullPath, [directory.name])) continue;
    const level2 = yield* readSubdirectories(directory.fullPath, context, MAX_NESTED_SCAN_ENTRIES);
    if (level2 === undefined) continue;
    for (const nested of level2) {
      if (yield* tryRoot(nested.fullPath, [directory.name, nested.name])) continue;
      if (options.checkUserDataSubdirectory) {
        const userData = context.path.join(nested.fullPath, "User Data");
        if (yield* isNonSymlinkDirectory(userData)) {
          yield* tryRoot(userData, [directory.name, nested.name, "User Data"]);
        }
      }
    }
  }
  return candidates;
});

/** Return known sources followed by explicitly scanned, unlisted Chromium and Firefox sources. */
export const discoverBrowserImportSources = Effect.fn(
  "BrowserImportSources.discoverBrowserImportSources",
)(function* (
  context: BrowserImportPathContext,
): Effect.fn.Return<
  ReadonlyArray<BrowserImportSourceDefinition>,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Digest.Digest
> {
  if (
    (context.platform !== "darwin" && context.platform !== "win32") ||
    (context.platform === "darwin" && !context.home)
  ) {
    return BROWSER_IMPORT_SOURCES;
  }

  const knownRoots = new Set<string>();
  for (const source of BROWSER_IMPORT_SOURCES) {
    const root = source.userDataDirectory(context);
    if (root !== undefined) knownRoots.add(yield* rootDedupeKey(context, root));
  }
  if (context.platform === "darwin") {
    // Once the current Ardia install can import, hide its migrated legacy root from discovery.
    const ardia = BROWSER_IMPORT_SOURCES.find((source) => source.id === "ardia");
    if (ardia !== undefined && (yield* isSourceInstalled(ardia, context))) {
      const legacyArdiaRoot = macApplicationSupport(context, "Ardia", "Chromium");
      if (yield* isNonSymlinkDirectory(legacyArdiaRoot)) {
        knownRoots.add(yield* rootDedupeKey(context, legacyArdiaRoot));
      }
    }
  }

  const seenRoots = new Set<string>();
  const candidates: Array<DiscoveredCandidate> = [];
  if (context.platform === "darwin") {
    candidates.push(
      ...(yield* scanBaseDirectory(macApplicationSupport(context), context, knownRoots, seenRoots, {
        allowChromium: true,
        allowFirefox: true,
        checkUserDataSubdirectory: true,
      })),
    );
  } else {
    if (context.appData) {
      candidates.push(
        ...(yield* scanBaseDirectory(context.appData, context, knownRoots, seenRoots, {
          allowChromium: false,
          allowFirefox: true,
        })),
      );
    }
    if (context.localAppData) {
      candidates.push(
        ...(yield* scanBaseDirectory(context.localAppData, context, knownRoots, seenRoots, {
          allowChromium: true,
          allowFirefox: false,
          checkUserDataSubdirectory: true,
        })),
      );
    }
  }
  const digest = yield* Digest.Digest;
  const discovered: Array<BrowserImportSourceDefinition> = [];
  for (const candidate of candidates) {
    const name = deriveDiscoveredBrowserName(candidate.segments);
    if (name === undefined) continue;
    const hashed = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(`${candidate.engine}\0${candidate.root}`))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (hashed === undefined) continue;
    const id: BrowserImportSourceId = `discovered:${candidate.engine}:${Hex.encode(hashed).slice(0, 16)}`;
    if (candidate.engine === "firefox") {
      discovered.push({
        id,
        name,
        engine: "firefox",
        platforms: [context.platform],
        userDataDirectory: () => candidate.root,
      });
      continue;
    }
    // Exact mappings stay single-candidate; other forks probe the bounded product-name set.
    const exact = exactDiscoveredChromiumKeychainMapping(name);
    const keychainCandidates = exact ? [exact] : discoveredChromiumKeychainCandidates(name);
    discovered.push({
      id,
      name,
      engine: "chromium",
      platforms: [context.platform],
      userDataDirectory: () => candidate.root,
      keychainService: keychainCandidates[0]!.service,
      keychainAccount: keychainCandidates[0]!.account,
      keychainCandidates,
    });
  }
  discovered.sort(
    (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
  );
  return [...BROWSER_IMPORT_SOURCES, ...discovered];
});
