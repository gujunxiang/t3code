package expo.modules.t3apkupdater

import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class T3ApkUpdaterModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3ApkUpdater")

    AsyncFunction("canRequestPackageInstalls") {
      val context = appContext.reactContext
        ?: throw ApkUpdateException("ERR_APK_ACTIVITY", "The app is not active.")
      ApkUpdateInstaller.canRequestPackageInstalls(context)
    }

    AsyncFunction("openInstallPermissionSettings") {
      val activity = appContext.currentActivity
        ?: throw ApkUpdateException("ERR_APK_ACTIVITY", "The app is not active.")
      ApkUpdateInstaller.openInstallPermissionSettings(activity)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("installApk").Coroutine {
        fileUri: String,
        expectedVersionCode: Int,
        expectedSha256: String ->
      val activity = appContext.currentActivity
        ?: throw ApkUpdateException("ERR_APK_ACTIVITY", "The app is not active.")
      val prepared = withContext(Dispatchers.IO) {
        ApkUpdateInstaller.prepare(
          activity.applicationContext,
          fileUri,
          expectedVersionCode.toLong(),
          expectedSha256
        )
      }
      withContext(Dispatchers.Main) {
        ApkUpdateInstaller.launch(activity, prepared)
      }
    }
  }
}
