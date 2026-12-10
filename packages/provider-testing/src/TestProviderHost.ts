import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import {
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@t3tools/provider-core/server/compatibility";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

export interface TestProviderHostOptions {
  readonly cwd?: string;
  readonly settings?: ServerSettings;
  readonly runBackgroundWork?: boolean;
  readonly compatibility?: ProviderCompatibilityLookup;
}

export class TestProviderHostSettings extends Context.Service<
  TestProviderHostSettings,
  { readonly set: (settings: ServerSettings) => Effect.Effect<void> }
>()("@t3tools/provider-testing/TestProviderHost/TestProviderHostSettings") {}

export const layer = (
  options: TestProviderHostOptions = {},
): Layer.Layer<
  ProviderHost.ProviderHost | TestProviderHostSettings,
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-provider-host-" })
        .pipe(Effect.orDie);
      const stateDir = path.join(baseDir, "userdata");
      const providerStatusCacheDir = path.join(baseDir, "caches");
      const attachmentsDir = path.join(stateDir, "attachments");
      for (const directory of [stateDir, providerStatusCacheDir, attachmentsDir]) {
        yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie);
      }
      const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
      const credentials = new Map<string, Uint8Array>();
      const providerNativeAliases = new Map<string, ProviderHost.ProviderNativeAliasRegistration>();
      yield* Effect.addFinalizer(() => Effect.sync(() => providerNativeAliases.clear()));
      const registerProviderNativeAlias: NonNullable<
        ProviderHost.ProviderHost["Service"]["registerProviderNativeAlias"]
      > = (input) => {
        const laneKey = JSON.stringify([input.providerInstanceId, input.threadId]);
        const registration = { ...input };
        providerNativeAliases.set(laneKey, registration);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          if (providerNativeAliases.get(laneKey) === registration) {
            providerNativeAliases.delete(laneKey);
          }
        };
      };
      const resolveProviderNativeAlias: NonNullable<
        ProviderHost.ProviderHost["Service"]["resolveProviderNativeAlias"]
      > = (input) => {
        const scoped =
          input.providerInstanceId !== undefined || input.processGeneration !== undefined;
        if (
          scoped &&
          (input.providerInstanceId === undefined || input.processGeneration === undefined)
        ) {
          return { _tag: "ambiguous", registrations: [] };
        }
        const registrations = [...providerNativeAliases.values()].filter(
          (registration) =>
            registration.aliasEnvironmentKey === input.aliasEnvironmentKey &&
            registration.aliasValue === input.aliasValue &&
            (!scoped ||
              (registration.providerInstanceId === input.providerInstanceId &&
                registration.processGeneration === input.processGeneration)),
        );
        if (registrations.length === 0) return { _tag: "unregistered" };
        if (registrations.length === 1) {
          return { _tag: "precise", registration: registrations[0]! };
        }
        return { _tag: "ambiguous", registrations };
      };
      const host = ProviderHost.ProviderHost.of({
        compatibility: options.compatibility ?? noCompatibilityPolicy,
        paths: {
          cwd: options.cwd ?? process.cwd(),
          baseDir,
          stateDir,
          providerStatusCacheDir,
          attachmentsDir,
        },
        settings: {
          get: Ref.get(settings),
          withSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: Effect.fn("ProviderHost.shouldRunBackgroundWork")(function () {
          return Effect.succeed(options.runBackgroundWork ?? true);
        }),
        registerProviderNativeAlias,
        resolveProviderNativeAlias,
        resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
        credentials: Effect.fn("ProviderHost.credentials")(function (namespace, bindingId) {
          return Effect.sync(() => {
            const key = `${namespace}:${bindingId}`;
            return {
              binding: { owner: "t3" as const, key },
              get: Effect.sync(() => Option.fromUndefinedOr(credentials.get(key))),
              set: (value: Uint8Array) => Effect.sync(() => void credentials.set(key, value)),
              remove: Effect.sync(() => void credentials.delete(key)),
            };
          });
        }),
      });
      return Context.make(ProviderHost.ProviderHost, host).pipe(
        Context.add(TestProviderHostSettings, {
          set: (next) => Ref.set(settings, next),
        }),
      );
    }),
  );
