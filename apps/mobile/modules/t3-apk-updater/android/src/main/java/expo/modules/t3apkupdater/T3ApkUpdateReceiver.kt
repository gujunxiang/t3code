package expo.modules.t3apkupdater

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class T3ApkUpdateReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
    ApkUpdateInstaller.clearCachedUpdates(context)
    ApkUpdateNotifications.showInstalled(context)
  }
}
