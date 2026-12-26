import { useAtomValue } from "@effect/atom-react";
import { storeReviewUrl } from "@t3tools/client-runtime/app-store";
import { T, useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useRef, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { Progress } from "../../components/ui/Progress";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useDeadlinePassed } from "../../lib/clock";
import { openStorePage, storePlatform, storeUpdateAtom } from "../app-store/storeUpdate";
import {
  type AppUpdateCheckState,
  isAppUpdateCheckAvailable,
  registerHiddenUpdateTap,
  runAppUpdateCheck,
} from "../updates/app-updates";
import {
  canRequestApkInstallPermission,
  downloadAvailableApkUpdate,
  getApkUpdateState,
  installReadyApkUpdate,
  openApkInstallPermissionSettings,
  readApkUpdateConfig,
  runApkUpdateCheck,
  subscribeApkUpdateState,
} from "../updates/apk-updates";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAboutRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`About`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <AppSettingsSection />
      </ScrollView>
    </SettingsScreen>
  );
}

function AppSettingsSection() {
  const gt = useGT();
  const [checkState, setCheckState] = useState<{
    readonly state: AppUpdateCheckState;
    // "Up to date" is a confirmation that fades back to idle.
    readonly settledUntil: number | null;
  }>({ state: "idle", settledUntil: null });
  const confirmationExpired = useDeadlinePassed(checkState.settledUntil);
  const updateState =
    checkState.state === "current" && confirmationExpired ? "idle" : checkState.state;
  const storeUpdate = useAtomValue(storeUpdateAtom);
  const updateInFlight = useRef(false);
  const hiddenUpdateTapCount = useRef(0);
  const apkUpdateConfig = Platform.OS === "android" ? readApkUpdateConfig() : null;
  const apkUpdateState = useSyncExternalStore(
    subscribeApkUpdateState,
    getApkUpdateState,
    getApkUpdateState,
  );

  const version = Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  // EAS assigns build numbers remotely; only the installed binary knows its own.
  const build = Application.nativeBuildVersion;
  const versionWithBuild = build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;
  const updateCheckAvailable = isAppUpdateCheckAvailable();
  const busy =
    updateState === "checking" || updateState === "downloading" || updateState === "restarting";

  async function checkForUpdate() {
    // disabled updates next render; the ref blocks same-frame double taps.
    if (updateInFlight.current) return;
    updateInFlight.current = true;
    // Failures arrive through onFailure; the settled result only matters for unlocking.
    await settlePromise(() =>
      runAppUpdateCheck({
        applyMode: "immediate",
        onFailure: (message) => Dialog.alert(gt`Update failed`, message),
        onStateChange: (state) =>
          setCheckState({
            state,
            settledUntil: state === "current" ? Date.now() + 3000 : null,
          }),
      }),
    );
    updateInFlight.current = false;
  }

  function handleVersionPress() {
    if (!updateCheckAvailable || updateInFlight.current) return;
    const tap = registerHiddenUpdateTap(hiddenUpdateTapCount.current);
    hiddenUpdateTapCount.current = tap.nextCount;
    if (tap.shouldCheck) {
      void checkForUpdate();
    }
  }

  async function checkForApkUpdate() {
    if (!apkUpdateConfig) return;
    await runApkUpdateCheck({ config: apkUpdateConfig });
  }

  async function installApkUpdate() {
    if (!apkUpdateConfig) return;
    let canInstall: boolean;
    try {
      canInstall = await canRequestApkInstallPermission();
    } catch {
      Dialog.alert(gt`Update failed`, gt`Could not open the Android installer.`);
      return;
    }
    if (!canInstall) {
      Dialog.alert(
        gt`Allow app installs`,
        gt`Android needs your permission to install updates from this app.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          {
            text: gt`Open settings`,
            onPress: () => {
              void openApkInstallPermissionSettings().catch(() => {
                Dialog.alert(gt`Update failed`, gt`Could not open the Android installer.`);
              });
            },
          },
        ],
        { cancelable: true },
      );
      return;
    }
    await installReadyApkUpdate();
  }

  const statusLabel =
    updateState === "checking"
      ? gt`Checking…`
      : updateState === "downloading"
        ? gt`Downloading…`
        : updateState === "ready"
          ? gt`Update ready`
          : updateState === "restarting"
            ? gt`Restarting…`
            : updateState === "current" && storeUpdate === null
              ? gt`Up to date`
              : null;

  const apkManifest = "manifest" in apkUpdateState ? (apkUpdateState.manifest ?? null) : null;
  const apkUpdateBadge =
    apkUpdateState.status === "available"
      ? gt`Update`
      : apkUpdateState.status === "downloading"
        ? apkUpdateState.progress === null
          ? gt`Downloading…`
          : `${apkUpdateState.progress}%`
        : apkUpdateState.status === "ready"
          ? gt`Ready`
          : apkUpdateState.status === "installing"
            ? gt`Installing…`
            : null;
  const apkCheckDescription =
    apkUpdateState.status === "current"
      ? gt`You are up to date.`
      : apkUpdateState.status === "available"
        ? gt`Version ${{ version: apkUpdateState.manifest.versionName }} is available.`
        : apkUpdateState.status === "error" && apkManifest === null
          ? apkUpdateState.message
          : undefined;
  const apkDownloadDescription =
    apkUpdateState.status === "downloading"
      ? apkUpdateState.progress === null
        ? gt`Downloading…`
        : gt`${{ percent: apkUpdateState.progress }}% downloaded`
      : apkUpdateState.status === "ready" && apkManifest !== null
        ? gt`Version ${{ version: apkManifest.versionName }} is ready to install.`
        : apkUpdateState.status === "error" && apkManifest !== null
          ? apkUpdateState.message
          : apkUpdateState.status === "available"
            ? gt`Download over Wi-Fi, or tap to download now.`
            : undefined;

  const versionRow = (
    <View className="flex-row items-center gap-4 p-4">
      <SymbolView
        name="info.circle"
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-lg text-foreground">
        <T>Version</T>
      </Text>
      <View className="items-end">
        <Text className="text-lg text-foreground-muted">{versionLabel}</Text>
        {statusLabel ? (
          <Text className="text-xs text-foreground-muted/70">{statusLabel}</Text>
        ) : null}
        {apkUpdateBadge ? (
          <View className="mt-1 rounded-full bg-primary/15 px-2 py-0.5">
            <Text className="text-2xs font-t3-bold text-primary-text">{apkUpdateBadge}</Text>
          </View>
        ) : null}
      </View>
    </View>
  );

  return (
    <SettingsSection title={gt({ context: "settings section about this mobile app" })`App`}>
      {storeUpdate === null ? null : (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt`Update available`}
          onPress={openStorePage}
        />
      )}
      <SettingsRow
        icon="star"
        label={gt`Rate T3 Code`}
        onPress={() => void tryOpenExternalUrl(storeReviewUrl(storePlatform))}
      />
      <SettingsRow icon="internaldrive" label={gt`Client Storage`} target="SettingsClientStorage" />
      <SettingsRow icon="stethoscope" label={gt`Diagnostics`} target="SettingsDiagnostics" />
      <SettingsRow
        icon="doc.on.doc"
        label={gt`Open source licenses`}
        target="SettingsOpenSourceLicenses"
      />
      <SettingsRow icon="doc.text" label={gt`Legal`} fullScreenTarget="SettingsLegal" />
      {updateCheckAvailable ? (
        <Pressable
          accessibilityLabel={gt`Version ${{ version: versionLabel }}`}
          accessibilityRole="text"
          disabled={busy}
          onPress={handleVersionPress}
        >
          {versionRow}
        </Pressable>
      ) : (
        versionRow
      )}
      {apkUpdateConfig ? (
        <>
          {apkUpdateState.status !== "downloading" &&
          apkUpdateState.status !== "ready" &&
          apkUpdateState.status !== "installing" ? (
            <SettingsActionRow
              icon="arrow.clockwise"
              label={gt`Check for updates`}
              description={apkCheckDescription}
              loading={apkUpdateState.status === "checking"}
              onPress={() => void checkForApkUpdate()}
            />
          ) : null}
          {apkUpdateState.status === "available" ||
          (apkUpdateState.status === "error" && apkManifest !== null) ? (
            <SettingsActionRow
              icon="arrow.down.circle"
              label={gt`Download update`}
              description={apkDownloadDescription}
              onPress={() => void downloadAvailableApkUpdate()}
            />
          ) : null}
          {apkUpdateState.status === "downloading" ? (
            <>
              <SettingsActionRow
                icon="arrow.down.circle"
                label={gt`Downloading…`}
                description={apkDownloadDescription}
                loading
                onPress={() => {}}
              />
              <View className="px-4 pb-3">
                <Progress
                  label={gt`Update download progress`}
                  value={
                    apkUpdateState.progress === null ? undefined : apkUpdateState.progress / 100
                  }
                />
              </View>
            </>
          ) : null}
          {apkUpdateState.status === "ready" ? (
            <SettingsActionRow
              icon="arrow.down.circle"
              label={gt`Install update`}
              description={apkDownloadDescription}
              onPress={() => void installApkUpdate()}
            />
          ) : null}
          {apkUpdateState.status === "installing" ? (
            <SettingsActionRow
              icon="arrow.down.circle"
              label={gt`Installing…`}
              description={apkDownloadDescription}
              loading
              onPress={() => {}}
            />
          ) : null}
        </>
      ) : null}
    </SettingsSection>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
