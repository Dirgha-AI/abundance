package bank.abundance.android

import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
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
 *
 * It extends FragmentActivity because androidx.biometric hosts its prompt in a
 * fragment; the launcher activity in AndroidManifest.xml must therefore resolve
 * to bank.abundance.android.MainActivity.
 */
class MainActivity : FragmentActivity() {

    private lateinit var strongBox: StrongBoxKeyStore
    private lateinit var integrityChecker: PlayIntegrityChecker
    private lateinit var biometric: BiometricAuthenticator

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        strongBox = StrongBoxKeyStore.getInstance(this)
        integrityChecker = PlayIntegrityChecker(this)
        biometric = BiometricAuthenticator.getInstance(this)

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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AbundanceBankApp(
    onBiometricApprove: () -> Unit,
    onCheckIntegrity: () -> Unit,
    onStoreKey: () -> Unit,
    onRetrieveKey: () -> Unit
) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            primary = Color(0xFF1F40FF),
            surface = Color(0xFFFAFAFB)
        )
    ) {
        Scaffold(
            topBar = {
                TopAppBar(title = { Text(text = "Abundance Bank") })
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
