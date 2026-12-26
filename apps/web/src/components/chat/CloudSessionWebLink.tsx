import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
function cloudSessionWebHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.host : null;
  } catch {
    return null;
  }
}

export function CloudSessionWebLink({
  environmentId,
  url,
}: {
  readonly environmentId: EnvironmentId;
  readonly url: string;
}) {
  const gt = useGT();
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const host = cloudSessionWebHost(url);
  if (host === null) return null;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Open in web`}
          className="shrink-0"
          onClick={() => {
            openInSystemBrowser(url).catch((error: unknown) => {
              toastManager.add({
                type: "error",
                title: gt`Could not open the session page`,
                description: error instanceof Error ? error.message : String(error),
              });
            });
          }}
        />
      }
      label={gt`Open in web: ${{ host }}`}
    >
      <ExternalLinkIcon aria-hidden />
    </SharedTooltipTrigger>
  );
}
