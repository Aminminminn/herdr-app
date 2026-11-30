//! Windows Subsystem for Linux: what differs when the app runs in a WSL
//! distribution and shows its window through WSLg.

use std::path::Path;
use std::sync::OnceLock;

/// Whether the app runs under WSL.
pub fn is_wsl() -> bool {
    static WSL: OnceLock<bool> = OnceLock::new();
    *WSL.get_or_init(|| {
        std::env::var_os("WSL_DISTRO_NAME").is_some() || Path::new("/proc/sys/fs/binfmt_misc/WSLInterop").exists()
    })
}

/// The variables that `set_gpu_defaults` set, which programs the app starts do not inherit.
static SET_BY_APP: OnceLock<Vec<&'static str>> = OnceLock::new();

/// Under WSL with the Windows GPU (`/dev/dxg`), Mesa's default OpenGL driver is
/// llvmpipe, on the CPU: `GALLIUM_DRIVER=d3d12` selects its driver for the Windows
/// GPU. `vblank_mode=0` keeps Mesa's swap from waiting for the compositor, since the
/// window paces its own frames. A value already in the environment wins.
///
/// # Safety
///
/// It changes the process environment: call it before any other thread starts.
pub unsafe fn set_gpu_defaults() {
    let mut set = Vec::new();
    if is_wsl() && Path::new("/dev/dxg").exists() {
        for (key, value) in [("GALLIUM_DRIVER", "d3d12"), ("vblank_mode", "0")] {
            if std::env::var_os(key).is_none() {
                // SAFETY: the caller guarantees that no other thread runs yet.
                unsafe { std::env::set_var(key, value) };
                set.push(key);
            }
        }
    }
    let _ = SET_BY_APP.set(set);
}

/// The variables to leave out of the programs the app starts, so that the core and
/// the terminals keep the environment the app was started with.
pub fn gpu_defaults_set_by_app() -> &'static [&'static str] {
    SET_BY_APP.get().map_or(&[], Vec::as_slice)
}
