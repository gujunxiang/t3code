import { describe, expect, it } from "vite-plus/test";
import type { BrowserImportSource } from "@t3tools/contracts/browserImport";

import {
  formatProfileCount,
  initialTargetSelection,
  initialWizardStep,
  isRetryableReason,
  requestBrowserImportSources,
  requestBrowserImportSourcesScan,
  refreshedSourceProfileDirectory,
  refreshedSourceStep,
} from "./browserImportWizard.logic";

const source = (over: Partial<BrowserImportSource> = {}): BrowserImportSource => ({
  id: "helium",
  name: "Helium",
  profiles: [{ directory: "Default", name: "You" }],
  ...over,
});

describe("refreshedSourceProfileDirectory", () => {
  const refreshed = source({
    profiles: [
      { directory: "Default", name: "Personal" },
      { directory: "Profile 2", name: "Work" },
    ],
  });

  it("preserves a selected non-first profile after the browser quits", () => {
    expect(refreshedSourceProfileDirectory("Profile 2", refreshed)).toBe("Profile 2");
  });
});

describe("initialTargetSelection", () => {
  const profiles = [
    { id: "default", name: "Default" },
    { id: "work", name: "Work" },
  ];

  it("prefers the default profile for a remote import", () => {
    expect(initialTargetSelection(true, profiles, "work")).toEqual({
      kind: "existing",
      profileId: "work",
    });
  });

  it("falls back to a new profile when no default is known", () => {
    expect(initialTargetSelection(true, profiles)).toEqual({ kind: "new" });
  });
});

describe("discovered browser sources", () => {
  const discovered = source({
    id: "discovered:chromium:0123456789abcdef",
    name: "Chrome Canary",
    profiles: [{ directory: "Profile 1", name: "Canary", cookieCount: 7 }],
  });

  it("opens the existing configure step for a scanned source", () => {
    expect(initialWizardStep(discovered)).toEqual({ step: "configure" });
  });

  it("blocks a discovered source that expired from the session cache", () => {
    expect(refreshedSourceStep(undefined)).toEqual({
      step: "blocked",
      reason: "unknownSource",
    });
  });

  it("keeps the selected discovered profile after a refresh", () => {
    expect(refreshedSourceProfileDirectory("Profile 1", discovered)).toBe("Profile 1");
  });

  it("formats profile counts for the import menu", () => {
    expect(formatProfileCount(1)).toBe("1 profile");
    expect(formatProfileCount(2)).toBe("2 profiles");
  });
});

describe("app-bound browser sources", () => {
  const sourceWithReason = source({
    profiles: [],
    unavailable: "appBoundEncryption",
  });

  it("opens a blocked step that explains the Windows encryption boundary", () => {
    expect(initialWizardStep(sourceWithReason)).toEqual({
      step: "blocked",
      reason: "appBoundEncryption",
    });
  });

  it("cannot be retried", () => {
    expect(isRetryableReason("appBoundEncryption")).toBe(false);
  });
});

it("requests discovered sources only when the scan action is explicit", async () => {
  const requests: Array<{ readonly scan?: boolean } | undefined> = [];
  const bridge = {
    listBrowserImportSources: async (input?: { readonly scan?: boolean }) => {
      requests.push(input);
      return [] as ReadonlyArray<BrowserImportSource>;
    },
  };

  await requestBrowserImportSources(bridge);
  await requestBrowserImportSourcesScan(bridge);

  expect(requests).toEqual([undefined, { scan: true }]);
});
