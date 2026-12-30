package dev.phonesim.desktop

import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.BLACK),
      navigationBarStyle = SystemBarStyle.dark(Color.BLACK),
    )
    super.onCreate(savedInstanceState)
  }

  override fun setContentView(view: View?) {
    if (view !is WebView) {
      super.setContentView(view)
      return
    }

    // Wry sets the WebView as the activity content. Resize its whole viewport,
    // including HTML dialogs, by applying the window insets to its parent.
    val safeArea = FrameLayout(this)
    safeArea.setBackgroundColor(Color.BLACK)
    safeArea.addView(view, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

    val handledTypes = WindowInsetsCompat.Type.systemBars() or
      WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.systemGestures()
    ViewCompat.setOnApplyWindowInsetsListener(safeArea) { container, windowInsets ->
      val padding = windowInsets.getInsets(handledTypes)
      container.setPadding(padding.left, padding.top, padding.right, padding.bottom)

      // Forward other insets (including IME) and clear the space already applied.
      WindowInsetsCompat.Builder(windowInsets)
        .setInsets(handledTypes, Insets.NONE)
        .build()
    }

    super.setContentView(safeArea)
    ViewCompat.requestApplyInsets(safeArea)
  }
}
