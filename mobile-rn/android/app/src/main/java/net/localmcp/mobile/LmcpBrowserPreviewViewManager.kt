package net.localmcp.mobile

import android.annotation.SuppressLint
import android.graphics.Color
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.annotations.ReactProp

/**
 * Isolated WebView for workspace Browser preview tab (exposed local ports / safe HTTPS URLs).
 * Intentionally injects zero JavaScript bridges, zero auth or peer headers, disables local
 * storage/file access, and blocks control-plane routes on the paired LocalMCP origin.
 */
class LmcpBrowserPreviewViewManager : SimpleViewManager<WebView>() {
    override fun getName(): String = "LmcpBrowserPreviewView"

    @SuppressLint("SetJavaScriptEnabled")
    @Suppress("DEPRECATION")
    override fun createViewInstance(reactContext: ThemedReactContext): WebView {
        return WebView(reactContext).apply {
            setBackgroundColor(Color.parseColor("#111110"))
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(false)
            cm.setAcceptThirdPartyCookies(this, false)
            cm.removeAllCookies(null)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = false
                databaseEnabled = false
                allowFileAccess = false
                allowContentAccess = false
                allowFileAccessFromFileURLs = false
                allowUniversalAccessFromFileURLs = false
                setGeolocationEnabled(false)
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                setSupportMultipleWindows(false)
                javaScriptCanOpenWindowsAutomatically = false
                useWideViewPort = true
                loadWithOverviewMode = true
                builtInZoomControls = true
                displayZoomControls = false
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url?.toString().orEmpty()
                    return !LmcpWorkspaceHost.isSafeBrowserPreviewUrl(uri)
                }

                override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                    val uri = request?.url?.toString().orEmpty()
                    if (uri == "about:blank" || LmcpWorkspaceHost.isSafeBrowserPreviewUrl(uri)) {
                        return null
                    }
                    return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), null)
                }
            }
        }
    }

    @ReactProp(name = "url")
    fun setUrl(view: WebView, rawUrl: String?) {
        val clean = rawUrl?.trim().orEmpty()
        if (clean.isEmpty() || !LmcpWorkspaceHost.isSafeBrowserPreviewUrl(clean)) {
            view.loadUrl("about:blank")
            return
        }
        if (view.url != clean) {
            view.loadUrl(clean)
        }
    }

    @ReactProp(name = "reloadNonce", defaultInt = 0)
    fun setReloadNonce(view: WebView, nonce: Int) {
        if (nonce > 0 && view.url != null && view.url != "about:blank") {
            view.reload()
        }
    }

    override fun onDropViewInstance(view: WebView) {
        view.stopLoading()
        val cm = CookieManager.getInstance()
        cm.removeAllCookies(null)
        cm.flush()
        view.clearCache(true)
        view.loadUrl("about:blank")
        view.destroy()
        super.onDropViewInstance(view)
    }
}
