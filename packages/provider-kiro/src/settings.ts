import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const KIRO_PROCESS_MODES = [
  { value: "per-thread", label: "Per-thread (default)" },
  { value: "shared", label: "Shared process" },
] as const;
const KiroProcessMode = Schema.Literals(KIRO_PROCESS_MODES.map((mode) => mode.value));

export const KiroSettings = makeProviderSettingsSchema(
  {
    // Off by default like Grok: users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("kiro-cli").pipe(
      Schema.annotateKey({
        title: "Command",
        description: "Program to run, as a name or a full path.",
        providerSettingsForm: { placeholder: "kiro-cli", clearWhenEmpty: "omit" },
      }),
    ),
    processMode: KiroProcessMode.pipe(
      Schema.withDecodingDefault(Effect.succeed("per-thread" as const)),
      Schema.annotateKey({
        title: "Process mode",
        description:
          "Per-thread starts a Kiro process for each thread. Shared runs this instance's threads in one process to save memory; a crash interrupts them all. Kiro decides whether shared prompts run concurrently. Kiro's saved allow rules can run tools without asking T3, including outside this thread's workspace, so approval-required is a policy, not a security boundary.",
        providerSettingsForm: {
          control: "select",
          options: KIRO_PROCESS_MODES,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "processMode"],
  },
);
export type KiroSettings = typeof KiroSettings.Type;
