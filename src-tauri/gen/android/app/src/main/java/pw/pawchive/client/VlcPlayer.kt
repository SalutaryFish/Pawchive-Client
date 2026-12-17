package pw.pawchive.client

import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.core.content.FileProvider
import java.io.File
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

object VlcPlayer {
  // JNI calls this on the Rust blocking pool.
  @JvmStatic
  fun open(value: String, local: Boolean, audio: Boolean): Boolean {
    val launch = FutureTask<Boolean> {
      val activity = MainActivity.current ?: return@FutureTask false
      if (activity.isFinishing || activity.isDestroyed) return@FutureTask false
      val uri = if (local) {
        FileProvider.getUriForFile(activity, activity.packageName + ".fileprovider", File(value))
      } else Uri.parse(value)
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setPackage("org.videolan.vlc")
        // VLC reuses its player activity. Keep it out of Pawchive's task
        // so reopening a stream cannot finish the activity serving it.
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        setDataAndType(uri, if (audio) "audio/*" else "video/*")
        if (local) addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      activity.startActivity(intent)
      true
    }
    if (!Handler(Looper.getMainLooper()).post(launch)) return false
    return try {
      launch.get(10, TimeUnit.SECONDS)
    } catch (_: Exception) {
      launch.cancel(false)
      false
    }
  }
}
