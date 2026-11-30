//! Starting programs. The app has no console on Windows, so each console
//! program it starts (git, hc, curl) would open a window of its own.
// Build: 7E4D1F7C

use std::ffi::OsStr;
use std::process::Command;

/// What Claude Code sets for the programs it starts, to mark them as part of its
/// session. When Claude Code starts the app, the core it starts would hand them to
/// every terminal, and the agents there would run as parts of that session (no
/// transcripts). User settings such as `CLAUDE_CONFIG_DIR` are not in the list.
const SESSION_MARKERS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_HOST_HTTP_PROXY_PORT",
    "CLAUDE_CODE_HOST_SOCKS_PROXY_PORT",
    "CLAUDE_CODE_TMPDIR",
    "CLAUDE_TMPDIR",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
];

pub fn command(program: impl AsRef<OsStr>) -> Command {
    // The app's own GPU settings (WSL) and the session markers of whatever started
    // the app stay out of the core and its terminals.
    command_without(program, crate::wsl::gpu_defaults_set_by_app())
}

fn command_without(program: impl AsRef<OsStr>, removed: &[&str]) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    for key in removed.iter().chain(SESSION_MARKERS) {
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
        assert_eq!(removed.len(), 2 + super::SESSION_MARKERS.len());
        assert!(removed.iter().any(|key| key == "GALLIUM_DRIVER"));
        assert!(removed.iter().any(|key| key == "vblank_mode"));
    }

    #[test]
    fn claude_code_session_markers_stay_out_but_user_settings_stay_in() {
        let cmd = super::command_without("true", &[]);
        let removed: Vec<_> = cmd.get_envs().filter(|(_, value)| value.is_none()).map(|(key, _)| key.to_owned()).collect();
        for marker in ["CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_TOKEN"] {
            assert!(removed.iter().any(|key| key == marker), "{marker} must stay out");
        }
        assert!(!removed.iter().any(|key| key == "CLAUDE_CONFIG_DIR"), "a user setting must stay in");
    }
}
