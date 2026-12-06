# Real Kiro three-thread spike

**Ticket:** 09  
**Result:** PASS  
**Build:** integration HEAD `0f81e0d179`  
**Measured:** 2026-12-06 09:04-09:05 Asia/Shanghai  
**CLI:** `kiro-cli 3.8.2` with API-key auth  
**Profile:** normal `~/.kiro`, `KIRO_HOME` unset, no user-level stdio MCP servers

## Setup

Three provider threads shared one Kiro provider session and process. Each lane had its own temporary workspace, model, runtime mode, and MCP credential:

| Lane  | Model              | Runtime             |
| ----- | ------------------ | ------------------- |
| alpha | `claude-haiku-5.5` | `approval-required` |
| beta  | `claude-sonnet-5`  | `auto-accept-edits` |
| gamma | `deepseek-3.2`     | `full-access`       |

The profile had five Kiro permission rules, including a global shell wildcard. No user-level stdio MCP servers were configured.

## Gate result

| Check                  | Result                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Process model          | 1 `kiro-cli acp` process + 1 Kiro Node ACP server for 3 native sessions                                                                 |
| T3-routed permissions  | 3/3 routed to the owning lane                                                                                                           |
| MCP requests           | 23, all with lane-correct credentials                                                                                                   |
| MCP `tools/call`       | 3/3 matched the lane in both the argument and the bearer fingerprint                                                                    |
| Unknown native session | fails closed (`AcpConnection.test.ts`, 6/6)                                                                                             |
| File/terminal routing  | covered by `AcpSessionRuntime.shared.test.ts` (3/3); live Kiro 3.8.2 used its native command tool instead of ACP `fs/*` or `terminal/*` |
| Parallel prompts       | all three sent within 16 ms; completed in 15.623 s                                                                                      |
| Archive/resume         | reopened the same native session through `session/load`                                                                                 |
| Crash behavior         | one shared-stream failure, no auto-restart, a fresh shared session succeeded                                                            |
| Idle memory            | **287.68 MiB footprint** (311.2 MiB RSS), 2 processes; gate < 300 MiB                                                                   |
| Active peak            | 505.5 MiB RSS / 405.73 MiB footprint (8 processes including shell children)                                                             |

The gate passed. The idle margin is 12.32 MiB. The same profile measured 239.01-287.68 MiB across runs, so treat the margin as noisy rather than stable.

## Accepted trust limitation

A global Kiro shell allow rule let the `approval-required` alpha lane read and write beta's workspace with **0 T3 permission requests**. This is Kiro's saved trust policy acting before T3, not a T3 routing failure. Provider docs and settings copy must continue to say that `approval-required` is a request policy, not a hard security boundary.

## Residual limitations

- Kiro's native command tool handled shell work; live ACP file and terminal requests were not exercised. The shared runtime tests cover those paths.
- The spike MCP endpoint was a minimal HTTP MCP server with a synthetic `spike_lane_probe` tool. It validated credential and lane routing, not the full MCP toolkit.
- Idle footprint variance is material. Rerun the spike before treating the 300 MiB gate as a comfortable margin.

## Reproduce

Run the durable routing suites from the repository:

```sh
./node_modules/.bin/vp test run packages/provider-acp/src/server/AcpConnection.test.ts
./node_modules/.bin/vp test run packages/provider-acp/src/server/AcpSessionRuntime.shared.test.ts
```

The one-off real-Kiro harness, raw JSON, and test log are kept with the PR or issue attachments, not committed to this repository.

- Raw JSON SHA256: `949bc35ad21c8a3d6cd38c03849030565f9964801ea4b7e5d0b9db2df55b69ad`
- Test log SHA256: `b2590ed526eae8a3b51a2b782a05157f56196f03921d583af6400954917cc379`
