import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { resolveProviderProcessMode, withProviderProcessMode } from "./providerProcessMode";

const provider = (driver: string) => ({ driver: ProviderDriverKind.make(driver) });

describe("resolveProviderProcessMode", () => {
  it("defaults Kiro to per-thread and reads shared mode", () => {
    expect(resolveProviderProcessMode(provider("kiro"), undefined)).toBe("per-thread");
    expect(resolveProviderProcessMode(provider("kiro"), { processMode: "shared" })).toBe("shared");
    expect(resolveProviderProcessMode(provider("kiro"), { processMode: "per-thread" })).toBe(
      "per-thread",
    );
  });

  it("only exposes Copilot's process mode for the registry Copilot agent", () => {
    expect(
      resolveProviderProcessMode(provider("acpRegistry"), {
        agentId: "github-copilot-cli",
        processMode: "shared",
      }),
    ).toBe("shared");
    expect(
      resolveProviderProcessMode(provider("acpRegistry"), { agentId: "other-agent" }),
    ).toBeNull();
    expect(resolveProviderProcessMode(provider("codex"), { processMode: "shared" })).toBeNull();
  });
});

describe("withProviderProcessMode", () => {
  it("keeps the rest of the instance config", () => {
    expect(
      withProviderProcessMode(
        { agentId: "github-copilot-cli", commandPath: "/opt/copilot" },
        "shared",
      ),
    ).toEqual({
      agentId: "github-copilot-cli",
      commandPath: "/opt/copilot",
      processMode: "shared",
    });
  });
});
