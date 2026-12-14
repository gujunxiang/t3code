package expo.modules.t3apkupdater

import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log

class T3ApkInstallResultReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != ApkUpdateInstaller.ACTION_INSTALL_RESULT) return
    val status =
      intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
      val confirmationIntent =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
        }
      if (confirmationIntent != null) {
        confirmationIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
          context.startActivity(confirmationIntent)
        } catch (cause: ActivityNotFoundException) {
          Log.w("T3ApkUpdater", "Could not open the system installer confirmation.", cause)
        }
      }
    }
    val requestId = intent.getStringExtra(ApkUpdateInstaller.EXTRA_REQUEST_ID)
    if (requestId != null) {
      ApkUpdateInstaller.completeInstallResult(
        requestId,
        status,
        intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE),
      )
    }
  }
}
