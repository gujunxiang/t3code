const SAFE_MACOS_BUNDLE_IDENTIFIER = /^[A-Za-z0-9.-]+$/u;

export function adHocDesignatedRequirement(bundleId: string): string {
  if (!SAFE_MACOS_BUNDLE_IDENTIFIER.test(bundleId)) {
    throw new Error(
      `Unsafe macOS bundle identifier for ad-hoc signing: ${JSON.stringify(bundleId)}`,
    );
  }
  return `=designated => identifier "${bundleId}"`;
}
