# ProGuard rules for Abundance Bank Android
# Keep model classes and Ktor serialization
-keep class bank.abundance.android.** { *; }
-keepnames class kotlinx.serialization.** { *; }

# Keep Firebase classes
-keep class com.google.firebase.** { *; }

# Keep biometric and integrity APIs
-keep class androidx.biometric.** { *; }
-keep class com.google.android.play.core.integrity.** { *; }

# Keep Ktor HTTP client
-keep class io.ktor.client.** { *; }

# Keep OkHttp certificate pinning
-keep class okhttp3.CertificatePinner { *; }
-keep class okhttp3.OkHttpClient { *; }

# Keep WebView (if used for TWA fallback)
-keep class android.webkit.** { *; }

# Keep AndroidX
-keep class androidx.** { *; }

# Ktor's logging hooks reference slf4j. It is an optional backend, not a
# dependency of this app, so R8 must not treat its absence as an error.
-dontwarn org.slf4j.**
