import { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { activeThreadCloudSession } from "./threadCloudSession";

describe("activeThreadCloudSession", () => {
  it("reads the active provider thread's cloud target and web URL", () => {
    expect(
      activeThreadCloudSession({
        thread: { activeProviderThreadId: ProviderThreadId.make("active") },
        providerThreads: [
          { id: ProviderThreadId.make("stale"), nativeMetadata: null },
          {
            id: ProviderThreadId.make("active"),
            nativeMetadata: {
              executionTarget: "cloud-sandbox",
              webUrl: "https://app.kiro.dev/session/123",
            },
          },
        ],
      }),
    ).toEqual({
      executionTarget: "cloud-sandbox",
      webUrl: "https://app.kiro.dev/session/123",
    });
  });

  it("does not treat local threads as cloud sessions", () => {
    expect(
      activeThreadCloudSession({
        thread: { activeProviderThreadId: ProviderThreadId.make("active") },
        providerThreads: [{ id: ProviderThreadId.make("active"), nativeMetadata: null }],
      }),
    ).toBeNull();
  });
});
