import { assert, describe, it } from "@effect/vitest";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";

import {
  kiroModelEffortsFromTemplate,
  kiroModelsFromList,
  pollKiroModelEfforts,
} from "./status.ts";

const modelWithoutSchema = (modelId: string) => ({
  model_id: modelId,
  model_name: modelId,
  context_window_tokens: 1_000_000,
  rate_multiplier: 1,
  rate_unit: "Credit",
});

const listModels = (
  models: ReadonlyArray<Record<string, unknown>>,
  defaultModel = "auto",
  modelEfforts?: ReturnType<typeof kiroModelEffortsFromTemplate>,
) =>
  kiroModelsFromList(
    {
      code: 0,
      stdout: JSON.stringify({ default_model: defaultModel, models }),
    },
    modelEfforts,
  );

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
        model_id: "synthetic-schema-model",
        model_name: "Synthetic Schema Model",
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
    const descriptor = effortDescriptor(models, "synthetic-schema-model");
    assert.isDefined(descriptor);
    assert.deepEqual(effortLevels(descriptor), ["medium", "high"]);
    assert.equal(defaultEffort(descriptor), "high");
  });

  it("applies effort levels advertised by Kiro's config template to matching models", () => {
    const template = {
      configOptions: [
        {
          id: "model",
          type: "select",
          category: "model",
          currentValue: "auto",
          options: [
            { value: "auto", name: "Auto" },
            {
              value: "synthetic-alpha",
              name: "Synthetic Alpha",
              _meta: {
                kiro: {
                  hasEffort: true,
                  effortLevels: ["disabled", "fast", "deep", "default"],
                  defaultEffortLevel: "deep",
                },
              },
            },
            {
              value: "synthetic-beta",
              name: "Synthetic Beta",
              _meta: {
                kiro: {
                  hasEffort: true,
                  effortLevels: ["low", "high"],
                },
              },
            },
            {
              value: "synthetic-no-effort",
              name: "Synthetic No Effort",
              _meta: { kiro: { hasEffort: false, effortLevels: ["low"] } },
            },
          ],
        },
      ],
    };
    const models = listModels(
      [
        modelWithoutSchema("auto"),
        modelWithoutSchema("synthetic-alpha"),
        modelWithoutSchema("synthetic-beta"),
        modelWithoutSchema("synthetic-no-effort"),
        modelWithoutSchema("synthetic-unadvertised"),
      ],
      "auto",
      kiroModelEffortsFromTemplate(template),
    );

    assert.isDefined(models);
    assert.isUndefined(effortDescriptor(models, "default"));
    assert.isUndefined(effortDescriptor(models, "synthetic-no-effort"));
    assert.isUndefined(effortDescriptor(models, "synthetic-unadvertised"));

    const alpha = effortDescriptor(models, "synthetic-alpha");
    assert.isDefined(alpha);
    assert.deepEqual(effortLevels(alpha), ["disabled", "fast", "deep"]);
    assert.equal(defaultEffort(alpha), "deep");

    const beta = effortDescriptor(models, "synthetic-beta");
    assert.isDefined(beta);
    assert.deepEqual(effortLevels(beta), ["low", "high"]);
    assert.equal(defaultEffort(beta), "low");
  });

  it("prefers a model's request schema over the template catalog", () => {
    const template = {
      configOptions: [
        {
          id: "model",
          type: "select",
          options: [
            {
              value: "synthetic-model",
              name: "Synthetic Model",
              _meta: {
                kiro: {
                  effortLevels: ["low", "medium", "high"],
                  defaultEffortLevel: "medium",
                },
              },
            },
          ],
        },
      ],
    };
    const models = listModels(
      [
        {
          model_id: "synthetic-model",
          model_name: "Synthetic Model",
          additional_fields: {
            schema: {
              properties: {
                reasoning: {
                  properties: {
                    effort: {
                      type: "string",
                      enum: ["none", "high"],
                      default: "high",
                    },
                  },
                },
              },
            },
          },
        },
      ],
      "auto",
      kiroModelEffortsFromTemplate(template),
    );

    assert.isDefined(models);
    const descriptor = effortDescriptor(models, "synthetic-model");
    assert.isDefined(descriptor);
    assert.deepEqual(effortLevels(descriptor), ["none", "high"]);
    assert.equal(defaultEffort(descriptor), "high");
  });

  it.effect("retries until Kiro's asynchronous model catalog includes efforts", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      const template = {
        configOptions: [
          {
            id: "model",
            type: "select",
            options: [
              {
                value: "synthetic-late-model",
                name: "Synthetic Late Model",
                _meta: {
                  kiro: {
                    effortLevels: ["low", "medium", "high", "xhigh", "max"],
                    defaultEffortLevel: "medium",
                  },
                },
              },
            ],
          },
        ],
      };
      const efforts = yield* pollKiroModelEfforts(
        { configOptions: [{ id: "mode", type: "select", options: [] }] },
        Effect.gen(function* () {
          const call = yield* Ref.updateAndGet(calls, (count) => count + 1);
          return call === 1 ? yield* Effect.fail("catalog not ready") : template;
        }),
        Schedule.recurs(2),
      );

      assert.deepEqual(efforts.get("synthetic-late-model")?.levels, [
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      assert.equal(efforts.get("synthetic-late-model")?.defaultLevel, "medium");
      assert.equal(yield* Ref.get(calls), 2);
    }),
  );

  it.effect("returns an empty catalog when Kiro never advertises efforts", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      const efforts = yield* pollKiroModelEfforts(
        { configOptions: [] },
        Ref.update(calls, (count) => count + 1).pipe(Effect.as({ configOptions: [] })),
        Schedule.recurs(2),
      );

      assert.equal(efforts.size, 0);
      assert.equal(yield* Ref.get(calls), 3);
    }),
  );
});
