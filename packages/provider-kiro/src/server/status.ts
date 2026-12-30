import { loadProviderModule } from "@t3tools/provider-core/server/lazyAdapter";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import type { ModelCapabilities, ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderAuth, ServerProviderModel } from "@t3tools/contracts/server";
import type { KiroSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { KIRO_AGENT_CONFIG_ID, KIRO_SUPPORTED_RUNTIME_MODES } from "./constants.ts";
import { kiroNativeSessions } from "./sessionManagement.ts";
import {
  AUTH_PROBE_TIMEOUT_MS,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseCliVersionResult,
  buildSelectOptionDescriptor,
  type ProviderProbeResult,
  providerModelsFromSettings,
  type ServerProviderDraft,
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";

const KIRO_DRIVER_KIND = ProviderDriverKind.make("kiro");
const KIRO_PRESENTATION = {
  displayName: "Kiro",
  showInteractionModeToggle: false,
  supportedRuntimeModes: KIRO_SUPPORTED_RUNTIME_MODES,
  reportsContextWindow: true,
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const KIRO_DEFAULT_MODEL_SLUG = "default";
const KIRO_FALLBACK_DEFAULT_MODEL = "auto";
const KIRO_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: KIRO_DEFAULT_MODEL_SLUG,
    name: "Kiro default",
    isCustom: false,
    capabilities: EMPTY_CAPABILITIES,
  },
];
const KIRO_API_KEY_ENV = "KIRO_API_KEY";
const VERSION_PROBE_TIMEOUT_MS = 10_000;
// KAS starts its runtime during initialize, then refreshes the model catalog asynchronously.
const KIRO_CONFIGURATION_PROBE_TIMEOUT_MS = 45_000;

/**
 * The agent picker is not a model trait, but the composer reads options per
 * model, so every model, custom ones included, carries it.
 */
const kiroModels = (
  settings: KiroSettings,
  listed: ReadonlyArray<ServerProviderModel> = KIRO_BUILT_IN_MODELS,
  agents?: ProviderOptionDescriptor,
) =>
  providerModelsFromSettings(listed, settings.customModels, EMPTY_CAPABILITIES).map((model) => {
    const descriptors = model.capabilities?.optionDescriptors ?? [];
    return agents === undefined || descriptors.some((descriptor) => descriptor.id === agents.id)
      ? model
      : {
          ...model,
          capabilities: createModelCapabilities({ optionDescriptors: [...descriptors, agents] }),
        };
  });

const snapshot = (
  settings: KiroSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed?: ReadonlyArray<ServerProviderModel>,
  agents?: ProviderOptionDescriptor,
  nativeSessions?: ReturnType<typeof kiroNativeSessions>,
): ServerProviderDraft => ({
  ...buildServerProvider({
    // Gives the snapshot its version advisory; Kiro runs no enrichment pass.
    driver: KIRO_DRIVER_KIND,
    presentation: KIRO_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: kiroModels(settings, listed, agents),
    // `/compact` runs `_kiro/session/compact`; see kiroCompactSession.
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe,
  }),
  supportsTextGeneration: false,
  ...(nativeSessions === undefined ? {} : { nativeSessions }),
});

export const buildInitialKiroProviderSnapshot = Effect.fn(
  "KiroProvider.buildInitialKiroProviderSnapshot",
)(function* (settings: KiroSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking Kiro CLI availability..."
      : "Kiro is disabled in T3 Code settings.",
  });
});

const runKiroCli = Effect.fn("KiroProvider.runKiroCli")(function* (
  settings: KiroSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const command = settings.binaryPath || "kiro-cli";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

const KiroWhoami = Schema.fromJsonString(
  Schema.Struct({
    accountType: Schema.optional(Schema.NullOr(Schema.String)),
    email: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeKiroWhoami = Schema.decodeUnknownOption(KiroWhoami);

/**
 * Reads `kiro-cli whoami --format json`: `{"account":null}` with exit 1 means
 * signed out. Only the first line is decoded, since an Identity Center login
 * follows it with a plain-text `Profile:` block.
 */
export function kiroAuthFromWhoami(
  output: { readonly code: number; readonly stdout: string } | undefined,
  environment: NodeJS.ProcessEnv,
): ServerProviderAuth {
  if (output === undefined) return { status: "unknown" };
  if (output.code !== 0) {
    return output.stdout.includes('"account":null')
      ? { status: "unauthenticated" }
      : { status: "unknown" };
  }
  const firstLine = output.stdout.trimStart().split("\n", 1)[0] ?? "";
  const account = Option.getOrUndefined(decodeKiroWhoami(firstLine.trim()));
  if (account?.accountType === "ApiKey" || environment[KIRO_API_KEY_ENV]?.trim()) {
    return { status: "authenticated", type: "api_key", label: "Kiro API key" };
  }
  return {
    status: "authenticated",
    label: "Kiro account",
    ...(account?.email ? { email: account.email } : {}),
  };
}

const KIRO_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface KiroListedModel {
  readonly model_id: string;
  readonly model_name?: string | undefined;
  readonly additional_fields?: unknown;
  readonly additionalModelRequestFieldsSchema?: unknown;
}

export interface KiroEffortLevels {
  readonly levels: ReadonlyArray<string>;
  readonly defaultLevel: string | undefined;
}

/**
 * Kiro's model list carries each model's request-field schema. Effort levels are
 * the `effort` enum in it, so new models need no change here: Claude puts it
 * under `output_config`, OpenAI under `reasoning`.
 */
function kiroModelRequestSchema(model: KiroListedModel): unknown {
  const additional = model.additional_fields;
  if (isRecord(additional)) {
    if (additional.schema !== undefined) return additional.schema;
    if (additional.properties !== undefined) return additional;
  }
  return model.additionalModelRequestFieldsSchema;
}

function findKiroEffortSchema(schema: unknown): Record<string, unknown> | undefined {
  const visit = (node: unknown, depth: number): Record<string, unknown> | undefined => {
    if (!isRecord(node) || depth > 8) return undefined;
    const properties = isRecord(node.properties) ? node.properties : undefined;
    if (properties === undefined) return undefined;
    for (const [key, child] of Object.entries(properties)) {
      if (key === "effort" && isRecord(child) && Array.isArray(child.enum)) return child;
    }
    for (const child of Object.values(properties)) {
      const found = visit(child, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(schema, 0);
}

function normalizeKiroEffortLevels(
  rawLevels: ReadonlyArray<unknown>,
  rawDefault: unknown,
): KiroEffortLevels | undefined {
  const levels = [
    ...new Set(
      rawLevels.filter(
        (level): level is string =>
          typeof level === "string" && level.trim().length > 0 && level !== "default",
      ),
    ),
  ];
  if (levels.length === 0) return undefined;
  return {
    levels,
    defaultLevel:
      typeof rawDefault === "string" && levels.includes(rawDefault) ? rawDefault : undefined,
  };
}

function kiroEffort(model: KiroListedModel): KiroEffortLevels | undefined {
  const schema = findKiroEffortSchema(kiroModelRequestSchema(model));
  if (schema === undefined) return undefined;
  return normalizeKiroEffortLevels(schema.enum as ReadonlyArray<unknown>, schema.default);
}

function kiroEffortLabel(level: string): string {
  const known = KIRO_EFFORT_LABELS[level];
  if (known !== undefined) return known;
  return level
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function kiroModelCapabilities(
  model: KiroListedModel,
  modelEfforts: ReadonlyMap<string, KiroEffortLevels>,
): ModelCapabilities {
  const effort = kiroEffort(model) ?? modelEfforts.get(model.model_id);
  if (effort === undefined) return EMPTY_CAPABILITIES;
  return createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        id: "reasoningEffort",
        label: "Reasoning",
        options: effort.levels.map((level) => ({
          value: level,
          label: kiroEffortLabel(level),
          isDefault: level === effort.defaultLevel,
        })),
      }),
    ],
  });
}

const KiroModelList = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.Array(
      Schema.Struct({
        model_id: Schema.String,
        model_name: Schema.optional(Schema.String),
        additional_fields: Schema.optional(Schema.Unknown),
        additionalModelRequestFieldsSchema: Schema.optional(Schema.Unknown),
      }),
    ),
    default_model: Schema.optional(Schema.String),
  }),
);
const decodeKiroModelList = Schema.decodeUnknownOption(KiroModelList);

/**
 * Reads `kiro-cli chat --list-models --format json`, the account's models. The
 * default entry keeps its name but takes the "default" slug, with Kiro's id as its
 * alias. Newer CLIs omit effort schemas from this output, so capabilities also
 * come from the catalog Kiro advertises in `_kiro/config/template`.
 */
export function kiroModelsFromList(
  output: { readonly code: number; readonly stdout: string } | undefined,
  modelEfforts: ReadonlyMap<string, KiroEffortLevels> = new Map(),
): ReadonlyArray<ServerProviderModel> | undefined {
  if (output === undefined || output.code !== 0) return undefined;
  const list = Option.getOrUndefined(decodeKiroModelList(output.stdout.trim()));
  if (list === undefined || list.models.length === 0) return undefined;
  const defaultId = list.default_model ?? KIRO_FALLBACK_DEFAULT_MODEL;
  const listedDefault = list.models.find((model) => model.model_id === defaultId);
  const defaultModel: ServerProviderModel = {
    slug: KIRO_DEFAULT_MODEL_SLUG,
    // Named after the model it runs, so a named default isn't hidden behind "Kiro default".
    name: listedDefault ? (listedDefault.model_name ?? listedDefault.model_id) : "Kiro default",
    aliases: [defaultId],
    isCustom: false,
    isDefault: true,
    // A new session on Kiro's default gets no model write, so Kiro never
    // advertises its effort option and a level could not be applied.
    capabilities: EMPTY_CAPABILITIES,
  };
  const models = list.models.map((model) =>
    model === listedDefault
      ? defaultModel
      : {
          slug: model.model_id,
          name: model.model_name ?? model.model_id,
          isCustom: false,
          capabilities: kiroModelCapabilities(model, modelEfforts),
        },
  );
  // New threads select "default", so it is listed even when Kiro's list leaves its default out.
  return models.includes(defaultModel) ? models : [defaultModel, ...models];
}

/**
 * Kiro's own id for "Kiro default": the alias the model list gave it, else
 * `auto`, Kiro's documented default.
 */
export function kiroDefaultModelId(models: ReadonlyArray<ServerProviderModel>): string {
  return (
    models.find((model) => model.slug === KIRO_DEFAULT_MODEL_SLUG)?.aliases?.[0] ??
    KIRO_FALLBACK_DEFAULT_MODEL
  );
}

const KiroConfigTemplate = Schema.Struct({
  configOptions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      type: Schema.String,
      category: Schema.optional(Schema.String),
      currentValue: Schema.optional(Schema.Unknown),
      options: Schema.optional(
        Schema.Array(
          Schema.Struct({
            value: Schema.String,
            name: Schema.String,
            description: Schema.optional(Schema.NullOr(Schema.String)),
            _meta: Schema.optional(Schema.Unknown),
          }),
        ),
      ),
    }),
  ),
});
const decodeKiroConfigTemplate = Schema.decodeUnknownOption(KiroConfigTemplate);

function kiroCatalogEffort(meta: unknown): KiroEffortLevels | undefined {
  const kiro = isRecord(meta) && isRecord(meta.kiro) ? meta.kiro : undefined;
  if (kiro === undefined || kiro.hasEffort === false || !Array.isArray(kiro.effortLevels)) {
    return undefined;
  }
  const effort = normalizeKiroEffortLevels(kiro.effortLevels, kiro.defaultEffortLevel);
  return effort === undefined
    ? undefined
    : { ...effort, defaultLevel: effort.defaultLevel ?? effort.levels[0] };
}

/**
 * Kiro refreshes its model catalog after `initialize`; `_kiro/config/template`
 * exposes each model's effort levels under `_meta.kiro` once that finishes.
 */
export function kiroModelEffortsFromTemplate(
  template: unknown,
): ReadonlyMap<string, KiroEffortLevels> {
  const decoded = Option.getOrUndefined(decodeKiroConfigTemplate(template));
  const model = decoded?.configOptions.find(
    (option) => option.type === "select" && (option.id === "model" || option.category === "model"),
  );
  const efforts = new Map<string, KiroEffortLevels>();
  for (const choice of model?.options ?? []) {
    const modelId = choice.value.trim();
    const effort = kiroCatalogEffort(choice._meta);
    if (modelId.length > 0 && effort !== undefined) {
      efforts.set(modelId, effort);
    }
  }
  return efforts;
}

/**
 * The thread's agent picker, from Kiro's `_kiro/config/template` result, without
 * opening a session. The template reads no workspace, so a project's
 * `.kiro/agents` are not offered.
 */
function kiroAgentDescriptor(template: unknown): ProviderOptionDescriptor | undefined {
  const decoded = Option.getOrUndefined(decodeKiroConfigTemplate(template));
  const mode = decoded?.configOptions.find(
    (option) => option.id === KIRO_AGENT_CONFIG_ID && option.type === "select",
  );
  const defaultAgent = typeof mode?.currentValue === "string" ? mode.currentValue : undefined;
  const choices = (mode?.options ?? []).flatMap((choice) => {
    const id = choice.value.trim();
    const label = choice.name.trim() || id;
    const description = choice.description?.trim();
    return id.length === 0
      ? []
      : [
          {
            id,
            label,
            ...(description ? { description } : {}),
            ...(id === defaultAgent ? { isDefault: true } : {}),
          },
        ];
  });
  // One agent is nothing to choose between.
  if (choices.length < 2) return undefined;
  return {
    id: KIRO_AGENT_CONFIG_ID,
    label: "Agent",
    type: "select",
    options: choices,
    ...(defaultAgent !== undefined && choices.some((choice) => choice.isDefault)
      ? { currentValue: defaultAgent }
      : {}),
  };
}

const KIRO_CONFIG_TEMPLATE_POLL_INTERVAL = "500 millis";
const KIRO_CONFIG_TEMPLATE_POLL_ATTEMPTS = 20;
const KIRO_CONFIG_TEMPLATE_POLL_TIMEOUT = "12 seconds";
const KIRO_CONFIG_TEMPLATE_POLL_SCHEDULE = Schedule.spaced(KIRO_CONFIG_TEMPLATE_POLL_INTERVAL).pipe(
  Schedule.upTo({ times: KIRO_CONFIG_TEMPLATE_POLL_ATTEMPTS }),
);

export const pollKiroModelEfforts = <Failure>(
  initialTemplate: unknown,
  requestTemplate: Effect.Effect<unknown, Failure>,
  schedule: Schedule.Schedule<unknown> = KIRO_CONFIG_TEMPLATE_POLL_SCHEDULE,
): Effect.Effect<ReadonlyMap<string, KiroEffortLevels>, never> => {
  const initialEfforts = kiroModelEffortsFromTemplate(initialTemplate);
  if (initialEfforts.size > 0) return Effect.succeed(initialEfforts);
  return requestTemplate.pipe(
    Effect.map(kiroModelEffortsFromTemplate),
    Effect.orElseSucceed(() => initialEfforts),
    Effect.repeat({
      until: (efforts) => efforts.size > 0,
      schedule,
    }),
    Effect.timeoutOption(KIRO_CONFIG_TEMPLATE_POLL_TIMEOUT),
    Effect.map(Option.getOrElse(() => initialEfforts)),
  );
};

/**
 * Reads agents and model effort metadata with `initialize` and
 * `_kiro/config/template`: no `session/new`, so no MCP server starts and no
 * session is stored. KAS populates the model catalog asynchronously after
 * `initialize`, so the template is reread until that catalog appears.
 */
const probeKiroConfiguration = Effect.fn("KiroProvider.probeKiroConfiguration")(function* (
  settings: KiroSettings,
  environment: NodeJS.ProcessEnv,
) {
  const { makeKiroAcpRuntime } = yield* loadProviderModule(() => import("./acpSupport.ts"));
  const runtime = yield* makeKiroAcpRuntime({
    settings,
    environment,
    cwd: yield* HostProcess.WorkingDirectory,
    clientCapabilities: { _meta: { kiro: { sharedModelPicker: true } } },
    clientInfo: { name: "t3-code-provider-probe", version: "0.0.0" },
  });
  const initialized = yield* runtime.initialize();
  const template = yield* runtime.request("_kiro/config/template", {});
  const modelEfforts = yield* pollKiroModelEfforts(
    template,
    runtime.request("_kiro/config/template", {}),
  );
  return {
    agents: kiroAgentDescriptor(template),
    modelEfforts,
    nativeSessions: kiroNativeSessions(initialized),
  };
}, Effect.scoped);

export const checkKiroProviderStatus = Effect.fn("checkKiroProviderStatus")(function* (
  settings: KiroSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Kiro is disabled in T3 Code settings.",
    });
  }

  // Short-lived probes can interrupt Kiro's updater and leave a partial installer on disk.
  const probeEnvironment = { ...providerProbeEnvironment(environment), KIRO_NO_AUTO_UPDATE: "1" };
  const versionResult = yield* runKiroCli(settings, ["--version"], probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("kiro", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );
  if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
    const missing = Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Kiro CLI (`kiro-cli`) is not installed or not on PATH."
        : "Failed to run `kiro-cli --version`.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: "Kiro CLI is installed but failed to run.",
    });
  }

  const whoamiResult = yield* runKiroCli(
    settings,
    ["whoami", "--format", "json"],
    probeEnvironment,
  ).pipe(
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("kiro", AUTH_PROBE_TIMEOUT_MS, environment)),
    Effect.result,
  );
  const auth = kiroAuthFromWhoami(
    Result.isSuccess(whoamiResult) ? Option.getOrUndefined(whoamiResult.success) : undefined,
    environment,
  );
  if (auth.status === "unauthenticated") {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth,
      message: "Kiro CLI is installed but not signed in. Run `kiro-cli login`.",
    });
  }
  // Signed out, `--list-models` starts a browser login instead, and the agent
  // probe fails to start, so both run only once `whoami` has confirmed the
  // account. Without an agent list the composer shows no agent picker.
  const [listOutput, agentProbe] =
    auth.status === "authenticated"
      ? yield* Effect.all(
          [
            runKiroCli(
              settings,
              ["chat", "--list-models", "--format", "json"],
              probeEnvironment,
            ).pipe(
              Effect.timeoutOption(
                resolveProviderProbeTimeoutMs("kiro", AUTH_PROBE_TIMEOUT_MS, environment),
              ),
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            ),
            probeKiroConfiguration(settings, probeEnvironment).pipe(
              Effect.timeoutOption(
                resolveProviderProbeTimeoutMs(
                  "kiro",
                  KIRO_CONFIGURATION_PROBE_TIMEOUT_MS,
                  environment,
                ),
              ),
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            ),
          ],
          { concurrency: "unbounded" },
        )
      : [undefined, undefined];
  const listed = kiroModelsFromList(listOutput, agentProbe?.modelEfforts);
  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version,
      status: auth.status === "authenticated" ? "ready" : "warning",
      auth,
      ...(auth.status === "authenticated"
        ? {}
        : { message: "Could not confirm the Kiro sign-in. Run `kiro-cli whoami` to check." }),
    },
    listed,
    agentProbe?.agents,
    agentProbe?.nativeSessions,
  );
});
