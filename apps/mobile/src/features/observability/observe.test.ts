import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const observe = vi.hoisted(() => ({
  configure: vi.fn(),
  dispatchEvents: vi.fn(async () => {}),
  reportError: vi.fn(),
}));
const loadPreferences = vi.hoisted(() => vi.fn());

vi.mock("expo-observe", () => ({ Observe: observe }));
vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {
        relay: { url: "https://relay.example.test" },
        appVariant: "test",
      },
    },
  },
}));
vi.mock("../../persistence/imperative", () => ({ loadPreferences }));

beforeEach(() => {
  vi.resetModules();
  observe.configure.mockClear();
  observe.dispatchEvents.mockClear();
  loadPreferences.mockReset();
  vi.stubGlobal("__DEV__", true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps dispatching off unless the stored preference is true", async () => {
  loadPreferences.mockResolvedValue({});
  await import("./observe");

  expect(observe.configure).toHaveBeenCalledWith(
    expect.objectContaining({ dispatchingEnabled: false }),
  );
  await vi.waitFor(() => expect(loadPreferences).toHaveBeenCalled());
  expect(observe.configure).toHaveBeenLastCalledWith(
    expect.objectContaining({ dispatchingEnabled: false }),
  );
  expect(observe.dispatchEvents).not.toHaveBeenCalled();
});

it("starts dispatching only after an explicit opt-in", async () => {
  loadPreferences.mockResolvedValue({ crashReportsEnabled: true });
  await import("./observe");

  await vi.waitFor(() =>
    expect(observe.configure).toHaveBeenLastCalledWith(
      expect.objectContaining({ dispatchingEnabled: true }),
    ),
  );
  expect(observe.dispatchEvents).toHaveBeenCalledOnce();
});
