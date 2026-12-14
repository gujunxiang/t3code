package expo.modules.t3apkupdater

import android.app.Activity
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.annotation.RequiresApi
import androidx.core.content.FileProvider
import expo.modules.kotlin.exception.CodedException
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal class ApkUpdateException(
  code: String,
  message: String,
  cause: Throwable? = null
) : CodedException(code, message, cause)

internal data class PreparedApk(
  val file: File,
  val contentUri: Uri
)

internal enum class ApkInstallMode(val value: String) {
  SILENT("silent"),
  CONFIRMATION("confirmation")
}

internal object ApkUpdateInstaller {
  const val ACTION_INSTALL_RESULT = "expo.modules.t3apkupdater.INSTALL_RESULT"
  const val EXTRA_REQUEST_ID = "expo.modules.t3apkupdater.REQUEST_ID"

  private const val UPDATE_DIRECTORY = "t3-apk-updates"
  private const val FILE_PROVIDER_SUFFIX = ".t3apkupdater"
  private const val APK_MIME_TYPE = "application/vnd.android.package-archive"
  private const val APK_SESSION_NAME = "t3-update.apk"
  private const val MAX_VERSION_CODE = 2_100_000_000L

  private const val ERR_APK_NOT_FOUND = "ERR_APK_NOT_FOUND"
  private const val ERR_APK_PATH = "ERR_APK_PATH"
  private const val ERR_APK_VERSION = "ERR_APK_VERSION"
  private const val ERR_APK_PACKAGE = "ERR_APK_PACKAGE"
  private const val ERR_APK_SIGNATURE = "ERR_APK_SIGNATURE"
  private const val ERR_APK_HASH = "ERR_APK_HASH"
  private const val ERR_APK_PERMISSION = "ERR_APK_PERMISSION"
  private const val ERR_APK_INSTALLER = "ERR_APK_INSTALLER"
  private const val ERR_APK_INSTALL_FAILED = "ERR_APK_INSTALL_FAILED"

  private data class PackageInstallerResult(
    val status: Int,
    val message: String?
  )

  private val pendingInstallResults =
    ConcurrentHashMap<String, CompletableDeferred<PackageInstallerResult>>()

  fun canRequestPackageInstalls(context: Context): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
      context.packageManager.canRequestPackageInstalls()

  fun openInstallPermissionSettings(activity: Activity) {
    val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Intent(
        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        Uri.parse("package:${activity.packageName}")
      )
    } else {
      Intent(Settings.ACTION_SECURITY_SETTINGS)
    }
    try {
      activity.startActivity(intent)
    } catch (cause: ActivityNotFoundException) {
      throw ApkUpdateException(
        ERR_APK_INSTALLER,
        "This device has no settings screen for app installs.",
        cause
      )
    }
  }

  fun prepare(
    context: Context,
    fileUri: String,
    expectedVersionCode: Long,
    expectedSha256: String
  ): PreparedApk {
    if (expectedVersionCode < 1L || expectedVersionCode > MAX_VERSION_CODE) {
      throw ApkUpdateException(ERR_APK_VERSION, "The expected version code is invalid.")
    }
    if (!ApkUpdateVerifier.isValidSha256(expectedSha256)) {
      throw ApkUpdateException(ERR_APK_HASH, "The expected SHA-256 is invalid.")
    }
    if (!canRequestPackageInstalls(context)) {
      throw ApkUpdateException(
        ERR_APK_PERMISSION,
        "Android has not allowed this app to install packages."
      )
    }

    val file = resolveUpdateFile(context, fileUri)
    try {
      verifyArchive(context, file, expectedVersionCode, expectedSha256)
      val contentUri = FileProvider.getUriForFile(
        context,
        "${context.packageName}$FILE_PROVIDER_SUFFIX",
        file
      )
      return PreparedApk(file, contentUri)
    } catch (error: ApkUpdateException) {
      file.delete()
      throw error
    } catch (error: Exception) {
      file.delete()
      throw ApkUpdateException(
        ERR_APK_INSTALLER,
        "Could not verify the downloaded update.",
        error
      )
    }
  }

  fun launch(activity: Activity, prepared: PreparedApk) {
    val intent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(prepared.contentUri, APK_MIME_TYPE)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      clipData = ClipData.newRawUri("update", prepared.contentUri)
    }
    try {
      activity.startActivity(intent)
    } catch (cause: ActivityNotFoundException) {
      prepared.file.delete()
      throw ApkUpdateException(
        ERR_APK_INSTALLER,
        "No system package installer is available.",
        cause
      )
    } catch (cause: Exception) {
      prepared.file.delete()
      throw ApkUpdateException(
        ERR_APK_INSTALLER,
        "Could not open the system package installer.",
        cause
      )
    }
  }

  @RequiresApi(Build.VERSION_CODES.S)
  suspend fun installSilently(context: Context, prepared: PreparedApk): ApkInstallMode {
    val installer = context.packageManager.packageInstaller
    val params =
      PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
        setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        setSize(prepared.file.length())
      }
    val requestId = UUID.randomUUID().toString()
    val result = CompletableDeferred<PackageInstallerResult>()
    pendingInstallResults[requestId] = result
    val installResult =
      try {
        withContext(Dispatchers.IO) {
          commitInstall(installer, params, prepared.file, context, requestId)
          result.await()
        }
      } finally {
        pendingInstallResults.remove(requestId)
      }
    return installMode(installResult)
  }

  @RequiresApi(Build.VERSION_CODES.S)
  private fun commitInstall(
    installer: PackageInstaller,
    params: PackageInstaller.SessionParams,
    file: File,
    context: Context,
    requestId: String
  ) {
    val sessionId = installer.createSession(params)
    val session =
      try {
        installer.openSession(sessionId)
      } catch (cause: IOException) {
        abandonSession(installer, sessionId)
        throw cause
      }
    var committed = false
    try {
      session.openWrite(APK_SESSION_NAME, 0, file.length()).use { output ->
        file.inputStream().use { input -> input.copyTo(output) }
        session.fsync(output)
      }
      commitSession(context, session, sessionId, requestId)
      committed = true
    } finally {
      if (!committed) abandonSession(session)
      closeSession(session)
    }
  }

  @RequiresApi(Build.VERSION_CODES.S)
  private fun commitSession(
    context: Context,
    session: PackageInstaller.Session,
    sessionId: Int,
    requestId: String
  ) {
    val statusIntent =
      Intent(context, T3ApkInstallResultReceiver::class.java)
        .setAction(ACTION_INSTALL_RESULT)
        .putExtra(EXTRA_REQUEST_ID, requestId)
    val pendingIntent =
      PendingIntent.getBroadcast(
        context,
        sessionId,
        statusIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
      )
    session.commit(pendingIntent.intentSender)
  }

  private fun abandonSession(installer: PackageInstaller, sessionId: Int) {
    runCatching { installer.abandonSession(sessionId) }
  }

  private fun abandonSession(session: PackageInstaller.Session) {
    runCatching { session.abandon() }
  }

  private fun closeSession(session: PackageInstaller.Session) {
    runCatching { session.close() }
  }

  private fun installMode(result: PackageInstallerResult): ApkInstallMode =
    when (result.status) {
      PackageInstaller.STATUS_PENDING_USER_ACTION -> ApkInstallMode.CONFIRMATION
      PackageInstaller.STATUS_SUCCESS -> ApkInstallMode.SILENT
      else -> throw ApkUpdateException(
        ERR_APK_INSTALL_FAILED,
        result.message ?: "Android could not install the update.",
      )
    }

  fun completeInstallResult(requestId: String, status: Int, message: String?): Boolean {
    val result = pendingInstallResults.remove(requestId) ?: return false
    return result.complete(PackageInstallerResult(status, message))
  }

  fun clearCachedUpdates(context: Context) {
    File(context.cacheDir, UPDATE_DIRECTORY).deleteRecursively()
  }

  private fun resolveUpdateFile(context: Context, fileUri: String): File {
    val path = Uri.parse(fileUri).path
      ?: throw ApkUpdateException(ERR_APK_PATH, "The update file URI is invalid.")
    val root = File(context.cacheDir, UPDATE_DIRECTORY).canonicalFile
    val file = File(path).canonicalFile
    if (!file.path.startsWith("${root.path}${File.separator}") || !file.isFile) {
      throw ApkUpdateException(ERR_APK_NOT_FOUND, "The downloaded update file is unavailable.")
    }
    return file
  }

  @Suppress("DEPRECATION")
  private fun verifyArchive(
    context: Context,
    file: File,
    expectedVersionCode: Long,
    expectedSha256: String
  ) {
    val packageManager = context.packageManager
    val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES
    } else {
      PackageManager.GET_SIGNATURES
    }
    val installed = try {
      packageManager.getPackageInfo(context.packageName, flags)
    } catch (cause: PackageManager.NameNotFoundException) {
      throw ApkUpdateException(ERR_APK_NOT_FOUND, "The installed app package was not found.", cause)
    }
    val archive = try {
      packageManager.getPackageArchiveInfo(file.absolutePath, flags)
    } catch (cause: Exception) {
      throw ApkUpdateException(ERR_APK_NOT_FOUND, "Could not read the downloaded update.", cause)
    } ?: throw ApkUpdateException(ERR_APK_NOT_FOUND, "Could not read the downloaded update.")

    when (
      ApkUpdateVerifier.packageFailure(
        context.packageName,
        archive.packageName
      )
    ) {
      ApkVerificationFailure.PACKAGE_MISMATCH ->
        throw ApkUpdateException(ERR_APK_PACKAGE, "The update is for a different app package.")
      else -> Unit
    }

    when (
      ApkUpdateVerifier.versionFailure(
        expectedVersionCode,
        versionCode(archive),
        versionCode(installed)
      )
    ) {
      ApkVerificationFailure.VERSION_MISMATCH ->
        throw ApkUpdateException(ERR_APK_VERSION, "The update version does not match its metadata.")
      ApkVerificationFailure.VERSION_NOT_NEWER ->
        throw ApkUpdateException(ERR_APK_VERSION, "The update is not newer than the installed app.")
      else -> Unit
    }

    if (
      !ApkUpdateVerifier.certificatesMatch(
        certificateDigests(installed),
        certificateDigests(archive)
      )
    ) {
      throw ApkUpdateException(
        ERR_APK_SIGNATURE,
        "The update signing certificate does not match the installed app."
      )
    }
    if (!ApkUpdateVerifier.sha256Matches(expectedSha256, ApkUpdateVerifier.sha256Hex(file))) {
      throw ApkUpdateException(ERR_APK_HASH, "The downloaded update failed its SHA-256 check.")
    }
  }

  @Suppress("DEPRECATION")
  private fun versionCode(packageInfo: PackageInfo): Long =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      packageInfo.longVersionCode
    } else {
      packageInfo.versionCode.toLong()
    }

  @Suppress("DEPRECATION")
  private fun certificateDigests(packageInfo: PackageInfo): Set<String> {
    val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      val signingInfo = packageInfo.signingInfo
      signingInfo?.apkContentsSigners?.takeIf { it.isNotEmpty() }
        ?: signingInfo?.signingCertificateHistory
        ?: packageInfo.signatures
    } else {
      packageInfo.signatures
    }
    return ApkUpdateVerifier.certificateDigests(signatures.orEmpty().map { it.toByteArray() })
  }
}
