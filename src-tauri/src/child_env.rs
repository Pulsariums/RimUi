//! AppImage içinden başlatılan dış programlar (oyun, SteamCMD, xdg-open) paketin
//! kendi kütüphane yollarını devralmamalı; aksi hâlde yanlış .so dosyalarını yükler.

use std::process::Command;

const APPIMAGE_VARS: [&str; 16] = [
    "LD_LIBRARY_PATH", "LD_PRELOAD", "APPDIR", "APPIMAGE", "ARGV0", "OWD",
    "GDK_BACKEND", "GDK_PIXBUF_MODULE_FILE", "GIO_EXTRA_MODULES", "GSETTINGS_SCHEMA_DIR",
    "GTK_DATA_PREFIX", "GTK_EXE_PREFIX", "GTK_IM_MODULE_FILE", "GTK_PATH", "GTK_THEME", "PYTHONHOME",
];

pub fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(program);
    if cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_some() {
        for var in APPIMAGE_VARS {
            cmd.env_remove(var);
        }
    }
    cmd
}

/// Konsol programı (SteamCMD, `reg`, `tasklist`). Windows konsolu olmayan bir uygulamadan açılan
/// her konsol programına kendi siyah penceresini verir; bu bayrak onu kapatır.
pub fn hidden(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = command(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Kendi grubunda başlar; `kill_tree` grubu topluca durdurur.
        cmd.process_group(0);
    }
    // Penceresi olmayan program klavyeden yanıt beklerse sonsuza dek takılırdı.
    cmd.stdin(std::process::Stdio::null());
    cmd
}

/// `hidden` ile başlatılan programı açtığı alt süreçlerle durdurur: Linux'ta SteamCMD bir betiğin
/// altında çalışır, yalnız betiği kapatmak indirmeyi sürdürürdü.
pub fn kill_tree(child: &mut std::process::Child) {
    let pid = child.id().to_string();
    #[cfg(windows)]
    let _ = hidden("taskkill").args(["/T", "/F", "/PID", &pid]).output();
    #[cfg(unix)]
    let _ = hidden("kill").args(["-KILL", "--", &format!("-{pid}")]).output();
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    /// Doğrudan `Command::new` siyah pencere açar; bütün çağrılar bu dosyadan geçmeli.
    #[test]
    fn every_process_starts_here() {
        fn check(dir: &std::path::Path) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    check(&path);
                } else if path.file_name().is_some_and(|n| n != "child_env.rs") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    assert!(!text.contains(concat!("Command", "::new(")), "{}", path.display());
                }
            }
        }
        check(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"));
    }

    #[cfg(unix)]
    #[test]
    fn kill_reaches_grandchildren() {
        use std::io::Read;
        // Torun süreç borunun ucunu elinde tuttuğu sürece okuma bitmez.
        let mut child = super::hidden("sh").args(["-c", "sleep 60; echo x"]).stdout(std::process::Stdio::piped()).spawn().unwrap();
        let mut out = child.stdout.take().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(200));
        let started = std::time::Instant::now();
        super::kill_tree(&mut child);
        out.read_to_string(&mut String::new()).unwrap();
        assert!(started.elapsed().as_secs() < 5);
    }

    #[cfg(windows)]
    #[test]
    fn hidden_programs_have_no_visible_window() {
        let script = "Add-Type -Namespace W -Name N -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern IntPtr GetConsoleWindow(); [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);'; [W.N]::IsWindowVisible([W.N]::GetConsoleWindow())";
        let out = super::hidden("powershell").args(["-NoProfile", "-Command", script]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "False", "{}", String::from_utf8_lossy(&out.stderr));
    }
}
