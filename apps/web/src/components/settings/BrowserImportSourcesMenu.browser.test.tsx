import type { BrowserImportSource } from "@t3tools/contracts/browserImport";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { BrowserImportSourcesMenu } from "./BrowserImportSourcesMenu";
import { Menu, MenuGroup, MenuPopup, MenuTrigger } from "../ui/menu";

const knownSources: ReadonlyArray<BrowserImportSource> = [
  { id: "chrome", name: "Chrome", profiles: [{ directory: "Default", name: "Default" }] },
  { id: "safari", name: "Safari", profiles: [{ directory: ".", name: "Safari" }] },
];
const scannedSources: ReadonlyArray<BrowserImportSource> = [
  ...knownSources,
  {
    id: "discovered:chromium:0123456789abcdef",
    name: "Chrome Canary",
    profiles: [
      { directory: "Profile 1", name: "Canary", cookieCount: 7 },
      { directory: "Profile 2", name: "Work", cookieCount: 3 },
    ],
  },
];

function Harness() {
  const [sources, setSources] = useState(knownSources);
  const [scanned, setScanned] = useState(false);
  return (
    <Menu>
      <MenuTrigger>Add profile</MenuTrigger>
      <MenuPopup>
        <MenuGroup>
          <BrowserImportSourcesMenu
            sources={sources}
            cookieImportDenial={undefined}
            scanSupported
            environmentConnected
            selectable
            scanning={false}
            hasScanned={scanned}
            scanFailed={false}
            onSelect={() => {}}
            onScan={() => {
              setSources(scannedSources);
              setScanned(true);
            }}
          />
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

it("shows discovered browsers after the explicit scan action", async () => {
  await using screen = await render(<Harness />, { router: false });

  await userEvent.click(screen.getByRole("button", { name: "Add profile" }));
  await expect.element(page.getByRole("menuitem", { name: "Chrome" })).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: /Chrome Canary/ }))
    .not.toBeInTheDocument();

  await userEvent.click(page.getByRole("menuitem", { name: "Scan for other browsers" }));
  await expect.element(page.getByRole("menuitem", { name: /Chrome Canary/ })).toBeVisible();
  await expect.element(page.getByText("2 profiles")).toBeVisible();
});

it("does not expose generic discovery where the desktop cannot scan", async () => {
  await using screen = await render(
    <Menu>
      <MenuTrigger>Add profile</MenuTrigger>
      <MenuPopup>
        <MenuGroup>
          <BrowserImportSourcesMenu
            sources={knownSources}
            cookieImportDenial={undefined}
            scanSupported={false}
            environmentConnected
            selectable
            scanning={false}
            hasScanned={false}
            scanFailed={false}
            onSelect={() => {}}
            onScan={() => {}}
          />
        </MenuGroup>
      </MenuPopup>
    </Menu>,
    { router: false },
  );

  await userEvent.click(screen.getByRole("button", { name: "Add profile" }));
  await expect.element(page.getByRole("menuitem", { name: "Chrome" })).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "Scan for other browsers" }))
    .not.toBeInTheDocument();
});

it("keeps app-bound browsers visible in the import list", async () => {
  await using screen = await render(
    <Menu>
      <MenuTrigger>Add profile</MenuTrigger>
      <MenuPopup>
        <MenuGroup>
          <BrowserImportSourcesMenu
            sources={[
              {
                id: "chrome",
                name: "Chrome",
                profiles: [],
                unavailable: "appBoundEncryption",
              },
            ]}
            cookieImportDenial={undefined}
            scanSupported
            environmentConnected
            selectable
            scanning={false}
            hasScanned={false}
            scanFailed={false}
            onSelect={() => {}}
            onScan={() => {}}
          />
        </MenuGroup>
      </MenuPopup>
    </Menu>,
    { router: false },
  );

  await userEvent.click(screen.getByRole("button", { name: "Add profile" }));
  await expect.element(page.getByRole("menuitem", { name: "Chrome" })).toBeVisible();
});

it("does not show a profile count for a blocked discovered browser", async () => {
  await using screen = await render(
    <Menu>
      <MenuTrigger>Add profile</MenuTrigger>
      <MenuPopup>
        <MenuGroup>
          <BrowserImportSourcesMenu
            sources={[
              {
                id: "discovered:chromium:0123456789abcdef",
                name: "Running Fork",
                profiles: [],
                unavailable: "browserRunning",
              },
            ]}
            cookieImportDenial={undefined}
            scanSupported
            environmentConnected
            selectable
            scanning={false}
            hasScanned
            scanFailed={false}
            onSelect={() => {}}
            onScan={() => {}}
          />
        </MenuGroup>
      </MenuPopup>
    </Menu>,
    { router: false },
  );

  await userEvent.click(screen.getByRole("button", { name: "Add profile" }));
  await expect.element(page.getByRole("menuitem", { name: "Running Fork" })).toBeVisible();
  await expect.element(page.getByText("0 profiles")).not.toBeInTheDocument();
});

it("distinguishes a failed source load from having no browsers", async () => {
  await using screen = await render(
    <Menu>
      <MenuTrigger>Add profile</MenuTrigger>
      <MenuPopup>
        <MenuGroup>
          <BrowserImportSourcesMenu
            sources={[]}
            sourcesLoadFailed
            cookieImportDenial={undefined}
            scanSupported
            environmentConnected
            selectable
            scanning={false}
            hasScanned={false}
            scanFailed={false}
            onSelect={() => {}}
            onScan={() => {}}
          />
        </MenuGroup>
      </MenuPopup>
    </Menu>,
    { router: false },
  );

  await userEvent.click(screen.getByRole("button", { name: "Add profile" }));
  await expect.element(page.getByText("Couldn’t load browsers. Try again.")).toBeVisible();
  await expect.element(page.getByText("No supported browsers found")).not.toBeInTheDocument();
});
