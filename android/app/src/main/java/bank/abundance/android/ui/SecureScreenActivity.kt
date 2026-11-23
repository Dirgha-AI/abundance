package bank.abundance.android.ui

import android.os.Bundle
import android.view.WindowManager
import androidx.appcompat.app.AppCompatActivity
import bank.abundance.android.R

/**
 * SecureScreenActivity is a base activity for sensitive approval screens
 * (kill-switch disarm, spend-cap raise, escrow release). It sets FLAG_SECURE
 * to block screenshots and screen recording.
 */
abstract class SecureScreenActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Block screenshots and screen recorders on sensitive screens
        window.setFlags(
            WindowManager.LayoutParams.FLAG_SECURE,
            WindowManager.LayoutParams.FLAG_SECURE
        )
    }
}
