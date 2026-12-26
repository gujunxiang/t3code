import type { ServerProvider } from "@t3tools/contracts/server";

export type ProviderProcessMode = "per-thread" | "shared";

function configRecord(config: unknown): Record<string, unknown> {
  return config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};
}

/**
 * The process mode a provider instance exposes in Settings. Mirrors the `processMode` field's
 * visibility in the provider settings schemas: Kiro always, Copilot only for the registry agent.
 */
export function resolveProviderProcessMode(
  provider: Pick<ServerProvider, "driver">,
  config: unknown,
): ProviderProcessMode | null {
  const value = configRecord(config);
  if (provider.driver === "kiro") {
    return value.processMode === "shared" ? "shared" : "per-thread";
  }
  if (provider.driver === "acpRegistry" && value.agentId === "github-copilot-cli") {
    return value.processMode === "shared" ? "shared" : "per-thread";
  }
  return null;
}

export function withProviderProcessMode(
  config: unknown,
  mode: ProviderProcessMode,
): Record<string, unknown> {
  return { ...configRecord(config), processMode: mode };
}
