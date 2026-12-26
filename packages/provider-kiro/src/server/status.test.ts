import { assert, describe, it } from "@effect/vitest";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ServerProviderModel } from "@t3tools/contracts/server";

import { kiroModelsFromList } from "./status.ts";

const modelWithoutSchema = (modelId: string) => ({
  model_id: modelId,
  model_name: modelId,
  context_window_tokens: 1_000_000,
  rate_multiplier: 1,
  rate_unit: "Credit",
});

const listModels = (models: ReadonlyArray<Record<string, unknown>>, defaultModel = "auto") =>
  kiroModelsFromList({
    code: 0,
    stdout: JSON.stringify({ default_model: defaultModel, models }),
  });

const effortDescriptor = (
  models: ReadonlyArray<ServerProviderModel>,
  slug: string,
): Extract<ProviderOptionDescriptor, { type: "select" }> | undefined => {
  const descriptor = models
    .find((model) => model.slug === slug)
    ?.capabilities?.optionDescriptors?.find((candidate) => candidate.id === "reasoningEffort");
  return descriptor?.type === "select" ? descriptor : undefined;
};

const effortLevels = (descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>) =>
  descriptor.options.map((option) => option.id);

const defaultEffort = (descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>) =>
  descriptor.options.find((option) => option.isDefault)?.id;

describe("Kiro provider model list", () => {
  it("reads effort levels from the request schema when the list carries it", () => {
    const models = listModels([
      {
        model_id: "claude-sonnet-4.5",
        model_name: "Claude Sonnet 4.5",
        additional_fields: {
          schema: {
            properties: {
              output_config: {
                properties: {
                  effort: {
                    type: "string",
                    enum: ["medium", "high", "default"],
                    default: "high",
                  },
                },
              },
            },
          },
        },
      },
    ]);

    assert.isDefined(models);
    const descriptor = effortDescriptor(models, "claude-sonnet-4.5");
    assert.isDefined(descriptor);
    assert.deepEqual(effortLevels(descriptor), ["medium", "high"]);
    assert.equal(defaultEffort(descriptor), "high");
  });

  it("keeps the effort picker when Kiro's list omits the request schema", () => {
    // kiro-cli 3.10 only lists ids, names, context, and rates; the effort levels it
    // advertises on session/new are not in this output anymore.
    const models = listModels([
      modelWithoutSchema("auto"),
      modelWithoutSchema("claude-sonnet-5.5"),
      modelWithoutSchema("claude-sonnet-4.6"),
      modelWithoutSchema("claude-haiku-4.5"),
      modelWithoutSchema("gpt-5.6-luna"),
      modelWithoutSchema("kimi-k3"),
    ]);

    assert.isDefined(models);
    assert.isUndefined(effortDescriptor(models, "default"));

    const sonnet = effortDescriptor(models, "claude-sonnet-5.5");
    assert.isDefined(sonnet);
    assert.deepEqual(effortLevels(sonnet), ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(defaultEffort(sonnet), "high");

    const sonnet46 = effortDescriptor(models, "claude-sonnet-4.6");
    assert.isDefined(sonnet46);
    assert.deepEqual(effortLevels(sonnet46), ["low", "medium", "high", "max"]);
    assert.equal(defaultEffort(sonnet46), "high");

    const gpt = effortDescriptor(models, "gpt-5.6-luna");
    assert.isDefined(gpt);
    assert.deepEqual(effortLevels(gpt), ["none", "low", "medium", "high", "xhigh", "max"]);
    assert.equal(defaultEffort(gpt), "high");

    const kimi = effortDescriptor(models, "kimi-k3");
    assert.isDefined(kimi);
    assert.deepEqual(effortLevels(kimi), ["low", "high", "max"]);
    assert.equal(defaultEffort(kimi), "max");

    assert.isUndefined(effortDescriptor(models, "claude-haiku-4.5"));
  });
});
