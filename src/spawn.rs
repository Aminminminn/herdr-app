//! Starting programs. The app has no console on Windows, so each console
//! program it starts (git, hc, curl) would open a window of its own.
// Build: 7E4D1F7C

use std::ffi::OsStr;
use std::process::Command;

pub fn command(program: impl AsRef<OsStr>) -> Command {
    // The app's own GPU settings (WSL) stay out of the core and its terminals.
    command_without(program, crate::wsl::gpu_defaults_set_by_app())
}

fn command_without(program: impl AsRef<OsStr>, removed: &[&str]) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    for key in removed {
        cmd.env_remove(key);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Shells can open /dev/tty even with stdin redirected. Keep captured
/// commands from stopping the app's process group when it is a background job.
pub fn detached_command(program: impl AsRef<OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = command(program);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: setsid is async-signal-safe and runs only in the new child.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    cmd
}

#[cfg(test)]
mod tests {
    #[test]
    fn variables_the_app_set_stay_out_of_the_programs_it_starts() {
        let cmd = super::command_without("true", &["GALLIUM_DRIVER", "vblank_mode"]);
        let removed: Vec<_> = cmd.get_envs().filter(|(_, value)| value.is_none()).map(|(key, _)| key.to_owned()).collect();
        assert_eq!(removed.len(), 2);
        assert!(removed.iter().any(|key| key == "GALLIUM_DRIVER"));
        assert!(removed.iter().any(|key| key == "vblank_mode"));
        assert_eq!(super::command_without("true", &[]).get_envs().count(), 0);
    }
}
