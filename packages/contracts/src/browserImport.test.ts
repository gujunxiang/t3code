import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  BrowserImportCookiesPayload,
  BrowserImportSource,
  BrowserImportSourceId,
  BrowserImportUnavailableReason,
  BROWSER_IMPORT_FAILURE_COPY,
  DesktopPreviewImportCookiesInputSchema,
  DesktopPreviewListBrowserImportSourcesInputSchema,
} from "./browserImport.ts";

const decodeSourceId = Schema.decodeUnknownSync(BrowserImportSourceId);
const decodeListInput = Schema.decodeUnknownSync(DesktopPreviewListBrowserImportSourcesInputSchema);
const decodeImportInput = Schema.decodeUnknownSync(DesktopPreviewImportCookiesInputSchema);
const decodeUnavailableReason = Schema.decodeUnknownSync(BrowserImportUnavailableReason);
const decodeSource = Schema.decodeUnknownSync(BrowserImportSource);
const decodePayload = Schema.decodeUnknownSync(BrowserImportCookiesPayload);

describe("browser import discovery contracts", () => {
  it("accepts known and opaque discovered Chromium and Firefox source IDs", () => {
    for (const sourceId of ["chrome", "dia", "ardia"] as const) {
      expect(decodeSourceId(sourceId)).toBe(sourceId);
    }
    expect(decodeSourceId("discovered:chromium:0123456789abcdef")).toBe(
      "discovered:chromium:0123456789abcdef",
    );
    expect(decodeSourceId("discovered:firefox:0123456789abcdef")).toBe(
      "discovered:firefox:0123456789abcdef",
    );
  });

  it("rejects malformed, path-shaped, and unsupported discovered source IDs", () => {
    for (const sourceId of [
      "discovered:chromium:0123",
      "discovered:chromium:0123456789abcdeg",
      "discovered:firefox:0123456789abcdeg",
      "discovered:safari:0123456789abcdef",
      "discovered:chromium:../../outside",
      "/Library/Application Support/Chrome",
    ]) {
      expect(() => decodeSourceId(sourceId)).toThrow();
    }
  });

  it("makes scanning an explicit optional list request", () => {
    expect(decodeListInput(undefined)).toBeUndefined();
    expect(decodeListInput({})).toEqual({});
    expect(decodeListInput({ scan: true })).toEqual({ scan: true });
    expect(() => decodeListInput({ scan: "yes" })).toThrow();
  });

  it("accepts a discovered source in the import IPC payload", () => {
    for (const sourceId of [
      "discovered:chromium:0123456789abcdef",
      "discovered:firefox:0123456789abcdef",
    ]) {
      expect(
        decodeImportInput({
          environmentId: "env1",
          sourceId,
          sourceProfileDirectory: "Default",
          targetProfileId: "default",
        }),
      ).toEqual({
        environmentId: "env1",
        sourceId,
        sourceProfileDirectory: "Default",
        targetProfileId: "default",
      });
    }
  });

  it("round-trips cookies for a server browser import", () => {
    expect(
      decodePayload({
        cookies: [
          {
            url: "https://github.com/",
            name: "user_session",
            value: "secret",
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "lax",
          },
        ],
        skipped: 2,
        skippedDomains: ["example.com"],
      }),
    ).toEqual({
      cookies: [
        {
          url: "https://github.com/",
          name: "user_session",
          value: "secret",
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax",
        },
      ],
      skipped: 2,
      skippedDomains: ["example.com"],
    });
    expect(BROWSER_IMPORT_FAILURE_COPY.serverUnavailable).toContain("server browser");
  });

  it("exposes app-bound encryption in source listings and failure copy", () => {
    expect(decodeUnavailableReason("appBoundEncryption")).toBe("appBoundEncryption");
    expect(BROWSER_IMPORT_FAILURE_COPY.appBoundEncryption).toContain(
      "Windows App-Bound Encryption",
    );
    expect(
      decodeSource({
        id: "chrome",
        name: "Chrome",
        profiles: [],
        unavailable: "appBoundEncryption",
      }),
    ).toEqual({
      id: "chrome",
      name: "Chrome",
      profiles: [],
      unavailable: "appBoundEncryption",
    });
  });
});
