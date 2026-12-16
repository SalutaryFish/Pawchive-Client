use crate::app::state::AppState;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::AppHandle;

static ACTIVE_BATCH: AtomicBool = AtomicBool::new(false);
static COMPLETED: AtomicU64 = AtomicU64::new(0);
static FAILED: AtomicU64 = AtomicU64::new(0);

/// Keep the mobile process alive while downloads are queued or running.
///
/// iOS grants a limited background window. Android uses a foreground service,
/// which can keep running until the downloads finish or the system stops it.
pub(super) fn downloads_changed(state: &AppState, app: &AppHandle) {
    let settings = state.settings();
    let active = state
        .downloads
        .lock()
        .map(|map| !map.is_empty())
        .unwrap_or(false);
    if active {
        if !ACTIVE_BATCH.swap(true, Ordering::SeqCst) {
            COMPLETED.store(0, Ordering::SeqCst);
            FAILED.store(0, Ordering::SeqCst);
        }
        if settings.background_downloads {
            begin(app);
        } else {
            end(app);
        }
        return;
    }

    end(app);
    if ACTIVE_BATCH.swap(false, Ordering::SeqCst) {
        let completed = COMPLETED.load(Ordering::SeqCst);
        let failed = FAILED.load(Ordering::SeqCst);
        if settings.notify_downloads_complete && completed > 0 {
            notify(app, completed, failed);
        }
    }
}

/// The final outcome of one download worker, used for the completion
/// notification counters. A user cancel is neither a success nor a failure.
pub(super) enum DownloadOutcome {
    Completed,
    Failed,
    Cancelled,
}

pub(super) fn download_finished(state: &AppState, app: &AppHandle, outcome: DownloadOutcome) {
    match outcome {
        DownloadOutcome::Completed => {
            COMPLETED.fetch_add(1, Ordering::SeqCst);
        }
        DownloadOutcome::Failed => {
            FAILED.fetch_add(1, Ordering::SeqCst);
        }
        DownloadOutcome::Cancelled => {}
    }
    downloads_changed(state, app);
}

pub(super) fn request_notification_permission(app: &AppHandle) {
    let _ = app;
    #[cfg(target_os = "ios")]
    ios::request_permission(app);
    #[cfg(target_os = "android")]
    android::request_permission();
}

fn notify(app: &AppHandle, completed: u64, failed: u64) {
    let _ = (app, completed, failed);
    #[cfg(target_os = "ios")]
    ios::notify(app, completed, failed);
    #[cfg(target_os = "android")]
    android::notify(completed, failed);
}

#[cfg(target_os = "ios")]
fn begin(app: &AppHandle) {
    ios::refresh(app, false);
}

#[cfg(target_os = "ios")]
fn end(app: &AppHandle) {
    ios::refresh(app, false);
}

#[cfg(target_os = "android")]
fn begin(_app: &AppHandle) {
    android::set_active(true);
}

#[cfg(target_os = "android")]
fn end(_app: &AppHandle) {
    android::set_active(false);
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn begin(_app: &AppHandle) {}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn end(_app: &AppHandle) {}

#[cfg(any(target_os = "ios", test))]
#[derive(Default)]
struct BackgroundWindow {
    id: Option<usize>,
    expired: bool,
}

#[cfg(any(target_os = "ios", test))]
impl BackgroundWindow {
    fn can_begin(&self) -> bool {
        self.id.is_none() && !self.expired
    }

    fn finish(&mut self, expired: bool) -> Option<usize> {
        self.expired |= expired;
        self.id.take()
    }

    fn resume(&mut self) {
        self.expired = false;
    }
}

#[cfg(target_os = "ios")]
pub(crate) fn resume_background(app: &AppHandle) {
    ios::refresh(app, true);
}

#[cfg(target_os = "ios")]
mod ios {
    use super::{AppState, BackgroundWindow};
    use objc2::MainThreadMarker;
    use objc2_ui_kit::{UIApplication, UIBackgroundTaskInvalid};
    use std::cell::RefCell;
    use tauri::{AppHandle, Manager};

    thread_local! {
        static WINDOW: RefCell<BackgroundWindow> = RefCell::default();
    }

    // UIKit calls the expiration handler on the main thread. Return the
    // identifier synchronously, even when the last worker is also finishing.
    fn finish(mtm: MainThreadMarker, expired: bool) {
        let id = WINDOW.with_borrow_mut(|window| window.finish(expired));
        if let Some(id) = id {
            UIApplication::sharedApplication(mtm).endBackgroundTask(id);
        }
    }

    pub(super) fn refresh(app: &AppHandle, resumed: bool) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            if resumed {
                WINDOW.with_borrow_mut(BackgroundWindow::resume);
            }
            // A queued callback can outlive the worker that scheduled it.
            let wanted = handle.try_state::<AppState>().is_some_and(|state| {
                state.settings().background_downloads
                    && state.downloads.lock().is_ok_and(|map| !map.is_empty())
            });
            if !wanted {
                finish(mtm, false);
                return;
            }
            if !WINDOW.with_borrow(BackgroundWindow::can_begin) {
                return;
            }
            let handler = block2::RcBlock::new(|| {
                if let Some(mtm) = MainThreadMarker::new() {
                    finish(mtm, true);
                }
            });
            let id = UIApplication::sharedApplication(mtm)
                .beginBackgroundTaskWithExpirationHandler(Some(&handler));
            // SAFETY: UIKit exports this immutable sentinel on all supported iOS versions.
            if id != unsafe { UIBackgroundTaskInvalid } {
                WINDOW.with_borrow_mut(|window| window.id = Some(id));
            }
        });
    }

    pub(super) fn request_permission(app: &AppHandle) {
        let _ = app.run_on_main_thread(|| {
            use block2::RcBlock;
            use objc2::runtime::Bool;
            use objc2_foundation::NSError;
            use objc2_user_notifications::{UNAuthorizationOptions, UNUserNotificationCenter};

            let handler = RcBlock::new(|_granted: Bool, _error: *mut NSError| {});
            UNUserNotificationCenter::currentNotificationCenter()
                .requestAuthorizationWithOptions_completionHandler(
                    UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
                    &handler,
                );
        });
    }

    pub(super) fn notify(app: &AppHandle, completed: u64, failed: u64) {
        let body = if failed > 0 {
            format!("{completed} downloaded, {failed} failed.")
        } else {
            format!(
                "{completed} file{} downloaded.",
                if completed == 1 { "" } else { "s" }
            )
        };
        let _ = app.run_on_main_thread(move || {
            use objc2_foundation::NSString;
            use objc2_user_notifications::{
                UNMutableNotificationContent, UNNotificationRequest, UNUserNotificationCenter,
            };

            let content = UNMutableNotificationContent::new();
            content.setTitle(&NSString::from_str("Downloads complete"));
            content.setBody(&NSString::from_str(&body));
            let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
                &NSString::from_str("pawchive-downloads-complete"),
                &content,
                None,
            );
            UNUserNotificationCenter::currentNotificationCenter()
                .addNotificationRequest_withCompletionHandler(&request, None);
        });
    }
}

#[cfg(target_os = "android")]
mod android {
    use jni::objects::{JClass, JObject, JValue};
    use jni::JavaVM;

    pub(super) fn set_active(active: bool) {
        if let Err(error) = call_service(active) {
            tracing::warn!(%error, "could not update Android download foreground service");
        }
    }

    pub(super) fn request_permission() {
        if let Err(error) = call_no_args("requestNotificationPermission") {
            tracing::warn!(%error, "could not request Android notification permission");
        }
    }

    pub(super) fn notify(completed: u64, failed: u64) {
        if let Err(error) = call_notify(completed, failed) {
            tracing::warn!(%error, "could not post Android download notification");
        }
    }

    fn context() -> Result<(JObject<'static>, jni::JavaVM), String> {
        let context =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(ndk_context::android_context))
                .map_err(|_| "the Android runtime context is not ready".to_string())?;
        let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }
            .map_err(|error| format!("could not access the Android JVM: {error:?}"))?;
        let raw_context: jni::sys::jobject = context.context().cast();
        let context = unsafe { JObject::from_raw(raw_context) };
        Ok((context, vm))
    }

    /// Native threads use the bootstrap class loader for `FindClass`, which
    /// does not know application classes. Load the bridge through the
    /// application context's class loader instead.
    fn app_class<'local>(
        env: &mut jni::JNIEnv<'local>,
        context: &JObject<'local>,
    ) -> Result<JClass<'local>, String> {
        let loader = env
            .call_method(context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
            .map_err(|error| format!("could not get the Android class loader: {error:?}"))?
            .l()
            .map_err(|error| format!("could not read the Android class loader: {error:?}"))?;
        let name = env
            .new_string("pw.pawchive.client.DownloadServiceController")
            .map_err(|error| format!("could not create the service class name: {error:?}"))?;
        let class = env
            .call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&name)],
            )
            .map_err(|error| format!("could not load the download service: {error:?}"))?
            .l()
            .map_err(|error| format!("could not read the download service class: {error:?}"))?;
        Ok(JClass::from(class))
    }

    fn call_service(active: bool) -> Result<(), String> {
        let (context, vm) = context()?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|error| format!("could not attach to the Android JVM: {error:?}"))?;
        let class = app_class(&mut env, &context)?;
        env.call_static_method(
            &class,
            if active { "start" } else { "stop" },
            "(Landroid/content/Context;)V",
            &[JValue::Object(&context)],
        )
        .map_err(|error| format!("download service call failed: {error:?}"))?;
        Ok(())
    }

    fn call_no_args(method: &str) -> Result<(), String> {
        let (context, vm) = context()?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|error| format!("could not attach to the Android JVM: {error:?}"))?;
        let class = app_class(&mut env, &context)?;
        env.call_static_method(&class, method, "()V", &[])
            .map_err(|error| format!("notification call failed: {error:?}"))?;
        Ok(())
    }

    fn call_notify(completed: u64, failed: u64) -> Result<(), String> {
        let (context, vm) = context()?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|error| format!("could not attach to the Android JVM: {error:?}"))?;
        let class = app_class(&mut env, &context)?;
        env.call_static_method(
            &class,
            "notifyComplete",
            "(Landroid/content/Context;II)V",
            &[
                JValue::Object(&context),
                JValue::Int(completed.min(i32::MAX as u64) as i32),
                JValue::Int(failed.min(i32::MAX as u64) as i32),
            ],
        )
        .map_err(|error| format!("download notification failed: {error:?}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_window_ends_once_and_waits_for_foreground() {
        let mut window = BackgroundWindow::default();
        assert!(window.can_begin());
        window.id = Some(42);
        assert!(!window.can_begin());
        assert_eq!(window.finish(true), Some(42));
        assert_eq!(window.finish(false), None);
        assert!(!window.can_begin());
        window.resume();
        assert!(window.can_begin());
        window.id = Some(43);
        assert_eq!(window.finish(false), Some(43));
        assert!(window.can_begin());
    }
}
