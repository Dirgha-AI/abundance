package bank.abundance.android.network

import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpSend
import io.ktor.client.plugins.defaultRequest
import io.ktor.client.plugins.plugin
import io.ktor.client.request.header
import io.ktor.http.URLProtocol
import okhttp3.CertificatePinner
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/**
 * CertificatePinning provides an OkHttpClient with TLS certificate pinning for
 * the Abundance Bank API and QDay Aevum RPC endpoints.
 *
 * Pinning is enforced by OkHttp's [CertificatePinner] inside the engine, so it
 * applies to every request the Ktor client issues. The pins below are still
 * placeholders: until they are replaced with the real SPKI fingerprints of the
 * deployed certificates, [createSecureClient] fails closed with an explicit
 * error rather than silently sending treasury traffic without pinning.
 */
object CertificatePinning {

    private const val PLACEHOLDER_PIN = "REPLACE_WITH_ACTUAL_PIN"

    /**
     * host -> SPKI pins in `sha256/<base64>` form. Supply at least two pins per
     * host (current certificate plus its backup key) so rotation does not
     * brick the client.
     */
    private val PINS: Map<String, List<String>> = mapOf(
        "abundance.bank" to listOf("sha256/$PLACEHOLDER_PIN"),
        "rpc-test.qday.info" to listOf("sha256/$PLACEHOLDER_PIN")
    )

    private fun buildPinner(): CertificatePinner {
        val builder = CertificatePinner.Builder()
        PINS.forEach { (host, pins) -> pins.forEach { builder.add(host, it) } }
        return builder.build()
    }

    private val okHttpClient: OkHttpClient by lazy(LazyThreadSafetyMode.SYNCHRONIZED) {
        check(PINS.values.flatten().none { it.contains(PLACEHOLDER_PIN) }) {
            "TLS certificate pins are not configured. Replace $PLACEHOLDER_PIN in " +
                "CertificatePinning.PINS with the SPKI pins of every pinned host before this " +
                "client may be used; failing closed rather than sending treasury traffic unpinned."
        }
        OkHttpClient.Builder()
            .certificatePinner(buildPinner())
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .build()
    }

    /**
     * Create a Ktor HTTP client with certificate pinning and security headers.
     */
    fun createSecureClient(): HttpClient {
        val client = HttpClient(OkHttp) {
            engine {
                preconfigured = okHttpClient
            }
            defaultRequest {
                header("User-Agent", "AbundanceBank/1.0 (Android)")
                header("Accept", "application/json")
                header("Accept-Language", "en-US")
            }
        }
        // Defence in depth: refuse cleartext even if a caller bypasses the manifest
        // and network-security-config settings.
        client.plugin(HttpSend).intercept { request ->
            if (request.url.protocol != URLProtocol.HTTPS) {
                throw IllegalStateException("Cleartext traffic blocked: ${request.url}")
            }
            execute(request)
        }
        return client
    }
}
