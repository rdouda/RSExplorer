use std::path::Path;

/// Packs the finished app into the installer. Run `cargo build --release` first.
fn main() {
    let app = std::env::var("RSX_APP").unwrap_or_else(|_| "../target/release/rsexplorer.exe".into());
    println!("cargo:rerun-if-env-changed=RSX_APP");
    println!("cargo:rerun-if-changed={app}");
    println!("cargo:rerun-if-changed=../assets/icon.ico");
    println!("cargo:rerun-if-changed=../src/integration.rs");
    let out = Path::new(&std::env::var("OUT_DIR").unwrap()).join("app.exe");
    if let Err(e) = std::fs::copy(&app, &out) { panic!("{app} is missing ({e}). Build the app first: cargo build --release"); }
    #[cfg(windows)]
    {
        let mut r = winresource::WindowsResource::new();
        r.set_icon_with_id("../assets/icon.ico", "1");
        r.set("FileDescription", "RSExplorer Setup");
        r.set("ProductName", "RSExplorer");
        // Without this, Windows guesses from the name "setup" that it needs administrator rights.
        r.set_manifest(r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security></trustInfo><compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1"><application><supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/></application></compatibility></assembly>"#);
        r.compile().expect("resources");
    }
}
