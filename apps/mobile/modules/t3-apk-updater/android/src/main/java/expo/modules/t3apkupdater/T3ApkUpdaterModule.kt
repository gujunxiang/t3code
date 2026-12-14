package expo.modules.t3apkupdater

import android.os.Build
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CancellationException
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

    AsyncFunction("installApk").Coroutine<String> {
        fileUri: String,
        expectedVersionCode: Int,
        expectedSha256: String
      ->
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
      val mode =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          try {
            ApkUpdateInstaller.installSilently(activity.applicationContext, prepared)
          } catch (cause: ApkUpdateException) {
            throw cause
          } catch (cause: CancellationException) {
            throw cause
          } catch (_: Exception) {
            launchSystemInstaller(prepared)
          }
        } else {
          launchSystemInstaller(prepared)
        }
      mode.value
    }
  }

  private suspend fun launchSystemInstaller(prepared: PreparedApk): ApkInstallMode {
    withContext(Dispatchers.Main) {
      val activity = appContext.currentActivity
        ?: throw ApkUpdateException("ERR_APK_ACTIVITY", "The app is not active.")
      ApkUpdateInstaller.launch(activity, prepared)
    }
    return ApkInstallMode.CONFIRMATION
  }
}
