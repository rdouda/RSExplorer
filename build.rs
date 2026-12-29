fn main() {
    println!("cargo:rerun-if-changed=assets/icon.ico");
    #[cfg(windows)]
    {
        let mut r = winresource::WindowsResource::new();
        r.set_icon_with_id("assets/icon.ico", "1");
        r.set("FileDescription", "RSExplorer");
        r.set("ProductName", "RSExplorer");
        if let Err(e) = r.compile() { println!("cargo:warning=no program icon: {e}"); }
    }
}
