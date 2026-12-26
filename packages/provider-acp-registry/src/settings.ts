import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const AcpRegistryDistributionPreference = Schema.Literals(["auto", "binary", "npx", "uvx"]);
export type AcpRegistryDistributionPreference = typeof AcpRegistryDistributionPreference.Type;

const ACP_REGISTRY_PROCESS_MODES = [
  { value: "per-thread", label: "Per-thread (default)" },
  { value: "shared", label: "Shared process" },
] as const;
const AcpRegistryProcessMode = Schema.Literals(
  ACP_REGISTRY_PROCESS_MODES.map((mode) => mode.value),
);

export const AcpRegistrySettings = makeProviderSettingsSchema(
  {
    source: Schema.Literals(["registry", "local"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("registry")),
      Schema.annotateKey({
        title: "Agent source",
        providerSettingsForm: {
          control: "select",
          options: [
            { value: "registry", label: "ACP Registry" },
            { value: "local", label: "Local command" },
          ],
        },
      }),
    ),
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    agentId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Agent ID",
        description: "From the ACP Registry, such as devin.",
        providerSettingsForm: { placeholder: "devin", clearWhenEmpty: "persist" },
      }),
    ),
    commandPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Command",
        description: "Runs instead of the registry's program.",
        providerSettingsForm: { placeholder: "Registry default", clearWhenEmpty: "omit" },
      }),
    ),
    commandArgs: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Sign-in method",
        description: "ID of a sign-in method the agent offers.",
        providerSettingsForm: { signIn: true, placeholder: "Automatic", clearWhenEmpty: "omit" },
      }),
    ),
    distribution: AcpRegistryDistributionPreference.pipe(
      Schema.withDecodingDefault(Effect.succeed("auto")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    processMode: AcpRegistryProcessMode.pipe(
      Schema.withDecodingDefault(Effect.succeed("per-thread" as const)),
      Schema.annotateKey({
        title: "Process mode",
        description:
          "Per-thread starts a Copilot process for each thread. Shared runs this instance's threads in one process to save memory; a crash interrupts them all. Copilot decides whether shared prompts run concurrently. Copilot's saved allow rules can run tools without asking T3, so approval-required is a policy, not a security boundary.",
        providerSettingsForm: {
          control: "select",
          options: ACP_REGISTRY_PROCESS_MODES,
          clearWhenEmpty: "omit",
          visibleWhen: { field: "agentId", values: ["github-copilot-cli"] },
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["source", "agentId", "commandPath", "authMethodId", "processMode"],
  },
);
export type AcpRegistrySettings = typeof AcpRegistrySettings.Type;
