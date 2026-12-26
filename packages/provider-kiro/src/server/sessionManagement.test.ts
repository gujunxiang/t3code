import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AcpRegistryListSessionsResult } from "@t3tools/contracts/acpRegistry";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  kiroCloudSessionWebUrl,
  kiroNativeSessions,
  listKiroSessions,
} from "./sessionManagement.ts";

const decodeResult = Schema.decodeUnknownSync(AcpRegistryListSessionsResult);

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const listFromPeer = (input: {
  readonly cwd: string;
  readonly cursor?: string;
  readonly environment?: Record<string, string>;
}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const packageRoot = path.join(import.meta.dirname, "../..");
    return yield* listKiroSessions({
      spawn: {
        command: process.execPath,
        args: [path.join(packageRoot, "test/fixtures/kiro-session-list-peer.ts")],
        cwd: packageRoot,
        env: { ...process.env, ...input.environment },
      },
      cwd: input.cwd,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
  });

it.layer(layer)("listKiroSessions", (it) => {
  it.effect("lists cloud sandbox sessions ahead of the project's local sessions", () =>
    Effect.gen(function* () {
      const listed = decodeResult(yield* listFromPeer({ cwd: "/work/project" }));

      assert.deepEqual(
        listed.sessions.map((session) => [session.sessionId, session.cwd, session.executionTarget]),
        [
          ["cloud-1", "", "cloud-sandbox"],
          ["cloud-2", "", "cloud-sandbox"],
          ["sess_local_1", "/work/project", "local"],
          ["sess_local_2", "/work/project", "local"],
        ],
      );
      assert.equal(listed.sessions[1]?.title, "codex");
      assert.equal(listed.sessions[1]?.updatedAt, "2026-12-04T01:21:10.600Z");
      assert.equal(listed.nextCursor, null);
      assert.isTrue(listed.canLoad);
      assert.isFalse(listed.canResume);
      assert.isFalse(listed.canDelete);
    }),
  );

  it.effect("lists only local sessions when Kiro does not advertise remote sessions", () =>
    Effect.gen(function* () {
      const listed = yield* listFromPeer({
        cwd: "/work/project",
        environment: { KIRO_PEER_NO_REMOTE: "1" },
      });

      assert.deepEqual(
        listed.sessions.map((session) => session.sessionId),
        ["sess_local_1", "sess_local_2"],
      );
    }),
  );

  it.effect("pages local sessions and lists cloud sessions only on the first page", () =>
    Effect.gen(function* () {
      const environment = { KIRO_PEER_LOCAL_PAGE_SIZE: "1" };
      const first = yield* listFromPeer({ cwd: "/work/project", environment });
      assert.deepEqual(
        first.sessions.map((session) => session.sessionId),
        ["cloud-1", "cloud-2", "sess_local_1"],
      );
      assert.equal(first.nextCursor, "1");

      const second = yield* listFromPeer({
        cwd: "/work/project",
        ...(first.nextCursor === null ? {} : { cursor: first.nextCursor }),
        environment,
      });
      assert.deepEqual(
        second.sessions.map((session) => session.sessionId),
        ["sess_local_2"],
      );
      assert.equal(second.nextCursor, null);
    }),
  );
});

it("reports native session abilities from Kiro's initialize capabilities", () => {
  assert.deepEqual(
    kiroNativeSessions({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, delete: {} } },
    }),
    { canList: true, canLoad: true, canResume: false, canDelete: false },
  );
  assert.deepEqual(kiroNativeSessions({ protocolVersion: 1 }), {
    canList: false,
    canLoad: false,
    canResume: false,
    canDelete: false,
  });
});

it("links a cloud session to its Kiro Web page", () => {
  assert.equal(
    kiroCloudSessionWebUrl("964f90f8-96f6-4ad6-a134-2622d90225a7"),
    "https://app.kiro.dev/session/964f90f8-96f6-4ad6-a134-2622d90225a7",
  );
});
