// @effect-diagnostics nodeBuiltinImport:off - Ad-hoc signing reads Info.plist and invokes the macOS codesign tool.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { sign as signApplication, type SignOptions } from "@electron/osx-sign";
import Plist from "plist";

import { adHocDesignatedRequirement } from "./lib/macos-adhoc-signing.ts";

const runCodesign = (args: ReadonlyArray<string>): Promise<void> =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "codesign",
      [...args],
      { encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr).trim() || String(stdout).trim() || error.message;
          reject(new Error(`codesign failed: ${detail}`));
          return;
        }
        resolve();
      },
    );
  });

async function readBundleIdentifier(appPath: string): Promise<string> {
  const infoPath = NodePath.join(appPath, "Contents/Info.plist");
  const info: unknown = Plist.parse(await NodeFSP.readFile(infoPath, "utf8"));
  if (typeof info !== "object" || info === null || Array.isArray(info)) {
    throw new Error(`Could not read CFBundleIdentifier from ${infoPath}.`);
  }
  const bundleId = (info as Record<string, unknown>).CFBundleIdentifier;
  if (typeof bundleId !== "string" || bundleId.length === 0) {
    throw new Error(`Missing CFBundleIdentifier in ${infoPath}.`);
  }
  return bundleId;
}

async function signAdHocWithStableRequirement(appPath: string): Promise<void> {
  const bundleId = await readBundleIdentifier(appPath);
  await runCodesign([
    "--force",
    "--sign",
    "-",
    "--identifier",
    bundleId,
    "--requirements",
    adHocDesignatedRequirement(bundleId),
    "--preserve-metadata=entitlements,flags,runtime",
    appPath,
  ]);
}

export default async function sign(options: SignOptions): Promise<void> {
  if (options.identity === "-") {
    await signAdHocWithStableRequirement(options.app);
    return;
  }
  await signApplication({ ...options, batchCodesignCalls: true });
}
