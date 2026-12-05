import type { OrchestratorFixtureInput } from "../shared.ts";

export const GROK_HTTP_MCP_TOOL_CALL_PROMPT =
  'Call the t3-code MCP tool send_to_user exactly once with the message "HTTP MCP OK 2". Then reply "done". Do not use any shell commands and do not edit files.';

export function grokHttpMcpToolCallInput(): OrchestratorFixtureInput {
  return {
    steps: [{ type: "message", text: GROK_HTTP_MCP_TOOL_CALL_PROMPT }],
  };
}
