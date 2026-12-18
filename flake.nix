{
  description = "Pawchive Client development shell (Tauri 2, React, Rust)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      devShells = forAllSystems (
        pkgs:
        let
          inherit (pkgs) lib stdenv;
          gst = with pkgs.gst_all_1; [
            gstreamer
            gst-plugins-base
            gst-plugins-good
            gst-plugins-bad
            gst-plugins-ugly
            gst-libav
          ];
          linuxLibs = with pkgs; [
            webkitgtk_4_1
            gtk3
            glib
            glib-networking
            cairo
            pango
            gdk-pixbuf
            atk
            libsoup_3
            librsvg
            libayatana-appindicator
            openssl
            dbus
          ];
        in
        {
          default = pkgs.mkShell {
            # Node 22 matches CI. Rust from nixpkgs satisfies rust-version 1.96.
            packages =
              with pkgs;
              [
                nodejs_22
                cargo
                rustc
                rustfmt
                clippy
                rust-analyzer
                pkg-config
                ffmpeg
              ]
              ++ lib.optionals stdenv.hostPlatform.isLinux ([ patchelf ] ++ linuxLibs ++ gst);

            env = lib.optionalAttrs stdenv.hostPlatform.isLinux {
              # WebKitGTK needs the TLS module and GStreamer plugins at runtime.
              GIO_MODULE_DIR = "${pkgs.glib-networking}/lib/gio/modules/";
              GST_PLUGIN_SYSTEM_PATH_1_0 = lib.makeSearchPathOutput "lib" "lib/gstreamer-1.0" gst;
              LD_LIBRARY_PATH = lib.makeLibraryPath linuxLibs;
              # The DMA-BUF renderer shows a blank window on some NVIDIA and
              # Wayland setups. Unset it to test the default renderer.
              WEBKIT_DISABLE_DMABUF_RENDERER = "1";
            };

            shellHook = lib.optionalString stdenv.hostPlatform.isLinux ''
              export XDG_DATA_DIRS="${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}:${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}:''${XDG_DATA_DIRS:-}"
            '';
          };
        }
      );
    };
}
