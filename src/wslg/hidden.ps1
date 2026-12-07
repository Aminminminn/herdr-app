# Whether Windows hides Herdr's window under WSL (src/wslg/hidden.rs). Requests
# come one per line on standard input, fields split by tabs:
#   track <title>   Herdr's window became active: Windows' foreground window is
#                   Herdr's when WSLg shows it, titled "<title> (<distribution>)"
# The helper answers a request with `tracking` or `untracked`. It looks at the
# tracked window 4 times a second, writes `hidden` or `shown` when that changes,
# and `alive` every second otherwise.
Add-Type @'
using System; using System.Text; using System.Diagnostics; using System.Runtime.InteropServices;
public static class HerdrSight {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  const int DWMWA_CLOAKED = 14;
  const uint DESKTOP_SWITCHDESKTOP = 0x0100;

  static string ProcessName(IntPtr window) {
    uint id; GetWindowThreadProcessId(window, out id);
    try { return Process.GetProcessById((int)id).ProcessName; } catch { return ""; }
  }

  // Whether Windows' input goes to a desktop that this process can open: not when
  // the secure desktop of the lock screen has it.
  static bool InputDesktopOpens() {
    var desktop = OpenInputDesktop(0, false, DESKTOP_SWITCHDESKTOP);
    if (desktop == IntPtr.Zero) return false;
    CloseDesktop(desktop);
    return true;
  }

  // The lock test counts only when it passed while Herdr was in front: a process
  // that can never open the input desktop would otherwise hide Herdr for good.
  static bool lockTestWorks;
  static IntPtr lastFront;
  static bool lockAppInFront;

  // WSLg titles a Linux window "<title> (<distribution>)", or "<title>" when its
  // WESTON_RDP_APPEND_DISTRONAME_TITLE setting is off. It puts "[WARN:COPY MODE] "
  // in front while it copies the window's frames instead of sharing their memory.
  public static int Rank(string shown, string title, string distro) {
    const string copyMode = "[WARN:COPY MODE] ";
    if (shown.StartsWith(copyMode, StringComparison.Ordinal)) shown = shown.Substring(copyMode.Length);
    if (shown == title + " (" + distro + ")") return 2;
    return shown == title || shown.StartsWith(title + " (", StringComparison.Ordinal) ? 1 : 0;
  }

  // WSLg shows a Linux window as a RAIL_WINDOW of msrdc.exe.
  public static IntPtr Track(string title) {
    var window = GetForegroundWindow();
    if (window == IntPtr.Zero) return IntPtr.Zero;
    var name = new StringBuilder(64); GetClassName(window, name, 64);
    if (name.ToString() != "RAIL_WINDOW") return IntPtr.Zero;
    var text = new StringBuilder(512); GetWindowText(window, text, 512);
    // Herdr's title, under any distribution's name.
    if (Rank(text.ToString(), title, "") == 0) return IntPtr.Zero;
    if (ProcessName(window) != "msrdc") return IntPtr.Zero;
    lockTestWorks = InputDesktopOpens();
    return window;
  }

  static bool Locked() {
    if (lockTestWorks && !InputDesktopOpens()) return true;
    var front = GetForegroundWindow();
    if (front != lastFront) {
      lastFront = front;
      lockAppInFront = front != IntPtr.Zero && ProcessName(front) == "LockApp";
    }
    return lockAppInFront;
  }

  // "hidden" when minimized, cloaked (on another virtual desktop) or behind the
  // lock screen, "gone" when the window closed, else "shown".
  public static string State(IntPtr window) {
    if (!IsWindow(window)) return "gone";
    if (IsIconic(window)) return "hidden";
    int cloaked;
    if (DwmGetWindowAttribute(window, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return "hidden";
    if (Locked()) return "hidden";
    return "shown";
  }
}
'@
$utf8 = [Text.UTF8Encoding]::new($false)
$in = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$out = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
function Say([string] $line) { $out.WriteLine($line); $out.Flush() }
$window = [IntPtr]::Zero
$said = 'shown'
$hiddenLooks = 0
$quietLooks = 0
$read = $in.ReadLineAsync()
while ($true) {
  if ($read.Wait(250)) {
    $line = $read.Result
    if ($null -eq $line) { break }
    $request = $line -split "`t"
    if ($request[0] -eq 'track') {
      $found = [HerdrSight]::Track($request[1])
      if ($found -ne [IntPtr]::Zero) { $window = $found; Say 'tracking' } else { Say 'untracked' }
    }
    $read = $in.ReadLineAsync()
  }
  $state = if ($window -eq [IntPtr]::Zero) { 'shown' } else { [HerdrSight]::State($window) }
  if ($state -eq 'gone') { $window = [IntPtr]::Zero; $state = 'shown' }
  # Hidden at two looks in a row: a window that Windows shows again at once is not held.
  if ($state -eq 'hidden') { $hiddenLooks++ } else { $hiddenLooks = 0 }
  if ($state -eq 'hidden' -and $hiddenLooks -lt 2) { $state = $said }
  if ($state -ne $said) { Say $state; $said = $state; $quietLooks = 0 }
  elseif (++$quietLooks -ge 4) { Say 'alive'; $quietLooks = 0 }
}
