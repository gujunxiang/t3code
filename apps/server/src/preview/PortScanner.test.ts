import * as NodeNet from "node:net";

import { it as effectIt } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FfiRs from "ffi-rs";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as MacProcessEnvironment from "../process/macProcessEnvironment.ts";
import * as WindowsProcessEnvironment from "../process/windowsProcessEnvironment.ts";
import * as WindowsProcessNames from "../process/windowsProcessNames.ts";
import * as WindowsTcpListeners from "../process/windowsTcpListeners.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PortScanner from "./PortScanner.ts";

const makeBackgroundPolicy = (shouldRunOpportunisticWork: Effect.Effect<boolean>) =>
  Layer.succeed(
    BackgroundPolicy.BackgroundPolicy,
    BackgroundPolicy.BackgroundPolicy.of({
      reportClientActivity: () => Effect.void,
      removeRpcClient: () => Effect.void,
      snapshot: Effect.die("unused in PortScanner tests"),
      shouldRunScopeWork: () => shouldRunOpportunisticWork,
      shouldRunOpportunisticWork,
      shouldRunHostWork: shouldRunOpportunisticWork,
    }),
  );

const makeMissingSignal = () =>
  vi.fn((_pgid: number, _signal: "SIGTERM" | "SIGKILL") => {
    throw Object.assign(new Error("No such process"), { code: "ESRCH" });
  });

const processProbeFailure: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
  Effect.fail(
    new ProcessRunner.ProcessSpawnError({
      command: input.command,
      argumentCount: input.args.length,
      cwd: input.cwd,
      cause: PlatformError.systemError({
        _tag: "NotFound",
        module: "ChildProcess",
        method: "spawn",
        description: "PowerShell is not installed in the test environment",
      }),
    }),
  );

const isLsofProbe = (input: ProcessRunner.ProcessRunInput): boolean =>
  input.command === "/bin/sh" && input.args[2] === "lsof";

const lsofNotInstalled = Effect.succeed<ProcessRunner.ProcessRunOutput>({
  stdout: "",
  stderr: "sh: exec: lsof: not found\n",
  code: ChildProcessSpawner.ExitCode(127),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const layerNoProc = FileSystem.layerNoop({});

const layerForeground = makeBackgroundPolicy(Effect.succeed(true));

const layerScanner = PortScanner.layer.pipe(Layer.provide(layerForeground));

const layerProbeFailure = (
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  fetch: typeof globalThis.fetch = globalThis.fetch,
  fileSystem: Layer.Layer<FileSystem.FileSystem> = layerNoProc,
) =>
  layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        fileSystem,
        Layer.succeed(ProcessRunner.ProcessRunner, { run }),
        Layer.succeed(HostProcess.Platform, "linux"),
        FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
      ),
    ),
  );

const LSOF_TEST_PORT = 43_123;

effectIt.effect("resolves provider-native aliases within their live process scope", () =>
  Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    const instanceA = ProviderInstanceId.make("copilot-a");
    const instanceB = ProviderInstanceId.make("copilot-b");
    const threadA = ThreadId.make("thread-a");
    const sibling = ThreadId.make("thread-sibling");
    const generationPeer = ThreadId.make("thread-generation-peer");
    const threadB = ThreadId.make("thread-b");
    const processGeneration = "connection-generation-1";
    const replacementGeneration = "connection-generation-2";
    const aliasEnvironmentKey = "COPILOT_AGENT_SESSION_ID";
    const runtimeA = "runtime-a";
    const runtimeSibling = "runtime-sibling";
    const runtimeGenerationPeer = "runtime-generation-peer";
    const runtimeB = "runtime-b";

    const releaseOldA = scanner.registerProviderNativeSession({
      providerInstanceId: instanceA,
      processGeneration,
      runtimeId: runtimeA,
      aliasEnvironmentKey,
      aliasValue: "session-a-old",
      threadId: threadA,
    });
    expect(
      scanner.resolveProviderNativeAlias({
        processGeneration,
        aliasEnvironmentKey,
        aliasValue: "session-a-old",
      }),
    ).toEqual({
      _tag: "precise",
      registration: {
        providerInstanceId: instanceA,
        processGeneration,
        runtimeId: runtimeA,
        aliasEnvironmentKey,
        aliasValue: "session-a-old",
        threadId: threadA,
      },
    });

    const releaseSibling = scanner.registerProviderNativeSession({
      providerInstanceId: instanceA,
      processGeneration,
      runtimeId: runtimeSibling,
      aliasEnvironmentKey,
      aliasValue: "session-sibling",
      threadId: sibling,
    });
    const releaseA = scanner.registerProviderNativeSession({
      providerInstanceId: instanceA,
      processGeneration: replacementGeneration,
      runtimeId: runtimeA,
      aliasEnvironmentKey,
      aliasValue: "session-shared",
      threadId: threadA,
    });
    releaseOldA();
    expect(
      scanner.resolveProviderNativeAlias({
        processGeneration,
        aliasEnvironmentKey,
        aliasValue: "session-a-old",
      }),
    ).toEqual({ _tag: "unregistered" });
    expect(
      scanner.resolveProviderNativeAlias({
        processGeneration: replacementGeneration,
        aliasEnvironmentKey,
        aliasValue: "session-shared",
      }),
    ).toMatchObject({
      _tag: "precise",
      registration: { providerInstanceId: instanceA, threadId: threadA },
    });

    const releaseGenerationPeer = scanner.registerProviderNativeSession({
      providerInstanceId: instanceA,
      processGeneration,
      runtimeId: runtimeGenerationPeer,
      aliasEnvironmentKey,
      aliasValue: "session-shared",
      threadId: generationPeer,
    });
    expect(
      scanner.resolveProviderNativeAlias({
        processGeneration,
        aliasEnvironmentKey,
        aliasValue: "session-shared",
      }),
    ).toMatchObject({
      _tag: "precise",
      registration: {
        providerInstanceId: instanceA,
        processGeneration,
        threadId: generationPeer,
      },
    });
    releaseGenerationPeer();

    const releaseB = scanner.registerProviderNativeSession({
      providerInstanceId: instanceB,
      processGeneration: replacementGeneration,
      runtimeId: runtimeB,
      aliasEnvironmentKey,
      aliasValue: "session-shared",
      threadId: threadB,
    });
    expect(
      scanner.resolveProviderNativeAlias({
        processGeneration: replacementGeneration,
        aliasEnvironmentKey,
        aliasValue: "session-shared",
      }),
    ).toMatchObject({
      _tag: "ambiguous",
      registrations: [
        { providerInstanceId: instanceA, threadId: threadA },
        { providerInstanceId: instanceB, threadId: threadB },
      ],
    });
    expect(
      scanner.resolveProviderNativeAlias({
        processGeneration: replacementGeneration,
        aliasEnvironmentKey,
        aliasValue: "session-shared",
      }),
    ).toMatchObject({
      _tag: "ambiguous",
      registrations: [
        { providerInstanceId: instanceA, threadId: threadA },
        { providerInstanceId: instanceB, threadId: threadB },
      ],
    });

    releaseA();
    releaseA();
    expect(
      scanner.resolveProviderNativeAlias({
        processGeneration: replacementGeneration,
        aliasEnvironmentKey,
        aliasValue: "session-shared",
      }),
    ).toMatchObject({ _tag: "precise" });
    expect(
      scanner.resolveProviderNativeAlias({
        processGeneration,
        aliasEnvironmentKey,
        aliasValue: "session-sibling",
      }),
    ).toMatchObject({
      _tag: "precise",
      registration: { threadId: sibling },
    });

    releaseB();
    releaseSibling();
    expect(
      scanner.resolveProviderNativeAlias({
        processGeneration: replacementGeneration,
        aliasEnvironmentKey,
        aliasValue: "session-shared",
      }),
    ).toEqual({ _tag: "unregistered" });
  }).pipe(Effect.provide(layerProbeFailure(processProbeFailure))),
);

effectIt.effect("keeps aliases from a replaced runtime until the candidate commits", () =>
  Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    const providerInstanceId = ProviderInstanceId.make("copilot");
    const threadId = ThreadId.make("thread-replaced-runtime");
    const aliasEnvironmentKey = "COPILOT_AGENT_SESSION_ID";
    const processGeneration = "generation-replaced-runtime";
    const registration = { providerInstanceId, processGeneration, aliasEnvironmentKey, threadId };
    const resolve = (aliasValue: string) =>
      scanner.resolveProviderNativeAlias({
        processGeneration,
        aliasEnvironmentKey,
        aliasValue,
      });

    const releasePrevious = scanner.registerProviderNativeSession({
      ...registration,
      runtimeId: "runtime-previous",
      aliasValue: "session-previous",
    });
    const releaseCandidate = scanner.registerProviderNativeSession({
      ...registration,
      runtimeId: "runtime-candidate",
      aliasValue: "session-candidate",
    });
    expect(resolve("session-previous")).toMatchObject({ _tag: "precise" });
    expect(resolve("session-candidate")).toMatchObject({ _tag: "precise" });

    // A failed candidate releases only its own alias; the live previous runtime stays resolvable.
    releaseCandidate();
    expect(resolve("session-previous")).toMatchObject({ _tag: "precise" });
    expect(resolve("session-candidate")).toEqual({ _tag: "unregistered" });

    const releaseCommitted = scanner.registerProviderNativeSession({
      ...registration,
      runtimeId: "runtime-committed",
      aliasValue: "session-committed",
    });
    releasePrevious();
    expect(resolve("session-previous")).toEqual({ _tag: "unregistered" });
    expect(resolve("session-committed")).toMatchObject({ _tag: "precise" });

    releaseCommitted();
    expect(resolve("session-committed")).toEqual({ _tag: "unregistered" });
  }).pipe(Effect.provide(layerProbeFailure(processProbeFailure))),
);

effectIt.effect("clears provider-native aliases when the scanner scope closes", () =>
  Effect.gen(function* () {
    let resolve: PortScanner.PortDiscovery["Service"]["resolveProviderNativeAlias"] | undefined;

    yield* Effect.scoped(
      Effect.gen(function* () {
        const scanner = yield* PortScanner.PortDiscovery;
        resolve = scanner.resolveProviderNativeAlias;
        scanner.registerProviderNativeSession({
          providerInstanceId: ProviderInstanceId.make("copilot"),
          processGeneration: "generation-1",
          runtimeId: "runtime-scope",
          aliasEnvironmentKey: "COPILOT_AGENT_SESSION_ID",
          aliasValue: "session-a",
          threadId: ThreadId.make("thread-a"),
        });
      }).pipe(Effect.provide(layerProbeFailure(processProbeFailure))),
    );

    expect(
      resolve?.({
        processGeneration: "generation-1",
        aliasEnvironmentKey: "COPILOT_AGENT_SESSION_ID",
        aliasValue: "session-a",
      }),
    ).toEqual({ _tag: "unregistered" });
  }),
);

effectIt.effect("resolves provider-native aliases only inside their process scope", () => {
  const port = 43_128;
  const pid = 42_42;
  let processScope = "other-process";
  const aliasEnvironmentKey = "COPILOT_AGENT_SESSION_ID";
  const registeredAliasValue = "shared-native-session";
  let aliasValue: string | undefined = registeredAliasValue;
  const fileSystem = FileSystem.layerNoop({
    readFileString: (path) =>
      path === `/proc/${pid}/environ`
        ? Effect.succeed(
            `${aliasValue === undefined ? "" : `${aliasEnvironmentKey}=${aliasValue}\0`}${ProviderHost.PROVIDER_NATIVE_PROCESS_ENVIRONMENT_KEY}=${processScope}\0`,
          )
        : path === `/proc/${pid}/stat`
          ? Effect.succeed(`${pid} (node) S 1 ${pid} ${pid} 0`)
          : path === `/proc/${pid}/cmdline`
            ? Effect.succeed("node\0dev.js\0")
            : Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  description: `No fixture for ${path}`,
                }),
              ),
  });
  const layer = layerProbeFailure(
    (input) =>
      isLsofProbe(input)
        ? Effect.succeed(processOutput(`p${pid}\ncnode\nn127.0.0.1:${port}\n`))
        : processProbeFailure(input),
    globalThis.fetch,
    fileSystem,
  );

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    const threadId = ThreadId.make("thread-scoped-alias");
    const release = scanner.registerProviderNativeSession({
      providerInstanceId: ProviderInstanceId.make("copilot"),
      processGeneration: "owning-process",
      runtimeId: "runtime-scoped",
      aliasEnvironmentKey,
      aliasValue: registeredAliasValue,
      threadId,
    });

    expect(yield* scanner.hasAgentServerForThreads(new Set([threadId]))).toBe(false);
    processScope = "owning-process";
    expect(yield* scanner.hasAgentServerForThreads(new Set([threadId]))).toBe(true);
    aliasValue = "missing-native-session";
    expect(yield* scanner.hasAgentServerForThreads(new Set([threadId]))).toBe(false);
    aliasValue = undefined;
    expect(yield* scanner.hasAgentServerForThreads(new Set([threadId]))).toBe(true);
    release();
    expect(yield* scanner.hasAgentServerForThreads(new Set([threadId]))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

const processOutput = (stdout: string): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const ownedScanner = (processIds: ReadonlyArray<number> = [1234]) =>
  Effect.tap(PortScanner.PortDiscovery, (scanner) =>
    scanner.registerTerminalProcesses({
      threadId: "scanner-thread",
      terminalId: "scanner-terminal",
      processIds,
    }),
  );

const layerLsofScanner = (input: {
  readonly pid: () => number;
  readonly fetch: typeof globalThis.fetch;
  readonly stdout?: () => string;
  readonly backgroundPolicy?: Layer.Layer<BackgroundPolicy.BackgroundPolicy>;
}) =>
  PortScanner.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        input.backgroundPolicy ?? layerForeground,
        layerNoProc,
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.succeed({
              stdout: input.stdout?.() ?? `p${input.pid()}\ncnode\nn*:${LSOF_TEST_PORT}\n`,
              stderr: "",
              code: null,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        }),
        Layer.succeed(HostProcess.Platform, "linux"),
        FetchHttpClient.layer.pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch, input.fetch)),
        ),
      ),
    ),
  );

effectIt.effect("projects configured paths independently for simultaneous subscribers", () => {
  const docsUrl = `http://localhost:${LSOF_TEST_PORT}/docs`;
  const adminUrl = `http://localhost:${LSOF_TEST_PORT}/admin`;
  let ready = true;
  const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = String(input);
    return Promise.resolve(
      ready && (url === docsUrl || url === adminUrl)
        ? new Response("app", { headers: { "content-type": "text/html" } })
        : new Response("not found", { status: 404 }),
    );
  }) as typeof globalThis.fetch;
  const layer = layerLsofScanner({ pid: () => 1234, fetch: fetchFn });

  return Effect.gen(function* () {
    const scanner = yield* ownedScanner();
    const docsSnapshots: ReadonlyArray<DiscoveredLocalServer>[] = [];
    const adminSnapshots: ReadonlyArray<DiscoveredLocalServer>[] = [];
    yield* scanner.subscribe({ configuredUrls: [docsUrl], initialSnapshot: [] }, (servers) =>
      Effect.sync(() => docsSnapshots.push(servers)),
    );
    yield* scanner.subscribe({ configuredUrls: [adminUrl], initialSnapshot: [] }, (servers) =>
      Effect.sync(() => adminSnapshots.push(servers)),
    );
    yield* scanner.retain;

    expect(docsSnapshots.at(-1)?.[0]?.url).toBe(docsUrl);
    expect(adminSnapshots.at(-1)?.[0]?.url).toBe(adminUrl);

    ready = false;
    yield* TestClock.adjust(Duration.seconds(15));
    expect(docsSnapshots.at(-1)?.[0]?.url).toBe(docsUrl);
    expect(adminSnapshots.at(-1)?.[0]?.url).toBe(adminUrl);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

effectIt.effect("skips scans while no client is subscribed or in the foreground", () => {
  let lsofRuns = 0;
  let foreground = true;
  const layer = layerLsofScanner({
    pid: () => 1234,
    fetch: (() => Promise.resolve(new Response("not found", { status: 404 }))) as typeof fetch,
    stdout: () => {
      lsofRuns += 1;
      return `p1234\ncnode\nn*:${LSOF_TEST_PORT}\n`;
    },
    backgroundPolicy: makeBackgroundPolicy(Effect.sync(() => foreground)),
  });

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    yield* scanner.retain.pipe(Effect.scoped);
    expect(lsofRuns).toBe(0);

    yield* scanner.subscribe(
      { configuredUrls: [`http://localhost:${LSOF_TEST_PORT}/`], initialSnapshot: [] },
      () => Effect.void,
    );
    yield* scanner.retain;
    const afterInitialScan = lsofRuns;
    expect(afterInitialScan).toBeGreaterThan(0);

    foreground = false;
    yield* TestClock.adjust(Duration.seconds(15));
    expect(lsofRuns).toBe(afterInitialScan);

    foreground = true;
    yield* TestClock.adjust(Duration.seconds(3));
    expect(lsofRuns).toBeGreaterThan(afterInitialScan);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

effectIt.effect.each([
  { name: "is interrupted", read: Effect.interrupt },
  { name: "dies", read: Effect.die("environ read failed") },
])("retries startup agent discovery when the first lookup $name", ({ read }) => {
  const missing = FileSystem.makeNoop({});
  let failing = true;
  const layer = layerProbeFailure(
    () => Effect.succeed(processOutput(`p4242\ncnode\nn*:${LSOF_TEST_PORT}\n`)),
    undefined,
    FileSystem.layerNoop({
      readFileString: (path) => {
        if (path !== "/proc/4242/environ") return missing.readFileString(path);
        return failing ? read : Effect.succeed(`${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`);
      },
    }),
  );

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    // Mirrors the preview subscription: retain, then take the first snapshot.
    const open = scanner.retain.pipe(Effect.andThen(scanner.scan()), Effect.scoped);
    yield* Effect.exit(open);
    failing = false;
    expect(yield* open).toMatchObject([{ pid: 4242, agent: { threadId: "thread-agent" } }]);
  }).pipe(Effect.provide(layer));
});

effectIt.effect("discovers owned listeners without sending HTTP or TLS probes", () => {
  const owned = `p1234\ncnode\nn[::1]:${LSOF_TEST_PORT}\n`;
  const unowned = `p5678\ncrpc\nn127.0.0.1:${LSOF_TEST_PORT}\n`;
  let stdout = unowned;
  const requests: string[] = [];
  const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
    requests.push(String(input));
    return Promise.resolve(new Response("app", { headers: { "content-type": "text/html" } }));
  }) as typeof globalThis.fetch;
  const layer = layerLsofScanner({ pid: () => 1234, fetch: fetchFn, stdout: () => stdout });

  return Effect.gen(function* () {
    const scanner = yield* ownedScanner();
    expect(yield* scanner.scan()).toHaveLength(0);
    stdout = `${owned}${unowned}`;
    expect(yield* scanner.scan()).toHaveLength(0);
    expect(requests).toEqual([]);

    stdout = owned;
    expect(yield* scanner.scan()).toHaveLength(1);
    expect(requests).toEqual([]);

    yield* scanner.unregisterTerminal({
      threadId: "scanner-thread",
      terminalId: "scanner-terminal",
    });
    expect(yield* scanner.scan()).toHaveLength(0);
    expect(requests).toEqual([]);
  }).pipe(Effect.provide(layer));
});

effectIt.effect("an lsof that survives SIGKILL does not hold agent server checks", () => {
  // macOS `U` state: the killed child never reports exit, so the spawner's release never ends.
  const spawner = ChildProcessSpawner.make(() =>
    Effect.acquireRelease(
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.never,
          exitStatus: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
      () => Effect.never,
    ),
  );
  const layer = layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        ProcessRunner.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
        Layer.succeed(HostProcess.Platform, "darwin"),
        FetchHttpClient.layer,
      ),
    ),
  );

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    const first = yield* scanner
      .hasAgentServerForThreads(new Set([ThreadId.make("idle-thread-a")]))
      .pipe(Effect.forkDetach);
    const second = yield* scanner
      .hasAgentServerForThreads(new Set([ThreadId.make("idle-thread-b")]))
      .pipe(Effect.forkDetach);
    yield* TestClock.adjust(Duration.minutes(1));

    expect(first.pollUnsafe(), "first check returned").toBeDefined();
    expect(second.pollUnsafe(), "queued check returned").toBeDefined();
  }).pipe(Effect.provide(layer));
});

effectIt.effect(
  "excludes configured URLs answering with HTTP errors, non-navigation responses, or non-documents",
  () => {
    let pid = 1;
    let makeResponse = () =>
      new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
    const fetchFn = ((_input: Parameters<typeof globalThis.fetch>[0]) =>
      Promise.resolve(makeResponse())) as typeof globalThis.fetch;
    const layer = layerLsofScanner({ pid: () => pid, fetch: fetchFn });
    const configuredUrl = `http://localhost:${LSOF_TEST_PORT}/`;

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      const scan = () => scanner.scan([configuredUrl]);
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response("ready", { status: 200, headers: { "content-type": "text/plain" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () => new Response(null, { status: 304, headers: { location: "/cached" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response(null, { status: 204, headers: { "content-type": "text/html" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () => new Response(null, { status: 302 });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response("<html />", {
          status: 200,
          headers: { "content-type": "application/xhtml+xml; charset=utf-8" },
        });
      expect(yield* scan()).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  },
);

const PROC_NET_TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:223D 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5001 1 0000000000000000 100 0 0 10 0
   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5002 1 0000000000000000 100 0 0 10 0
   2: 0100007F:223D 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 5003 1 0000000000000000 20 4 30 10 -1
   3: 0A00000F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5005 1 0000000000000000 100 0 0 10 0
`;
const PROC_NET_TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:0BB9 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5004 1 0000000000000000 100 0 0 10 0
`;

effectIt.effect(
  "prefers Linux /proc over installed lsof, and bounds repeated socket owner lookups",
  () => {
    let lsofSpawns = 0;
    const fdWalks: string[] = [];
    const procFiles: Record<string, string> = {
      "/proc/net/tcp":
        PROC_NET_TCP +
        PROC_NET_TCP.split("\n")[1]!
          .replace("0100007F:223D", "0101007F:1388")
          .replace("5001", "5007"),
      "/proc/net/tcp6": PROC_NET_TCP6,
      "/proc/4242/comm": "python3\n",
    };
    const procFds: Record<string, Record<string, string>> = {
      "4242": {
        "0": "/dev/null",
        "3": "socket:[5001]",
        "4": "socket:[5004]",
        "5": "socket:[5007]",
      },
      "77": { "5": "socket:[9999]" },
    };
    const missing = FileSystem.makeNoop({});
    const fileSystem = FileSystem.layerNoop({
      readFileString: (path) => {
        const content = procFiles[path];
        return content === undefined ? missing.readFileString(path) : Effect.succeed(content);
      },
      readDirectory: (path) => {
        if (path === "/proc") return Effect.succeed(["self", "77", "4242"]);
        const pid = /^\/proc\/(\d+)\/fd$/.exec(path)?.[1];
        const fds = pid === undefined ? undefined : procFds[pid];
        if (pid === undefined || fds === undefined) return missing.readDirectory(path);
        fdWalks.push(pid);
        return Effect.succeed(Object.keys(fds));
      },
      readLink: (path) => {
        const [, pid, fd] = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(path) ?? [];
        const target = pid && fd ? procFds[pid]?.[fd] : undefined;
        return target === undefined ? missing.readLink(path) : Effect.succeed(target);
      },
    });
    const requests: string[] = [];
    const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
      requests.push(String(input));
      return Promise.resolve(new Response("hello", { headers: { "content-type": "text/html" } }));
    }) as typeof globalThis.fetch;
    const layer = layerProbeFailure(
      () => {
        lsofSpawns += 1;
        return Effect.succeed(processOutput("p4242\ncpython3\nn*:3001\nn*:8765\n"));
      },
      fetchFn,
      fileSystem,
    );

    return Effect.gen(function* () {
      const scanner = yield* ownedScanner([4242]);
      const first = yield* scanner.scan();
      expect(
        first.map(({ port, pid, processName, url }) => ({ port, pid, processName, url })),
      ).toEqual([
        { port: 3001, pid: 4242, processName: "python3", url: "http://localhost:3001" },
        { port: 8765, pid: 4242, processName: "python3", url: "http://localhost:8765" },
      ]);
      yield* scanner.scan();
      expect(lsofSpawns).toBe(0);
      expect(fdWalks).toEqual(["77", "4242", "77", "4242"]);
      yield* scanner.scan();
      yield* scanner.scan();
      expect(fdWalks).toEqual(["77", "4242", "77", "4242", "77", "4242"]);
      procFds["77"]!["6"] = "socket:[5006]";
      procFiles["/proc/net/tcp6"] =
        PROC_NET_TCP6 + PROC_NET_TCP.split("\n")[1]!.replace("5001", "5006");
      expect((yield* scanner.scan()).map(({ port }) => port)).toEqual([3001]);
      const walksAfterCollision = fdWalks.length;
      procFiles["/proc/net/tcp"] = PROC_NET_TCP.split("\n")[0]!;
      procFiles["/proc/net/tcp6"] = PROC_NET_TCP6.split("\n")[0]!;
      expect(yield* scanner.scan()).toEqual([]);
      expect(lsofSpawns).toBe(0);
      expect(fdWalks).toHaveLength(walksAfterCollision);
      expect(requests).toEqual([]);

      procFiles["/proc/net/tcp"] = PROC_NET_TCP;
      procFiles["/proc/net/tcp6"] = PROC_NET_TCP6;
      expect((yield* scanner.scan()).map(({ pid }) => pid)).toEqual([4242, 4242]);
      yield* scanner.retain.pipe(Effect.scoped);
      procFds["77"] = procFds["4242"]!;
      delete procFds["4242"];
      procFiles["/proc/77/comm"] = "python3\n";
      yield* scanner.registerTerminalProcesses({
        threadId: "scanner-thread",
        terminalId: "scanner-terminal",
        processIds: [77],
      });
      expect((yield* scanner.scan()).map(({ port, pid }) => ({ port, pid }))).toEqual([
        { port: 3001, pid: 77 },
        { port: 8765, pid: 77 },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "walks a large real Linux process table for socket owners off the event loop",
  () => {
    // Only this process is real; absent pids size the table around the worker threshold.
    const scanWithProcessTable = (absentPids: number, port: number) => {
      let fdReadLinks = 0;
      const fileSystem = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(Effect.service(FileSystem.FileSystem), (real) =>
          FileSystem.FileSystem.of({
            ...real,
            readDirectory: (path, options) =>
              path === "/proc"
                ? Effect.succeed([
                    String(process.pid),
                    ...Array.from({ length: absentPids }, (_, i) => String(99_999_000 + i)),
                  ])
                : real.readDirectory(path, options),
            readLink: (path) => {
              if (/^\/proc\/\d+\/fd\//.test(path)) fdReadLinks += 1;
              return real.readLink(path);
            },
          }),
        ),
      ).pipe(Layer.provide(NodeServices.layer));
      return Effect.gen(function* () {
        const scanner = yield* ownedScanner([process.pid]);
        const servers = yield* scanner.scan();
        return {
          owner: servers
            .filter((server) => server.port === port)
            .map(({ pid, processName }) => ({ pid, processName })),
          fdReadLinks,
        };
      }).pipe(
        Effect.provide(layerProbeFailure(() => lsofNotInstalled, globalThis.fetch, fileSystem)),
      );
    };
    return Effect.gen(function* () {
      const port = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<{ readonly server: NodeNet.Server; readonly port: number }>((resolve) => {
              const server = NodeNet.createServer();
              server.listen(0, "127.0.0.1", () => {
                const address = server.address();
                resolve({ server, port: typeof address === "object" ? address!.port : 0 });
              });
            }),
        ),
        ({ server }) =>
          Effect.promise(() => new Promise<void>((done) => server.close(() => done()))),
      ).pipe(Effect.map(({ port }) => port));
      const inWorker = yield* scanWithProcessTable(127, port);
      const onEventLoop = yield* scanWithProcessTable(126, port);
      expect(inWorker.owner).toEqual([{ pid: process.pid, processName: expect.any(String) }]);
      expect(inWorker.owner).toEqual(onEventLoop.owner);
      expect(onEventLoop.fdReadLinks).toBeGreaterThan(0);
      expect(inWorker.fdReadLinks, "per-descriptor readLink jobs on the event loop").toBe(0);
    }).pipe(Effect.scoped);
  },
);

effectIt.effect.each([
  { mode: "missing", fallback: true },
  { mode: "denied", fallback: true },
  { mode: "invalid", fallback: true },
  { mode: "fd-unavailable", fallback: true },
  { mode: "fd-budget", fallback: true },
  { mode: "fd-budget-no-lsof", fallback: true },
  { mode: "ipv6-denied", fallback: true },
  { mode: "ipv6-absent", fallback: false },
  { mode: "empty", fallback: false },
  { mode: "darwin", fallback: true },
] as const)("uses lsof only if Linux /proc is unusable: $mode", ({ mode, fallback }) => {
  let lsofSpawns = 0;
  let procWalks = 0;
  const missing = FileSystem.makeNoop({});
  const layer = layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          readFileString: (path) => {
            if (!path.startsWith("/proc/net/tcp") || mode === "missing") {
              return missing.readFileString(path);
            }
            if (mode === "denied" || (mode === "ipv6-denied" && path.endsWith("tcp6"))) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                }),
              );
            }
            if (mode === "ipv6-absent" && path.endsWith("tcp6")) {
              return missing.readFileString(path);
            }
            if (mode === "invalid") return Effect.succeed("unusable table");
            return Effect.succeed(
              mode === "fd-unavailable" || mode.startsWith("fd-budget")
                ? PROC_NET_TCP
                : PROC_NET_TCP.split("\n")[0]!,
            );
          },
          readDirectory: (path) => {
            if (!mode.startsWith("fd-budget")) return missing.readDirectory(path);
            if (path === "/proc") procWalks += 1;
            if (mode === "fd-budget-no-lsof") {
              if (path === "/proc") return Effect.succeed(["1234", "9999"]);
              if (path === "/proc/1234/fd") return Effect.succeed(["3"]);
            }
            return Effect.succeed(
              path === "/proc"
                ? ["1", "1234"]
                : Array.from({ length: 50_000 }, (_, i) => String(i)),
            );
          },
          readLink: (path) =>
            mode === "fd-budget-no-lsof" && path === "/proc/1234/fd/3"
              ? Effect.succeed("socket:[5001]")
              : mode.startsWith("fd-budget")
                ? Effect.succeed("/dev/null")
                : missing.readLink(path),
        }),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: () => {
            lsofSpawns += 1;
            if (mode === "fd-budget-no-lsof") return lsofNotInstalled;
            return Effect.succeed(processOutput(`p1234\ncnode\nn*:${LSOF_TEST_PORT}\n`));
          },
        }),
        Layer.succeed(HostProcess.Platform, mode === "darwin" ? "darwin" : "linux"),
        FetchHttpClient.layer,
      ),
    ),
  );
  return Effect.gen(function* () {
    const scanner = yield* ownedScanner();
    expect((yield* scanner.scan()).map(({ port }) => port)).toEqual(
      mode === "fd-budget-no-lsof" ? [8765] : fallback ? [LSOF_TEST_PORT] : [],
    );
    if (mode === "fd-budget-no-lsof") {
      for (let i = 0; i < 3; i += 1) {
        expect((yield* scanner.scan()).map(({ port }) => port)).toEqual([8765]);
      }
      expect(procWalks).toBe(4);
    }
    expect(lsofSpawns).toBe(fallback ? 1 : 0);
  }).pipe(Effect.provide(layer));
});

effectIt.effect("ignores a partial Windows netstat snapshot when one query exits nonzero", () => {
  let ipv6Fails = true;
  const requests: string[] = [];
  const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
    requests.push(String(input));
    return Promise.resolve(new Response("hello", { headers: { "content-type": "text/html" } }));
  }) as typeof globalThis.fetch;
  const layer = layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) => {
            if (input.command === String.raw`C:\Windows\System32\tasklist.exe`) {
              return Effect.succeed(
                processOutput('"node.exe","1234","Console","1","50,000 K"\r\n'),
              );
            }
            const isIpv6 = input.args.includes("tcpv6");
            return Effect.succeed({
              stdout: isIpv6
                ? ""
                : "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       1234\r\n",
              stderr: "",
              code: isIpv6 && ipv6Fails ? ChildProcessSpawner.ExitCode(1) : null,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            });
          },
        }),
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(HostProcess.Environment, {}),
        FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn))),
      ),
    ),
  );

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    yield* scanner.registerTerminalProcesses({
      threadId: "scanner-thread",
      terminalId: "scanner-terminal",
      processIds: [1234],
    });
    expect(yield* scanner.scan()).toEqual([]);
    ipv6Fails = false;
    expect(yield* scanner.scan()).toMatchObject([
      { port: 5173, pid: 1234, processName: "node", url: "http://localhost:5173" },
    ]);
    expect(requests).toEqual([]);
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(WindowsTcpListeners.NativeBinding, null),
    Effect.provideService(WindowsProcessNames.NativeBinding, null),
  );
});

effectIt.effect(
  "reads Windows IPv4 and IPv6 TCP listeners natively via FFI without spawning netstat",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "win32") return;
      const bindServer = (host: string) =>
        Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly server: NodeNet.Server; readonly port: number }>(
                (resolve, reject) => {
                  const server = NodeNet.createServer();
                  server.once("error", reject);
                  server.listen(0, host, () => {
                    const address = server.address();
                    if (address === null || typeof address === "string") {
                      server.close();
                      reject(new Error(`Unexpected socket address for ${host}`));
                      return;
                    }
                    resolve({ server, port: address.port });
                  });
                },
              ),
          ),
          ({ server }) =>
            Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
      const v4 = yield* bindServer("127.0.0.1");
      const v6 = yield* bindServer("::1");
      let spawnCalls = 0;
      const runner: ProcessRunner.ProcessRunner["Service"] = {
        run: () =>
          Effect.sync(() => {
            spawnCalls += 1;
            throw new Error("should not spawn netstat when native FFI is available");
          }),
      };
      const listeners = yield* WindowsTcpListeners.queryWindowsTcpListeners(runner, "netstat.exe");
      expect(spawnCalls).toBe(0);
      expect(listeners).not.toBeNull();
      expect(listeners).toContainEqual({ port: v4.port, pid: process.pid });
      expect(listeners).toContainEqual({ port: v6.port, pid: process.pid });
    }).pipe(Effect.scoped),
);

effectIt.effect("rechecks the socket owner before stopping a Linux server without lsof", () => {
  let holder = "4242";
  const missing = FileSystem.makeNoop({});
  const layer = layerProbeFailure(
    (input) =>
      isLsofProbe(input)
        ? lsofNotInstalled
        : Effect.succeed(processOutput("4242 1 4300\n5000 1 5300\n")),
    () => Promise.resolve(new Response("app", { headers: { "content-type": "text/html" } })),
    FileSystem.layerNoop({
      readFileString: (path) => {
        if (path === "/proc/net/tcp") {
          return Effect.succeed(PROC_NET_TCP.split("\n").slice(0, 2).join("\n"));
        }
        if (/^\/proc\/(4242|5000)\/comm$/.test(path)) return Effect.succeed("node\n");
        if (/^\/proc\/(4242|5000)\/environ$/.test(path)) {
          return Effect.succeed(`${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`);
        }
        return missing.readFileString(path);
      },
      readDirectory: (path) => {
        if (path === "/proc") return Effect.succeed(["4242", "5000"]);
        if (/^\/proc\/(4242|5000)\/fd$/.test(path)) {
          return Effect.succeed(path === `/proc/${holder}/fd` ? ["3"] : []);
        }
        return missing.readDirectory(path);
      },
      readLink: (path) =>
        path === `/proc/${holder}/fd/3` ? Effect.succeed("socket:[5001]") : missing.readLink(path),
    }),
  );

  const signal = makeMissingSignal();
  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    expect(yield* scanner.scan()).toMatchObject([{ pid: 4242, port: 8765 }]);

    // The socket outlives its original holder. Its old pid now belongs to another agent job.
    holder = "5000";
    const result = yield* scanner
      .stopServer({ pid: 4242, port: 8765 })
      .pipe(Effect.match({ onFailure: (error) => error.reason, onSuccess: () => null }));
    expect(signal).not.toHaveBeenCalled();
    expect(result).toBe("not-found");
    expect(yield* scanner.scan()).toMatchObject([{ pid: 5000, port: 8765 }]);
    yield* scanner.stopServer({ pid: 5000, port: 8765 });
    expect(signal).toHaveBeenCalledExactlyOnceWith(5300, "SIGTERM");
  }).pipe(Effect.provide(layer), Effect.provideService(PortScanner.ProcessGroupSignaler, signal));
});

effectIt.effect.each(["linux", "darwin"] as const)(
  "attributes listeners to the agent thread in their environment on %s, after the agent exits",
  (platform) => {
    const agentPort = 43_124;
    const otherPort = 43_125;
    // The agent CLI has the thread in its environment too; its own port is not a server.
    const agentListener = `p4242\ncnode\nn127.0.0.1:${agentPort}\np4300\ncagy\nn127.0.0.1:43126\n`;
    const otherListener = `p5000\ncpostgres\nn127.0.0.1:${otherPort}\n`;
    let lsofStdout = otherListener;
    let lsofFails = false;
    let exitDuringLsof: (() => void) | undefined;
    let environmentFails = false;
    let lsofCalls = 0;
    let environmentReads = 0;
    const requests: string[] = [];
    const missing = FileSystem.makeNoop({});
    const procEnviron: Record<string, string> = {
      "/proc/4242/environ": `PATH=/usr/bin\0${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/5000/environ": "PATH=/usr/bin\0",
    };
    const procAgent: Record<string, string> = {
      "/proc/4242/stat": "4242 (node) S 4300 4242 4242 0",
      "/proc/4300/environ": `${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4300/stat": `4300 (agy acp) S ${process.pid} 4300 4300 0`,
    };
    const layer = layerScanner.pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readFileString: (path) => {
              const agent = procAgent[path];
              if (agent !== undefined) return Effect.succeed(agent);
              const content = procEnviron[path];
              if (content === undefined) return missing.readFileString(path);
              environmentReads += 1;
              return Effect.succeed(content);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (isLsofProbe(input)) {
                lsofCalls += 1;
                exitDuringLsof?.();
                return lsofFails
                  ? Effect.fail(
                      new ProcessRunner.ProcessTimeoutError({
                        command: input.command,
                        argumentCount: input.args.length,
                        cwd: input.cwd,
                        timeoutMs: 5_000,
                      }),
                    )
                  : Effect.succeed(processOutput(lsofStdout));
              }
              if (input.args[0] === "-A") {
                return Effect.succeed(processOutput(`4242 4300 4242\n4300 ${process.pid} 4300\n`));
              }
              if (environmentFails) {
                return Effect.fail(
                  new ProcessRunner.ProcessTimeoutError({
                    command: input.command,
                    argumentCount: input.args.length,
                    timeoutMs: 5_000,
                  }),
                );
              }
              environmentReads += 1;
              return Effect.succeed(
                processOutput(
                  `  4242 4300 4242 node server.js PATH=/usr/bin ${PortScanner.AGENT_THREAD_ENV}=thread-agent HOME=/Users/dev\n` +
                    `  4300 ${process.pid} 4300 agy acp ${PortScanner.AGENT_THREAD_ENV}=thread-agent\n` +
                    "  5000     1 5000 postgres -D /data PATH=/usr/bin\n",
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, platform),
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(FetchHttpClient.Fetch, (input) => {
                requests.push(String(input));
                return Promise.resolve(
                  new Response("app", { headers: { "content-type": "text/html" } }),
                );
              }),
            ),
          ),
        ),
      ),
    );

    const signal = makeMissingSignal();
    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      // Startup reads listeners once. With none marked, later scans stay idle.
      expect(yield* scanner.scan()).toEqual([]);
      expect(yield* scanner.scan()).toEqual([]);
      expect(lsofCalls).toBe(1);

      // The agent exits before any client looks, and the first read fails; its server is still
      // found.
      lsofStdout = `${agentListener}${otherListener}`;
      scanner.trackAgent()();
      lsofFails = true;
      expect(yield* scanner.scan()).toEqual([]);
      lsofFails = false;
      if (platform === "darwin") {
        environmentFails = true;
        expect(yield* scanner.scan()).toEqual([]);
        environmentFails = false;
      }
      expect(yield* scanner.scan()).toMatchObject([
        { port: agentPort, pid: 4242, terminal: null, agent: { threadId: "thread-agent" } },
      ]);
      expect(requests).toEqual([]);

      expect(yield* scanner.scan()).toHaveLength(1);
      expect(environmentReads).toBe(2);

      // Stop reads its target's environment again rather than trust the cache, and still finds it.
      yield* scanner.stopServer({ pid: 4242, port: agentPort });
      expect(signal).toHaveBeenCalledExactlyOnceWith(4242, "SIGTERM");
      expect(environmentReads).toBe(3);

      lsofStdout = otherListener;
      expect(yield* scanner.scan()).toEqual([]);
      const lsofCallsAfterExit = lsofCalls;
      expect(yield* scanner.scan()).toEqual([]);
      expect(lsofCalls).toBe(lsofCallsAfterExit);

      // The agent leaves a server after lsof takes its snapshot but before it returns.
      exitDuringLsof = scanner.trackAgent();
      expect(yield* scanner.scan()).toEqual([]);
      exitDuringLsof = undefined;
      lsofStdout = agentListener;
      expect(yield* scanner.scan()).toMatchObject([
        { port: agentPort, agent: { threadId: "thread-agent" } },
      ]);
    }).pipe(Effect.provide(layer), Effect.provideService(PortScanner.ProcessGroupSignaler, signal));
  },
);

// https://github.com/pingdotgg/t3code/issues/51779
effectIt.effect.each(["linux", "darwin"] as const)(
  "does not list loopback ports of stdio MCP servers the agent CLI runs on %s",
  (platform) => {
    // colab-mcp under agy, as the report's `ps`: one copy spawned directly, one through `uv`. Both
    // stay in the agent CLI's process group, inherit its thread id, and open a loopback socket
    // as soon as the MCP server initializes.
    const missing = FileSystem.makeNoop({});
    const procFiles: Record<string, string> = {
      "/proc/4300/environ": `${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4300/stat": `4300 (agy) S ${process.pid} 4300 4300 0`,
      "/proc/4400/environ": `${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4400/stat": "4400 (uv) S 4300 4300 4300 0",
      "/proc/4500/environ": `${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4500/stat": "4500 (python3) S 4300 4300 4300 0",
      "/proc/4600/environ": `${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4600/stat": "4600 (python) S 4400 4300 4300 0",
    };
    const layer = layerScanner.pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readFileString: (path) => {
              const content = procFiles[path];
              return content === undefined ? missing.readFileString(path) : Effect.succeed(content);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.succeed(
                processOutput(
                  isLsofProbe(input)
                    ? "p4500\ncpython3\nn[::1]:52749\nn127.0.0.1:52750\n" +
                        "p4600\ncpython\nn[::1]:52756\nn127.0.0.1:52757\n"
                    : input.args.includes("-E")
                      ? `4500 4300 4300 python3 colab-mcp ${PortScanner.AGENT_THREAD_ENV}=thread-agent\n` +
                        `4600 4400 4300 python colab-mcp ${PortScanner.AGENT_THREAD_ENV}=thread-agent\n`
                      : input.args.includes("pid=,ppid=")
                        ? `4300 ${process.pid}\n`
                        : `4300 ${process.pid} 4300\n4400 4300 4300\n4500 4300 4300\n4600 4400 4300\n`,
                ),
              ),
          }),
          Layer.succeed(HostProcess.Platform, platform),
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(FetchHttpClient.Fetch, () =>
                Promise.reject(new Error("not an HTTP server")),
              ),
            ),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      expect(yield* scanner.scan()).toEqual([]);
    }).pipe(Effect.provide(layer));
  },
);

// https://github.com/pingdotgg/t3code/issues/57211
effectIt.effect.each(
  (["linux", "darwin", "win32"] as const).flatMap((platform) =>
    (["binary", "npm launcher"] as const).map((cli) => ({ platform, cli })),
  ),
)(
  "does not pin a session on a stdio MCP server Codex starts outside its group ($platform, $cli)",
  ({ platform, cli }) => {
    // `codex app-server` starts each stdio MCP server as the leader of a new process group, with
    // the thread id T3 Code passes in its env. The server opens a loopback port for itself.
    const thread = ThreadId.make("thread-agent");
    const missing = FileSystem.makeNoop({});
    // From npm, `codex` is a Node launcher that runs the binary in its own group.
    const codexParent = cli === "binary" ? process.pid : 4200;
    // A dev server an MCP tool starts detached inherits the MCP server's whole environment.
    const processes = new Map([
      [4200, { parent: process.pid, group: 4200, command: "node codex.js", marked: false }],
      [4300, { parent: codexParent, group: codexParent, command: "codex", marked: false }],
      [4500, { parent: 4300, group: 4500, command: "node firecrawl-local mcp", marked: true }],
      [4600, { parent: 4500, group: 4600, command: "node vite", marked: true }],
      // Default spawn options leave a dev server in the MCP server's group.
      [4700, { parent: 4500, group: 4500, command: "node server.js", marked: true }],
      // T3 Code starts an MCP server itself where it relays the agent's calls.
      [4800, { parent: process.pid, group: 4800, command: "node relayed mcp", marked: true }],
      [4900, { parent: 4800, group: 4800, command: "node server.js", marked: true }],
    ]);
    const environment = (pid: number) =>
      processes.get(pid)?.marked
        ? [`${PortScanner.AGENT_THREAD_ENV}=${thread}`, `${PortScanner.AGENT_MCP_SERVER_ENV}=1`]
        : ["PATH=/usr/bin"];
    const requestedRows = (
      pids: string | undefined,
      row: (pid: number, found: NonNullable<ReturnType<typeof processes.get>>) => string,
    ) =>
      (pids ?? "")
        .split(",")
        .map(Number)
        .flatMap((pid) => {
          const found = processes.get(pid);
          return found === undefined ? [] : [row(pid, found)];
        })
        .join("\n");
    let listeners = [4500];
    const layer = layerScanner.pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readFileString: (path) => {
              const [, pid, file] = /^\/proc\/(\d+)\/(environ|stat)$/.exec(path) ?? [];
              const found = processes.get(Number(pid));
              if (found === undefined) return missing.readFileString(path);
              return Effect.succeed(
                file === "environ"
                  ? `${environment(Number(pid)).join("\0")}\0`
                  : `${pid} (${found.command}) S ${found.parent} ${found.group} ${found.group} 0`,
              );
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (input.command === "netstat.exe") {
                return Effect.succeed(
                  processOutput(
                    input.args.includes("tcpv6")
                      ? ""
                      : listeners
                          .map((pid) => `  TCP    127.0.0.1:${pid}  0.0.0.0:0  LISTENING  ${pid}`)
                          .join("\r\n"),
                  ),
                );
              }
              if (input.command.endsWith("powershell.exe")) {
                const rows = (input.stdin ?? "")
                  .split(",")
                  .map(Number)
                  .flatMap((pid) => {
                    const found = processes.get(pid);
                    if (found === undefined) return [];
                    if (!found.marked) return [`${pid}\t${found.parent}\t\t\t${found.command}`];
                    return [
                      `${pid}\t${found.parent}\t${PortScanner.AGENT_THREAD_ENV}\t${thread}\t${found.command}`,
                      `${pid}\t${found.parent}\t${PortScanner.AGENT_MCP_SERVER_ENV}\t1\t${found.command}`,
                    ];
                  });
                return Effect.succeed(processOutput(rows.join("\r\n")));
              }
              if (isLsofProbe(input)) {
                return Effect.succeed(
                  processOutput(
                    listeners.map((pid) => `p${pid}\ncnode\nn127.0.0.1:${pid}\n`).join(""),
                  ),
                );
              }
              const columns = input.args[input.args.indexOf("-o") + 1];
              return Effect.succeed(
                processOutput(
                  requestedRows(input.args.at(-1), (pid, found) =>
                    input.args.includes("-E")
                      ? `${pid} ${found.parent} ${found.group} ${found.command} ${environment(pid).join(" ")}`
                      : columns === "pid=,ppid="
                        ? `${pid} ${found.parent}`
                        : `${pid} ${found.parent} ${found.group}`,
                  ),
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(FetchHttpClient.Fetch, () =>
                Promise.reject(new Error("not an HTTP server")),
              ),
            ),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      scanner.trackAgent();
      // A pinned session is never closed, so a pending provider update waits on it forever.
      expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(false);
      // Windows scans list terminal servers only.
      if (platform !== "win32") expect(yield* scanner.scan()).toEqual([]);

      listeners = [4500, 4600];
      if (platform !== "win32") {
        expect(yield* scanner.scan()).toMatchObject([{ pid: 4600, agent: { threadId: thread } }]);
      }
      expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(true);

      listeners = [4500, 4700];
      if (platform !== "win32") {
        expect(yield* scanner.scan()).toMatchObject([{ pid: 4700, agent: { threadId: thread } }]);
      }
      expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(true);

      listeners = [4800];
      expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(false);
      listeners = [4800, 4900];
      expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(true);

      // The MCP server exits. Unix reparents its dev server, here to a user service manager.
      listeners = [4600];
      processes.delete(4500);
      if (platform !== "win32") {
        processes.set(4600, { ...processes.get(4600)!, parent: 900 });
        processes.set(900, { parent: 1, group: 900, command: "systemd", marked: false });
      }
      expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(true);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(WindowsProcessEnvironment.NativeBinding, null),
      Effect.provideService(WindowsTcpListeners.NativeBinding, null),
    );
  },
);

effectIt.effect("stops only a job's own process group", () =>
  Effect.sync(() => {
    const serverPid = 100;
    const launcherPid = 150;
    const rows = [
      { pid: 10, ppid: 1, pgid: 10 }, // `vp run dev`, whose job holds this server
      { pid: 20, ppid: 10, pgid: 10 }, // the web dev server in the same job
      { pid: serverPid, ppid: 10, pgid: 10 },
      { pid: launcherPid, ppid: serverPid, pgid: 10 }, // Linux ProcessLauncher worker
      { pid: 200, ppid: serverPid, pgid: 200 }, // direct agent CLI
      { pid: 210, ppid: 200, pgid: 200 }, // a server it spawned without a group of its own
      { pid: 250, ppid: launcherPid, pgid: 250 }, // launcher-spawned agent CLI (e.g. agy acp)
      { pid: 260, ppid: 250, pgid: 250 }, // a server in the launcher-spawned agent CLI's group
      { pid: 270, ppid: 250, pgid: 270 }, // a job started by the launcher-spawned agent CLI
      { pid: 300, ppid: 200, pgid: 300 }, // agent tool shell
      { pid: 400, ppid: 300, pgid: 400 }, // `npm run dev &`
      { pid: 401, ppid: 400, pgid: 400 },
      { pid: 500, ppid: serverPid, pgid: 500 }, // terminal shell
      { pid: 600, ppid: 500, pgid: 600 }, // terminal job
    ];
    const table = new Map(rows.map((row) => [row.pid, row]));
    expect(PortScanner.stoppableProcessGroup(table, 401, serverPid, launcherPid)).toBe(400);
    expect(PortScanner.stoppableProcessGroup(table, 600, serverPid, launcherPid)).toBe(600);
    expect(PortScanner.stoppableProcessGroup(table, 270, serverPid, launcherPid)).toBe(270);
    for (const pid of [20, 150, 210, 250, 260, 500, 999]) {
      expect(PortScanner.stoppableProcessGroup(table, pid, serverPid, launcherPid)).toBeNull();
    }
    // The tool shell is the command; its `npm run dev &` job only inherited the name.
    const variables = new Map([
      [200, new Map<string, string>()],
      [300, new Map([["COMMAND", "a"]])],
      [400, new Map([["COMMAND", "a"]])],
    ]);
    expect([...PortScanner.agentCommandsInGroup(variables, table.get(300)!)]).toEqual([
      ["COMMAND", "a"],
    ]);
    expect(PortScanner.agentCommandsInGroup(variables, table.get(400)!).size).toBe(0);
    expect(PortScanner.agentCommandsInGroup(variables, table.get(600)!).size).toBe(0);
  }),
);

effectIt.effect(
  "on macOS, a stop names the command in the leader's environment, not its parent's arguments",
  () => {
    const port = 43_127;
    // macOS `ps -E` prints the environment after the arguments; plain `ps` prints only the arguments.
    const command = (row: { command: string; env: string }, withEnvironment: boolean) =>
      withEnvironment
        ? `${row.command} PATH=/usr/bin ${PortScanner.AGENT_THREAD_ENV}=thread-a ${row.env}`.trim()
        : row.command;
    const leader = { command: "node server.js", env: "COMMAND=cmd-a" };
    const parent = {
      command: "/bin/bash -c set -m; COMMAND=cmd-a node server.js & wait",
      env: "",
    };
    const layer = layerScanner.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerNoProc,
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (isLsofProbe(input)) {
                return Effect.succeed(processOutput(`p4242\ncnode\nn127.0.0.1:${port}\n`));
              }
              if (input.args[0] === "-A") {
                return Effect.succeed(
                  processOutput(`4242 4300 4242\n4300 4200 4300\n4200 ${process.pid} 4200\n`),
                );
              }
              const withEnvironment = input.args.includes("-E");
              const withParent = input.args.includes("pid=,ppid=,pgid=,command=");
              return Effect.succeed(
                processOutput(
                  `  4242${withParent ? " 4300 4242" : ""} ${command(leader, withEnvironment)}\n` +
                    `  4300${withParent ? " 4200 4300" : ""} ${command(parent, withEnvironment)}\n`,
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, "darwin"),
          FetchHttpClient.layer,
        ),
      ),
    );

    const signal = makeMissingSignal();
    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      scanner.trackAgent();
      const stops: string[] = [];
      yield* scanner.watchAgentCommandStops({
        variable: "COMMAND",
        onStop: (stopped) => Effect.sync(() => stops.push(stopped)),
        onStopAbandoned: () => Effect.void,
      });
      expect(yield* scanner.scan()).toMatchObject([{ pid: 4242, agent: { threadId: "thread-a" } }]);
      yield* scanner.stopServer({ pid: 4242, port });
      expect(signal).toHaveBeenCalledExactlyOnceWith(4242, "SIGTERM");
      expect(stops).toEqual(["cmd-a"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(PortScanner.ProcessGroupSignaler, signal),
    );
  },
);

effectIt.effect.each(["linux-proc", "linux-lsof", "darwin", "win32"] as const)(
  "detects per-PID agent servers on %s even across shared ports and refreshes reused PIDs while retained",
  (mode) => {
    const platform = mode === "darwin" || mode === "win32" ? mode : "linux";
    const missing = FileSystem.makeNoop({});
    const threadA = ThreadId.make("thread-agent-a");
    const threadB = ThreadId.make("thread-agent-b");
    const cliThread = ThreadId.make("thread-cli");
    const terminalThread = ThreadId.make("thread-terminal");
    const directThread = ThreadId.make("thread-direct");
    const ambiguousThread = ThreadId.make("thread-ambiguous");
    const aliasEnvironmentKey = "COPILOT_AGENT_SESSION_ID";
    const processEnvironmentKey = ProviderHost.PROVIDER_NATIVE_PROCESS_ENVIRONMENT_KEY;
    let reused = false;
    // Ports: 43130 = A87A (shared by threadA, threadB, and unowned PID 4500),
    // 43131 = A87B (agent CLI), 43132 = A87C (terminal).
    const procTcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:A87A 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5001",
      "   1: 00000000:A87A 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5003",
      "   2: 0100007F:A87B 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5004",
      "   3: 0100007F:A87C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5005",
    ].join("\n");
    const procTcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000001000000:A87A 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5002",
    ].join("\n");
    const procInodesByPid: Record<string, string> = {
      "4242": "5001",
      "4243": "5002",
      "4500": "5003",
      "4300": "5004",
      "4400": "5005",
    };
    const layer = layerScanner.pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readDirectory: (path) => {
              if (mode !== "linux-proc") return missing.readDirectory(path);
              if (path === "/proc") return Effect.succeed(Object.keys(procInodesByPid));
              const match = /^\/proc\/(\d+)\/fd$/.exec(path);
              if (match && procInodesByPid[match[1]!]) return Effect.succeed(["3"]);
              return missing.readDirectory(path);
            },
            readLink: (path) => {
              if (mode !== "linux-proc") return missing.readLink(path);
              const match = /^\/proc\/(\d+)\/fd\/3$/.exec(path);
              const inode = match ? procInodesByPid[match[1]!] : undefined;
              return inode ? Effect.succeed(`socket:[${inode}]`) : missing.readLink(path);
            },
            readFileString: (path) => {
              if (mode === "linux-proc") {
                if (path === "/proc/net/tcp") return Effect.succeed(procTcp);
                if (path === "/proc/net/tcp6") return Effect.succeed(procTcp6);
                if (/^\/proc\/\d+\/comm$/.test(path)) return Effect.succeed("node\n");
              }
              if (path === "/proc/4242/environ") {
                return Effect.succeed(
                  reused
                    ? `${PortScanner.AGENT_THREAD_ENV}=${directThread}\0${aliasEnvironmentKey}=session-a\0${processEnvironmentKey}=generation-1\0`
                    : `${aliasEnvironmentKey}=session-a\0${processEnvironmentKey}=generation-1\0`,
                );
              }
              if (path === "/proc/4242/stat") return Effect.succeed("4242 (node) S 1 4242 4242 0");
              if (path === "/proc/4242/cmdline") return Effect.succeed("node\0dev-a.js\0");
              if (path === "/proc/4243/environ") {
                return Effect.succeed(
                  `${aliasEnvironmentKey}=session-b\0${processEnvironmentKey}=generation-1\0`,
                );
              }
              if (path === "/proc/4243/stat") return Effect.succeed("4243 (node) S 1 4243 4243 0");
              if (path === "/proc/4243/cmdline") return Effect.succeed("node\0dev-b.js\0");
              if (path === "/proc/4500/environ") {
                return Effect.succeed(
                  `${aliasEnvironmentKey}=session-unknown\0${processEnvironmentKey}=other-process\0`,
                );
              }
              if (path === "/proc/4500/stat") return Effect.succeed("4500 (nginx) S 1 4500 4500 0");
              if (path === "/proc/4500/cmdline") return Effect.succeed("nginx\0");
              if (path === "/proc/4300/environ") {
                return Effect.succeed(
                  `${aliasEnvironmentKey}=session-cli\0${processEnvironmentKey}=generation-1\0`,
                );
              }
              if (path === "/proc/4300/stat") {
                return Effect.succeed(`4300 (claude) S ${process.pid} 4300 4300 0`);
              }
              if (path === "/proc/4300/cmdline") return Effect.succeed("claude\0");
              if (path === "/proc/4400/environ") {
                return Effect.succeed(
                  `${aliasEnvironmentKey}=session-terminal\0${processEnvironmentKey}=generation-1\0`,
                );
              }
              if (path === "/proc/4400/stat") {
                return Effect.succeed("4400 (vite) S 4399 4400 4400 0");
              }
              if (path === "/proc/4400/cmdline") return Effect.succeed("vite\0");
              return missing.readFileString(path);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (mode === "linux-proc") {
                return processProbeFailure(input);
              }
              if (input.command === "netstat.exe") {
                return Effect.succeed(
                  processOutput(
                    input.args.includes("tcpv6")
                      ? "  TCP    [::1]:43130            [::]:0                 LISTENING       4243\r\n"
                      : "  TCP    127.0.0.1:43130        0.0.0.0:0              LISTENING       4242\r\n" +
                          "  TCP    0.0.0.0:43130          0.0.0.0:0              LISTENING       4500\r\n" +
                          "  TCP    127.0.0.1:43131        0.0.0.0:0              LISTENING       4300\r\n" +
                          "  TCP    127.0.0.1:43132        0.0.0.0:0              LISTENING       4400\r\n",
                  ),
                );
              }
              if (input.command.endsWith("powershell.exe")) {
                const rows: Record<string, string> = {
                  "4242":
                    `4242\t1\t${aliasEnvironmentKey}\tsession-a\tnode dev-a.js\r\n` +
                    `4242\t1\t${processEnvironmentKey}\tgeneration-1\tnode dev-a.js` +
                    (reused
                      ? `\r\n4242\t1\t${PortScanner.AGENT_THREAD_ENV}\t${directThread}\tnode dev-a.js`
                      : ""),
                  "4243":
                    `4243\t1\t${aliasEnvironmentKey}\tsession-b\tnode dev-b.js\r\n` +
                    `4243\t1\t${processEnvironmentKey}\tgeneration-1\tnode dev-b.js`,
                  "4500":
                    `4500\t1\t${aliasEnvironmentKey}\tsession-unknown\tnginx\r\n` +
                    `4500\t1\t${processEnvironmentKey}\tother-process\tnginx`,
                  "4300":
                    `4300\t${process.pid}\t${aliasEnvironmentKey}\tsession-cli\tclaude\r\n` +
                    `4300\t${process.pid}\t${processEnvironmentKey}\tgeneration-1\tclaude`,
                  "4400":
                    `4400\t1\t${aliasEnvironmentKey}\tsession-terminal\tvite\r\n` +
                    `4400\t1\t${processEnvironmentKey}\tgeneration-1\tvite`,
                };
                const requested = (input.stdin ?? "").split(",");
                return Effect.succeed(
                  processOutput(
                    requested.flatMap((pid) => (rows[pid] ? [rows[pid]] : [])).join("\r\n"),
                  ),
                );
              }
              if (isLsofProbe(input)) {
                return Effect.succeed(
                  processOutput(
                    "p4242\ncnode\nn127.0.0.1:43130\n" +
                      "p4243\ncnode\nn[::1]:43130\n" +
                      "p4500\ncnginx\nn*:43130\n" +
                      "p4300\ncclaude\nn127.0.0.1:43131\n" +
                      "p4400\ncvite\nn127.0.0.1:43132\n",
                  ),
                );
              }
              return Effect.succeed(
                processOutput(
                  `  4242 1 4242 node dev-a.js ${reused ? `${PortScanner.AGENT_THREAD_ENV}=${directThread}` : ""} ${aliasEnvironmentKey}=session-a ${processEnvironmentKey}=generation-1\n` +
                    `  4243 1 4243 node dev-b.js ${aliasEnvironmentKey}=session-b ${processEnvironmentKey}=generation-1\n` +
                    `  4500 1 4500 nginx ${aliasEnvironmentKey}=session-unknown ${processEnvironmentKey}=other-process\n` +
                    `  4300 ${process.pid} 4300 claude ${aliasEnvironmentKey}=session-cli ${processEnvironmentKey}=generation-1\n` +
                    `  4400 4399 4400 vite ${aliasEnvironmentKey}=session-terminal ${processEnvironmentKey}=generation-1\n`,
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      const registration = {
        providerInstanceId: ProviderInstanceId.make("copilot"),
        processGeneration: "generation-1",
        aliasEnvironmentKey,
      };
      const releaseA = scanner.registerProviderNativeSession({
        ...registration,
        runtimeId: "runtime-a",
        aliasValue: "session-a",
        threadId: threadA,
      });
      scanner.registerProviderNativeSession({
        ...registration,
        runtimeId: "runtime-b",
        aliasValue: "session-b",
        threadId: threadB,
      });
      scanner.registerProviderNativeSession({
        ...registration,
        runtimeId: "runtime-cli",
        aliasValue: "session-cli",
        threadId: cliThread,
      });
      scanner.registerProviderNativeSession({
        ...registration,
        runtimeId: "runtime-terminal",
        aliasValue: "session-terminal",
        threadId: terminalThread,
      });
      yield* scanner.registerTerminalProcesses({
        threadId: terminalThread,
        terminalId: "term-1",
        processIds: [4400],
      });

      // Both threads sharing port 43130 with an unowned listener are still detected.
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(true);
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadB]))).toBe(true);
      const releaseCollision = scanner.registerProviderNativeSession({
        ...registration,
        providerInstanceId: ProviderInstanceId.make("copilot-other"),
        runtimeId: "runtime-collision",
        aliasValue: "session-a",
        threadId: threadB,
      });
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(false);
      releaseCollision();
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(true);
      const releaseGenerationCollision = scanner.registerProviderNativeSession({
        ...registration,
        processGeneration: "generation-2",
        runtimeId: "runtime-generation-collision",
        aliasValue: "session-a",
        threadId: ambiguousThread,
      });
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(true);
      expect(yield* scanner.hasAgentServerForThreads(new Set([ambiguousThread]))).toBe(false);
      releaseGenerationCollision();
      // Agent CLI and terminal-owned servers remain excluded.
      expect(yield* scanner.hasAgentServerForThreads(new Set([cliThread]))).toBe(false);
      expect(yield* scanner.hasAgentServerForThreads(new Set([terminalThread]))).toBe(false);

      // Even while retained, lifecycle checks re-read ownership so a reused PID cannot pin a session.
      yield* scanner.retain;
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(true);
      releaseA();
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(false);
      scanner.registerProviderNativeSession({
        ...registration,
        runtimeId: "runtime-a",
        aliasValue: "session-a",
        threadId: threadA,
      });
      reused = true;
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(false);
      expect(yield* scanner.hasAgentServerForThreads(new Set([directThread]))).toBe(true);
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadB]))).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(WindowsProcessEnvironment.NativeBinding, null),
      Effect.provideService(WindowsTcpListeners.NativeBinding, null),
    );
  },
);

// https://github.com/pingdotgg/t3code/issues/63190
effectIt.effect("finds an agent's macOS server whose process.title hides its environment", () => {
  const thread = ThreadId.make("thread-agent");
  const marker = `${PortScanner.AGENT_THREAD_ENV}=${thread}`;
  // `nohup next dev &`: the tool shell has exited, and Node's process.title leaves `ps -E` only
  // the title of the process that listens.
  const processes = [
    { pid: 4300, parent: process.pid, group: 4300, command: "claude", environment: marker },
    { pid: 4500, parent: 1, group: 4400, command: "node next dev", environment: marker },
    { pid: 4600, parent: 4500, group: 4400, command: "next-server (v16.4.6)", environment: "" },
  ];
  const layer = layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) => {
            if (isLsofProbe(input)) {
              return Effect.succeed(processOutput("p4600\ncnode\nn127.0.0.1:47101\n"));
            }
            const pidsAt = input.args.indexOf("-p");
            const pids = pidsAt === -1 ? null : input.args[pidsAt + 1]!.split(",").map(Number);
            const columns = input.args[input.args.indexOf("-o") + 1]!.split(",");
            return Effect.succeed(
              processOutput(
                processes
                  .filter(({ pid }) => pids === null || pids.includes(pid))
                  .map((row) =>
                    columns
                      .map((column) => {
                        if (column === "pid=") return row.pid;
                        if (column === "ppid=") return row.parent;
                        if (column === "pgid=") return row.group;
                        return input.args.includes("-E")
                          ? `${row.command} ${row.environment}`
                          : row.command;
                      })
                      .join(" "),
                  )
                  .join("\n"),
              ),
            );
          },
        }),
        Layer.succeed(HostProcess.Platform, "darwin"),
        Layer.succeed(HostProcess.Environment, {}),
        FetchHttpClient.layer,
      ),
    ),
  );

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    // Without this the idle release closes the session and kills the server with it.
    expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(true);
  }).pipe(Effect.provide(layer), Effect.provideService(MacProcessEnvironment.NativeBinding, null));
});

effectIt.effect("finds a renamed macOS server that was reparented to launchd", () => {
  const thread = ThreadId.make("thread-agent");
  // What the kernel returns once `process.title` has padded the arguments with NULs.
  const kernelArguments = Buffer.from(
    `\x03\0\0\0/usr/local/bin/node\0\0next-server\0\0\0\0\0PATH=/usr/bin\0${PortScanner.AGENT_THREAD_ENV}=${thread}\0`,
  );
  const layer = layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.succeed(
              processOutput(
                isLsofProbe(input)
                  ? "p4600\ncnode\nn127.0.0.1:47101\n"
                  : "4600 1 4400 next-server  \n",
              ),
            ),
        }),
        Layer.succeed(HostProcess.Platform, "darwin"),
        Layer.succeed(HostProcess.Environment, {}),
        FetchHttpClient.layer,
      ),
    ),
  );

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    expect(yield* scanner.hasAgentServerForThreads(new Set([thread]))).toBe(true);
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(MacProcessEnvironment.NativeBinding, {
      DataType: FfiRs.DataType,
      load: ((call: { paramsValue: [Buffer, number, Buffer, Buffer] }) => {
        const [mib, , output, size] = call.paramsValue;
        if (mib.readInt32LE(8) !== 4600) return -1;
        size.writeBigUInt64LE(BigInt(kernelArguments.copy(output)));
        return 0;
      }) as unknown as typeof FfiRs.load,
    }),
  );
});

effectIt.effect("attributes Windows listeners from precise thread and native-alias markers", () => {
  const directPid = 4_301;
  const aliasPid = 4_302;
  const directThread = ThreadId.make("thread-windows-direct");
  const aliasThread = ThreadId.make("thread-windows-alias");
  const processGeneration = "generation-windows-alias";
  const aliasValue = "session-windows-alias";
  const layer = layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) => {
            if (input.command === "netstat.exe") {
              return Effect.succeed(
                processOutput(
                  input.args.includes("tcpv6")
                    ? ""
                    : "  TCP    127.0.0.1:43150        0.0.0.0:0              LISTENING       4301\r\n" +
                        "  TCP    127.0.0.1:43151        0.0.0.0:0              LISTENING       4302\r\n",
                ),
              );
            }
            if (input.command.endsWith("powershell.exe")) {
              return Effect.succeed(
                processOutput(
                  `${directPid}\t1\tT3CODE_THREAD_ID\t${directThread}\tnode direct.js\r\n` +
                    `${aliasPid}\t1\tCOPILOT_AGENT_SESSION_ID\t${aliasValue}\tnode alias.js\r\n` +
                    `${aliasPid}\t1\t${ProviderHost.PROVIDER_NATIVE_PROCESS_ENVIRONMENT_KEY}\t${processGeneration}\tnode alias.js`,
                ),
              );
            }
            return processProbeFailure(input);
          },
        }),
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(HostProcess.Environment, {}),
        FetchHttpClient.layer.pipe(
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, (() =>
              Promise.resolve(
                new Response("not found", { status: 404 }),
              )) as typeof globalThis.fetch),
          ),
        ),
      ),
    ),
  );

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    scanner.registerProviderNativeSession({
      providerInstanceId: ProviderInstanceId.make("copilot-windows"),
      processGeneration,
      runtimeId: "runtime-windows-alias",
      aliasEnvironmentKey: "COPILOT_AGENT_SESSION_ID",
      aliasValue,
      threadId: aliasThread,
    });

    expect(yield* scanner.hasAgentServerForThreads(new Set([aliasThread]))).toBe(true);
    expect(yield* scanner.hasAgentServerForThreads(new Set([directThread]))).toBe(true);
  }).pipe(Effect.provide(layer));
});

effectIt.effect(
  "queries unreadable Windows listener environments once per alias generation",
  () => {
    let powershellRuns = 0;
    const layer = layerScanner.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerNoProc,
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (input.command === "netstat.exe") {
                return Effect.succeed(
                  processOutput(
                    input.args.includes("tcpv6")
                      ? ""
                      : "  TCP    127.0.0.1:43152        0.0.0.0:0              LISTENING       4303\r\n",
                  ),
                );
              }
              if (input.command.endsWith("powershell.exe")) {
                powershellRuns += 1;
                return Effect.succeed(processOutput(""));
              }
              if (input.command.endsWith("tasklist.exe")) {
                return Effect.succeed(processOutput(""));
              }
              return processProbeFailure(input);
            },
          }),
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(FetchHttpClient.Fetch, (() =>
                Promise.resolve(
                  new Response("not found", { status: 404 }),
                )) as typeof globalThis.fetch),
            ),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      scanner.registerProviderNativeSession({
        providerInstanceId: ProviderInstanceId.make("copilot-windows"),
        processGeneration: "generation-windows-unreadable",
        runtimeId: "runtime-windows-unreadable",
        aliasEnvironmentKey: "COPILOT_AGENT_SESSION_ID",
        aliasValue: "session-windows-unreadable",
        threadId: ThreadId.make("thread-windows-unreadable"),
      });

      yield* scanner.scan();
      expect(powershellRuns).toBe(1);
      yield* scanner.scan();
      expect(powershellRuns).toBe(1);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect("does not pin Windows lanes from provider processes without an alias", () => {
  const pid = 4_304;
  const processGeneration = "generation-windows-runtime-child";
  const threadId = ThreadId.make("thread-windows-runtime-child");
  const layer = layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) => {
            if (input.command === "netstat.exe") {
              return Effect.succeed(
                processOutput(
                  input.args.includes("tcpv6")
                    ? ""
                    : "  TCP    127.0.0.1:43153        0.0.0.0:0              LISTENING       4304\r\n",
                ),
              );
            }
            if (input.command.endsWith("powershell.exe")) {
              return Effect.succeed(
                processOutput(
                  `${pid}\t1\t${ProviderHost.PROVIDER_NATIVE_PROCESS_ENVIRONMENT_KEY}\t${processGeneration}\tnode runtime-child.js`,
                ),
              );
            }
            return processProbeFailure(input);
          },
        }),
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(HostProcess.Environment, {}),
        FetchHttpClient.layer,
      ),
    ),
  );

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    scanner.registerProviderNativeSession({
      providerInstanceId: ProviderInstanceId.make("copilot-windows"),
      processGeneration,
      runtimeId: "runtime-windows-runtime-child",
      aliasEnvironmentKey: "COPILOT_AGENT_SESSION_ID",
      aliasValue: "session-windows-runtime-child",
      threadId,
    });

    expect(yield* scanner.hasAgentServerForThreads(new Set([threadId]))).toBe(false);
  }).pipe(Effect.provide(layer));
});
