import type { BackgroundScope } from "@t3tools/contracts/background";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings, ServerSettingsError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { ProviderCompatibilityLookup } from "./compatibility.ts";
import type { ProviderCredentialError } from "./errors.ts";

export interface ProviderHostPaths {
  readonly cwd: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly providerStatusCacheDir: string;
  /** Where chat attachments are stored; agents that sandbox file reads must be granted it. */
  readonly attachmentsDir: string;
}

export interface ProviderCredentials {
  /** Instances whose bindings are equal share these credentials. */
  readonly binding: { readonly owner: "t3"; readonly key: string };
  readonly get: Effect.Effect<Option.Option<Uint8Array>, ProviderCredentialError>;
  readonly set: (credentials: Uint8Array) => Effect.Effect<void, ProviderCredentialError>;
  readonly remove: Effect.Effect<void, ProviderCredentialError>;
}

export const PROVIDER_NATIVE_PROCESS_ENVIRONMENT_KEY = "T3CODE_PROVIDER_PROCESS_ID";

interface ProviderNativeSessionIdentity {
  readonly providerInstanceId: ProviderInstanceId;
  readonly processGeneration: string;
  readonly runtimeId: string;
  readonly threadId: ThreadId;
}

export type ProviderNativeSessionRegistration = ProviderNativeSessionIdentity &
  (
    | {
        readonly aliasEnvironmentKey: string;
        readonly aliasValue: string;
      }
    | {
        readonly aliasEnvironmentKey?: never;
        readonly aliasValue?: never;
      }
  );

export interface ProviderNativeAliasLookup {
  readonly processGeneration: string;
  readonly aliasEnvironmentKey: string;
  readonly aliasValue: string;
}

export type ProviderNativeAliasResolution =
  | { readonly _tag: "unregistered" }
  | {
      readonly _tag: "precise";
      readonly registration: ProviderNativeSessionRegistration;
    }
  | {
      readonly _tag: "ambiguous";
      readonly registrations: ReadonlyArray<ProviderNativeSessionRegistration>;
    };

export interface ProviderNativeSessionRegistry {
  /** Registers one lane and returns an idempotent release for this exact registration. */
  readonly registerProviderNativeSession: (input: ProviderNativeSessionRegistration) => () => void;
  readonly resolveProviderNativeAlias: (
    input: ProviderNativeAliasLookup,
  ) => ProviderNativeAliasResolution;
  readonly resolveProviderNativeProcess: (
    processGeneration: string,
  ) => ReadonlyArray<ProviderNativeSessionRegistration>;
}

export const makeProviderNativeSessionRegistry = (onChange?: () => void) => {
  const registrations = new Map<string, ProviderNativeSessionRegistration>();
  return {
    register: (input: ProviderNativeSessionRegistration) => {
      // A replacement runtime registers before the previous one closes, so keep each runtime's
      // registration separately resolvable until its scope releases it.
      const laneKey = JSON.stringify([input.providerInstanceId, input.threadId, input.runtimeId]);
      const registration = { ...input };
      registrations.set(laneKey, registration);
      onChange?.();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (registrations.get(laneKey) !== registration) return;
        registrations.delete(laneKey);
        onChange?.();
      };
    },
    resolveAlias: (input: ProviderNativeAliasLookup): ProviderNativeAliasResolution => {
      const matches = [...registrations.values()].filter(
        (registration) =>
          registration.processGeneration === input.processGeneration &&
          registration.aliasEnvironmentKey === input.aliasEnvironmentKey &&
          registration.aliasValue === input.aliasValue,
      );
      if (matches.length === 0) return { _tag: "unregistered" };
      if (matches.length === 1) return { _tag: "precise", registration: matches[0]! };
      return { _tag: "ambiguous", registrations: matches };
    },
    resolveProcess: (processGeneration: string): ReadonlyArray<ProviderNativeSessionRegistration> =>
      [...registrations.values()].filter(
        (registration) => registration.processGeneration === processGeneration,
      ),
    aliasEnvironmentKeys: (): ReadonlyArray<string> => [
      ...new Set(
        [...registrations.values()].flatMap(({ aliasEnvironmentKey }) =>
          aliasEnvironmentKey === undefined ? [] : [aliasEnvironmentKey],
        ),
      ),
    ],
    hasRegistrations: () => registrations.size > 0,
    clear: () => registrations.clear(),
  };
};

export class ProviderHost extends Context.Service<
  ProviderHost,
  {
    readonly paths: ProviderHostPaths;
    readonly settings: {
      readonly get: Effect.Effect<ServerSettings, ServerSettingsError>;
      /** Runs `use` on a settings snapshot that no settings write can change until it finishes. */
      readonly withSnapshot: <A, E, R>(
        use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
      ) => Effect.Effect<A, E | ServerSettingsError, R>;
      readonly changes: Stream.Stream<ServerSettings>;
      /** Changes buffered from the moment the scoped subscription is acquired. */
      readonly subscribe: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
    };
    readonly shouldRunBackgroundWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
    /** Completes once server startup finishes; first provider checks wait for it. */
    readonly awaitServerReady?: Effect.Effect<void>;
    /** Whether another server is running on this base directory, sharing its tools and caches. */
    readonly isBaseDirShared?: Effect.Effect<boolean>;
    /** Absolute attachment path, or null if the ID does not resolve inside attachmentsDir. */
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    /** Whether the absolute path is a file attached to this thread, or the text taken from one. */
    readonly canReadThreadAttachment?: (
      threadId: ThreadId,
      attachmentPath: string,
    ) => Effect.Effect<boolean>;
    readonly resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>;
    /**
     * Counts a running agent for local server discovery, so listeners carrying its
     * T3CODE_THREAD_ID show under its thread. Call the returned function when it stops.
     */
    readonly trackAgent?: () => () => void;
    readonly registerProviderNativeSession?: ProviderNativeSessionRegistry["registerProviderNativeSession"];
    readonly resolveProviderNativeAlias?: ProviderNativeSessionRegistry["resolveProviderNativeAlias"];
    readonly resolveProviderNativeProcess?: ProviderNativeSessionRegistry["resolveProviderNativeProcess"];
    readonly credentials: (
      namespace: string,
      bindingId: string,
    ) => Effect.Effect<ProviderCredentials>;
    /** A driver declares its minimum version in the policy and asks here, not in a constant. */
    readonly compatibility: ProviderCompatibilityLookup;
  }
>()("@t3tools/provider-core/server/ProviderHost") {}
