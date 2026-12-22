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
