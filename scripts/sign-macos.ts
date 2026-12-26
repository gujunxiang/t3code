// oxlint-disable effecttsgo/node-builtin-import -- Ad-hoc signing reads Info.plist and invokes codesign; osx-sign calls `ignore` synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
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

const DATA_DIRECTORIES = [
  "/Contents/Resources/server-compile-cache/",
  "/Contents/Resources/app.asar.unpacked/apps/server/dist/client/assets/",
];

// Thin and universal Mach-O magic numbers in either byte order.
const MACH_O_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

function isMachO(file: string): boolean {
  const descriptor = NodeFS.openSync(file, "r");
  try {
    const magic = Buffer.alloc(4);
    return (
      NodeFS.readSync(descriptor, magic, 0, 4, 0) === 4 && MACH_O_MAGICS.has(magic.readUInt32BE())
    );
  } finally {
    NodeFS.closeSync(descriptor);
  }
}

// osx-sign gives every binary-looking file its own timestamped signature. The app's signature
// already seals its resources, so hundreds of data files only cost about 35s per build.
function isSealedDataFile(file: string): boolean {
  return DATA_DIRECTORIES.some((directory) => file.includes(directory)) && !isMachO(file);
}

export default async function sign(options: SignOptions): Promise<void> {
  if (options.identity === "-") {
    await signAdHocWithStableRequirement(options.app);
    return;
  }
  const { ignore } = options;
  await signApplication({
    ...options,
    batchCodesignCalls: true,
    ignore: (file) =>
      isSealedDataFile(file) ||
      (typeof ignore === "function"
        ? ignore(file)
        : [ignore ?? []].flat().some((pattern) => file.match(pattern) !== null)),
  });
}
