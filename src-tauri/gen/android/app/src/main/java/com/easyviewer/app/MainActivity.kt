package com.easyviewer.app

import android.content.res.Configuration
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.updatePadding

class MainActivity : TauriActivity() {
  private var topBarColor: Int = Color.parseColor("#FFFFFF")
  private var bottomBarColor: Int = Color.parseColor("#F8FAFC")
  private var useDarkIcons: Boolean = true
  private var currentTopInset: Int = 0
  private var currentBottomInset: Int = 0

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    val isNightMode =
      (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    setThemeColorsFromName(if (isNightMode) "dark" else "light")
    applySystemBarColors()
    setupSystemBarsInsets()
  }

  override fun onStart() {
    super.onStart()
    applySystemBarColors()
    setupSystemBarsInsets()
  }

  override fun onResume() {
    super.onResume()
    applySystemBarColors()
    requestInsetsUpdate()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webView.addJavascriptInterface(AndroidSystemBarBridge(), "__EASYVIEWER_ANDROID__")
    webView.post {
      applySystemBarColors()
      setupSystemBarsInsets()
      requestInsetsUpdate()
    }
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) {
      applySystemBarColors()
      requestInsetsUpdate()
    }
  }

  inner class AndroidSystemBarBridge {
    @JavascriptInterface
    fun setSystemBarTheme(theme: String) {
      runOnUiThread {
        setThemeColorsFromName(theme.lowercase())
        applySystemBarColors()
      }
    }

    @JavascriptInterface
    fun setSystemBarColors(topColorHex: String, bottomColorHex: String, isDark: Boolean) {
      runOnUiThread {
        try {
          topBarColor = Color.parseColor(topColorHex)
          bottomBarColor = Color.parseColor(bottomColorHex)
          useDarkIcons = !isDark
          applySystemBarColors()
        } catch (_: IllegalArgumentException) {
          // Ignore malformed color string
        }
      }
    }
  }

  private fun setThemeColorsFromName(theme: String) {
    when (theme) {
      "dark" -> {
        topBarColor = Color.parseColor("#111827")
        bottomBarColor = Color.parseColor("#0B0F19")
        useDarkIcons = false
      }
      "sepia" -> {
        topBarColor = Color.parseColor("#F8F1E3")
        bottomBarColor = Color.parseColor("#EFE4CC")
        useDarkIcons = true
      }
      else -> {
        topBarColor = Color.parseColor("#FFFFFF")
        bottomBarColor = Color.parseColor("#F8FAFC")
        useDarkIcons = true
      }
    }
  }

  private fun buildSplitBarDrawable(): Drawable {
    val top = topBarColor
    val bottom = bottomBarColor
    val topH = currentTopInset
    val bottomH = currentBottomInset
    return object : Drawable() {
      private val paint = Paint()
      override fun draw(canvas: Canvas) {
        val b = bounds
        paint.color = bottom
        canvas.drawRect(b, paint)
        if (topH > 0) {
          paint.color = top
          canvas.drawRect(
            b.left.toFloat(),
            b.top.toFloat(),
            b.right.toFloat(),
            (b.top + topH).toFloat(),
            paint
          )
        }
        if (bottomH > 0) {
          paint.color = bottom
          canvas.drawRect(
            b.left.toFloat(),
            (b.bottom - bottomH).toFloat(),
            b.right.toFloat(),
            b.bottom.toFloat(),
            paint
          )
        }
      }

      override fun setAlpha(alpha: Int) {
        paint.alpha = alpha
      }

      override fun setColorFilter(colorFilter: ColorFilter?) {
        paint.colorFilter = colorFilter
      }

      @Deprecated("Deprecated in Java")
      override fun getOpacity(): Int = PixelFormat.OPAQUE
    }
  }

  private fun applySystemBarColors() {
    @Suppress("DEPRECATION")
    window.statusBarColor = Color.TRANSPARENT
    @Suppress("DEPRECATION")
    window.navigationBarColor = Color.TRANSPARENT

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isStatusBarContrastEnforced = false
      window.isNavigationBarContrastEnforced = false
    }

    val splitDrawable = buildSplitBarDrawable()
    window.decorView.background = splitDrawable
    findViewById<View>(android.R.id.content)?.background = buildSplitBarDrawable()

    val insetsController = WindowInsetsControllerCompat(window, window.decorView)
    insetsController.isAppearanceLightStatusBars = useDarkIcons
    insetsController.isAppearanceLightNavigationBars = useDarkIcons
  }

  private fun requestInsetsUpdate() {
    findViewById<View>(android.R.id.content)?.let { contentView ->
      ViewCompat.requestApplyInsets(contentView)
    }
  }

  private fun setupSystemBarsInsets() {
    val contentView = findViewById<View>(android.R.id.content) ?: return

    ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->
      val statusBarVisible = windowInsets.isVisible(WindowInsetsCompat.Type.statusBars())
      val navBarVisible = windowInsets.isVisible(WindowInsetsCompat.Type.navigationBars())
      val captionBarVisible = windowInsets.isVisible(WindowInsetsCompat.Type.captionBar())
      val imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime())

      val statusInsets = windowInsets.getInsets(WindowInsetsCompat.Type.statusBars())
      val navInsets = windowInsets.getInsets(WindowInsetsCompat.Type.navigationBars())
      val captionInsets = windowInsets.getInsets(WindowInsetsCompat.Type.captionBar())
      val cutoutInsets = windowInsets.getInsets(WindowInsetsCompat.Type.displayCutout())
      val imeInsets = windowInsets.getInsets(WindowInsetsCompat.Type.ime())

      val topInset = maxOf(
        if (statusBarVisible) statusInsets.top else 0,
        if (captionBarVisible) captionInsets.top else 0,
        cutoutInsets.top
      )

      val bottomInset = maxOf(
        if (navBarVisible) navInsets.bottom else 0,
        if (imeVisible) imeInsets.bottom else 0,
        cutoutInsets.bottom
      )

      val leftInset = maxOf(
        if (navBarVisible) navInsets.left else 0,
        cutoutInsets.left
      )

      val rightInset = maxOf(
        if (navBarVisible) navInsets.right else 0,
        cutoutInsets.right
      )

      currentTopInset = topInset
      currentBottomInset = bottomInset

      view.updatePadding(
        left = leftInset,
        top = topInset,
        right = rightInset,
        bottom = bottomInset
      )
      applySystemBarColors()

      WindowInsetsCompat.CONSUMED
    }

    ViewCompat.requestApplyInsets(contentView)
  }
}


