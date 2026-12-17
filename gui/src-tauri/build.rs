fn main() {
    for path in [
        "../phone/build.mjs",
        "../phone/entry.ts",
        "../phone/phone.css",
        "../phone/icons",
        "../phone/markdown.ts",
        "../package.json",
        "../package-lock.json",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    let status = std::process::Command::new("node")
        .arg("../phone/build.mjs")
        .status()
        .expect("Install Node.js to build the phone assets.");
    assert!(
        status.success(),
        "Cannot build the phone assets. Run npm ci in gui."
    );

    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/apple_speech.m");
        cc::Build::new()
            .file("src/apple_speech.m")
            .flag("-fobjc-arc")
            .compile("mash_apple_speech");
        println!("cargo:rerun-if-changed=src/apple_notifications.m");
        cc::Build::new()
            .file("src/apple_notifications.m")
            .flag("-fobjc-arc")
            .compile("mash_apple_notifications");
        println!("cargo:rerun-if-changed=src/apple_window.m");
        cc::Build::new()
            .file("src/apple_window.m")
            .flag("-fobjc-arc")
            .compile("mash_apple_window");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=Speech");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
    tauri_build::build()
}
