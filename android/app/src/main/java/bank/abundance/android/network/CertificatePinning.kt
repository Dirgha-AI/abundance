package bank.abundance.android.network

import io.ktor.client._
import io.ktor.client.call.*
import io.ktor.client.engine.okhttp.*
import io.ktor.client.request.*
import io.ktor.client.statement.*
import io.ktor.http.*
import io.ktor.util.pipeline.*
import okhttp3.CertificatePinner
import okhttp3.OkHttpClient
import java.security.cert.Certificate
import java.util.concurrent.TimeUnit

/**
 * CertificatePinning provides an OkHttpClient with TLS certificate pinning for
 * the Abundance Bank API and QDay Aevum RPC endpoints.
 *
 * Prevents man-in-the-middle attacks by pinning the SPKI fingerprint of the
 * expected server certificate. Replace the placeholder pins with actual values
 * after certificate deployment.
 */
object CertificatePinning {

    private const val ABUNDANCE_BANK_HOST = "abundance.bank"
    private const val QDAY_AEVUM_RPC_HOST = "rpc-test.qday.info"

    private val pinner = CertificatePinner.Builder()
        // Add pins: sha256/<base64-encoded-SPKI>
        // Example: .add(ABUNDANCE_BANK_HOST, "sha256/AAAA...")
        .add(ABUNDANCE_BANK_HOST, "sha256/REPLACE_WITH_ACTUAL_PIN")
        .add(QDAY_AEVUM_RPC_HOST, "sha256/REPLACE_WITH_ACTUAL_PIN")
        .build()

    private val okHttpClient = OkHttpClient.Builder()
        .certificatePinner(pinner)
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    /**
     * Create a Ktor HTTP client with certificate pinning and security headers.
     */
    fun createSecureClient(): HttpClient {
        return HttpClient(OkHttp) {
            engine {
                okHttpClientProvider = { pinnerClient }
            }
            defaultRequest {
                url { }
                header("User-Agent", "AbundanceBank/1.0 (Android)")
                header("Accept", "application/json")
                header("Accept-Language", "en-US")
            }
            addResponseInterceptor {
                // Reject cleartext traffic
                if (it.request.url.scheme != "https") {
                    throw IllegalStateException("Cleartext traffic blocked")
                }
            }
        }
    }

    private val pinnerClient: OkHttpClient
        get() = okHttpClient

    /**
     * Update pins at runtime (e.g., after certificate rotation). Call this
     * before creating any HttpClient instances.
     */
    fun setPins(host: String, pin: String) {
        // Note: CertificatePinner is immutable; recreate the client in production.
        // This is a placeholder for future dynamic pin updates.
    }
}
