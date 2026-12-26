import type { BrowserImportSource } from "@t3tools/contracts/browserImport";
import { SearchIcon } from "lucide-react";
import { T, useMessages } from "gt-react";

import { MenuGroupLabel, MenuItem, MenuItemLabel, MenuSeparator } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { formatProfileCount } from "./browserImportWizard.logic";

export interface BrowserImportSourcesMenuProps {
  readonly sources: ReadonlyArray<BrowserImportSource> | null;
  readonly cookieImportDenial: string | undefined;
  readonly scanSupported: boolean;
  readonly environmentConnected: boolean;
  readonly selectable: boolean;
  readonly scanning: boolean;
  readonly hasScanned: boolean;
  readonly scanFailed: boolean;
  readonly sourcesLoadFailed?: boolean;
  readonly onSelect: (source: BrowserImportSource) => void;
  readonly onScan: () => void;
}

export function BrowserImportSourcesMenu({
  sources,
  cookieImportDenial,
  scanSupported,
  environmentConnected,
  selectable,
  scanning,
  hasScanned,
  scanFailed,
  sourcesLoadFailed = false,
  onSelect,
  onScan,
}: BrowserImportSourcesMenuProps) {
  const messages = useMessages();
  const importableSources = (sources ?? []).filter(
    (source) =>
      source.unavailable !== "notInstalled" && source.unavailable !== "unsupportedPlatform",
  );
  const discoveredImportableCount = importableSources.filter((source) =>
    source.id.startsWith("discovered:"),
  ).length;

  return (
    <>
      <MenuGroupLabel>
        <T>Import from installed browsers</T>
      </MenuGroupLabel>
      {cookieImportDenial !== undefined ? (
        <MenuItem disabled>{cookieImportDenial}</MenuItem>
      ) : sources === null ? (
        <MenuItem disabled>
          <T>Looking for browsers…</T>
        </MenuItem>
      ) : sourcesLoadFailed && importableSources.length === 0 ? (
        <MenuItem disabled>
          <T>Couldn&rsquo;t load browsers. Try again.</T>
        </MenuItem>
      ) : importableSources.length === 0 ? (
        <MenuItem disabled>
          <T>No supported browsers found</T>
        </MenuItem>
      ) : (
        <>
          {importableSources.map((source) => (
            <MenuItem
              key={source.id}
              disabled={!selectable}
              onClick={() => {
                if (selectable) onSelect(source);
              }}
            >
              <MenuItemLabel>{source.name}</MenuItemLabel>
              {source.id.startsWith("discovered:") && source.unavailable === undefined ? (
                <span className="ms-auto shrink-0 text-xs text-muted-foreground">
                  {formatProfileCount(source.profiles.length, messages)}
                </span>
              ) : null}
            </MenuItem>
          ))}
          {!environmentConnected ? (
            <MenuItem disabled>
              <T>Connect to an environment to import cookies</T>
            </MenuItem>
          ) : null}
        </>
      )}
      {scanSupported && cookieImportDenial === undefined && sources !== null ? (
        <>
          <MenuSeparator />
          <MenuItem closeOnClick={false} disabled={scanning} onClick={onScan}>
            {scanning ? <Spinner size="sm" /> : <SearchIcon />}
            {scanning ? <T>Scanning for other browsers…</T> : <T>Scan for other browsers</T>}
          </MenuItem>
          <p
            aria-live="polite"
            className="max-w-64 px-2 pt-1 pb-1 text-xs leading-snug text-muted-foreground"
            role="status"
          >
            {scanFailed ? (
              <T>Couldn&rsquo;t scan for browsers. Try again.</T>
            ) : hasScanned && discoveredImportableCount === 0 ? (
              <T>No other compatible browsers found.</T>
            ) : (
              <T>Scan to detect other browsers installed on this machine.</T>
            )}
          </p>
        </>
      ) : null}
    </>
  );
}
