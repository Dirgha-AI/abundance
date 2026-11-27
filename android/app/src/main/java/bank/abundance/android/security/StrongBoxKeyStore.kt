package bank.abundance.android.security

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Log
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * StrongBoxKeyStore provides hardware-backed key storage using Android Keystore
 * with StrongBox (hardware secure element) when available.
 *
 * Used to store operator signing keys or MPC key shares so that even if the
 * app is compromised, keys cannot be extracted from the device.
 *
 * Key creation tries the strongest profile the device supports and records the
 * fallback in logcat:
 *   1. StrongBox-backed, usable only while the device is unlocked (API 28+)
 *   2. TEE-backed, usable only while the device is unlocked (API 28+)
 *   3. TEE-backed, no additional constraint (API 24-27)
 *
 * The key is intentionally not bound to a per-use biometric prompt: it is the
 * at-rest encryption key for the keystore blob, so requiring auth per
 * operation would make background signing impossible. Biometric approval for
 * treasury actions is enforced separately by [BiometricAuthenticator] before
 * any signing call is made.
 */
class StrongBoxKeyStore private constructor(private val keyStore: KeyStore) {

    companion object {
        private const val TAG = "StrongBoxKeyStore"
        private const val PROVIDER = "AndroidKeyStore"
        private const val IV_BYTES = 12
        private const val TAG_BITS = 128

        @Volatile private var instance: StrongBoxKeyStore? = null

        fun getInstance(context: Context): StrongBoxKeyStore {
            return instance ?: synchronized(this) {
                instance ?: StrongBoxKeyStore(KeyStore.getInstance(PROVIDER)).also { instance = it }
            }
        }
    }

    init {
        keyStore.load(null)
    }

    /**
     * Generate or retrieve a hardware-backed AES key for encrypting sensitive
     * data (e.g., MPC key shares, session secrets).
     */
    fun getOrCreateKey(alias: String): SecretKey {
        if (keyStore.containsAlias(alias)) {
            val entry = keyStore.getEntry(alias, null) as KeyStore.SecretKeyEntry
            return entry.secretKey
        }

        var lastFailure: Exception? = null
        for (profile in creationProfiles()) {
            try {
                return generateKey(alias, profile.strongBox, profile.unlockedDeviceRequired)
            } catch (e: Exception) {
                lastFailure = e
                Log.w(TAG, "Key profile strongBox=${profile.strongBox} " +
                    "unlockedDeviceRequired=${profile.unlockedDeviceRequired} unavailable: ${e.message}")
            }
        }
        throw IllegalStateException("No Android Keystore profile could create key '$alias'", lastFailure)
    }

    private data class KeyProfile(val strongBox: Boolean, val unlockedDeviceRequired: Boolean)

    private fun creationProfiles(): List<KeyProfile> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            return listOf(KeyProfile(strongBox = false, unlockedDeviceRequired = false))
        }
        return listOf(
            KeyProfile(strongBox = true, unlockedDeviceRequired = true),
            KeyProfile(strongBox = false, unlockedDeviceRequired = true),
            KeyProfile(strongBox = false, unlockedDeviceRequired = false)
        )
    }

    private fun generateKey(alias: String, strongBox: Boolean, unlockedDeviceRequired: Boolean): SecretKey {
        val specBuilder = KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            specBuilder.setIsStrongBoxBacked(strongBox)
            specBuilder.setUnlockedDeviceRequired(unlockedDeviceRequired)
        }

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
        generator.init(specBuilder.build())
        return generator.generateKey()
    }

    /**
     * Encrypt a plaintext string using the StrongBox-backed key.
     * Returns Base64-encoded ciphertext prepended with the 12-byte IV.
     */
    fun encrypt(alias: String, plaintext: String): String {
        val key = getOrCreateKey(alias)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        val iv = ByteArray(IV_BYTES)
        SecureRandom().nextBytes(iv)
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        return android.util.Base64.encodeToString(iv + ciphertext, android.util.Base64.NO_WRAP)
    }

    /**
     * Decrypt a Base64-encoded ciphertext (IV + ciphertext) using the key.
     */
    fun decrypt(alias: String, ciphertextB64: String): String {
        val key = getOrCreateKey(alias)
        val combined = android.util.Base64.decode(ciphertextB64, android.util.Base64.NO_WRAP)
        val iv = combined.copyOfRange(0, IV_BYTES)
        val ciphertext = combined.copyOfRange(IV_BYTES, combined.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
        val plaintext = cipher.doFinal(ciphertext)
        return String(plaintext, Charsets.UTF_8)
    }

    /**
     * Delete a key from the Keystore. Returns true once the alias is gone.
     */
    fun deleteKey(alias: String): Boolean {
        keyStore.deleteEntry(alias)
        return !keyStore.containsAlias(alias)
    }
}
