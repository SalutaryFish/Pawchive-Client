fn main() {
    tauri_build::build();
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        println!("cargo:rerun-if-changed=native/OpenInVlc.m");
        cc::Build::new()
            .file("native/OpenInVlc.m")
            .flag("-fobjc-arc")
            .compile("pawchive_open_in_vlc");
    }
}
