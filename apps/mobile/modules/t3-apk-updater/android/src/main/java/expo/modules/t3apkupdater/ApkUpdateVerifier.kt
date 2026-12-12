package expo.modules.t3apkupdater

import java.io.File
import java.security.MessageDigest

internal enum class ApkVerificationFailure {
  VERSION_MISMATCH,
  VERSION_NOT_NEWER,
  PACKAGE_MISMATCH
}

internal object ApkUpdateVerifier {
  private val SHA_256_PATTERN = Regex("^[0-9a-fA-F]{64}$")
  private val HEX = "0123456789abcdef".toCharArray()

  fun isValidSha256(value: String): Boolean = SHA_256_PATTERN.matches(value)

  fun sha256Matches(expected: String, actual: String): Boolean =
    isValidSha256(expected) && expected.equals(actual, ignoreCase = true)

  fun versionFailure(
    expectedVersionCode: Long,
    archiveVersionCode: Long,
    installedVersionCode: Long
  ): ApkVerificationFailure? = when {
    archiveVersionCode != expectedVersionCode -> ApkVerificationFailure.VERSION_MISMATCH
    archiveVersionCode <= installedVersionCode -> ApkVerificationFailure.VERSION_NOT_NEWER
    else -> null
  }

  fun packageFailure(expectedPackageName: String, archivePackageName: String?): ApkVerificationFailure? =
    if (archivePackageName == expectedPackageName) null else ApkVerificationFailure.PACKAGE_MISMATCH

  fun certificateDigests(signatures: Iterable<ByteArray>): Set<String> =
    signatures.map(::sha256Hex).toSet()

  fun certificatesMatch(expected: Set<String>, actual: Set<String>): Boolean =
    expected.isNotEmpty() && expected == actual

  fun sha256Hex(value: ByteArray): String = digestHex(value)

  fun sha256Hex(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
      val buffer = ByteArray(64 * 1024)
      while (true) {
        val read = input.read(buffer)
        if (read < 0) break
        digest.update(buffer, 0, read)
      }
    }
    return digest.digest().toHex()
  }

  private fun digestHex(value: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(value).toHex()

  private fun ByteArray.toHex(): String {
    val characters = CharArray(size * 2)
    for (index in indices) {
      val value = this[index].toInt() and 0xff
      characters[index * 2] = HEX[value ushr 4]
      characters[index * 2 + 1] = HEX[value and 0x0f]
    }
    return String(characters)
  }
}
