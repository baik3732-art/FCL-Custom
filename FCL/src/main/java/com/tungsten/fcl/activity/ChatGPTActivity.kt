package com.tungsten.fcl.activity

import android.annotation.SuppressLint
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.ProgressBar
import android.widget.Toast
import com.tungsten.fcl.R
import com.tungsten.fcl.ai.ChatGPTProxyManager
import com.tungsten.fcllibrary.component.FCLActivity

/** Embedded ChatGPT page routed through the user-started Android global VPN. */
class ChatGPTActivity : FCLActivity() {
    private var webView: WebView? = null
    private var progressBar: ProgressBar? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_web)
        progressBar = findViewById(R.id.progress)
        webView = findViewById(R.id.web_view)

        if (!ChatGPTProxyManager.isConnected(this)) {
            Toast.makeText(this, R.string.chatgpt_node_required, Toast.LENGTH_LONG).show()
            finish()
            return
        }
        val view = webView ?: return
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true)
        view.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                progressBar?.visibility = View.VISIBLE
            }

            override fun onPageFinished(view: WebView, url: String) {
                progressBar?.visibility = View.GONE
                CookieManager.getInstance().flush()
            }
        }
        view.webChromeClient = WebChromeClient()
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            setSupportZoom(false)
            allowFileAccess = false
            allowContentAccess = true
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
        }

        // This app is included in the VPN; a WebView-only proxy would bypass the TUN.
        view.loadUrl(CHATGPT_URL)
    }

    override fun onPause() {
        webView?.onPause()
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        webView?.onResume()
        if (!ChatGPTProxyManager.isConnected(this)) {
            Toast.makeText(this, R.string.chatgpt_node_disconnected, Toast.LENGTH_LONG).show()
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            val view = webView
            if (view != null && view.canGoBack()) view.goBack() else finish()
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        webView?.apply {
            stopLoading()
            removeAllViews()
            destroy()
        }
        webView = null
        progressBar = null
        super.onDestroy()
    }

    companion object {
        private const val CHATGPT_URL = "https://chatgpt.com/"
    }
}
