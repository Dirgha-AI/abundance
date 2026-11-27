package bank.abundance.android.security

import android.content.Context
import android.os.Handler
import android.os.Looper
import com.google.android.play.core.integrity.IntegrityManagerFactory
import com.google.android.play.core.integrity.IntegrityTokenRequest

/**
 * PlayIntegrityChecker gates treasury API requests using the Google Play
 * Integrity API to block rooted/tampered devices and emulators.
 */
class PlayIntegrityChecker(private val context: Context) {

    private val integrityManager = IntegrityManagerFactory.create(context)
    private val handler = Handler(Looper.getMainLooper())

    /** Nonce passed to Play Integrity to bind the token to this session. */
    private var currentNonce: String? = null

    /**
     * Request an integrity token from Google Play. The token should be sent
     * with each treasury API request as a Bearer-style header
     * (`X-Play-Integrity`). Callbacks run on the main thread.
     */
    fun requestIntegrityToken(
        nonce: String,
        onSuccess: (token: String) -> Unit,
        onFailure: (error: String) -> Unit
    ) {
        currentNonce = nonce
        val request = IntegrityTokenRequest.builder()
            .setNonce(nonce)
            .build()
        integrityManager.requestIntegrityToken(request)
            .addOnSuccessListener { response -> handler.post { onSuccess(response.token()) } }
            .addOnFailureListener { e ->
                handler.post { onFailure(e.message ?: "Integrity check failed") }
            }
    }

    /** Get the current nonce (should be generated server-side per session). */
    fun getNonce(): String? = currentNonce

    /** Verify an integrity token on the client side (basic check). Full
     * verification should be done on the backend by calling the Play Integrity
     * verification API. */
    fun isTokenWellFormed(token: String): Boolean {
        return token.isNotEmpty() && token.length > 100
    }
}

/**
 * Data class for the Play Integrity token response sent to the backend.
 */
data class IntegrityAttestation(
    val token: String,
    val nonce: String,
    val deviceId: String? = null
)
