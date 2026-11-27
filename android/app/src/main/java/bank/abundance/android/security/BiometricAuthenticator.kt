package bank.abundance.android.security

import android.os.Handler
import android.os.Looper
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.fragment.app.FragmentActivity
import java.util.concurrent.Executor

/**
 * BiometricAuthenticator wraps BiometricPrompt to require fingerprint/face
 * confirmation before high-risk operations:
 *   - Disarming the Emergency Kill Switch
 *   - Raising spend caps
 *   - Approving high-value escrow releases
 *
 * Only BIOMETRIC_STRONG authenticators are accepted; a device PIN or pattern is
 * not sufficient to authorise a treasury operation.
 */
class BiometricAuthenticator private constructor(private val activity: FragmentActivity) {

    companion object {
        @Volatile private var instance: BiometricAuthenticator? = null

        fun getInstance(activity: FragmentActivity): BiometricAuthenticator {
            return instance ?: synchronized(this) {
                instance ?: BiometricAuthenticator(activity).also { instance = it }
            }
        }
    }

    private val executor = Executor { command -> Handler(Looper.getMainLooper()).post(command) }

    private val promptInfo = BiometricPrompt.PromptInfo.Builder()
        .setTitle("Abundance Bank")
        .setSubtitle("Confirm your identity to authorize this treasury operation")
        .setDescription("Biometric approval required for this high-value action.")
        .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        .setNegativeButtonText("Cancel")
        .build()

    /**
     * Authenticate the user via biometrics. The callback is invoked on the main
     * thread. A non-cryptographic prompt is used: it gates the app-level action,
     * it does not release key material.
     */
    fun authenticate(
        onSuccess: () -> Unit,
        onFailure: (error: String) -> Unit
    ) {
        val prompt = BiometricPrompt(activity, executor, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationError(errorCode: Int, errorString: CharSequence) {
                super.onAuthenticationError(errorCode, errorString)
                onFailure("Biometric error: $errorString")
            }

            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                super.onAuthenticationSucceeded(result)
                onSuccess()
            }

            override fun onAuthenticationFailed() {
                super.onAuthenticationFailed()
                onFailure("Biometric authentication failed.")
            }
        })
        prompt.authenticate(promptInfo)
    }

    /**
     * Check whether the device has a strong biometric enrolled.
     */
    fun isBiometricAvailable(): Boolean {
        return BiometricManager.from(activity)
            .canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) ==
            BiometricManager.BIOMETRIC_SUCCESS
    }
}
