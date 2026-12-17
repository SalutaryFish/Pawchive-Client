package pw.pawchive.client

import android.app.Dialog
import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.TextView
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import org.videolan.libvlc.LibVLC
import org.videolan.libvlc.Media
import org.videolan.libvlc.MediaPlayer
import org.videolan.libvlc.util.VLCVideoLayout
import java.util.concurrent.CountDownLatch

object VlcPlayer {
  // JNI calls from the Rust blocking pool. Only the main looper touches views.
  @JvmStatic
  fun play(url: String, seconds: Int): Long {
    val done = CountDownLatch(1)
    var result = -1L
    Handler(Looper.getMainLooper()).post {
      val activity = MainActivity.current
      if (activity == null || activity.isFinishing || activity.isDestroyed) {
        done.countDown()
        return@post
      }
      var activeDialog: Dialog? = null
      var engine: LibVLC? = null
      var player: MediaPlayer? = null
      var failed = false
      try {
        val vlc = LibVLC(activity, arrayListOf("--quiet", "--no-metadata-network-access", "--no-sub-autodetect-file"))
        engine = vlc
        val video = MediaPlayer(vlc)
        player = video
        val dialog = Dialog(activity, android.R.style.Theme_Material_NoActionBar)
        val surface = VLCVideoLayout(activity)
        val controls = LinearLayout(activity).apply { gravity = Gravity.CENTER_VERTICAL }
        val toggle = Button(activity).apply {
          text = "Pause"
          setOnClickListener { if (video.isPlaying) video.pause() else video.play() }
        }
        val clock = TextView(activity).apply { setTextColor(Color.WHITE) }
        val seek = SeekBar(activity).apply {
          max = 1000
          contentDescription = "Seek"
          setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onStartTrackingTouch(bar: SeekBar) {}
            override fun onProgressChanged(bar: SeekBar, position: Int, user: Boolean) {}
            override fun onStopTrackingTouch(bar: SeekBar) {
              video.setPosition(bar.progress / 1000f)
            }
          })
        }
        controls.addView(toggle)
        controls.addView(seek, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
        controls.addView(clock)
        controls.addView(Button(activity).apply {
          text = "Done"
          setOnClickListener { dialog.dismiss() }
        })
        dialog.setContentView(LinearLayout(activity).apply {
          orientation = LinearLayout.VERTICAL
          fitsSystemWindows = true
          setBackgroundColor(Color.BLACK)
          addView(surface, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
          addView(controls)
        })
        dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val lifecycle = object : DefaultLifecycleObserver {
          override fun onStop(owner: LifecycleOwner) { video.pause() }
          override fun onDestroy(owner: LifecycleOwner) { dialog.dismiss() }
        }
        var elapsed = 0L
        var duration = 0L
        video.setEventListener { event ->
          when (event.type) {
            MediaPlayer.Event.EncounteredError -> { failed = true; dialog.dismiss() }
            MediaPlayer.Event.EndReached -> { elapsed = duration; dialog.dismiss() }
            MediaPlayer.Event.Playing -> toggle.text = "Pause"
            MediaPlayer.Event.Paused -> toggle.text = "Play"
            MediaPlayer.Event.TimeChanged -> {
              elapsed = (event.timeChanged / 1000).coerceAtLeast(0)
              duration = (video.length / 1000).coerceAtLeast(0)
              if (!seek.isPressed) seek.progress = (video.position * 1000).toInt()
              seek.isEnabled = video.isSeekable
              clock.text = "%d:%02d / %d:%02d".format(elapsed / 60, elapsed % 60, duration / 60, duration % 60)
            }
          }
        }
        dialog.setOnDismissListener {
          try {
            activity.lifecycle.removeObserver(lifecycle)
            video.setEventListener(null)
            video.stop()
            video.detachViews()
            video.release()
            vlc.release()
            if (!failed) result = (duration shl 32) or elapsed
          } finally {
            done.countDown()
          }
        }
        dialog.show()
        activeDialog = dialog
        activity.lifecycle.addObserver(lifecycle)
        video.attachViews(surface, null, false, false)
        val media = Media(vlc, Uri.parse(url))
        if (seconds > 0) media.addOption(":start-time=$seconds")
        video.media = media
        media.release()
        video.play()
      } catch (_: RuntimeException) {
        failed = true
        if (activeDialog != null) {
          activeDialog.dismiss()
        } else {
          player?.release()
          engine?.release()
          done.countDown()
        }
      }
    }
    done.await()
    return result
  }
}
