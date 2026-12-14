import * as Schema from "effect/Schema";
import { NonBlankString, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BrowserProfileId } from "./browserProfile.ts";

const BROWSER_IMPORT_SOURCE_IDS = [
  "chrome",
  "chromium",
  "edge",
  "brave",
  "vivaldi",
  "opera",
  "arc",
  "dia",
  "ardia",
  "helium",
  "egolite",
  "firefox",
  "zen",
  "safari",
] as const;

const DISCOVERED_BROWSER_SOURCE_ID_PATTERN = /^discovered:(chromium|firefox):[0-9a-f]{16}$/;

export const BrowserImportSourceId = Schema.Union([
  Schema.Literals(BROWSER_IMPORT_SOURCE_IDS),
  Schema.String.check(Schema.isPattern(DISCOVERED_BROWSER_SOURCE_ID_PATTERN)),
]);
export type BrowserImportSourceId = typeof BrowserImportSourceId.Type;

export const BrowserImportUnavailableReason = Schema.Literals([
  "notInstalled",
  "needsKeychainApproval",
  "keychainItemMissing",
  "needsFullDiskAccess",
  "browserRunning",
  "appBoundEncryption",
  "unsupportedPlatform",
]);
export type BrowserImportUnavailableReason = typeof BrowserImportUnavailableReason.Type;

export const BrowserImportFailureReason = Schema.Literals([
  ...BrowserImportUnavailableReason.literals,
  "keychainUnavailable",
  "keyMismatch",
  "unknownSource",
  "unknownSourceProfile",
  "serverUnavailable",
  "sessionUnavailable",
  "profileNotSaved",
  "profileLimitReached",
  "readFailed",
]);
export type BrowserImportFailureReason = typeof BrowserImportFailureReason.Type;

export const BrowserImportSourceProfile = Schema.Struct({
  directory: NonBlankString,
  name: TrimmedNonEmptyString,
  cookieCount: Schema.optional(Schema.Int),
});
export type BrowserImportSourceProfile = typeof BrowserImportSourceProfile.Type;

export const BrowserImportSource = Schema.Struct({
  id: BrowserImportSourceId,
  name: TrimmedNonEmptyString,
  profiles: Schema.Array(BrowserImportSourceProfile),
  unavailable: Schema.optional(BrowserImportUnavailableReason),
});
export type BrowserImportSource = typeof BrowserImportSource.Type;

export const BrowserImportInput = Schema.Struct({
  sourceId: BrowserImportSourceId,
  sourceProfileDirectory: NonBlankString,
  targetProfileId: BrowserProfileId,
});
export type BrowserImportInput = typeof BrowserImportInput.Type;

export const DesktopPreviewListBrowserImportSourcesInputSchema = Schema.UndefinedOr(
  Schema.Struct({
    scan: Schema.optional(Schema.Boolean),
  }),
);
export type DesktopPreviewListBrowserImportSourcesInput =
  typeof DesktopPreviewListBrowserImportSourcesInputSchema.Type;

export const DesktopPreviewImportCookiesInputSchema = Schema.Struct({
  environmentId: TrimmedNonEmptyString,
  sourceId: BrowserImportSourceId,
  sourceProfileDirectory: NonBlankString,
  targetProfileId: BrowserProfileId,
});

export const DesktopPreviewReadImportCookiesInputSchema = Schema.Struct({
  sourceId: BrowserImportSourceId,
  sourceProfileDirectory: NonBlankString,
});
export type DesktopPreviewReadImportCookiesInput =
  typeof DesktopPreviewReadImportCookiesInputSchema.Type;

const CookieUrl = NonBlankString.check(Schema.isMaxLength(2_048));
const CookieName = Schema.String.check(Schema.isMaxLength(1_024));
const CookieValue = Schema.String.check(Schema.isMaxLength(16_384));
const CookieDomain = NonBlankString.check(Schema.isMaxLength(1_024));
const CookiePath = Schema.String.check(Schema.isMaxLength(1_024));
export const BROWSER_IMPORT_COOKIE_MAX_ITEMS = 10_000;

/** The shape both Electron's cookie store and Playwright's `addCookies` accept. */
export const BrowserImportCookie = Schema.Struct({
  url: CookieUrl,
  name: CookieName,
  value: CookieValue,
  domain: Schema.optional(CookieDomain),
  path: CookiePath,
  secure: Schema.Boolean,
  httpOnly: Schema.Boolean,
  expirationDate: Schema.optional(Schema.Number),
  sameSite: Schema.Literals(["unspecified", "no_restriction", "lax", "strict"]),
});
export type BrowserImportCookie = typeof BrowserImportCookie.Type;

export const BrowserImportCookiesPayload = Schema.Struct({
  cookies: Schema.Array(BrowserImportCookie).check(
    Schema.isMaxLength(BROWSER_IMPORT_COOKIE_MAX_ITEMS),
  ),
  skipped: Schema.Int,
  skippedDomains: Schema.Array(Schema.String),
});
export type BrowserImportCookiesPayload = typeof BrowserImportCookiesPayload.Type;

export const BrowserImportResult = Schema.Struct({
  imported: Schema.Int,
  skipped: Schema.Int,
  skippedDomains: Schema.Array(Schema.String),
});
export type BrowserImportResult = typeof BrowserImportResult.Type;

const BROWSER_IMPORT_UNAVAILABLE_COPY: Readonly<Record<BrowserImportUnavailableReason, string>> = {
  notInstalled: "Not installed on this machine.",
  needsKeychainApproval: "Needs Keychain access to read its cookies.",
  keychainItemMissing:
    "No encryption key in your Keychain. Sign in to that browser once, then retry.",
  needsFullDiskAccess:
    "Give T3 Code Full Disk Access in System Settings → Privacy & Security, then retry.",
  browserRunning: "Quit the browser first so its cookie database can be read.",
  appBoundEncryption:
    "Windows App-Bound Encryption prevents T3 Code from decrypting this browser's cookies.",
  unsupportedPlatform: "Importing from this browser isn't possible on this platform.",
};

export const BROWSER_IMPORT_FAILURE_COPY: Readonly<Record<BrowserImportFailureReason, string>> = {
  ...BROWSER_IMPORT_UNAVAILABLE_COPY,
  keychainUnavailable:
    "The system keyring could not be accessed. Make sure your desktop keyring is running and unlocked, then retry.",
  keyMismatch:
    "T3 Code found browser encryption keys, but none could decrypt its cookies. Sign in to that browser again, then retry.",
  unknownSource: "That browser is no longer available to import from.",
  unknownSourceProfile: "That browser profile no longer exists.",
  serverUnavailable:
    "The environment's server browser could not accept these cookies. Update that environment, then retry.",
  sessionUnavailable: "The target profile could not be opened.",
  profileNotSaved: "The cookies were imported, but the new profile couldn't be saved. Try again.",
  profileLimitReached:
    "You've reached the profile limit. Delete a profile or import into an existing one.",
  readFailed: "The browser's cookie database could not be read.",
};
