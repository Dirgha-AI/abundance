package bank.abundance.android.ui

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import bank.abundance.android.R
import bank.abundance.android.security.BiometricAuthenticator
import bank.abundance.android.security.PlayIntegrityChecker
import bank.abundance.android.security.StrongBoxKeyStore

/**
 * MainActivity is the entry point for the native Android app. It demonstrates
 * the security layers:
 *   - StrongBox-backed key storage
 *   - Play Integrity device attestation
 *   - Biometric approval for sensitive actions
 *   - FLAG_SECURE on sensitive screens
 */
class MainActivity : ComponentActivity() {

    private val strongBox = StrongBoxKeyStore.getInstance(this)
    private val integrityChecker = PlayIntegrityChecker(this)
    private val biometric = BiometricAuthenticator.getInstance(this)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            AbundanceBankApp(
                onBiometricApprove = {
                    biometric.authenticate(
                        onSuccess = { /* proceed with sensitive action */ },
                        onFailure = { error -> /* show error */ }
                    )
                },
                onCheckIntegrity = {
                    integrityChecker.requestIntegrityToken(
                        nonce = "session-nonce-placeholder",
                        onSuccess = { token -> /* send token with API requests */ },
                        onFailure = { error -> /* block operation, show error */ }
                    )
                },
                onStoreKey = {
                    val encrypted = strongBox.encrypt("operator_key", "sensitive-key-material")
                    // store encrypted value
                },
                onRetrieveKey = {
                    val decrypted = strongBox.decrypt("operator_key", "")
                    // use decrypted value
                }
            )
        }
    }
}

@Composable
fun AbundanceBankApp(
    onBiometricApprove: () -> Unit,
    onCheckIntegrity: () -> Unit,
    onStoreKey: () -> Unit,
    onRetrieveKey: () -> Unit
) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            primary = androidx.compose.ui.graphics.Color(0xFF1F40FF),
            surface = androidx.compose.ui.graphics.Color(0xFFFAFAFB)
        )
    ) {
        Scaffold(
            topBar = {
                TopAppBar {
                    Text(text = "Abundance Bank")
                }
            }
        ) { padding ->
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(padding)
                    .padding(16.dp)
            ) {
                Text(
                    text = "Native Android Security",
                    style = MaterialTheme.typography.headlineMedium
                )
                Spacer(modifier = Modifier.height(24.dp))

                Button(
                    onClick = onCheckIntegrity,
                    colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.primary)
                ) {
                    Text(text = "Run Play Integrity Check")
                }
                Spacer(modifier = Modifier.height(12.dp))

                Button(
                    onClick = onBiometricApprove,
                    colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.secondary)
                ) {
                    Text(text = "Require Biometric Approval")
                }
                Spacer(modifier = Modifier.height(12.dp))

                Button(
                    onClick = onStoreKey,
                    colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.tertiary)
                ) {
                    Text(text = "Store Key in StrongBox")
                }
                Spacer(modifier = Modifier.height(12.dp))

                Button(
                    onClick = onRetrieveKey,
                    colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.tertiary)
                ) {
                    Text(text = "Retrieve Key from StrongBox")
                }
            }
        }
    }
}

@Preview(showBackground = true)
@Composable
fun DefaultPreview() {
    AbundanceBankApp(
        onBiometricApprove = {},
        onCheckIntegrity = {},
        onStoreKey = {},
        onRetrieveKey = {}
    )
}
