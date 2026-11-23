package bank.abundance.android.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import java.security.KeyStoreException
import java.security.NoSuchAlgorithmException
import java.security.UnrecoverableEntryException
import java.security.cert.CertificateException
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
 */
class StrongBoxKeyStore private constructor(private val keyStore: KeyStore) {

    companion object {
        @Volatile private var instance: StrongBoxKeyStore? = null

        fun getInstance(context: Context): StrongBoxKeyStore {
            return instance ?: synchronized(this) {
                instance ?: StrongBoxKeyStore(KeyStore.getInstance("AndroidKeyStore")).also { instance = it }
            }
        }
    }

    init {
        keyStore.load(null)
    }

    /**
     * Generate or retrieve a StrongBox-backed AES key for encrypting sensitive
     * data (e.g., MPC key shares, session secrets).
     */
    fun getOrCreateKey(alias: String): SecretKey {
        return if (keyStore.containsAlias(alias)) {
            val entry = keyStore.getEntry(alias, null) as KeyStore.SecretKeyEntry
            entry.secretKey
        } else {
            val generator = KeyGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_AES,
                "AndroidKeyStore"
            )
            val specBuilder = KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)

            // StrongBox: hardware-backed keystore. Falls back to software if unavailable.
            try {
                specBuilder.setIsStrongBoxBacked(true)
            } catch (e: IllegalArgumentException) {
                // StrongBox not available on this device; software-backed keystore used.
            }

            generator.initialize(specBuilder.build())
            generator.generateKey()
        }
    }

    /**
     * Encrypt a plaintext string using the StrongBox-backed key.
     * Returns Base64-encoded ciphertext prepended with the 12-byte IV.
     */
    fun encrypt(alias: String, plaintext: String): String {
        val key = getOrCreateKey(alias)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        val iv = ByteArray(12)
        java.security.SecureRandom().nextBytes(iv)
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        return android.util.Base64.encodeToString(iv + ciphertext, android.util.Base64.NO_WRAP)
    }

    /**
     * Decrypt a Base64-encoded ciphertext (IV + ciphertext) using the key.
     */
    fun decrypt(alias: String, ciphertextB64: String): String {
        val key = getOrCreateKey(alias)
        val combined = android.util.Base64.decode(ciphertextB64, android.util.Base64.NO_WRAP)
        val iv = combined.copyOfRange(0, 12)
        val ciphertext = combined.copyOfRange(12, combined.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
        val plaintext = cipher.doFinal(ciphertext)
        return String(plaintext, Charsets.UTF_8)
    }

    /**
     * Delete a key from the Keystore.
     */
    fun deleteKey(alias: String): Boolean {
        return keyStore.deleteEntry(alias)
    }
}

/**
 * Errors thrown by StrongBoxKeyStore.
 */
class KeyStoreException(msg: String, cause: Throwable? = null) : Exception(msg, cause)
