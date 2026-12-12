package expo.modules.t3apkupdater

import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ApkUpdateVerifierTest {
  @Test
  fun hashesBytesAndFilesWithSha256() {
    val expected = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    assertEquals(expected, ApkUpdateVerifier.sha256Hex("hello".toByteArray()))

    val file = Files.createTempFile("t3-apk-update", ".apk").toFile()
    try {
      file.writeText("hello")
      assertEquals(expected, ApkUpdateVerifier.sha256Hex(file))
    } finally {
      file.delete()
    }
  }

  @Test
  fun requiresTheManifestVersionAndANewerInstalledVersion() {
    assertNull(ApkUpdateVerifier.versionFailure(26, 26, 25))
    assertEquals(
      ApkVerificationFailure.VERSION_MISMATCH,
      ApkUpdateVerifier.versionFailure(26, 25, 24)
    )
    assertEquals(
      ApkVerificationFailure.VERSION_NOT_NEWER,
      ApkUpdateVerifier.versionFailure(26, 26, 26)
    )
  }

  @Test
  fun comparesPackageNamesAndCertificateSets() {
    assertNull(ApkUpdateVerifier.packageFailure("com.example.app", "com.example.app"))
    assertEquals(
      ApkVerificationFailure.PACKAGE_MISMATCH,
      ApkUpdateVerifier.packageFailure("com.example.app", "com.example.other")
    )

    val first = ApkUpdateVerifier.certificateDigests(listOf(byteArrayOf(1, 2, 3)))
    val second = ApkUpdateVerifier.certificateDigests(listOf(byteArrayOf(1, 2, 3)))
    val other = ApkUpdateVerifier.certificateDigests(listOf(byteArrayOf(4, 5, 6)))
    assertTrue(ApkUpdateVerifier.certificatesMatch(first, second))
    assertFalse(ApkUpdateVerifier.certificatesMatch(first, other))
    assertFalse(ApkUpdateVerifier.certificatesMatch(emptySet(), emptySet()))
  }

  @Test
  fun validatesAndComparesSha256Values() {
    val digest = "a".repeat(64)
    assertTrue(ApkUpdateVerifier.isValidSha256(digest.uppercase()))
    assertFalse(ApkUpdateVerifier.isValidSha256("not-a-digest"))
    assertTrue(ApkUpdateVerifier.sha256Matches(digest.uppercase(), digest))
  }
}
