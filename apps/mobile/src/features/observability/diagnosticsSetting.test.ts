import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("../../persistence/imperative", () => ({
  loadPreferences: async () => ({}),
}));

afterEach(() => {
  vi.resetModules();
});

it("treats only an explicit true as enabled", async () => {
  const { connectionTracesEnabled, connectionTracesEnabledPreference } =
    await import("./diagnosticsSetting");

  expect(connectionTracesEnabledPreference(undefined)).toBe(false);
  expect(connectionTracesEnabledPreference(false)).toBe(false);
  expect(connectionTracesEnabledPreference(true)).toBe(true);
  expect(connectionTracesEnabled()).toBe(false);
});
