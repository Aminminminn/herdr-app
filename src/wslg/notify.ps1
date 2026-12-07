# Herdr's Windows notifications under WSL (src/wslg/notify.rs). The app puts
# $App and $Distro and the Raise function (RAISE_COMMON in src/wslg.rs) before
# this part. Requests come one per line on standard input, fields split by tabs:
#   icon <base64 PNG>                                   Herdr's icon for its notifications
#   show <tag> <silent 0|1> <window title> <title> [<line> [<line>]]
#                                                       shows one, in place of the same tag
#   remove <tag>                                        takes one out of the notification center
# A click on a notification brings Herdr's window to the front, then writes
# `clicked<TAB><tag><TAB><result>`. A failed request writes `error<TAB><message>`.
Add-Type @'
using System; using System.Text; using System.Collections.Concurrent;
using System.Runtime.InteropServices; using System.Runtime.InteropServices.WindowsRuntime;
// Windows PowerShell cannot subscribe to Windows Runtime events (Register-ObjectEvent
// refuses them): this class does, and queues the clicks for the loop below.
public static class HerdrClicks {
  public static readonly ConcurrentQueue<string> Queue = new ConcurrentQueue<string>();
  public static void Watch(object toast, string data) {
    var activated = toast.GetType().GetEvent("Activated");
    var type = activated.EventHandlerType;
    var handler = Delegate.CreateDelegate(type, new Listener(data), typeof(Listener).GetMethod("On"));
    var add = Delegate.CreateDelegate(typeof(Func<,>).MakeGenericType(type, typeof(EventRegistrationToken)), toast, activated.GetAddMethod());
    var remove = Delegate.CreateDelegate(typeof(Action<EventRegistrationToken>), toast, activated.GetRemoveMethod());
    typeof(WindowsRuntimeMarshal).GetMethod("AddEventHandler").MakeGenericMethod(type).Invoke(null, new object[] { add, remove, handler });
  }
  public class Listener {
    readonly string data;
    public Listener(string data) { this.data = data; }
    public void On(object toast, object args) { Queue.Enqueue(data); }
  }
}
public static class HerdrWindows {
  delegate bool EachWindow(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(EachWindow each, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  // WSLg titles a Linux window "<title> (<distribution>)", or "<title>" when its
  // WESTON_RDP_APPEND_DISTRONAME_TITLE setting is off. It puts "[WARN:COPY MODE] "
  // in front while it copies the window's frames instead of sharing their memory.
  public static int Rank(string shown, string title, string distro) {
    const string copyMode = "[WARN:COPY MODE] ";
    if (shown.StartsWith(copyMode, StringComparison.Ordinal)) shown = shown.Substring(copyMode.Length);
    if (shown == title + " (" + distro + ")") return 2;
    return shown == title || shown.StartsWith(title + " (", StringComparison.Ordinal) ? 1 : 0;
  }

  // WSLg shows a Linux window as a RAIL_WINDOW of msrdc.exe: the one with this
  // distribution's name, else another with the title.
  public static IntPtr Find(int[] processes, string title, string distro) {
    IntPtr found = IntPtr.Zero, near = IntPtr.Zero;
    EnumWindows(delegate (IntPtr window, IntPtr data) {
      uint process; GetWindowThreadProcessId(window, out process);
      if (Array.IndexOf(processes, (int)process) < 0) return true;
      var name = new StringBuilder(64); GetClassName(window, name, 64);
      if (name.ToString() != "RAIL_WINDOW") return true;
      var text = new StringBuilder(512); GetWindowText(window, text, 512);
      var rank = Rank(text.ToString(), title, distro);
      if (rank == 2) { found = window; return false; }
      if (near == IntPtr.Zero && rank == 1) near = window;
      return true;
    }, IntPtr.Zero);
    return found != IntPtr.Zero ? found : near;
  }
}
'@
# An app ID with a display name, so that Windows shows "Herdr" and lists it in
# Settings > System > Notifications. New-Item -Force would empty an existing key.
$key = "HKCU:\Software\Classes\AppUserModelId\$App"
if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
Set-ItemProperty -LiteralPath $key -Name DisplayName -Value 'Herdr'
$manager = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
$notifier = $manager::CreateToastNotifier($App)
# The shown notifications by tag: Windows reports a click to this process
# while it keeps the notification.
$shown = @{}
function Forget([string] $tag) { $shown.Remove($tag) }
function Icon([string] $data) {
  $folder = Join-Path $env:LOCALAPPDATA 'herdr-app-wsl'
  New-Item -ItemType Directory -Path $folder -Force | Out-Null
  $path = Join-Path $folder 'notification-icon.png'
  [IO.File]::WriteAllBytes($path, [Convert]::FromBase64String($data))
  Set-ItemProperty -LiteralPath $key -Name IconUri -Value $path
}
function Show([string[]] $request) {
  $tag = $request[1]
  # Text nodes, not XML text: a title cannot change the notification.
  $xml = [Windows.Data.Xml.Dom.XmlDocument]::new()
  $xml.LoadXml('<toast><visual><binding template="ToastGeneric"/></visual></toast>')
  $binding = $xml.GetElementsByTagName('binding').Item(0)
  # The title, then two lines at most: Windows shows three texts.
  $last = [Math]::Min($request.Count, 7) - 1
  foreach ($line in $request[4..$last]) {
    $text = $xml.CreateElement('text')
    $text.AppendChild($xml.CreateTextNode($line)) > $null
    $binding.AppendChild($text) > $null
  }
  if ($request[2] -eq '1') {
    $audio = $xml.CreateElement('audio')
    $audio.SetAttribute('silent', 'true')
    $xml.DocumentElement.AppendChild($audio) > $null
  }
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $toast.Tag = $tag
  $toast.Group = 'herdr'
  [HerdrClicks]::Watch($toast, "$tag`t$($request[3])")
  $shown[$tag] = $toast
  $notifier.Show($toast)
}
function Remove([string] $tag) {
  Forget $tag
  $manager::History.Remove($tag, 'herdr', $App)
}
function RaiseHerdr([string] $title) {
  $processes = [int[]] @(Get-Process -Name msrdc | ForEach-Object { $_.Id })
  $window = [HerdrWindows]::Find($processes, $title, $Distro)
  if ($window -eq [IntPtr]::Zero) { return 'no Herdr window' }
  "Herdr: $(Raise $window)"
}
$utf8 = [Text.UTF8Encoding]::new($false)
$in = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$out = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
# Reads ahead, so that clicks get an answer while no request comes.
$read = $in.ReadLineAsync()
while ($true) {
  if ($read.Wait(100)) {
    $line = $read.Result
    if ($null -eq $line) { break }
    $request = $line -split "`t"
    try {
      # Output would mix with the answers on standard output.
      $null = switch ($request[0]) {
        'icon' { Icon $request[1] }
        'show' { Show $request }
        'remove' { Remove $request[1] }
        default { throw 'unknown request' }
      }
    } catch {
      $out.WriteLine("error`t$($request[0]): $($_.Exception.Message)")
      $out.Flush()
    }
    $read = $in.ReadLineAsync()
  }
  $click = $null
  while ([HerdrClicks]::Queue.TryDequeue([ref] $click)) {
    $tag, $title = $click -split "`t", 2
    Forget $tag
    $out.WriteLine("clicked`t$tag`t$(RaiseHerdr $title)")
    $out.Flush()
  }
}
