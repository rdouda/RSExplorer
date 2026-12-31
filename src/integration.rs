// How RSExplorer plugs into Windows. Shared by the app (Settings) and the installer, which
// includes this file as a module. Everything is under HKEY_CURRENT_USER.

use std::{io, path::Path};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const MENU: [&str; 3] = [r"Software\Classes\Directory\shell\RSExplorer", r"Software\Classes\Drive\shell\RSExplorer", r"Software\Classes\Directory\Background\shell\RSExplorer"];
/// The default action for a double-clicked folder or drive.
const DEFAULTS: [&str; 2] = [r"Software\Classes\Directory\shell", r"Software\Classes\Drive\shell"];
/// What "show in folder", This PC and programs that ask for "open" or "explore" run.
const VERBS: [&str; 2] = [r"Software\Classes\Folder\shell\open", r"Software\Classes\Folder\shell\explore"];
/// What Win+E runs.
const WIN_E: &str = r"Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}";

fn user() -> RegKey { RegKey::predef(HKEY_CURRENT_USER) }
fn text(key: &str, name: &str) -> Option<String> { user().open_subkey(key).ok()?.get_value(name).ok() }
fn put(key: &str, name: &str, v: &str) -> io::Result<()> { user().create_subkey(key)?.0.set_value(name, &v) }
fn drop_tree(key: &str) -> io::Result<()> { match user().delete_subkey_all(key) { Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e), _ => Ok(()) } }

/// Points a verb at RSExplorer. The empty DelegateExecute stops Windows using its own handler.
fn put_command(verb: &str, line: &str) -> io::Result<()> {
    let key = format!(r"{verb}\command");
    put(&key, "", line)?;
    put(&key, "DelegateExecute", "")
}

fn ours(verb: &str) -> bool { text(&format!(r"{verb}\command"), "").is_some_and(|c| c.to_lowercase().contains("rsexplorer")) }

fn set_menu(exe: &str) -> io::Result<()> {
    for k in MENU {
        put(k, "", "Open in RSExplorer")?;
        put(k, "Icon", &format!("\"{exe}\",0"))?;
        put(&format!(r"{k}\command"), "", &format!("\"{exe}\" \"{}\"", if k.contains("Background") { "%V" } else { "%1" }))?;
    }
    Ok(())
}

/// Turns one integration on or off for the program at `exe`.
pub fn apply(key: &str, on: bool, exe: &Path) -> io::Result<()> {
    let exe = exe.to_string_lossy();
    match (key, on) {
        ("startup", true) => put(RUN, "RSExplorer", &format!("\"{exe}\" --hidden")),
        ("startup", false) => match user().open_subkey_with_flags(RUN, winreg::enums::KEY_WRITE).and_then(|k| k.delete_value("RSExplorer")) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        },
        ("menu", true) => set_menu(&exe),
        ("menu", false) => {
            // The default action points at the menu entry, so it has to go first.
            apply("default", false, Path::new(&*exe))?;
            MENU.iter().try_for_each(|k| drop_tree(k))
        }
        ("default", true) => {
            set_menu(&exe)?;
            for k in DEFAULTS { put(k, "", "RSExplorer")?; }
            for v in VERBS { put_command(v, &format!("\"{exe}\" \"%1\""))?; }
            put_command(&format!(r"{WIN_E}\shell\opennewwindow"), &format!("\"{exe}\" --quick"))
        }
        ("default", false) => {
            for k in DEFAULTS {
                // Only undo what is ours; another program may have taken over since.
                if text(k, "").as_deref() == Some("RSExplorer") { user().open_subkey_with_flags(k, winreg::enums::KEY_WRITE)?.delete_value("")?; }
            }
            for v in VERBS {
                if ours(v) {
                    drop_tree(&format!(r"{v}\command"))?;
                    // Only removes the verb itself if nothing else is left in it.
                    let _ = user().delete_subkey(v);
                }
            }
            if ours(&format!(r"{WIN_E}\shell\opennewwindow")) { drop_tree(WIN_E) } else { Ok(()) }
        }
        _ => Err(io::Error::new(io::ErrorKind::InvalidInput, "unknown setting")),
    }
}

#[allow(dead_code)]
pub fn current() -> serde_json::Value {
    serde_json::json!({
        "startup": text(RUN, "RSExplorer").is_some(),
        "menu": user().open_subkey(MENU[0]).is_ok(),
        "default": text(DEFAULTS[0], "").as_deref() == Some("RSExplorer"),
    })
}

#[allow(dead_code)]
pub fn set(key: &str, on: bool) -> io::Result<()> { apply(key, on, &std::env::current_exe()?) }

/* ----------------------------------- installing ---------------------------------- */

pub const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\RSExplorer";
pub const EXE: &str = "RSExplorer.exe";

/// The folder the installer put the app in.
pub fn installed_at() -> Option<std::path::PathBuf> { text(UNINSTALL, "InstallLocation").map(Into::into) }

/// (Start menu, desktop) shortcut locations; follows folders the user has moved.
pub fn shortcuts() -> [Option<std::path::PathBuf>; 2] {
    let at = |v: &str| text(r"Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders", v).map(|p| Path::new(&p).join("RSExplorer.lnk"));
    [at("Programs"), at("Desktop")]
}

/// Takes back everything the installer did outside its own folder.
#[allow(dead_code)]
pub fn uninstall(exe: &Path) {
    for k in ["startup", "default", "menu"] { let _ = apply(k, false, exe); }
    for s in shortcuts().into_iter().flatten() { let _ = std::fs::remove_file(s); }
    let _ = drop_tree(UNINSTALL);
}
