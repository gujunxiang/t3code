import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

export interface ThreadCloudSession {
  readonly executionTarget: "cloud-sandbox";
  readonly webUrl: string | null;
}

/** The active provider thread's cloud session, when it runs in a provider sandbox. */
export function activeThreadCloudSession(
  projection:
    | {
        readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "activeProviderThreadId">;
        readonly providerThreads: ReadonlyArray<
          Pick<OrchestrationV2ProviderThread, "id" | "nativeMetadata">
        >;
      }
    | null
    | undefined,
): ThreadCloudSession | null {
  const activeProviderThread = projection?.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  const nativeMetadata = activeProviderThread?.nativeMetadata;
  if (nativeMetadata?.executionTarget !== "cloud-sandbox") return null;
  return {
    executionTarget: "cloud-sandbox",
    webUrl: nativeMetadata.webUrl ?? null,
  };
}
