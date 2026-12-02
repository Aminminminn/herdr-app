//! Whether Windows hides Herdr's window under WSL. WSLg's compositor keeps asking
//! a window for frames while Windows hides it (on another virtual desktop, behind
//! the lock screen), and tells the app nothing: the app drew at its full rate for
//! no one. A PowerShell helper watches the window and reports when Windows hides
//! or shows it. While hidden, the window draws no frames, and mods see
//! `window().visible` false. Minimizing already stops the frames; the helper
//! makes `visible` false then too.

use std::io::{BufRead as _, Write as _};
use std::process::Stdio;
use std::sync::{OnceLock, mpsc};
use std::time::{Duration, Instant};

use super::{powershell, windows_interop};

/// The helper's PowerShell part: requests and answers are described at its top.
const SCRIPT: &str = include_str!("hidden.ps1");

/// The helper writes a line at least once a second. After this much silence it
/// may hang (WSL interop can, after Windows sleeps): the window counts as shown,
/// and a new helper starts.
const SILENCE: Duration = Duration::from_secs(3);

/// How long a new helper may take for its first line: PowerShell starts and
/// compiles its Windows calls first, which took up to a few seconds.
const FIRST_LINE: Duration = Duration::from_secs(20);

/// What the watching thread acts on: the app's requests and the helper's lines.
/// A line carries the number of the helper that wrote it, as a replaced helper
/// can still write.
enum Event {
    Track(String),
    Line(u64, String),
    Ended(u64),
}

static EVENTS: OnceLock<mpsc::Sender<Event>> = OnceLock::new();

/// Whether the helper runs: under WSL with Windows interop. Never in tests, nor
/// in the UI sandbox and the benches (`HERDR_APP_NO_WINDOW_WATCH` set and not
/// empty): their windows have the same title as the person's own Herdr.
fn enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        !cfg!(test) && std::env::var_os("HERDR_APP_NO_WINDOW_WATCH").is_none_or(|value| value.is_empty()) && windows_interop()
    })
}

/// Starts the helper, once. The receiver gets `true` when Windows hides the
/// window and `false` when it shows it again.
pub fn watch() -> Option<async_channel::Receiver<bool>> {
    if !enabled() {
        return None;
    }
    let (events, received) = mpsc::channel();
    EVENTS.set(events.clone()).ok()?;
    let (states, watched) = async_channel::unbounded();
    let spawned = std::thread::Builder::new().name("window-watch".into()).spawn(move || supervise(&events, &received, &states));
    if let Err(error) = spawned {
        tracing::warn!("cannot start the thread that watches the window: {error}");
        return None;
    }
    Some(watched)
}

/// Herdr's window became active: the helper takes Windows' foreground window as
/// Herdr's when its title matches.
pub fn track() {
    if let Some(events) = EVENTS.get() {
        let _ = events.send(Event::Track(request(&super::window_title())));
    }
}

/// One `track` request line: a tab or a line break in the title becomes a space.
fn request(title: &str) -> String {
    format!("track\t{}", title.replace(['\t', '\r', '\n'], " "))
}

/// A helper line: `Some(true)` for hidden, `Some(false)` for shown, `None` for
/// the others, which only show that the helper is alive.
fn parse(line: &str) -> Option<bool> {
    match line.trim() {
        "hidden" => Some(true),
        "shown" => Some(false),
        _ => None,
    }
}

/// Runs helpers one after the other, and passes their states on. A silent or
/// ended helper shows the window, so that a broken helper never holds it.
fn supervise(events: &mpsc::Sender<Event>, received: &mpsc::Receiver<Event>, states: &async_channel::Sender<bool>) {
    let mut track: Option<String> = None;
    let mut hidden = false;
    let mut number = 0;
    let mut failures = 0u32;
    loop {
        number += 1;
        let started = Instant::now();
        if let Some(mut helper) = start(number, events) {
            if let Some(line) = &track {
                let _ = writeln!(helper.stdin, "{line}").and_then(|()| helper.stdin.flush());
            }
            let mut deadline = Instant::now() + FIRST_LINE;
            loop {
                let event = match received.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(event) => event,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        tracing::warn!("the window watch helper is silent: starting a new one");
                        break;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                };
                match event {
                    Event::Track(line) => {
                        let written = writeln!(helper.stdin, "{line}").and_then(|()| helper.stdin.flush());
                        track = Some(line);
                        if written.is_err() {
                            break;
                        }
                    }
                    Event::Line(from, line) if from == number => {
                        deadline = Instant::now() + SILENCE;
                        tracing::debug!("window watch: {line}");
                        if let Some(now) = parse(&line)
                            && now != hidden
                        {
                            hidden = now;
                            if states.send_blocking(hidden).is_err() {
                                return;
                            }
                        }
                    }
                    Event::Ended(from) if from == number => break,
                    Event::Line(..) | Event::Ended(_) => {}
                }
            }
            let _ = helper.child.kill();
            let _ = helper.child.wait();
        }
        if hidden {
            hidden = false;
            if states.send_blocking(false).is_err() {
                return;
            }
        }
        // A helper that ends at once again and again waits longer each time.
        failures = if started.elapsed() > Duration::from_secs(60) { 0 } else { failures + 1 };
        if failures > 5 {
            tracing::warn!("the window watch helper keeps ending: Herdr draws while Windows hides it");
            return;
        }
        std::thread::sleep(Duration::from_secs(u64::from(failures) * 5));
    }
}

/// The helper ends when its standard input closes: with the app, or when it is
/// replaced.
struct Helper {
    child: std::process::Child,
    stdin: std::process::ChildStdin,
}

fn start(number: u64, events: &mpsc::Sender<Event>) -> Option<Helper> {
    let mut child = powershell(SCRIPT)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| tracing::warn!("cannot run powershell.exe to watch the window: {error}"))
        .ok()?;
    let stdin = child.stdin.take()?;
    let stdout = std::io::BufReader::new(child.stdout.take()?);
    let events = events.clone();
    let spawned = std::thread::Builder::new().name("window-watch-lines".into()).spawn(move || {
        for line in stdout.lines() {
            let Ok(line) = line else { break };
            if events.send(Event::Line(number, line)).is_err() {
                return;
            }
        }
        let _ = events.send(Event::Ended(number));
    });
    if let Err(error) = spawned {
        tracing::warn!("cannot read the window watch helper: {error}");
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }
    Some(Helper { child, stdin })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tab_or_a_line_break_in_the_title_cannot_split_the_request() {
        assert_eq!(request("Herdr"), "track\tHerdr");
        assert_eq!(request("my\tproject\r\n"), "track\tmy project  ");
    }

    #[test]
    fn the_helper_reports_hidden_or_shown_and_the_rest_only_shows_it_alive() {
        assert_eq!(parse("hidden"), Some(true));
        assert_eq!(parse("shown\r"), Some(false));
        for line in ["alive", "tracking", "untracked", ""] {
            assert_eq!(parse(line), None, "{line:?}");
        }
    }

    /// The requests that this module writes and the answers it reads are the
    /// script's.
    #[test]
    fn the_script_speaks_the_same_lines() {
        assert!(SCRIPT.contains("-eq 'track'"), "hidden.ps1 does not handle track");
        for answer in ["'hidden'", "'shown'", "'alive'"] {
            assert!(SCRIPT.contains(answer), "hidden.ps1 does not write {answer}");
        }
    }

    /// Windows limits a command line to 32767 characters, and the helper's script
    /// goes there encoded (UTF-16, then base64).
    #[test]
    fn the_helper_script_fits_a_windows_command_line() {
        let encoded = SCRIPT.encode_utf16().count() * 2 * 4 / 3;
        assert!(encoded < 30_000, "encoded script of about {encoded} characters");
    }
}
