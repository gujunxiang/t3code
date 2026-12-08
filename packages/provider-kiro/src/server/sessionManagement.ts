import {
  ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH,
  AcpRegistryOperationError,
  type AcpRegistryListSessionsResult,
  type AcpRegistrySession,
} from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

const MANAGEMENT_TIMEOUT = Duration.seconds(60);
const MAX_LISTED_SESSIONS = 256;
const MAX_CLOUD_PAGES = 10;

type KiroListedSession = EffectAcpSchema.ListSessionsResponse["sessions"][number];

const kiroSessionMeta = (value: unknown) => {
  const kiro = (value as { readonly kiro?: unknown } | null | undefined)?.kiro;
  return typeof kiro === "object" && kiro !== null
    ? (kiro as Record<string, unknown>)
    : ({} as Record<string, unknown>);
};

const advertises = (capabilities: unknown, key: string, value: string) => {
  const advertised = kiroSessionMeta(capabilities)[key];
  return Array.isArray(advertised) && advertised.includes(value);
};

// Kiro does not report a session's web URL over ACP; Kiro Web keys its pages by the ACP session id.
export const kiroCloudSessionWebUrl = (sessionId: string) =>
  `https://app.kiro.dev/session/${encodeURIComponent(sessionId)}`;

/** What the instance can do with Kiro's native sessions, from its `initialize` capabilities. */
export const kiroNativeSessions = (initialized: EffectAcpSchema.InitializeResponse) => ({
  canList: initialized.agentCapabilities?.sessionCapabilities?.list != null,
  canLoad: initialized.agentCapabilities?.loadSession === true,
  canResume: false,
  // Deleting a session is not offered: Kiro deletes local and cloud sessions differently.
  canDelete: false,
});

const toSession = (session: KiroListedSession): AcpRegistrySession | undefined => {
  const kiro = kiroSessionMeta(session._meta);
  const executionTarget =
    (kiro.executionTarget as { readonly kind?: unknown } | undefined)?.kind === "cloud-sandbox"
      ? ("cloud-sandbox" as const)
      : ("local" as const);
  const sessionId = session.sessionId;
  if (sessionId.length === 0 || sessionId !== sessionId.trim() || sessionId.length > 1_024) {
    return undefined;
  }
  // A cloud session has no working directory; a local one without one cannot be imported.
  if (executionTarget === "local" && session.cwd.trim().length === 0) return undefined;
  if (session.cwd.length > 4_096) return undefined;
  return {
    sessionId,
    cwd: session.cwd,
    additionalDirectories: [],
    executionTarget,
    title: session.title == null ? null : session.title.trim().slice(0, 1_024) || null,
    updatedAt: session.updatedAt == null ? null : session.updatedAt.trim().slice(0, 128) || null,
    importedThreadId: null,
  };
};

const makeManagementRuntime = Effect.fn("KiroSessionManagement.makeRuntime")(function* (input: {
  readonly spawn: AcpSessionRuntime.AcpSpawnInput;
  readonly cwd: string;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      spawn: input.spawn,
      cwd: input.cwd,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "t3-code-session-manager", version: "0.0.0" },
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
          Layer.succeed(SecureRandom.SecureRandom, random),
        ),
      ),
    ),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

const failure = (error: EffectAcpErrors.AcpError | AcpRegistryOperationError) =>
  error._tag === "AcpRegistryOperationError"
    ? error
    : new AcpRegistryOperationError({
        reason:
          error._tag === "AcpRequestError" && error.code === -32601
            ? "session_list_unsupported"
            : "probe_failed",
        message:
          error._tag === "AcpRequestError" && error.code === -32601
            ? "Kiro does not advertise session listing."
            : "Could not list Kiro sessions.",
        cause: error,
      });

/**
 * Lists the project's local Kiro sessions and, on the first page, the account's cloud sandbox
 * sessions. Cloud sessions need Kiro to advertise remote sources and the `user` list scope; a
 * failing cloud listing leaves the local list intact.
 */
export const listKiroSessions = Effect.fn("KiroSessionManagement.listSessions")(
  function* (input: {
    readonly spawn: AcpSessionRuntime.AcpSpawnInput;
    readonly cwd: string;
    readonly cursor?: string;
  }) {
    const runtime = yield* makeManagementRuntime(input);
    const initialized = yield* runtime.initialize();
    const capabilities = initialized.agentCapabilities?._meta;
    const listCloudSessions = Effect.gen(function* () {
      const found: Array<AcpRegistrySession> = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_CLOUD_PAGES && found.length < MAX_LISTED_SESSIONS; page += 1) {
        const listed = yield* runtime.listSessions(cursor, {
          cwd: null,
          _meta: { kiro: { sessionSource: "remote", listScope: "user" } },
        });
        for (const session of listed.sessions) {
          const mapped = toSession(session);
          if (mapped?.executionTarget === "cloud-sandbox") found.push(mapped);
        }
        if (listed.nextCursor == null) break;
        cursor = listed.nextCursor;
      }
      return found.slice(0, MAX_LISTED_SESSIONS) as ReadonlyArray<AcpRegistrySession>;
    }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<AcpRegistrySession>));
    const cloudSessions =
      input.cursor === undefined &&
      advertises(capabilities, "sessionSources", "remote") &&
      advertises(capabilities, "sessionListScopes", "user")
        ? yield* listCloudSessions
        : [];
    const local = yield* runtime.listSessions(input.cursor);
    const localSessions = local.sessions.flatMap((session) => {
      const mapped = toSession(session);
      return mapped === undefined ? [] : [mapped];
    });
    const room = Math.max(MAX_LISTED_SESSIONS - cloudSessions.length, 0);
    // A truncated page would skip sessions on the next one, so it ends the listing.
    const truncated = localSessions.length > room;
    const nextCursor = truncated ? null : (local.nextCursor ?? null);
    const isLong =
      nextCursor !== null && nextCursor.length > ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH;
    const result: AcpRegistryListSessionsResult = {
      sessions: [...cloudSessions, ...localSessions.slice(0, room)],
      nextCursor: isLong ? null : nextCursor,
      ...(isLong ? { longNextCursor: nextCursor } : {}),
      canLoad: initialized.agentCapabilities?.loadSession === true,
      canResume: false,
      canDelete: false,
    };
    return result;
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "probe_failed",
              message: "The Kiro session list request timed out.",
            }),
          ),
      }),
      Effect.mapError(failure),
    ),
);
