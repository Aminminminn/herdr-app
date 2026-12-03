//! Windows notifications for Herdr's alerts under WSL. WSLg runs no
//! notification server for Linux apps (`notify-send` shows nothing), and the
//! toast inside the window is out of sight while the person works in another
//! Windows app. A PowerShell helper shows the alerts as Windows notifications
//! from "Herdr"; a click brings Herdr's window to the front and shows the agent.

use std::collections::HashMap;
use std::io::{BufRead as _, Write as _};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex, OnceLock, PoisonError, mpsc};

use super::{RAISE_COMMON, powershell, windows_interop};

/// The Windows app ID of the notifications. The helper registers it with
/// Herdr's name and icon, so that Windows lists Herdr in its notification
/// settings, where the person can turn the notifications off.
const APP_ID: &str = "Herdr.WSL";

/// The helper's PowerShell part, after `RAISE_COMMON`: requests and answers are
/// described at its top.
const SCRIPT: &str = include_str!("notify.ps1");

/// The agents with a notification in Windows, by the notification's tag.
static SHOWN: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Mutex::default);

/// The requests for the helper, written by one thread: the helper starts with the
/// first notification, and writing to it never waits on the UI thread.
static REQUESTS: OnceLock<mpsc::Sender<String>> = OnceLock::new();

/// Whether alerts go to Windows: under WSL with Windows interop. Never in tests,
/// nor in the UI sandbox and the benches (`HERDR_APP_NO_NOTIFICATIONS`): their
/// notifications would show on the person's desktop, and a click would raise the
/// person's own Herdr.
fn enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| !cfg!(test) && std::env::var_os("HERDR_APP_NO_NOTIFICATIONS").is_none() && windows_interop())
}

/// Shows an alert about the agent at `address` as a Windows notification, in place
/// of an earlier one about it: its title, then `lines` (Windows shows two at most).
/// `silent` when Herdr plays its own sound.
pub fn show(address: &str, title: &str, lines: &[&str], silent: bool) {
    if !enabled() {
        return;
    }
    let tag = tag(address);
    SHOWN.lock().unwrap_or_else(PoisonError::into_inner).insert(tag.clone(), address.to_owned());
    send(show_request(&tag, silent, &super::window_title(), title, lines));
}

fn show_request(tag: &str, silent: bool, window_title: &str, title: &str, lines: &[&str]) -> String {
    let silent = if silent { "1" } else { "0" };
    let mut fields = vec!["show", tag, silent, window_title, title];
    fields.extend(lines.iter().take(MAX_LINES));
    request(&fields)
}

/// The lines under a notification's title: Windows shows three texts at most.
const MAX_LINES: usize = 2;

/// Takes the agent's notification out of Windows' notification center: the person
/// looks at the agent in Herdr.
pub fn withdraw(address: &str) {
    if !enabled() {
        return;
    }
    let tag = tag(address);
    if SHOWN.lock().unwrap_or_else(PoisonError::into_inner).remove(&tag).is_some() {
        send(request(&["remove", &tag]));
    }
}

fn send(line: String) {
    let requests = REQUESTS.get_or_init(|| {
        let (requests, received) = mpsc::channel();
        let spawned = std::thread::Builder::new().name("windows-notifications".into()).spawn(move || write_requests(&received));
        if let Err(error) = spawned {
            tracing::warn!("cannot start the thread of Windows notifications: {error}");
        }
        requests
    });
    let _ = requests.send(line);
}

/// Writes each request to the helper, starting a new helper once if it is gone.
fn write_requests(received: &mpsc::Receiver<String>) {
    let mut helper: Option<Helper> = None;
    for line in received {
        for _ in 0..2 {
            if helper.is_none() {
                helper = start_helper();
            }
            let Some(running) = helper.as_mut() else { break };
            if writeln!(running.stdin, "{line}").and_then(|()| running.stdin.flush()).is_ok() {
                break;
            }
            helper = None;
        }
    }
}

/// The helper ends when its standard input closes: with the app, or when it is
/// replaced.
struct Helper {
    _child: std::process::Child,
    stdin: std::process::ChildStdin,
}

fn start_helper() -> Option<Helper> {
    let distro = std::env::var("WSL_DISTRO_NAME").unwrap_or_default();
    let script = format!("$App = {}; $Distro = {}\n{RAISE_COMMON}{SCRIPT}", quote(APP_ID), quote(&distro));
    let mut child = powershell(&script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| tracing::warn!("cannot run powershell.exe for Windows notifications: {error}"))
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let stdout = std::io::BufReader::new(child.stdout.take()?);
    let spawned = std::thread::Builder::new().name("windows-notification-clicks".into()).spawn(move || {
        for line in stdout.lines() {
            let Ok(line) = line else { break };
            answer(&line);
        }
    });
    if let Err(error) = spawned {
        tracing::warn!("cannot read the Windows notification helper: {error}");
    }
    use base64::Engine as _;
    let icon = base64::engine::general_purpose::STANDARD.encode(crate::setup::ICON);
    let _ = writeln!(stdin, "icon\t{icon}");
    Some(Helper { _child: child, stdin })
}

/// Acts on one line from the helper: a click shows its agent, as a click on the
/// toast in the window does. Through the control path, an agent that is gone
/// shows no error.
fn answer(line: &str) {
    match parse(line) {
        Answer::Clicked { tag, result } => {
            tracing::info!("windows notification clicked: {result}");
            let address = SHOWN.lock().unwrap_or_else(PoisonError::into_inner).remove(tag);
            if let Some(address) = address {
                let (reply, _) = mpsc::channel();
                let cmd = serde_json::json!({ "do": "agent.focus", "args": { "terminal": address } });
                crate::mods::request(crate::mods::Request::Control { cmd, reply });
            }
        }
        Answer::Error(message) => tracing::warn!("windows notification: {message}"),
        Answer::Other => tracing::debug!("windows notification helper: {line}"),
    }
}

#[derive(Debug, PartialEq)]
enum Answer<'a> {
    Clicked { tag: &'a str, result: &'a str },
    Error(&'a str),
    Other,
}

fn parse(line: &str) -> Answer<'_> {
    let mut fields = line.splitn(3, '\t');
    match (fields.next(), fields.next(), fields.next()) {
        (Some("clicked"), Some(tag), result) => Answer::Clicked { tag, result: result.unwrap_or("") },
        (Some("error"), Some(message), _) => Answer::Error(message),
        _ => Answer::Other,
    }
}

/// One request line: tabs split the fields, so a tab or a line break in a field
/// becomes a space.
fn request(fields: &[&str]) -> String {
    fields.iter().map(|field| field.replace(['\t', '\r', '\n'], " ")).collect::<Vec<_>>().join("\t")
}

/// The notification's tag for an agent: short, as Windows limits tags to 64
/// characters, and the same for the same agent, so that a newer alert replaces
/// the older one.
fn tag(address: &str) -> String {
    // FNV-1a: the same in every run, unlike std's hasher.
    let hash = address.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3));
    format!("a{hash:016x}")
}

/// A PowerShell string literal. PowerShell also ends a quoted string at the curly
/// quotes, so they are doubled too.
fn quote(text: &str) -> String {
    let mut quoted = String::from("'");
    for c in text.chars() {
        if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201a}' | '\u{201b}') {
            quoted.push(c);
        }
        quoted.push(c);
    }
    quoted.push('\'');
    quoted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_notification_shows_its_title_then_two_lines_at_most() {
        let fields = |lines: &[&str]| show_request("a1", true, "Herdr", "Claude Code asks for permission", lines).split('\t').map(str::to_owned).collect::<Vec<_>>();
        assert_eq!(fields(&[]), ["show", "a1", "1", "Herdr", "Claude Code asks for permission"]);
        assert_eq!(fields(&["herdr-app / 1"])[5..], ["herdr-app / 1"]);
        assert_eq!(fields(&["approve Bash: cargo test", "herdr-app / 1", "more"])[5..], ["approve Bash: cargo test", "herdr-app / 1"]);
        assert!(SCRIPT.contains(&format!("$request.Count, {}", 5 + MAX_LINES)), "notify.ps1 reads another number of lines");
    }

    #[test]
    fn a_tab_or_a_line_break_in_a_field_cannot_split_a_request() {
        let line = request(&["show", "a1", "0", "Herdr", "Claude\tCode", "space\r\n/ tab"]);
        assert_eq!(line.split('\t').collect::<Vec<_>>(), ["show", "a1", "0", "Herdr", "Claude Code", "space  / tab"]);
    }

    #[test]
    fn an_agent_keeps_one_short_tag() {
        let first = tag("local:t_1");
        assert_eq!(first, tag("local:t_1"));
        assert_ne!(first, tag("local:t_2"));
        assert_eq!(first.len(), 17);
        assert!(tag(&"x".repeat(500)).len() <= 64);
    }

    #[test]
    fn the_helper_answers_a_click_or_an_error() {
        assert_eq!(parse("clicked\ta12\tHerdr: focused"), Answer::Clicked { tag: "a12", result: "Herdr: focused" });
        assert_eq!(parse("clicked\ta12"), Answer::Clicked { tag: "a12", result: "" });
        assert_eq!(parse("error\tshow: no notifier"), Answer::Error("show: no notifier"));
        assert_eq!(parse("shown"), Answer::Other);
    }

    #[test]
    fn quotes_in_a_powershell_string_are_doubled() {
        assert_eq!(quote("Ubuntu"), "'Ubuntu'");
        assert_eq!(quote("it's"), "'it''s'");
        assert_eq!(quote("a\u{2019}b"), "'a\u{2019}\u{2019}b'");
    }

    /// Windows limits a command line to 32767 characters, and the helper's script
    /// goes there encoded (UTF-16, then base64).
    #[test]
    fn the_helper_script_fits_a_windows_command_line() {
        let script = format!("$App = {}; $Distro = {}\n{RAISE_COMMON}{SCRIPT}", quote(APP_ID), quote("Ubuntu-24.04"));
        let encoded = script.encode_utf16().count() * 2 * 4 / 3;
        assert!(encoded < 30_000, "encoded script of about {encoded} characters");
    }

    /// The requests that this module writes are the ones the script reads.
    #[test]
    fn the_script_reads_every_request() {
        for name in ["'icon'", "'show'", "'remove'"] {
            assert!(SCRIPT.contains(name), "notify.ps1 does not handle {name}");
        }
        assert!(SCRIPT.contains("\"clicked`t$tag"), "notify.ps1 does not answer clicks as parse() reads them");
    }
}
