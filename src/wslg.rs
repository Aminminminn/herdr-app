//! Windows Subsystem for Linux: what differs when the app runs in a WSL
//! distribution and shows its window through WSLg.

use std::ffi::OsString;
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::Acquire, Ordering::Relaxed, Ordering::Release};
use std::time::{Duration, Instant};

pub mod hidden;
pub mod notify;

/// The OS window's title, as mods set it: the helpers find Herdr's window by it.
static WINDOW_TITLE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// Keeps the OS window's title that a mod set; `None` is the default title.
pub fn set_window_title(title: Option<&str>) {
    *WINDOW_TITLE.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = title.map(str::to_owned);
}

/// The OS window's title.
fn window_title() -> String {
    WINDOW_TITLE.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone().unwrap_or_else(|| "Herdr".to_owned())
}

/// Runs a Windows program from WSL: the first one on the PATH, else the one at its
/// place in the Windows folder of drive C (a distribution can leave Windows' PATH
/// out). The place is looked up once: Windows' folders are on drvfs, where each
/// check costs about 2 ms, and a URL click looked through a few dozen of them.
fn windows_command(name: &'static str, in_windows: &str) -> std::process::Command {
    static FOUND: std::sync::Mutex<Vec<(&str, PathBuf)>> = std::sync::Mutex::new(Vec::new());
    let mut found = FOUND.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((_, program)) = found.iter().find(|(known, _)| *known == name) {
        return crate::spawn::command(program);
    }
    let on_path = std::env::var_os("PATH")
        .and_then(|path| std::env::split_paths(&path).map(|dir| dir.join(name)).find(|program| program.is_file()));
    let program = on_path.unwrap_or_else(|| windows_folder_under(automount_root()).join(in_windows));
    found.push((name, program.clone()));
    crate::spawn::command(program)
}

/// Whether `path` is on a Windows drive under WSL (`/mnt/c/...`): drvfs, where each
/// file check is a round trip to Windows of about 2 ms.
pub fn on_windows_drive(path: &Path) -> bool {
    is_wsl() && path.starts_with(automount_root())
}

/// The standard output of `command`, or nothing when it cannot start or runs longer
/// than `limit`: then it is stopped. WSL interop can hang, after Windows sleeps.
fn output_within(mut command: std::process::Command, limit: Duration) -> Option<Vec<u8>> {
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.read_to_end(&mut bytes);
        bytes
    });
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return reader.join().ok(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                tracing::warn!("{command:?} did not end within {} ms", limit.as_millis());
                return None;
            }
        }
    }
}

/// Runs a PowerShell script, encoded so that no quoting can change it.
fn powershell(script: &str) -> std::process::Command {
    use base64::Engine as _;
    let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    let mut command = windows_command("powershell.exe", "System32/WindowsPowerShell/v1.0/powershell.exe");
    command.args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", &encoded]);
    command
}

/// The Windows folder of drive C under the WSL mount root of the drives.
fn windows_folder_under(root: &str) -> PathBuf {
    PathBuf::from(format!("{root}c/Windows"))
}

/// Windows' app theme, read by `watch_windows_theme`: 0 unknown, 1 light, 2 dark.
static WINDOWS_THEME: AtomicU8 = AtomicU8::new(0);

/// Set when the first read of Windows' theme has ended, with or without a result.
static WINDOWS_THEME_READ: AtomicBool = AtomicBool::new(false);

/// Whether the app follows the system's theme (no `appearance` in settings.json):
/// only then does `watch_windows_theme` read Windows' theme.
static FOLLOW_THEME: AtomicBool = AtomicBool::new(true);

/// Wakes the thread of `watch_windows_theme` for a read at once.
static THEME_WAKE: OnceLock<std::sync::mpsc::Sender<()>> = OnceLock::new();

/// Under WSL, WSLg has no desktop portal to report the theme: reads Windows' own
/// setting (`AppsUseLightTheme`) off the UI thread, now, every 10 s and when the
/// window gets focus, while the app follows the system's theme (`follow`).
pub fn watch_windows_theme(follow: bool) {
    if !windows_interop() {
        return;
    }
    FOLLOW_THEME.store(follow, Relaxed);
    let (wake, woken) = std::sync::mpsc::channel();
    let _ = THEME_WAKE.set(wake);
    let spawned = std::thread::Builder::new().name("windows-theme".into()).spawn(move || {
        loop {
            if FOLLOW_THEME.load(Relaxed)
                && let Some(dark) = query_windows_dark()
            {
                let theme = if dark { 2 } else { 1 };
                if WINDOWS_THEME.swap(theme, Relaxed) != theme {
                    tracing::info!("windows theme: {}", if dark { "dark" } else { "light" });
                }
            }
            WINDOWS_THEME_READ.store(true, Release);
            if FOLLOW_THEME.load(Relaxed) {
                let _ = woken.recv_timeout(Duration::from_secs(10));
            } else if woken.recv().is_err() {
                return;
            }
            // Several wakes while it read count as one.
            while woken.try_recv().is_ok() {}
        }
    });
    if spawned.is_err() {
        WINDOWS_THEME_READ.store(true, Release);
    }
}

/// Reads Windows' theme again at once, when the app follows it: the window got
/// focus, and the person may come back from Windows' settings.
pub fn refresh_windows_theme() {
    if FOLLOW_THEME.load(Relaxed)
        && let Some(wake) = THEME_WAKE.get()
    {
        let _ = wake.send(());
    }
}

/// Starts or stops the reads of Windows' theme, as `appearance` in settings.json
/// changes.
pub fn follow_windows_theme(follow: bool) {
    if !FOLLOW_THEME.swap(follow, Relaxed)
        && follow
        && let Some(wake) = THEME_WAKE.get()
    {
        let _ = wake.send(());
    }
}

/// Waits at most `limit` for the first read of Windows' theme, so that the window
/// opens with it and does not change from WSLg's light default a moment later.
/// The read takes about 60 ms and runs while the app connects to its core
/// (`main` starts it before the connection).
pub fn wait_for_windows_theme(limit: Duration) -> Duration {
    let started = Instant::now();
    if !windows_interop() || !FOLLOW_THEME.load(Relaxed) {
        return Duration::ZERO;
    }
    let deadline = started + limit;
    while !WINDOWS_THEME_READ.load(Acquire) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    started.elapsed()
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
    let mut command = windows_command("reg.exe", "System32/reg.exe");
    command.args(["query", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "/v", "AppsUseLightTheme"]);
    let output = output_within(command, Duration::from_secs(5))?;
    apps_use_light_theme(&String::from_utf8_lossy(&output)).map(|light| !light)
}

/// The registry's font lists, for all people and for this one.
const FONT_KEYS: [&str; 2] =
    [r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts", r"HKCU\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"];

/// The font files installed in Windows of the `families` (lowercase), read from
/// Windows. It blocks for about 0.5 s: call it off the UI thread. Fonts installed
/// for one person are under their profile, with a full path.
pub fn read_windows_fonts(families: &[String]) -> Vec<Vec<u8>> {
    let files: Vec<PathBuf> = font_registry()
        .iter()
        .filter(|(entry, _)| font_entry_matches(entry, families))
        .filter_map(|(_, file)| font_path_under(file, automount_root()))
        .collect();
    let fonts: Vec<Vec<u8>> = files.iter().filter_map(|path| std::fs::read(path).ok()).collect();
    tracing::info!("fonts from Windows for {families:?}: {} of {} files", fonts.len(), files.len());
    fonts
}

/// The entries of the registry's font lists: (`Cascadia Code Regular (TrueType)`,
/// `CascadiaCode.ttf`). PowerShell writes them in UTF-8; `reg.exe` writes in the
/// console's code page, which changes a path such as `C:\Users\José\...`, so it
/// serves only when PowerShell cannot run.
fn font_registry() -> Vec<(String, String)> {
    const SCRIPT: &str = r#"
$out = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
foreach ($key in 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts', 'HKCU:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts') {
  $item = Get-Item -LiteralPath $key -ErrorAction SilentlyContinue
  if ($item) { foreach ($name in $item.GetValueNames()) { $out.WriteLine("$name`t$($item.GetValue($name))") } }
}
$out.Flush()
"#;
    if let Some(output) = output_within(powershell(SCRIPT), Duration::from_secs(10))
        && let Ok(text) = String::from_utf8(output)
    {
        let entries: Vec<(String, String)> = tab_values(&text).map(|(name, data)| (name.to_owned(), data.to_owned())).collect();
        if !entries.is_empty() {
            return entries;
        }
    }
    let mut entries = Vec::new();
    for key in FONT_KEYS {
        let mut command = windows_command("reg.exe", "System32/reg.exe");
        command.args(["query", key]);
        if let Some(output) = output_within(command, Duration::from_secs(5)) {
            let text = String::from_utf8_lossy(&output);
            entries.extend(registry_values(&text).map(|(name, data)| (name.to_owned(), data.to_owned())));
        }
    }
    entries
}

/// The lines `<name><TAB><data>` that the PowerShell script of `font_registry` writes.
fn tab_values(output: &str) -> impl Iterator<Item = (&str, &str)> {
    output.lines().filter_map(|line| line.trim_end_matches('\r').split_once('\t'))
}

/// The values in `reg.exe query` output: `    <name>    REG_SZ    <data>`.
fn registry_values(output: &str) -> impl Iterator<Item = (&str, &str)> {
    output.lines().filter_map(|line| {
        let (name, rest) = line.trim_start().split_once("    REG_")?;
        let (_, data) = rest.split_once("    ")?;
        Some((name.trim(), data.trim()))
    })
}

/// Whether a font entry of the registry is of one of the `families` (lowercase): the
/// entry is the family, a style may follow (`Cascadia Code Bold (TrueType)`), and a
/// font collection joins its families with ` & `. A longer family with the same
/// first words (`Cascadia Code PL`) matches too: its files load for nothing.
fn font_entry_matches(entry: &str, families: &[String]) -> bool {
    let names = entry.rsplit_once(" (").map_or(entry, |(names, _)| names).to_lowercase();
    names.split(" & ").any(|name| {
        families.iter().any(|family| {
            name == *family || name.strip_prefix(family.as_str()).is_some_and(|style| style.starts_with(' '))
        })
    })
}

/// The WSL path of a font file in the registry: a name in Windows' Fonts folder, or
/// a full Windows path.
fn font_path_under(file: &str, root: &str) -> Option<PathBuf> {
    if file.contains(['\\', '/', ':']) {
        drive_path_under(file, root)
    } else {
        Some(windows_folder_under(root).join("Fonts").join(file))
    }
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

/// The WSL path of a Windows path: a drive path (`C:\a\b` or `C:/a/b` is
/// `/mnt/c/a/b`), or a path in this distribution as Windows names it
/// (`\\wsl.localhost\Ubuntu\home\a` or `\\wsl$\Ubuntu\home\a` is `/home/a`).
pub fn wsl_path(link: &str) -> Option<PathBuf> {
    drive_path_under(link, automount_root()).or_else(|| distro_path(link, this_distro()))
}

/// The name of this WSL distribution: `WSL_DISTRO_NAME`, or, for a program that
/// systemd or `env -i` started, the name in the Windows path of `/`.
fn this_distro() -> Option<&'static str> {
    static NAME: OnceLock<Option<String>> = OnceLock::new();
    NAME.get_or_init(|| {
        std::env::var("WSL_DISTRO_NAME").ok().filter(|name| !name.is_empty()).or_else(|| {
            let root = wslpath(Path::new("/"))?;
            let (distro, _) = split_distro_path(root.to_str()?)?;
            Some(distro.to_owned())
        })
    })
    .as_deref()
}

/// `\\wsl.localhost\<distro>\<path>` or `\\wsl$\<distro>\<path>`: `/<path>`, when
/// `<distro>` is this distribution (`this_distro`). Unconfirmed, nothing.
fn distro_path(link: &str, this_distro: Option<&str>) -> Option<PathBuf> {
    let (distro, path) = split_distro_path(link)?;
    if !this_distro.is_some_and(|this| this.eq_ignore_ascii_case(distro)) {
        return None;
    }
    Some(PathBuf::from(format!("/{}", path.replace('\\', "/"))))
}

/// The distribution and the path in it of `\\wsl.localhost\<distro>\<path>` or
/// `\\wsl$\<distro>\<path>`.
fn split_distro_path(link: &str) -> Option<(&str, &str)> {
    let rest = [r"\\wsl.localhost\", r"\\wsl$\"].iter().find_map(|prefix| {
        let head = link.get(..prefix.len())?;
        head.eq_ignore_ascii_case(prefix).then(|| &link[prefix.len()..])
    })?;
    let (distro, path) = rest.split_once('\\').unwrap_or((rest, ""));
    (!distro.is_empty()).then_some((distro, path))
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
/// that shows the folder; `open<TAB><path>` opens a folder or a file as
/// `ShellExecuteW` does, and raises a folder's window. It looks at once, then every
/// 100 ms, and answers one line.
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
function OpenPath([string] $path) {
  $shell.ShellExecute($path)
  if (Test-Path -LiteralPath $path -PathType Container) { return RaiseExplorer $path }
  'opened'
}
# The app writes UTF-8. [Console]::In would read the console code page and change
# a folder name such as 'José', which then matches no Explorer window.
$utf8 = [Text.UTF8Encoding]::new($false)
$in = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$out = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
while ($null -ne ($line = $in.ReadLine())) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $request = $line -split "`t", 2
  $result = switch ($request[0]) {
    'browser' { RaiseBrowser }
    'explorer' { RaiseExplorer $request[1] }
    'open' { OpenPath $request[1] }
    default { 'unknown request' }
  }
  $out.WriteLine("$result, $($watch.ElapsedMilliseconds) ms in the helper")
  $out.Flush()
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
    let mut child = powershell(&format!("{RAISE_COMMON}{RAISE_LOOP}"))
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
    if !windows_interop() {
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

/// Sends one request to the helper, starting a new helper once if it is gone.
/// Returns whether the helper answered.
fn raise(request: &str, clicked: std::time::Instant) -> bool {
    use std::io::BufRead as _;
    let mut raiser = RAISER.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    for _ in 0..2 {
        if raiser.is_none() {
            *raiser = start_raiser();
        }
        let Some(helper) = raiser.as_mut() else { break };
        let mut answer = String::new();
        if writeln!(helper.stdin, "{request}").and_then(|()| helper.stdin.flush()).is_ok()
            && helper.stdout.read_line(&mut answer).is_ok_and(|n| n > 0)
        {
            tracing::info!("helper: {}, {} ms from the click", answer.trim(), clicked.elapsed().as_millis());
            return true;
        }
        *raiser = None;
    }
    tracing::warn!("helper: the PowerShell helper did not answer");
    false
}

/// Under WSL with the Windows GPU, loads Mesa's EGL driver and the D3D12 libraries on
/// a thread while the app connects to its core: the window's EGL start then finds them
/// loaded. Mesa's driver brings LLVM: it took about 255 ms to load after a boot (the
/// files are read from the disk), 20-40 ms later. Call it after `use_core` sets PATH,
/// as Mesa's start reads the environment.
pub fn preload_gpu_libraries() {
    #[cfg(target_os = "linux")]
    if is_wsl() && std::env::var_os("GALLIUM_DRIVER").is_some_and(|driver| driver == "d3d12") {
        let _ = std::thread::Builder::new().name("gpu-preload".into()).spawn(|| {
            let started = Instant::now();
            // The names that glvnd and Mesa's d3d12 driver load: a second load finds these.
            for name in [c"libEGL.so.1", c"libEGL_mesa.so.0", c"libdxcore.so", c"libd3d12.so"] {
                // SAFETY: these are libraries that the renderer loads anyway, and they stay loaded.
                let loaded = unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
                // SAFETY: as above. Lazy binding loads a library that leaves a symbol unresolved.
                if loaded.is_null() && unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL) }.is_null() {
                    tracing::debug!("cannot load {name:?} ahead of the window");
                }
            }
            tracing::info!("startup: GPU libraries loaded in {} ms", started.elapsed().as_millis());
        });
    }
}

/// Under WSL, every frame is read back from the GPU and copied to the compositor:
/// about 30 ms of the main thread for a full-size window. Spinners step every
/// 180 ms there instead of 100 ms, which halves their frames; 180 ms splits the
/// 900 ms turn of the shipped spinners in 5 even steps.
pub fn pace_spinners() {
    if is_wsl() {
        herdr_shell::set_spin_step(Duration::from_millis(180));
    }
}

/// Whether the app runs under WSL: a Linux build that sees the name of its WSL
/// distribution, the Windows interop of WSL (`WSLInterop`, or `WSLInterop-late` with
/// systemd), or the WSL kernel. A program that systemd or `env -i` starts has no
/// `WSL_DISTRO_NAME`.
pub fn is_wsl() -> bool {
    static WSL: OnceLock<bool> = OnceLock::new();
    *WSL.get_or_init(|| {
        cfg!(target_os = "linux")
            && (std::env::var_os("WSL_DISTRO_NAME").is_some()
                || Path::new("/proc/sys/fs/binfmt_misc/WSLInterop").exists()
                || Path::new("/proc/sys/fs/binfmt_misc/WSLInterop-late").exists()
                || std::fs::read_to_string("/proc/sys/kernel/osrelease").is_ok_and(|release| is_wsl_kernel(&release)))
    })
}

/// WSL kernels name Microsoft in their release: `6.6.87.2-microsoft-standard-WSL2`,
/// or `4.4.0-19041-Microsoft` for WSL 1.
fn is_wsl_kernel(release: &str) -> bool {
    release.to_ascii_lowercase().contains("microsoft")
}

/// Whether the app can run Windows programs: WSL registers them with `binfmt_misc`
/// and sets `WSL_INTEROP`. A container on the WSL kernel (Docker Desktop, a dev
/// container) has neither, and `[interop] enabled = false` in `/etc/wsl.conf` turns
/// them off. Without it, links open as on Linux and Windows' theme is not read.
pub fn windows_interop() -> bool {
    static INTEROP: OnceLock<bool> = OnceLock::new();
    *INTEROP.get_or_init(|| {
        is_wsl()
            && (std::env::var_os("WSL_INTEROP").is_some()
                || Path::new("/proc/sys/fs/binfmt_misc/WSLInterop").exists()
                || Path::new("/proc/sys/fs/binfmt_misc/WSLInterop-late").exists())
    })
}

/// The variables that `set_gpu_defaults` set, which programs the app starts do not inherit.
static SET_BY_APP: OnceLock<Vec<&'static str>> = OnceLock::new();

/// Under WSL with the Windows GPU (`/dev/dxg`), Mesa's default OpenGL driver is
/// llvmpipe, on the CPU: `GALLIUM_DRIVER=d3d12` selects its driver for the Windows
/// GPU. `vblank_mode=0` keeps Mesa's swap from waiting for the compositor, since the
/// window paces its own frames. Mesa's Vulkan drivers there run on the CPU, and
/// loading them took about 600 ms at startup: `WGPU_BACKEND=gl` makes the renderer
/// use OpenGL only. A value already in the environment wins.
///
/// # Safety
///
/// It changes the process environment: call it before any other thread starts.
pub unsafe fn set_gpu_defaults() {
    let mut set = Vec::new();
    if is_wsl() && Path::new("/dev/dxg").exists() {
        for (key, value) in [("GALLIUM_DRIVER", "d3d12"), ("vblank_mode", "0"), ("WGPU_BACKEND", "gl")] {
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

/// How Windows opens a link.
#[derive(Debug, PartialEq)]
enum Opening {
    /// A URL, with the handler of `url.dll`: it gives the URL unchanged to the default
    /// handler, as `ShellExecuteW` does on Windows. `explorer.exe` reads `=` and `,` in
    /// a URL as its own options.
    Url(String),
    /// A folder, or a file that Windows opens in its default app, by its Windows path.
    /// The helper opens it as `ShellExecuteW` does: `explorer.exe` reads `,` and `=`
    /// in a path as its own options.
    Path(OsString),
    /// A file that Windows would run (a program or a script), by its Windows path:
    /// Explorer shows it selected in its folder.
    Reveal(OsString),
}

/// How Windows opens `target`. `windows_path` converts a Linux path, as `wslpath -w` does.
fn opening(target: &crate::links::Target, windows_path: impl Fn(&Path) -> Option<OsString>) -> Option<Opening> {
    match target {
        crate::links::Target::Url(url) if url.get(..5).is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:")) => {
            // A `file:` URL can name a program too: the rule of paths applies. A Linux
            // path that no file has here does not open.
            let path = file_url_windows_path(url)?;
            let name = path.rsplit(['\\', '/']).next().unwrap_or(&path);
            Some(if runs_code_name(name) { Opening::Reveal(path.into()) } else { Opening::Path(path.into()) })
        }
        crate::links::Target::Url(url) => Some(Opening::Url(url.clone())),
        crate::links::Target::File(path) => {
            let windows = windows_path(path)?;
            Some(if !path.is_dir() && runs_code(path) { Opening::Reveal(windows) } else { Opening::Path(windows) })
        }
    }
}

/// The Windows path of a `file:` URL: `file:///C:/a%20b/c.txt` and `file:C:/a/c.txt`
/// are `C:\a b\c.txt`, `file://server/share/c.txt` is `\\server\share\c.txt`. A
/// Linux path (`file:///home/a`) has none.
fn file_url_windows_path(url: &str) -> Option<String> {
    let rest = url.get(5..)?;
    let path = percent_decode(rest.split(['?', '#']).next().unwrap_or(""))?;
    let path = match path.strip_prefix("//").map(|after| after.split_once('/').unwrap_or((after, ""))) {
        Some((host, rest)) if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") => format!("//{host}/{rest}"),
        Some((_, rest)) => rest.to_owned(),
        None => path.strip_prefix('/').unwrap_or(&path).to_owned(),
    };
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes.get(2).is_none_or(|byte| matches!(byte, b'/' | b'\\'));
    (drive || path.starts_with("//")).then(|| path.replace('/', "\\"))
}

/// `%XX` escapes decoded, or nothing when they are not valid UTF-8.
fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            decoded.push(u8::from_str_radix(text.get(at + 1..at + 3)?, 16).ok()?);
            at += 3;
        } else {
            decoded.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(decoded).ok()
}

/// The extensions of the files that the default handler of Windows runs instead of
/// opening them in an app: programs, installers and updates, shortcuts, settings
/// that run a program (themes, remote desktop, Windows Sandbox), and scripts
/// (Windows Script Host, PowerShell, Python, Git Bash, Java, AutoHotkey).
const RUNS_CODE: &[&str] = &[
    "exe", "com", "scr", "pif", "cpl", "msc", "msi", "msp", "msu", "msix", "msixbundle", "appx", "appxbundle",
    "appinstaller", "application", "appref-ms", "xbap", "bat", "cmd", "vb", "vbs", "vbe", "js", "jse", "wsf", "wsh", "ws",
    "wsc", "sct", "hta", "ps1", "psm1", "psd1", "ps1xml", "py", "pyw", "pyz", "pyzw", "pyc", "pyo", "sh", "jar", "ahk",
    "lnk", "url", "website", "reg", "inf", "scf", "chm", "settingcontent-ms", "library-ms", "search-ms", "gadget",
    "diagcab", "wsb", "rdp", "theme", "themepack", "deskthemepack",
];

/// Whether Windows would run the file.
fn runs_code(path: &Path) -> bool {
    path.file_name().is_some_and(|name| runs_code_name(&name.to_string_lossy()))
}

/// Whether Windows would run a file of this name. Windows ignores trailing periods
/// and spaces in a file name, so `a.js.` is `a.js` for Windows.
fn runs_code_name(name: &str) -> bool {
    name.trim_end_matches(['.', ' '])
        .rsplit_once('.')
        .is_some_and(|(_, ext)| RUNS_CODE.iter().any(|known| known.eq_ignore_ascii_case(ext)))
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
        let Some(opening) = opening(&target, wslpath) else {
            tracing::warn!("cannot open with Windows: no Windows path for {target:?}");
            return;
        };
        let (program, mut command, what, raise_request) = match &opening {
            Opening::Url(url) => {
                let scheme = url.split_once(':').map_or("url", |(scheme, _)| scheme);
                let mut command = windows_command("rundll32.exe", "System32/rundll32.exe");
                command.arg("url.dll,FileProtocolHandler").arg(url);
                // A running browser comes to the front while it opens the link.
                let raise_request = matches!(scheme, "http" | "https").then(|| "browser".to_owned());
                ("rundll32.exe", command, scheme.to_owned(), raise_request)
            }
            Opening::Path(path) => {
                let text = path.to_string_lossy();
                if !text.contains(['\t', '\r', '\n']) && raise(&format!("open\t{text}"), clicked) {
                    return;
                }
                // Without the helper (PowerShell missing or blocked), Explorer opens it.
                let mut command = windows_command("explorer.exe", "explorer.exe");
                command.arg(path);
                ("explorer.exe", command, format!("{path:?}"), None)
            }
            Opening::Reveal(path) => {
                let mut command = windows_command("explorer.exe", "explorer.exe");
                command.arg("/select,").arg(path);
                let path_text = path.to_string_lossy();
                let raise_request = path_text.rsplit_once('\\').map(|(folder, _)| format!("explorer\t{folder}"));
                ("explorer.exe", command, format!("{path:?} selected in its folder, as Windows would run it"), raise_request)
            }
        };
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => return tracing::warn!("cannot run {program}: {error}"),
        };
        tracing::info!("open: {what} with {program}");
        if let Some(request) = raise_request {
            raise(&request, clicked);
        }
        // Explorer exits 1 even when it opened the target.
        let _ = child.wait();
    });
}

#[cfg(test)]
mod tests {
    use super::{Opening, opening};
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
    fn windows_fonts_are_found_by_family_in_the_registry() {
        let out = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts\r\n    Cascadia Code Regular (TrueType)    REG_SZ    CascadiaCode.ttf\r\n    Cascadia Code PL Regular (TrueType)    REG_SZ    CascadiaCodePL.ttf\r\n    Cascadia Mono Regular (TrueType)    REG_SZ    CascadiaMono.ttf\r\n    MS Gothic & MS UI Gothic & MS PGothic (TrueType)    REG_SZ    msgothic.ttc\r\n    JetBrainsMono NF Bold (TrueType)    REG_SZ    C:\\Users\\user\\AppData\\Local\\Microsoft\\Windows\\Fonts\\JetBrainsMonoNerdFont-Bold.ttf\r\n";
        let families = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<Vec<_>>();
        let found = |wanted: &[&str]| {
            super::registry_values(out)
                .filter(|(entry, _)| super::font_entry_matches(entry, &families(wanted)))
                .filter_map(|(_, file)| super::font_path_under(file, "/mnt/"))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            found(&["cascadia code"]),
            [PathBuf::from("/mnt/c/Windows/Fonts/CascadiaCode.ttf"), PathBuf::from("/mnt/c/Windows/Fonts/CascadiaCodePL.ttf")]
        );
        assert_eq!(found(&["ms ui gothic"]), [PathBuf::from("/mnt/c/Windows/Fonts/msgothic.ttc")]);
        assert_eq!(
            found(&["jetbrainsmono nf"]),
            [PathBuf::from("/mnt/c/Users/user/AppData/Local/Microsoft/Windows/Fonts/JetBrainsMonoNerdFont-Bold.ttf")]
        );
        assert!(found(&["cascadia mon"]).is_empty(), "a family matches whole words");
        assert!(found(&["consolas"]).is_empty());
    }

    #[test]
    fn windows_names_of_this_distribution_map_to_its_paths() {
        let path = |link: &str, distro: Option<&str>| super::distro_path(link, distro);
        assert_eq!(path(r"\\wsl.localhost\Ubuntu\home\user\a.txt", Some("Ubuntu")), Some(PathBuf::from("/home/user/a.txt")));
        assert_eq!(path(r"\\wsl$\ubuntu\tmp", Some("Ubuntu")), Some(PathBuf::from("/tmp")));
        assert_eq!(path(r"\\WSL.LOCALHOST\Ubuntu", Some("Ubuntu")), Some(PathBuf::from("/")));
        assert_eq!(path(r"\\wsl.localhost\Debian\home", Some("Ubuntu")), None, "another distribution");
        assert_eq!(path(r"\\wsl.localhost\Debian\home", None), None, "an unconfirmed distribution");
        assert_eq!(path(r"\\server\share\a", Some("Ubuntu")), None);
        assert_eq!(path(r"\\wsl.localhost\", Some("Ubuntu")), None);
    }

    #[test]
    fn windows_programs_fall_back_to_the_windows_folder_under_the_automount_root() {
        assert_eq!(super::windows_folder_under("/mnt/").join("explorer.exe"), PathBuf::from("/mnt/c/Windows/explorer.exe"));
        assert_eq!(super::windows_folder_under("/win/").join("System32/reg.exe"), PathBuf::from("/win/c/Windows/System32/reg.exe"));
    }

    #[test]
    fn wsl_kernels_are_known_by_their_release() {
        assert!(super::is_wsl_kernel("6.6.87.2-microsoft-standard-WSL2\n"));
        assert!(super::is_wsl_kernel("4.4.0-19041-Microsoft\n"));
        assert!(!super::is_wsl_kernel("6.8.0-45-generic\n"));
    }

    #[test]
    fn urls_go_to_the_browser_unchanged_and_paths_by_their_windows_path() {
        let url = "https://example.com/a?b=1&c=2,d=3#top";
        assert_eq!(opening(&Target::Url(url.into()), fake_wslpath), Some(Opening::Url(url.into())));
        assert_eq!(
            opening(&Target::File(PathBuf::from("/home/user/project")), fake_wslpath),
            Some(Opening::Path("\\\\wsl.localhost\\Ubuntu\\home\\user\\project".into()))
        );
        assert_eq!(
            opening(&Target::File(PathBuf::from("/mnt/c/Users/user/report.PDF")), fake_wslpath),
            Some(Opening::Path("C:\\Users\\user\\report.PDF".into()))
        );
        assert_eq!(opening(&Target::File(PathBuf::from("/x")), |_| None), None);
    }

    #[test]
    fn files_that_windows_would_run_are_shown_in_their_folder() {
        assert_eq!(
            opening(&Target::File(PathBuf::from("/home/user/app/src/server.js")), fake_wslpath),
            Some(Opening::Reveal("\\\\wsl.localhost\\Ubuntu\\home\\user\\app\\src\\server.js".into()))
        );
        for name in ["deploy.SH", "build.cmd", "setup.exe", "tool.py", "a.js.", "a.ps1 ", "link.lnk", "KB5031356.msu", "tool.pyzw", "box.wsb"] {
            assert!(super::runs_code(Path::new(name)), "{name}");
        }
        for name in ["notes.txt", "photo.png", "report.pdf", "Makefile", "jsx", "a.json"] {
            assert!(!super::runs_code(Path::new(name)), "{name}");
        }
    }

    #[test]
    fn file_urls_follow_the_rule_of_paths() {
        let open = |url: &str| opening(&Target::Url(url.into()), fake_wslpath);
        assert_eq!(open("file:C:/Users/me/Downloads/setup.exe"), Some(Opening::Reveal(r"C:\Users\me\Downloads\setup.exe".into())));
        assert_eq!(open("file:///C:/x/a.BAT"), Some(Opening::Reveal(r"C:\x\a.BAT".into())));
        assert_eq!(open("FILE://localhost/C:/a%20b/notes.txt"), Some(Opening::Path(r"C:\a b\notes.txt".into())));
        assert_eq!(open("file://server/share/tool.exe?x#y"), Some(Opening::Reveal(r"\\server\share\tool.exe".into())));
        assert_eq!(open("file://wsl.localhost/Ubuntu/home/me/run.sh"), Some(Opening::Reveal(r"\\wsl.localhost\Ubuntu\home\me\run.sh".into())));
        assert_eq!(open("file:///home/me/run.sh"), None, "a Linux path that no file has here");
        assert_eq!(open("file:///C:/x/%ZZ.exe"), None);
    }

    #[test]
    fn powershell_font_lines_split_at_the_tab() {
        let lines: Vec<_> = super::tab_values("Consolas (TrueType)\tconsola.ttf\r\nbroken line\r\nX (TrueType)\tC:\\Users\\José\\x.ttf\r\n").collect();
        assert_eq!(lines, [("Consolas (TrueType)", "consola.ttf"), ("X (TrueType)", "C:\\Users\\José\\x.ttf")]);
    }

    /// The window watch and the notifications find Herdr's window by the same
    /// title rule, `Rank` in both helpers. It knows the mark that WSLg puts in
    /// front of every title in copy mode (Weston's rdprail.c).
    #[test]
    fn both_helpers_read_window_titles_alike() {
        let rank = |script: &'static str| {
            let start = script.find("  // WSLg titles a Linux window").expect("the helper has the title rule");
            let end = start + script[start..].find("\n  }\n").expect("the title rule ends");
            &script[start..end]
        };
        let rule = rank(include_str!("wslg/hidden.ps1"));
        assert_eq!(rule, rank(include_str!("wslg/notify.ps1")), "the helpers read window titles differently");
        assert!(rule.contains("\"[WARN:COPY MODE] \""), "the title rule does not know WSLg's copy-mode mark");
    }
}
