package bank.abundance.android.security

import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.hardware.biometrics.BiometricPrompt
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import androidx.biometric.BiometricCallback
import androidx.biometric.BiometricFragment
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import java.util.concurrent.Executor

/**
 * BiometricAuthenticator wraps BiometricPrompt to require fingerprint/face
 * confirmation before high-risk operations:
 *   - Disarming the Emergency Kill Switch
 *   - Raising spend caps
 *   - Approving high-value escrow releases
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
        .setNegativeButton("Cancel", null)
        .build()

    /**
     * Authenticate the user via biometrics. Returns true on success, false on
     * cancellation or failure. The callback is invoked on the main thread.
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
     * Check whether the device has biometric hardware enrolled.
     */
    fun isBiometricAvailable(): Boolean {
        val manager = ContextCompat.getSystemService(activity, android.hardware.biometrics.BiometricManager::class.java)
        return manager?.canAuthenticate(android.hardware.biometrics.BiometricManager.BIOMETRIC_STRONG or android.hardware.biometrics.BiometricManager.BIOMETRIC_WEAK) == android.hardware.biometrics.BiometricManager.BIOMETRIC_SUCCESS
    }
}

/**
 * Factory for creating a BiometricPrompt-enabled fragment when Activity is not
 * a FragmentActivity.
 */
class BiometricFragmentHelper {
    companion object {
        fun showBiometricPrompt(
            activity: Activity,
            title: String,
            subtitle: String,
            onSuccess: () -> Unit,
            onFailure: (String) -> Unit
        ) {
            if (activity !is FragmentActivity) {
                onFailure("Biometric authentication requires FragmentActivity.")
                return
            }
            BiometricAuthenticator.getInstance(activity).authenticate(onSuccess, onFailure)
        }
    }
}
