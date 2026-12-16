# Temporary Proton Drive SDK patch

These are the source trees and MIT license files from the crates.io packages
[proton-drive-rs 0.11.0](https://crates.io/crates/proton-drive-rs/0.11.0) and
[proton-sdk 0.11.0](https://crates.io/crates/proton-sdk/0.11.0), from
[upstream revision 84039a1](https://github.com/narrrl/proton-sdk-rs/tree/84039a1d5112a80d7f57ecd3015e3d6f9219a4f2/crates).
The published SDK pulls in versions affected by RUSTSEC-2026-0387,
RUSTSEC-2026-0620 and RUSTSEC-2023-0071. The newer OpenPGP API needs
source changes in the SDK.

- The manifests keep the library and unit tests. Examples, external test
  targets and packaging metadata for omitted files were removed.
- The Drive client source is unchanged. Its manifest uses the sibling SDK
  and drops its unused direct pgp dependency.
- The SDK pins [rPGP revision eb05aad](https://github.com/rpgp/rpgp/commit/eb05aadd5744d8e633cdffa7c34293e7fb99a147).
  This is an unreleased revision. The published pgp crate bearing the same
  version number has a different dependency graph.
- In crypto/content.rs, crypto/encrypt.rs and crypto/messages.rs the SDK
  uses its existing rand 0.10 dependency in place of rand 0.8. Session key
  encryption explicitly keeps the recipient identifier visible as before.

## Review and removal

Check for updates to both upstream crates manually. Cargo treats these
copies as path dependencies. Review any changes against the original source,
including new advisories for rPGP. Run `cargo audit`, `cargo test --workspace
--locked` in src-tauri and test public and password-protected Proton Drive
shares, seeking and downloading before release.

To run the SDK unit suites separately from the application, from src-tauri run

```sh
sdk_dir=$(mktemp -d)
cp -R vendor/proton-sdk vendor/proton-drive-rs "$sdk_dir/"
printf '%s\n' '[workspace]' 'resolver = "2"' 'members = ["proton-sdk", "proton-drive-rs"]' > "$sdk_dir/Cargo.toml"
cp Cargo.lock "$sdk_dir/"
cargo test --manifest-path "$sdk_dir/Cargo.toml" --workspace --lib
```

Once a published SDK supports a patched rPGP, switch the application back
to crates.io, remove these copies, regenerate the lockfile, verify the
resolved versions and repeat the audit and playback checks.
