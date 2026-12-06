import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { KiroSettings } from "./settings.ts";

const decodeSettings = Schema.decodeUnknownSync(KiroSettings);

describe("KiroSettings process mode", () => {
  it("defaults new and existing instances to per-thread", () => {
    expect(decodeSettings({}).processMode).toBe("per-thread");
    expect(
      decodeSettings({
        enabled: true,
        binaryPath: "/opt/kiro/bin/kiro-cli",
        customModels: [],
      }).processMode,
    ).toBe("per-thread");
  });

  it("decodes an explicitly shared instance", () => {
    expect(
      decodeSettings({
        enabled: true,
        processMode: "shared",
      }).processMode,
    ).toBe("shared");
  });

  it("rejects an unknown process mode", () => {
    expect(() => decodeSettings({ processMode: "parallel" })).toThrow();
  });
});
