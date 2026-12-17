fn main() {
    // macOS 才编译原生压感监听（Objective-C + AppKit），其他平台完全跳过
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("src/pressure_mac.m")
            .flag("-fobjc-arc")
            .compile("inkboard_pressure_mac");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=objc");
    }
    tauri_build::build();
}
