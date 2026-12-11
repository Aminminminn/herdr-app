// The file search of the Files panel: the files under the shown folder, and the ones a query finds.

/** Folders that a walk outside Git skips: version control and build output. */
export const SKIPPED = [".git", "build", ".gradle", "node_modules", "target", "out"];
/** The most files that the search knows in one folder. */
export const MAX_FILES = 100000;
/** The most matches that the panel shows. */
export const SHOWN = 200;
/** The most bytes of paths that a walk prints: `exec` keeps 8 MiB. */
const WALK_BYTES = 8000000;

/**
 * A POSIX shell walk of the current folder, for a folder outside Git: files
 * and links to files, NUL-separated, without the `SKIPPED` folders. It does
 * not follow links to folders. `head` stops it at `WALK_BYTES`, so a walk of a
 * whole disk ends too.
 */
export const WALK = `find . \\( -type d \\( ${SKIPPED.map((name) => `-name '${name}'`).join(" -o ")} \\) \\) -prune -o \\( -type f -o \\( -type l ! -exec test -d {} \\; \\) \\) -print0 2>/dev/null | head -c ${WALK_BYTES}`;

/**
 * The same walk in Windows PowerShell, for the folder `$p`: breadth first, so
 * a cut list keeps the files near the top. It does not follow links and
 * junctions, but it enters OneDrive's folders (reparse points without a link
 * type). A reparse point whose link type it cannot read (the old profile
 * junctions refuse it) is a link. Paths use `/`.
 */
export const WALK_POWERSHELL = `param($p)
$root = [IO.DirectoryInfo]::new($p)
if (-not $root.Exists) { throw "Cannot list this folder" }
$skip = @(${SKIPPED.map((name) => `'${name}'`).join(",")})
$base = $root.FullName.TrimEnd([char[]]'\\/').Length + 1
$queue = [Collections.Generic.Queue[IO.DirectoryInfo]]::new(); $queue.Enqueue($root)
$out = [Text.StringBuilder]::new(); $n = 0
while ($queue.Count -and $n -lt ${MAX_FILES}) {
  $dir = $queue.Dequeue()
  try { $items = $dir.GetFileSystemInfos() } catch { continue }
  foreach ($item in $items) {
    if ($item -is [IO.DirectoryInfo]) {
      $link = $false
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        try { $link = [bool][Microsoft.PowerShell.Commands.InternalSymbolicLinkLinkCodeMethods]::GetLinkType($item) } catch { $link = $true }
      }
      if ($skip -notcontains $item.Name -and -not $link) { $queue.Enqueue($item) }
    } elseif ($n -lt ${MAX_FILES}) {
      [void]$out.Append($item.FullName.Substring($base).Replace('\\', '/')).Append([char]0); $n++
    }
  }
}
[Console]::Out.Write($out.ToString())`;

/**
 * The paths in NUL-separated output (`git ls-files -z`, a walk), once each,
 * without a leading `./`. Output that `exec` cut ends inside a path: that path
 * is dropped, and `limited` is true. `limited` is true also past `MAX_FILES`.
 */
export function parsePaths(stdout) {
  const fields = String(stdout ?? "").split("\0"), seen = new Set(), paths = [];
  let limited = fields.pop() !== "";
  for (const field of fields) {
    const path = field.startsWith("./") ? field.slice(2) : field;
    if (!path || seen.has(path)) continue;
    if (paths.length >= MAX_FILES) { limited = true; break; }
    seen.add(path);
    paths.push(path);
  }
  return { paths, limited };
}

/**
 * The paths that hold every word of `query`, case ignored, the best first:
 * the file name holds every word, then the file name starts with a word, then
 * the shorter path, then the path in sort order. `{ matches, total }`:
 * at most `limit` paths, and the number of paths that match.
 *
 * It runs at each key press over up to `MAX_FILES` paths, so it does not sort
 * them all: it groups them by rank and by length, and sorts only the groups it
 * shows. `lower` is `paths` in lowercase, when the caller keeps it.
 */
export function searchFiles(paths, query, limit = SHOWN, lower = null) {
  const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { matches: [], total: 0 };
  const groups = [[], [], [], []], count = words.length;
  let total = 0;
  // Plain loops: with `every` and closures, a search took about 2.5 times as long.
  next: for (let i = 0; i < paths.length; i++) {
    const path = lower ? lower[i] : paths[i].toLowerCase();
    for (let w = 0; w < count; w++) if (!path.includes(words[w])) continue next;
    const start = path.lastIndexOf("/") + 1;
    let inName = true, startsName = false;
    for (let w = 0; w < count; w++) {
      const at = path.indexOf(words[w], start);
      if (at < 0) inName = false;
      else if (at === start) startsName = true;
    }
    const rank = (inName ? 0 : 2) + (startsName ? 0 : 1);
    (groups[rank][path.length] ??= []).push(paths[i]);
    total++;
  }
  const matches = [];
  for (const byLength of groups) {
    for (let length = 0; length < byLength.length && matches.length < limit; length++) {
      const group = byLength[length];
      if (group) matches.push(...group.sort().slice(0, limit - matches.length));
    }
  }
  return { matches, total };
}
