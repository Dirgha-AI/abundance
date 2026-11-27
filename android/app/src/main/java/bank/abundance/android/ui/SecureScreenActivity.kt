package bank.abundance.android.ui

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity

/**
 * SecureScreenActivity is the base class for sensitive approval screens
 * (kill-switch disarm, spend-cap raise, escrow release). It sets FLAG_SECURE so
 * the screen cannot be captured by screenshots or screen recorders.
 *
 * It is abstract on purpose: the platform may only instantiate concrete
 * activities, so it is not declared in AndroidManifest.xml. Every sensitive
 * screen must extend it (or call [applySecureFlag]) to inherit the control.
 */
abstract class SecureScreenActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applySecureFlag()
    }

    protected fun applySecureFlag() {
        window.setFlags(
            WindowManager.LayoutParams.FLAG_SECURE,
            WindowManager.LayoutParams.FLAG_SECURE
        )
    }
}
