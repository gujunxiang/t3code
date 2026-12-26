// oxlint-disable effecttsgo/node-builtin-import -- expected PBKDF2 fixture value
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { beforeEach, vi } from "vite-plus/test";

import {
  resolveChromiumKeys,
  unwrapWindowsDpapiKey,
  windowsLocalStateUsesAppBoundEncryption,
} from "./ChromiumKeys.ts";
import { LinuxBrowserSecretPath } from "./LinuxBrowserSecret.ts";
import { BROWSER_IMPORT_SOURCES } from "./Sources.ts";

const { getPassword, constructed } = vi.hoisted(() => ({
  getPassword: vi.fn<() => Promise<string | undefined>>(),
  constructed: [] as Array<readonly [service: string, account: string]>,
}));

vi.mock("@napi-rs/keyring", () => ({
  Entry: class {
    getPassword() {
      throw new Error("synchronous keychain read");
    }
  },
  AsyncEntry: class {
    constructor(service: string, account: string) {
      constructed.push([service, account]);
    }
    getPassword = getPassword;
  },
}));

beforeEach(() => {
  getPassword.mockReset();
  constructed.length = 0;
});

type CapturedCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: {
    readonly stdin?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  };
};

const layerHelper = (input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly stdoutStream?: Stream.Stream<Uint8Array>;
  readonly stderrStream?: Stream.Stream<Uint8Array>;
  readonly exitCode?: number;
  readonly spawnError?: PlatformError.PlatformError;
  readonly capture?: (command: CapturedCommand) => void;
  readonly respond?: (command: CapturedCommand) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
  };
}) =>
  Layer.merge(
    Layer.succeed(LinuxBrowserSecretPath, "/bundled/browser-secret/t3-browser-secret"),
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (input.spawnError) return Effect.fail(input.spawnError);
        const captured = command as CapturedCommand;
        input.capture?.(captured);
        const response = input.respond?.(captured);
        const exitCode = response?.exitCode ?? input.exitCode ?? 0;
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(exitCode),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout:
              input.stdoutStream ??
              Stream.encodeText(Stream.make(response?.stdout ?? input.stdout ?? "")),
            stderr:
              input.stderrStream ??
              Stream.encodeText(Stream.make(response?.stderr ?? input.stderr ?? "")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      }),
    ),
  );

describe("macOS Chromium secrets", () => {
  const request = {
    platform: "darwin",
    keychainService: "Chrome Safe Storage",
    keychainAccount: "Chrome",
    linuxSecretApplication: undefined,
  } as const;
  const layerNoProcesses = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("must not spawn")),
  );

  it.effect("continues past missing candidates and uses the first readable key", () =>
    Effect.gen(function* () {
      getPassword.mockResolvedValueOnce(undefined).mockResolvedValueOnce("macos-secret");
      const keys = yield* resolveChromiumKeys({
        ...request,
        keychainCandidates: [
          { service: "Comet Safe Storage", account: "Comet" },
          { service: "Chrome Safe Storage", account: "Chrome" },
          { service: "Chromium Safe Storage", account: "Chromium" },
        ],
      });
      expect(keys.cbcV10?.toString("hex")).toBe("3df7306fb1eac353289565a2f6b64f74");
      expect(constructed).toEqual([
        ["Comet Safe Storage", "Comet"],
        ["Chrome Safe Storage", "Chrome"],
      ]);
    }).pipe(Effect.provide(layerNoProcesses)),
  );

  it.effect("stops probing immediately when the Keychain denies access", () =>
    Effect.gen(function* () {
      getPassword.mockRejectedValueOnce(new Error("User denied access"));
      const error = yield* resolveChromiumKeys({
        ...request,
        keychainCandidates: [
          { service: "Comet Safe Storage", account: "Comet" },
          { service: "Chromium Safe Storage", account: "Chromium" },
        ],
      }).pipe(Effect.flip);
      expect(error.reason).toBe("needsKeychainApproval");
      expect(constructed).toEqual([["Comet Safe Storage", "Comet"]]);
    }).pipe(Effect.provide(layerNoProcesses)),
  );

  it.effect("selects the candidate that decrypts the database, not the first readable one", () =>
    Effect.gen(function* () {
      getPassword.mockResolvedValueOnce("wrong-secret").mockResolvedValueOnce("macos-secret");
      const acceptedHex = "3df7306fb1eac353289565a2f6b64f74";
      const keys = yield* resolveChromiumKeys(
        {
          ...request,
          keychainCandidates: [
            { service: "Comet Safe Storage", account: "Comet" },
            { service: "Chrome Safe Storage", account: "Chrome" },
          ],
        },
        (candidate) =>
          Effect.succeed({
            accepted: candidate.cbcV10?.toString("hex") === acceptedHex,
            score: candidate.cbcV10?.toString("hex") === acceptedHex ? 1 : 0,
          }),
      );
      expect(keys.cbcV10?.toString("hex")).toBe(acceptedHex);
      expect(constructed).toEqual([
        ["Comet Safe Storage", "Comet"],
        ["Chrome Safe Storage", "Chrome"],
      ]);
    }).pipe(Effect.provide(layerNoProcesses)),
  );

  it.effect("returns an exact single candidate without scoring it", () =>
    Effect.gen(function* () {
      getPassword.mockResolvedValue("macos-secret");
      let scored = false;
      const keys = yield* resolveChromiumKeys(
        {
          ...request,
          keychainCandidates: [{ service: "Chrome Safe Storage", account: "Chrome" }],
        },
        () => {
          scored = true;
          return Effect.succeed({ accepted: false, score: 0 });
        },
      );
      expect(scored).toBe(false);
      expect(keys.cbcV10?.toString("hex")).toBe("3df7306fb1eac353289565a2f6b64f74");
    }).pipe(Effect.provide(layerNoProcesses)),
  );

  it.effect("uses the best partial candidate when none fully decrypts", () =>
    Effect.gen(function* () {
      getPassword.mockResolvedValueOnce("first-secret").mockResolvedValueOnce("best-secret");
      let calls = 0;
      const keys = yield* resolveChromiumKeys(
        {
          ...request,
          keychainCandidates: [
            { service: "Comet Safe Storage", account: "Comet" },
            { service: "Chrome Safe Storage", account: "Chrome" },
          ],
        },
        () => {
          calls += 1;
          return Effect.succeed({ accepted: false, score: calls === 1 ? 2 : 5 });
        },
      );
      expect(keys.cbcV10?.toString("hex")).toBe(
        NodeCrypto.pbkdf2Sync("best-secret", "saltysalt", 1003, 16, "sha1").toString("hex"),
      );
      expect(calls).toBe(2);
    }).pipe(Effect.provide(layerNoProcesses)),
  );

  it.effect("fails with a key mismatch when every readable candidate key is rejected", () =>
    Effect.gen(function* () {
      getPassword.mockResolvedValue("wrong-secret");
      const error = yield* resolveChromiumKeys(
        {
          ...request,
          keychainCandidates: [
            { service: "Comet Safe Storage", account: "Comet" },
            { service: "Chrome Safe Storage", account: "Chrome" },
          ],
        },
        () => Effect.succeed({ accepted: false, score: 0 }),
      ).pipe(Effect.flip);
      expect(error.reason).toBe("keyMismatch");
      expect(constructed).toHaveLength(2);
    }).pipe(Effect.provide(layerNoProcesses)),
  );

  it.effect("fails with a missing item when no candidate Keychain entry exists", () =>
    Effect.gen(function* () {
      getPassword.mockResolvedValue(undefined);
      const error = yield* resolveChromiumKeys(
        {
          ...request,
          keychainCandidates: [
            { service: "Comet Safe Storage", account: "Comet" },
            { service: "Chrome Safe Storage", account: "Chrome" },
          ],
        },
        () => Effect.succeed({ accepted: false, score: 0 }),
      ).pipe(Effect.flip);
      expect(error.reason).toBe("keychainItemMissing");
      expect(constructed).toHaveLength(2);
    }).pipe(Effect.provide(layerNoProcesses)),
  );
});

describe("Linux Chromium secrets", () => {
  const ardiaRequest = () => {
    const source = BROWSER_IMPORT_SOURCES.find((candidate) => candidate.id === "ardia")!;
    return {
      platform: "linux" as const,
      keychainService: source.keychainService,
      keychainAccount: source.keychainAccount,
      linuxSecretApplication: source.linuxSecretApplication,
      linuxSecretApplications: source.linuxSecretApplications,
    };
  };

  it.effect("derives Vivaldi's Linux key while preserving whitespace in the stored secret", () => {
    let captured: CapturedCommand | undefined;
    return Effect.gen(function* () {
      const source = BROWSER_IMPORT_SOURCES.find((source) => source.id === "vivaldi")!;
      const keys = yield* resolveChromiumKeys({
        platform: "linux",
        keychainService: source.keychainService,
        keychainAccount: source.keychainAccount,
        linuxSecretApplication: source.linuxSecretApplication,
      });
      expect(captured?.args).toEqual(["chrome"]);
      expect(keys.cbcV11?.toString("hex")).toBe("95aa769d6a5beca14d5d90ae655db112");
    }).pipe(
      Effect.provide(
        layerHelper({ stdout: "linux-secret \t\n", capture: (value) => (captured = value) }),
      ),
    );
  });

  it.effect("continues past missing Linux keyring applications", () => {
    const applications: Array<string> = [];
    return Effect.gen(function* () {
      const keys = yield* resolveChromiumKeys(ardiaRequest());
      expect(applications).toEqual(["ardia", "chromium"]);
      expect(keys.cbcV11?.toString("hex")).toBe("95aa769d6a5beca14d5d90ae655db112");
    }).pipe(
      Effect.provide(
        layerHelper({
          capture: (command) => applications.push(command.args[0]!),
          respond: (command) =>
            command.args[0] === "ardia"
              ? { exitCode: 2 }
              : { stdout: "linux-secret \t\n", exitCode: 0 },
        }),
      ),
    );
  });

  it.effect("scores Linux keyring applications and keeps probing on key mismatch", () => {
    const applications: Array<string> = [];
    return Effect.gen(function* () {
      const keys = yield* resolveChromiumKeys(ardiaRequest(), () =>
        Effect.succeed(
          applications.length === 2
            ? { accepted: true, score: 1_000_000 }
            : { accepted: false, score: 0 },
        ),
      );
      expect(applications).toEqual(["ardia", "chromium"]);
      expect(keys.cbcV11?.toString("hex")).toBe("95aa769d6a5beca14d5d90ae655db112");
    }).pipe(
      Effect.provide(
        layerHelper({
          stdout: "linux-secret \t\n",
          capture: (command) => applications.push(command.args[0]!),
        }),
      ),
    );
  });

  it.effect("reports a key mismatch after every Linux keyring secret fails", () => {
    const applications: Array<string> = [];
    return Effect.gen(function* () {
      const keys = yield* resolveChromiumKeys(ardiaRequest(), () =>
        Effect.succeed({ accepted: false, score: 0 }),
      );
      expect(applications).toEqual(["ardia", "chromium", "chrome"]);
      expect(keys.cbcV11).toBeUndefined();
      expect(keys.cbcV11Error?.reason).toBe("keyMismatch");
    }).pipe(
      Effect.provide(
        layerHelper({
          stdout: "linux-secret",
          capture: (command) => applications.push(command.args[0]!),
        }),
      ),
    );
  });

  it.effect("keeps the best partial Linux key when no secret fully decrypts", () => {
    const candidates: Array<string> = [];
    return Effect.gen(function* () {
      const keys = yield* resolveChromiumKeys(ardiaRequest(), (candidate) => {
        candidates.push(candidate.cbcV11!.toString("hex"));
        return Effect.succeed(
          candidates.length === 1 ? { accepted: false, score: 10 } : { accepted: false, score: 0 },
        );
      });
      expect(candidates).toHaveLength(3);
      expect(keys.cbcV11?.toString("hex")).toBe(candidates[0]);
    }).pipe(
      Effect.provide(
        layerHelper({
          respond: (command) => ({
            stdout: command.args[0] === "ardia" ? "first-secret" : "second-secret",
          }),
        }),
      ),
    );
  });

  it.effect("prefers a Linux keyring infrastructure error over a key mismatch", () => {
    const applications: Array<string> = [];
    return Effect.gen(function* () {
      const keys = yield* resolveChromiumKeys(ardiaRequest(), () =>
        Effect.succeed({ accepted: false, score: 0 }),
      );
      expect(applications).toEqual(["ardia", "chromium"]);
      expect(keys.cbcV11Error?.reason).toBe("keychainUnavailable");
    }).pipe(
      Effect.provide(
        layerHelper({
          capture: (command) => applications.push(command.args[0]!),
          respond: (command) =>
            command.args[0] === "ardia" ? { stdout: "wrong-secret" } : { exitCode: 1 },
        }),
      ),
    );
  });

  it.effect("stops probing Linux keyring applications when access is denied", () => {
    const applications: Array<string> = [];
    return Effect.gen(function* () {
      const error = yield* resolveChromiumKeys(ardiaRequest()).pipe(Effect.flip);
      expect(error.reason).toBe("needsKeychainApproval");
      expect(applications).toEqual(["ardia"]);
    }).pipe(
      Effect.provide(
        layerHelper({
          capture: (command) => applications.push(command.args[0]!),
          respond: () => ({ exitCode: 3 }),
        }),
      ),
    );
  });
});

describe("Windows Chromium secrets", () => {
  it.effect("detects app-bound encryption from Local State", () =>
    Effect.gen(function* () {
      expect(
        yield* windowsLocalStateUsesAppBoundEncryption(
          JSON.stringify({
            os_crypt: {
              app_bound_encrypted_key: "app-bound",
            },
          }),
        ),
      ).toBe(true);
      expect(
        yield* windowsLocalStateUsesAppBoundEncryption(
          JSON.stringify({ os_crypt: { encrypted_key: "DPAPI-wrapped" } }),
        ),
      ).toBe(false);
    }),
  );

  it.effect("unwraps the binary key through PowerShell without placing it in argv", () => {
    let captured: CapturedCommand | undefined;
    const wrapped = Buffer.from("wrapped-key");
    const key = Buffer.from("0123456789abcdef0123456789abcdef");
    return Effect.gen(function* () {
      expect(yield* unwrapWindowsDpapiKey(wrapped)).toEqual(key);
      expect(captured?.command).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
      expect(captured?.args).toContain("-NonInteractive");
      expect(captured?.args.join(" ")).not.toContain(wrapped.toString("base64"));
    }).pipe(
      Effect.provide(
        layerHelper({ stdout: key.toString("base64"), capture: (value) => (captured = value) }),
      ),
      Effect.provideService(HostProcess.Environment, { SystemRoot: "C:\\Windows" }),
    );
  });
});
