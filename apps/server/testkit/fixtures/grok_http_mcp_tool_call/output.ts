import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertBaseProjection,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  projectionFor,
} from "../shared.ts";
import { GROK_HTTP_MCP_TOOL_CALL_PROMPT } from "./input.ts";

interface Frame {
  readonly method?: unknown;
  readonly result?: {
    readonly agentCapabilities?: {
      readonly mcpCapabilities?: { readonly http?: boolean };
    };
  };
}

export function assertGrokHttpMcpToolCallOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });
  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertUserMessagesInclude(projection, [GROK_HTTP_MCP_TOOL_CALL_PROMPT]);

  const initialize = transcript.entries.find(
    (entry) => entry.type === "emit_inbound" && (entry.frame as Frame).method === "initialize",
  );
  assert.equal(
    initialize?.type === "emit_inbound"
      ? (initialize.frame as Frame).result?.agentCapabilities?.mcpCapabilities?.http
      : undefined,
    true,
    "the recorded Grok session must advertise HTTP MCP",
  );

  const tools = projection.turnItems.flatMap((item) =>
    item.type === "dynamic_tool" ? [item] : [],
  );
  const sendToUser = tools.find((item) => item.toolName === "t3-code.send_to_user");
  assert.isDefined(sendToUser, "Grok's recorded send_to_user call must project as a tool item");
  assert.equal(sendToUser?.status, "completed");
  assert.include(JSON.stringify(sendToUser?.output), "Shown to the user");

  const replies = projection.turnItems.flatMap((item) =>
    item.type === "assistant_message" ? [item.text.trim()] : [],
  );
  assert.include(replies, "done");
}
