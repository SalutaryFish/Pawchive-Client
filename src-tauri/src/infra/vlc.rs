//! Native modal playback. Run on the blocking pool, never the UI thread.
use crate::shared::error::{AppError, AppResult};
use std::sync::Mutex;

static PLAYER: Mutex<()> = Mutex::new(());

pub(crate) fn play(url: String, position: u32) -> AppResult<(u32, u32)> {
    let _session = PLAYER
        .try_lock()
        .map_err(|_| AppError::Playback("VLC is already open".into()))?;
    let failure = || AppError::Playback("VLC could not open this media".into());
    let result =
        present(&url, i32::try_from(position).map_err(|_| failure())?).ok_or_else(failure)?;
    if result < 0 {
        return Err(failure());
    }
    // Both bridges return elapsed seconds in the low word and duration in
    // the high word. A negative result indicates a presentation/decode error.
    Ok((result as u32, (result >> 32) as u32))
}

#[cfg(target_vendor = "apple")]
fn present(url: &str, seconds: i32) -> Option<i64> {
    extern "C" {
        fn pawchive_vlc(source: *const std::ffi::c_char, seconds: i32) -> i64;
    }
    let url = std::ffi::CString::new(url).ok()?;
    // SAFETY: the bridge copies this terminated string before returning and
    // schedules all AppKit/UIKit work on the main queue.
    Some(unsafe { pawchive_vlc(url.as_ptr(), seconds) })
}

#[cfg(target_os = "android")]
fn present(url: &str, seconds: i32) -> Option<i64> {
    use jni::objects::{JClass, JObject, JValue};
    let context = ndk_context::android_context();
    // SAFETY: Tauri owns the VM and global activity reference for this app.
    let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }.ok()?;
    let activity = unsafe { JObject::from_raw(context.context().cast()) };
    let mut env = vm.attach_current_thread().ok()?;
    let loader = env
        .call_method(
            &activity,
            "getClassLoader",
            "()Ljava/lang/ClassLoader;",
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    let name = env.new_string("pw.pawchive.client.VlcPlayer").ok()?;
    let class = env
        .call_method(
            loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&name)],
        )
        .ok()?
        .l()
        .ok()?;
    let source = env.new_string(url).ok()?;
    env.call_static_method(
        JClass::from(class),
        "play",
        "(Ljava/lang/String;I)J",
        &[JValue::Object(&source), JValue::Int(seconds)],
    )
    .ok()?
    .j()
    .ok()
}

#[cfg(not(any(target_vendor = "apple", target_os = "android")))]
fn present(_: &str, _: i32) -> Option<i64> {
    None
}
