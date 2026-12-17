fn main() {
    tauri_build::build();
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if !matches!(os.as_str(), "macos" | "ios") {
        return;
    }
    println!("cargo:rerun-if-changed=native/VlcPlayer.m");
    let mut native = cc::Build::new();
    if os == "ios" {
        // Cargo links a cdylib as well as the static library used by Xcode.
        // Both need the bridge and the matching CocoaPods framework slice.
        let slice = if std::env::var("TARGET").as_deref() == Ok("aarch64-apple-ios") {
            "ios-arm64_armv7_armv7s"
        } else {
            "ios-arm64_x86_64-simulator"
        };
        let dir = format!("gen/apple/Pods/MobileVLCKit/MobileVLCKit.xcframework/{slice}");
        println!("cargo:rerun-if-changed=gen/apple/Podfile");
        println!("cargo:rustc-link-search=framework={dir}");
        println!("cargo:rustc-link-lib=framework=MobileVLCKit");
        native.flag(format!("-F{dir}"));
    } else {
        println!("cargo:rerun-if-changed=../scripts/prepare-vlc.sh");
        assert!(
            std::process::Command::new("sh")
                .arg("../scripts/prepare-vlc.sh")
                .status()
                .expect("run macOS VLCKit setup")
                .success(),
            "could not prepare VLCKit"
        );
        if std::env::var("PROFILE").as_deref() == Ok("debug") {
            let framework = format!(
                "\"{}/target/vlc/VLCKit.framework\"",
                env!("CARGO_MANIFEST_DIR")
            );
            native.define("PAWCHIVE_DEV_VLC", Some(framework.as_str()));
        }
        native.flag("-Ftarget/vlc");
    }
    native
        .file("native/VlcPlayer.m")
        .flag("-fobjc-arc")
        .compile("pawchive_vlc");
}
