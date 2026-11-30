//! Windows Subsystem for Linux: what differs when the app runs in a WSL
//! distribution and shows its window through WSLg.

use std::ffi::OsString;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU8, Ordering::Relaxed};
use std::time::Duration;

/// Runs a Windows program from WSL: by name on the PATH, else at its usual place
/// (a distribution can leave Windows' PATH out).
fn windows_command(name: &str, fallback: &str) -> std::process::Command {
    let on_path = std::env::var_os("PATH")
        .is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join(name).is_file()));
    crate::spawn::command(if on_path { name } else { fallback })
}

/// Windows' app theme, read by `watch_windows_theme`: 0 unknown, 1 light, 2 dark.
static WINDOWS_THEME: AtomicU8 = AtomicU8::new(0);

/// Under WSL, WSLg has no desktop portal to report the theme: reads Windows' own
/// setting (`AppsUseLightTheme`) now and every 10 s, off the UI thread.
pub fn watch_windows_theme() {
    if !is_wsl() {
        return;
    }
    let _ = std::thread::Builder::new().name("windows-theme".into()).spawn(|| {
        loop {
            if let Some(dark) = query_windows_dark() {
                let theme = if dark { 2 } else { 1 };
                if WINDOWS_THEME.swap(theme, Relaxed) != theme {
                    tracing::info!("windows theme: {}", if dark { "dark" } else { "light" });
                }
            }
            std::thread::sleep(Duration::from_secs(10));
        }
    });
}

/// Whether Windows' apps are dark, once `watch_windows_theme` has read it.
pub fn windows_dark() -> Option<bool> {
    match WINDOWS_THEME.load(Relaxed) {
        1 => Some(false),
        2 => Some(true),
        _ => None,
    }
}

fn query_windows_dark() -> Option<bool> {
    let output = windows_command("reg.exe", "/mnt/c/Windows/System32/reg.exe")
        .args(["query", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "/v", "AppsUseLightTheme"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    apps_use_light_theme(&String::from_utf8_lossy(&output.stdout)).map(|light| !light)
}

/// `AppsUseLightTheme` from `reg.exe query` output: `AppsUseLightTheme  REG_DWORD  0x0`.
fn apps_use_light_theme(output: &str) -> Option<bool> {
    let line = output.lines().find(|line| line.contains("AppsUseLightTheme"))?;
    let value = line.split_whitespace().last()?.strip_prefix("0x")?;
    u32::from_str_radix(value, 16).ok().map(|v| v != 0)
}

/// Where WSL mounts the Windows drives: `/mnt/`, unless `/etc/wsl.conf` sets `[automount] root`.
fn automount_root() -> &'static str {
    static ROOT: OnceLock<String> = OnceLock::new();
    ROOT.get_or_init(|| {
        let conf = std::fs::read_to_string("/etc/wsl.conf").unwrap_or_default();
        automount_root_in(&conf)
    })
}

fn automount_root_in(conf: &str) -> String {
    let mut section = String::new();
    for line in conf.lines().map(str::trim) {
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            section = name.trim().to_ascii_lowercase();
        } else if section == "automount"
            && let Some((key, value)) = line.split_once('=')
            && key.trim() == "root"
        {
            let root = value.trim().trim_matches('"');
            return if root.ends_with('/') { root.to_owned() } else { format!("{root}/") };
        }
    }
    "/mnt/".to_owned()
}

/// The WSL path of a Windows drive path (`C:\a\b` or `C:/a/b`): `/mnt/c/a/b`.
pub fn drive_path(link: &str) -> Option<PathBuf> {
    drive_path_under(link, automount_root())
}

fn drive_path_under(link: &str, root: &str) -> Option<PathBuf> {
    let bytes = link.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || !matches!(bytes[2], b'\\' | b'/') {
        return None;
    }
    let drive = (bytes[0] as char).to_ascii_lowercase();
    Some(PathBuf::from(format!("{root}{drive}/{}", link[3..].replace('\\', "/"))))
}

/// Raising a window that Windows opened for a link. Windows lets only the
/// foreground app raise another one, and that app is WSLg's window host, not the
/// explorer.exe this app started: the window opens behind. This PowerShell part
/// borrows the foreground input for a moment; if Windows still refuses, it makes
/// the window topmost and then normal again, which moves it in front without focus.
const RAISE_COMMON: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class HerdrForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr process);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr window);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
}
'@
function Raise([IntPtr] $window) {
  $api = [HerdrForeground]
  if ($api::IsIconic($window)) { $api::ShowWindow($window, 9) | Out-Null }
  $front = $api::GetWindowThreadProcessId($api::GetForegroundWindow(), [IntPtr]::Zero)
  $me = $api::GetCurrentThreadId()
  $api::AttachThreadInput($me, $front, $true) | Out-Null
  $api::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
  $api::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  $api::BringWindowToTop($window) | Out-Null
  $focused = $api::SetForegroundWindow($window)
  $api::AttachThreadInput($me, $front, $false) | Out-Null
  if (-not $focused -or $api::GetForegroundWindow() -ne $window) {
    # SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW; -1 topmost, -2 not topmost.
    $api::SetWindowPos($window, [IntPtr](-1), 0, 0, 0, 0, 0x43) | Out-Null
    $api::SetWindowPos($window, [IntPtr](-2), 0, 0, 0, 0, 0x43) | Out-Null
    return 'in front, not focused'
  }
  'focused'
}
"#;

/// The helper's requests, one line each on its standard input: `browser` raises the
/// default browser's window (the process of the program that the `https` handler
/// runs, whatever the browser); `explorer<TAB><folder>` raises the Explorer window
/// that shows the folder. It looks at once, then every 100 ms, and answers one line.
const RAISE_LOOP: &str = r#"
$ProgressPreference = 'SilentlyContinue'
function BrowserNames {
  $progId = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice').ProgId
  $command = (Get-ItemProperty "Registry::HKEY_CLASSES_ROOT\$progId\shell\open\command").'(default)'
  if ($command -match '^\s*"([^"]+)"' -or $command -match '^\s*(\S+)') { return @([IO.Path]::GetFileNameWithoutExtension($Matches[1])) }
  @('msedge', 'chrome', 'firefox', 'brave', 'opera', 'vivaldi')
}
function RaiseBrowser {
  $names = BrowserNames
  $deadline = (Get-Date).AddSeconds(5)
  while ($true) {
    $browser = Get-Process -Name $names | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($browser) { return "$($browser.ProcessName): $(Raise $browser.MainWindowHandle)" }
    if ((Get-Date) -gt $deadline) { return "no browser window (processes $($names -join ', '))" }
    Start-Sleep -Milliseconds 100
  }
}
function Same([string] $path) { $path.TrimEnd('\') -replace '^\\\\wsl\$\\', '\\wsl.localhost\' }
$shell = New-Object -ComObject Shell.Application
function RaiseExplorer([string] $folder) {
  $folder = Same $folder
  $deadline = (Get-Date).AddSeconds(4)
  while ($true) {
    foreach ($w in @($shell.Windows())) {
      $path = $null
      try { $path = $w.Document.Folder.Self.Path } catch {}
      if ($path -and (Same $path) -ieq $folder) { return "explorer: $(Raise ([IntPtr]$w.HWND))" }
    }
    if ((Get-Date) -gt $deadline) { return 'no explorer window' }
    Start-Sleep -Milliseconds 100
  }
}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $request = $line -split "`t", 2
  $result = switch ($request[0]) {
    'browser' { RaiseBrowser }
    'explorer' { RaiseExplorer $request[1] }
    default { 'unknown request' }
  }
  [Console]::Out.WriteLine("$result, $($watch.ElapsedMilliseconds) ms in the helper")
  [Console]::Out.Flush()
}
"#;

/// The PowerShell helper that raises windows. Starting PowerShell and compiling its
/// Windows calls took about a second per click, so one helper runs while the app
/// does; it ends when its standard input closes, with the app.
struct Raiser {
    _child: std::process::Child,
    stdin: std::process::ChildStdin,
    stdout: std::io::BufReader<std::process::ChildStdout>,
}

static RAISER: std::sync::Mutex<Option<Raiser>> = std::sync::Mutex::new(None);

fn start_raiser() -> Option<Raiser> {
    use base64::Engine as _;
    let utf16: Vec<u8> = format!("{RAISE_COMMON}{RAISE_LOOP}").encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    let mut child = windows_command("powershell.exe", "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", &encoded])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| tracing::warn!("cannot run powershell.exe to raise windows: {error}"))
        .ok()?;
    let stdin = child.stdin.take()?;
    let stdout = std::io::BufReader::new(child.stdout.take()?);
    Some(Raiser { _child: child, stdin, stdout })
}

/// Starts the raise helper a few seconds after the app, off the UI thread, so that
/// the first click is fast too and startup is not slower.
pub fn prestart_raiser() {
    if !is_wsl() {
        return;
    }
    let _ = std::thread::Builder::new().name("raise-helper".into()).spawn(|| {
        std::thread::sleep(Duration::from_secs(3));
        let mut raiser = RAISER.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if raiser.is_none() {
            *raiser = start_raiser();
        }
    });
}

/// Sends one request to the raise helper, starting a new helper once if it is gone.
fn raise(request: &str, clicked: std::time::Instant) {
    use std::io::BufRead as _;
    let mut raiser = RAISER.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    for _ in 0..2 {
        if raiser.is_none() {
            *raiser = start_raiser();
        }
        let Some(helper) = raiser.as_mut() else { return };
        let mut answer = String::new();
        if writeln!(helper.stdin, "{request}").and_then(|()| helper.stdin.flush()).is_ok()
            && helper.stdout.read_line(&mut answer).is_ok_and(|n| n > 0)
        {
            tracing::info!("raise: {}, {} ms from the click", answer.trim(), clicked.elapsed().as_millis());
            return;
        }
        *raiser = None;
    }
    tracing::warn!("raise: the PowerShell helper did not answer");
}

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

/// What Windows opens for a link: `explorer.exe` sends a URL to the default
/// browser, and opens a folder (or a file, with its default app) by its Windows
/// path. `windows_path` converts a Linux path, as `wslpath -w` does.
pub fn explorer_arg(target: &crate::links::Target, windows_path: impl Fn(&Path) -> Option<OsString>) -> Option<OsString> {
    match target {
        crate::links::Target::Url(url) => Some(url.into()),
        crate::links::Target::File(path) => windows_path(path),
    }
}

/// The Windows path of a Linux path: `\\wsl.localhost\<distro>\...`, or `C:\...` under `/mnt/c`.
pub fn wslpath(path: &Path) -> Option<OsString> {
    let output = crate::spawn::command("wslpath").arg("-w").arg(path).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let text = text.trim_end_matches(['\r', '\n']);
    (!text.is_empty()).then(|| text.into())
}

/// Opens a link or a path with Windows' default handler, off the UI thread.
pub fn open(target: &crate::links::Target) {
    let target = target.clone();
    let clicked = std::time::Instant::now();
    std::thread::spawn(move || {
        let Some(arg) = explorer_arg(&target, wslpath) else {
            tracing::warn!("cannot open with Windows: no Windows path for {target:?}");
            return;
        };
        let kind = match &target {
            crate::links::Target::Url(url) => url.split_once(':').map_or("url", |(scheme, _)| scheme).to_owned(),
            crate::links::Target::File(_) => format!("{arg:?}"),
        };
        let mut child = match windows_command("explorer.exe", "/mnt/c/Windows/explorer.exe").arg(&arg).spawn() {
            Ok(child) => child,
            Err(error) => return tracing::warn!("cannot run explorer.exe: {error}"),
        };
        tracing::info!("open: {kind} with explorer.exe");
        // At once: a running browser comes to the front while it opens the link.
        match &target {
            crate::links::Target::Url(_) if matches!(kind.as_str(), "http" | "https") => raise("browser", clicked),
            crate::links::Target::File(path) if path.is_dir() => {
                raise(&format!("explorer\t{}", arg.to_string_lossy()), clicked);
            }
            _ => {}
        }
        // Explorer exits 1 even when it opened the target.
        let _ = child.wait();
    });
}

#[cfg(test)]
mod tests {
    use super::explorer_arg;
    use crate::links::Target;
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};

    fn fake_wslpath(path: &Path) -> Option<OsString> {
        let text = path.to_str()?;
        Some(match text.strip_prefix("/mnt/c/") {
            Some(rest) => format!("C:\\{}", rest.replace('/', "\\")).into(),
            None => format!("\\\\wsl.localhost\\Ubuntu{}", text.replace('/', "\\")).into(),
        })
    }

    #[test]
    fn windows_theme_comes_from_apps_use_light_theme() {
        let out = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\r\n    AppsUseLightTheme    REG_DWORD    0x0\r\n\r\n";
        assert_eq!(super::apps_use_light_theme(out), Some(false));
        assert_eq!(super::apps_use_light_theme(&out.replace("0x0", "0x1")), Some(true));
        assert_eq!(super::apps_use_light_theme("ERROR: The system was unable to find the specified registry key or value."), None);
    }

    #[test]
    fn drive_paths_map_to_the_automount_root() {
        assert_eq!(super::drive_path_under(r"C:\Users\user\a.txt", "/mnt/"), Some(PathBuf::from("/mnt/c/Users/user/a.txt")));
        assert_eq!(super::drive_path_under("D:/work/x", "/mnt/"), Some(PathBuf::from("/mnt/d/work/x")));
        assert_eq!(super::drive_path_under(r"C:\", "/win/"), Some(PathBuf::from("/win/c/")));
        assert_eq!(super::drive_path_under("C:", "/mnt/"), None);
        assert_eq!(super::drive_path_under("/home/user", "/mnt/"), None);
        assert_eq!(super::automount_root_in("[automount]\nroot = /win\n"), "/win/");
        assert_eq!(super::automount_root_in("[boot]\nsystemd=true\n"), "/mnt/");
    }

    #[test]
    fn urls_go_to_the_browser_unchanged_and_paths_by_their_windows_path() {
        let url = "https://example.com/a?b=1&c=2#top";
        assert_eq!(explorer_arg(&Target::Url(url.into()), fake_wslpath), Some(url.into()));
        assert_eq!(
            explorer_arg(&Target::File(PathBuf::from("/home/user/project")), fake_wslpath),
            Some("\\\\wsl.localhost\\Ubuntu\\home\\user\\project".into())
        );
        assert_eq!(
            explorer_arg(&Target::File(PathBuf::from("/mnt/c/Users/user/Downloads")), fake_wslpath),
            Some("C:\\Users\\user\\Downloads".into())
        );
        assert_eq!(explorer_arg(&Target::File(PathBuf::from("/x")), |_| None), None);
    }
}
