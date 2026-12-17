//! Hand off a single item to the installed VLC application on mobile.
use crate::shared::error::{AppError, AppResult};
use crate::shared::media_kind::{media_kind_for, MediaKind};

pub(crate) enum Target {
    #[cfg(mobile)]
    File(String),
    Stream(String),
}

pub(crate) fn stream(raw: &str, registered: bool) -> AppResult<Target> {
    // Never expose signed URLs, provider links, decryption keys or cookies.
    // Only Android can use our proxy while Pawchive is in the background.
    if cfg!(target_os = "android") && registered {
        return Ok(Target::Stream(raw.to_owned()));
    }
    if let Ok(url) = crate::shared::security::validate_media_remote_url(raw) {
        if url.host_str() == Some("file.pawchive.pw")
            && url.path().starts_with("/data/")
            && url.query().is_none()
            && url.fragment().is_none()
            && matches!(
                media_kind_for(url.path()),
                MediaKind::Audio | MediaKind::Video
            )
        {
            return Ok(Target::Stream(url.to_string()));
        }
    }
    Err(AppError::Unavailable(
        "download this file before opening it in VLC".into(),
    ))
}

#[cfg(any(target_os = "ios", test))]
fn callback_url(source: &str) -> String {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("url", source)
        .finish();
    format!("vlc-x-callback://x-callback-url/stream?{query}")
}

#[cfg(mobile)]
pub(crate) fn open(target: Target, audio: bool) -> AppResult<()> {
    let (value, local) = match target {
        Target::File(path) => (path, true),
        Target::Stream(url) => (url, false),
    };
    if present(&value, local, audio) == Some(true) {
        Ok(())
    } else {
        Err(AppError::Playback(
            "could not open the installed VLC app".into(),
        ))
    }
}

#[cfg(target_os = "ios")]
fn present(value: &str, local: bool, _: bool) -> Option<bool> {
    extern "C" {
        fn pawchive_open_in_vlc(source: *const std::ffi::c_char, local: bool) -> bool;
    }
    let source = if local {
        value.to_owned()
    } else {
        callback_url(value)
    };
    let source = std::ffi::CString::new(source).ok()?;
    // SAFETY: UIKit copies the terminated string before scheduling work.
    Some(unsafe { pawchive_open_in_vlc(source.as_ptr(), local) })
}

#[cfg(target_os = "android")]
fn present(url: &str, local: bool, audio: bool) -> Option<bool> {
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
        "open",
        "(Ljava/lang/String;ZZ)Z",
        &[
            JValue::Object(&source),
            JValue::Bool(local.into()),
            JValue::Bool(audio.into()),
        ],
    )
    .ok()?
    .z()
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_archive_files_can_leave_the_proxy() {
        let public = "https://file.pawchive.pw/data/ab/clip.mkv";
        assert!(matches!(stream(public, false), Ok(Target::Stream(value)) if value == public));
        for invalid in [
            "https://file.pawchive.pw/data/clip.mkv?token=secret",
            "https://file.pawchive.pw/data/clip.mkv#key",
            "https://user@file.pawchive.pw/data/clip.mkv",
            "https://file.pawchive.pw.example/data/clip.mkv",
            "https://file.pawchive.pw/data/../account.json",
            "https://mega.nz/file/id#key",
            "http://127.0.0.1:3000/media/invented",
            "file:///private/movie.mp4",
        ] {
            assert!(stream(invalid, false).is_err());
        }
    }

    #[test]
    fn ios_stream_has_one_encoded_parameter() {
        let media = "https://file.pawchive.pw/data/a%20b&c.mkv";
        let callback = url::Url::parse(&callback_url(media)).unwrap();
        assert_eq!(
            callback.query_pairs().collect::<Vec<_>>(),
            vec![("url".into(), media.into())]
        );
    }
}
