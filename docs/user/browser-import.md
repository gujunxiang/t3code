# Import browser sessions

Import cookies from another browser into a [preview browser](./browser.md) so you can reuse existing signed-in sessions. You can import into this device's preview browser or into a remote environment's server browser, where your agents' tabs run.

## Import a profile

1. Open **Settings → Browser → Browser profiles → Add profile**.
2. Choose an installed browser under **Import from installed browsers**, or choose **Scan for other browsers** to look for an unlisted Chromium or Firefox-family browser.
3. On Windows, close the source browser. On macOS and Linux, it can stay open.
4. Choose the source profile and allow any OS keyring unlock prompt.
5. Under **Destination**, choose **This device** or a remote environment's server browser, then import.

This is a one-time copy—later login changes stay separate, and some sites may still require signing in again.

## Import into a remote environment

Remote destinations send the selected cookies to that environment and store them in its server browser, so agent tabs and web clients there use the same signed-in sessions. The destination must run a T3 Code version that supports server browser cookie import.

The wizard preselects your default browser profile. Agent tabs use that profile unless they are told to use another one, so importing into it is the quickest way to sign them in.

Importing into a remote environment requires an explicit confirmation because the cookies leave this device. Anyone with access to that machine can use the imported sessions. If your organization disables cookie import through [managed policy](./managed-policy.md#other-capabilities), the remote environment refuses the import.

Desktop-hosted tabs for that environment also receive the cookies when possible. That local copy is best-effort: the server browser remains the authoritative destination for the import.

## Find other browsers

Opening the menu or importing never scans your disk. **Scan for other browsers** is the only action that looks for unlisted browsers. Scanning is available on macOS and Windows; Linux lists known browsers only.

Discovered Chromium and Firefox-family browsers appear under **Import from installed browsers** with their available profiles. The scan results are kept only for the current T3 Code session; scan again after restarting the app to import from another profile.

## Platform notes

- **macOS and Linux**: Chromium and Firefox-family browsers can stay open while you import.
- **Windows**: Close the source browser before importing. Known Chrome and Edge remain listed when Windows prevents T3 Code from decrypting their cookies; selecting one shows the App-Bound Encryption explanation. Discovered Chromium browsers that use App-Bound Encryption are omitted from scan results. Firefox, Zen, and Helium remain importable when they use standard encryption.
- **macOS (Safari)**: Requires temporary **Full Disk Access** (grant in System Settings, quit/reopen T3 Code if macOS requires it, then reopen the import wizard). You can revoke Full Disk Access afterward.
- Only cookies are copied. Partitioned cookies are not imported: Chromium reports them as skipped, while Firefox container and private-window cookies are ignored.
- Administrators can keep cookie import disabled via [managed policy](./managed-policy.md#other-capabilities).
