// A lazy file browser for the focused pane's folder, with bounded read-only previews.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, ScrollHandle, InputState, Input } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, shared, setShared } from "herdr";
import { LANGUAGES, wordAt, localDefinitions, shownDefinitions, searchPatterns, rankDefinitions, parseGrep, column } from "./definitions.js";
import { SKIPPED, WALK, WALK_POWERSHELL, SHOWN, parsePaths, searchFiles } from "./search.js";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
// Where the focus is: the folder, and the tab and pane, which another tab in the same folder changes.
const focusKey = () => JSON.stringify([location(), focused()?.tab ?? null, focused()?.pane ?? null]);
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;
const extension = (path) => path?.includes(".") ? path.split(".").pop().toLowerCase() : "";
const lineStart = (text, line) => {
  let offset = 0;
  for (let i = 0; i < line && offset < text.length; i++) {
    const next = text.indexOf("\n", offset);
    if (next < 0) return text.length;
    offset = next + 1;
  }
  return offset;
};
const target = (match, word) => ({ file: match.path, line: match.line - 1, column: column(match.text, word), length: word.length });
const KINDS = { type: "type", function: "function", field: "field", local: "local" };
const markColor = (mark, t) => mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked;
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const PEEK_ROW = 26, PEEK_ROWS = 8;

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

// Every file under `root` for the search, as paths under it: `{ paths, limited }`.
// Git's files without the ignored ones, else a walk without build output. An
// empty Git list (a folder Git ignores) gets a walk too.
async function listFiles(root, on) {
  const git = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, on, timeout: 20000 }).catch(() => null);
  const listed = git?.code === 0 ? parsePaths(git.stdout) : null;
  if (listed?.paths.length) return listed;
  const windowsWalk = async () => {
    // As in `directory`: UTF-8 output, and curly single quotes doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { " + WALK_POWERSHELL + " } '" + root.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on, timeout: 20000 });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list the files of this folder");
    return parsePaths(r.stdout);
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsWalk();
  let r;
  try { r = await exec("sh", ["-c", WALK], { cwd: root, on, timeout: 20000 }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsWalk();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list the files of this folder");
  return parsePaths(r.stdout);
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    // Where Ctrl+click came from, for the back button.
    this.history = [];
    // The list of declarations that Ctrl+click opens over the code.
    this.peek = null; this.peekFocus = cx.focus_handle(); this.peekScroll = ScrollHandle.new();
    // Holds the keyboard while a jump loads another file: the code takes it only if it is still there.
    this.loadFocus = cx.focus_handle();
    // The search: the words typed, the files of the shown folder (`index`), what they match (`found`),
    // and the match that Enter opens (`at`). The query stays when the focus goes to another folder.
    this.query = ""; this.index = null; this.indexing = null; this.indexError = null; this.found = null; this.at = 0;
    this.foundScroll = ScrollHandle.new();
    this.search = InputState.new({ placeholder: "Search files" });
    this.search.on("change", (_e, cx) => {
      if (this.search.value() === this.query) return;
      this.query = this.search.value(); this.at = 0;
      this.foundScroll.scroll_to_item(0);
      this.find(cx);
    });
    this.search.on("submit", (_e, cx) => this.openFound(this.at, cx));
    this.search.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.search.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && JSON.stringify(this.where()) === context.key;
  }

  // Where the panel looks: the folder that Open in Files asked for, while the focus stays where it
  // was then, else the focused pane's folder.
  where() {
    const here = location();
    if (this.pin && focusKey() === this.pin.from) return { cwd: this.pin.cwd, on: this.pin.on, space: here.space };
    this.pin = null;
    return here;
  }

  // Open in Files (the menu mod) asks through shared "files.open": { folder, file, on, line, at }.
  // The first copy of the panel that sees a recent request shows it and clears it. The value is
  // persisted: without the clear, a restart or another Files block would show it again.
  openAsked(asked, cx) {
    this.asked = asked.at;
    setShared("files.open", null);
    if (typeof asked.folder !== "string" || !asked.folder || typeof asked.file !== "string" || !asked.file) return;
    this.pin = { cwd: asked.folder, on: typeof asked.on === "string" ? asked.on : null, from: focusKey() };
    this.refresh(cx);
    this.history = [];
    const line = Number.isInteger(asked.line) && asked.line > 0 ? asked.line - 1 : null;
    this.show(asked.file, cx, line === null ? null : { file: asked.file, line, column: 0, length: 0 });
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const here = this.where(), { cwd, on } = here, next = JSON.stringify(here);
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false; this.history = [];
      this.loading = false; this.index = null; this.indexError = null; this.found = null; this.at = 0;
      if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
        // The search follows the folder's changes with the tree.
        if (this.query.trim()) this.indexFiles(context, cx);
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx, at = null) {
    this.code?.release(); this.code = null; this.file = path; this.fileError = null; this.peek = null;
    if (!path || !cx) return;
    // The placeholder that tracks this handle draws in the next frame, so the keyboard does not fall elsewhere.
    if (at) this.loadFocus.focus();
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(under(root, path), { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = extension(path) || "txt";
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, boolean: t.ansi6, operator: t.ansi6 } });
        if (at) {
          // A click elsewhere during the load (a terminal) keeps the keyboard there.
          if (this.loadFocus.is_focused()) this.code.focus();
          this.reveal(this.code, at, cx, 80);
        }
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  open(path, cx) {
    this.history = [];
    this.show(path, cx);
  }

  back(cx) {
    const previous = this.history.pop();
    if (previous) this.go(previous, cx);
    else this.show(null);
    cx.notify();
  }

  // Shows `at` ({ file, line, column, length }, 0-based) and selects it.
  go(at, cx) {
    this.peek = null;
    if (at.file === this.file && this.code) {
      this.code.focus();
      this.reveal(this.code, at, cx);
    } else {
      this.show(at.file, cx, at);
    }
    cx.notify();
  }

  jump(from, at, cx) {
    this.history.push(from);
    if (this.history.length > 50) this.history.shift();
    this.go(at, cx);
  }

  // The editor scrolls only once it has drawn, and only as far as it must:
  // a point a screen below the target goes first, so the target lands near the top.
  reveal(state, { line, column, length }, cx, wait = 0) {
    cx.spawn(async cx => {
      if (wait) await cx.sleep(wait);
      if (this.code !== state) return;
      // A line past the end (Open in Files on lines removed at the end of a file) shows the last line.
      const text = state.value(), lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
      line = Math.min(line, Math.max(0, lines - 1));
      const start = Math.min(text.length, lineStart(text, line) + column);
      const rows = Math.max(1, Math.floor((this.codeHeight || 400) / (settings().font_size * 1.6)) - 3);
      const below = lineStart(text, line + rows);
      state.set_selected_range({ start: below, end: below });
      await cx.sleep(50);
      if (this.code === state) state.set_selected_range({ start, end: Math.min(text.length, start + length) });
    });
  }

  // Ctrl+click (Cmd+click on macOS) on a name in Java or Kotlin lists its declarations at the click.
  clicked(event, cx) {
    // A press on the list never reached the code: its caret is not where the pointer is.
    const onPeek = this.pressedPeek;
    this.pressedPeek = false;
    if (onPeek) return;
    const state = this.code, p = event.local_position, b = event.bounds, m = event.modifiers;
    if (!state || event.click_count !== 1 || !p || !b || p.x < 0 || p.y < 0 || p.x >= b.width || p.y >= b.height) return;
    if (!(window()?.platform === "macos" ? m.platform : m.control) || m.alt || m.shift) return;
    if (!LANGUAGES.has(extension(this.file))) return;
    const range = state.selected_range();
    // The list opens at the click, in the px the mod writes.
    const zoom = settings().zoom || 1;
    if (range.start === range.end) this.findDefinition(state, range.start, { x: p.x / zoom, y: p.y / zoom }, cx);
  }

  // Declarations in the shown file come first: then the other files are not searched.
  findDefinition(state, offset, anchor, cx) {
    const text = state.value(), at = wordAt(text, offset), file = this.file;
    this.peek = null;
    if (!at) return cx.notify();
    const lineOfClick = text.slice(0, at.start).split("\n").length - 1;
    const from = { file, line: lineOfClick, column: at.start - lineStart(text, lineOfClick), length: at.word.length };
    const peek = this.peek = { word: at.word, from, anchor, items: null, status: `Looking for ${at.word}…`, index: 0 };
    this.focusPeek(peek, cx);
    const local = shownDefinitions(localDefinitions(text, at));
    if (local.length) {
      const lines = text.split("\n");
      peek.items = local.slice(0, 50).map(d => ({ path: file, line: d.line + 1, text: lines[d.line], kind: d.kind,
        at: { file, line: d.line, column: d.column, length: at.word.length } }));
      peek.status = null;
      return cx.notify();
    }
    const context = this.context;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const found = rankDefinitions(await this.grep(searchPatterns(at.word), context), at, file);
        if (this.peek !== peek || this.file !== file || !this.current(context)) return;
        peek.items = found.slice(0, 50).map(m => ({ ...m, at: target(m, at.word) }));
        peek.status = found.length ? null : `No declaration of ${at.word} in this folder`;
      } catch (e) {
        if (this.peek === peek) peek.status = `Cannot search this folder: ${e}`;
      } finally { cx.notify(); }
    });
  }

  // The list takes the keyboard for the arrow keys, Enter and Escape. The
  // code's own handling of the click can take it back, so the list takes it
  // again once it has drawn (`peekView` marks it), within 1 s.
  focusPeek(peek, cx) {
    this.peekFocus.focus();
    cx.spawn(async cx => {
      for (let tries = 0; tries < 50 && this.peek === peek; tries++) {
        await cx.sleep(20);
        if (this.peek === peek && this.peekDrawn === peek) { this.peekFocus.focus(); return; }
      }
    });
  }

  closePeek(cx) {
    this.peek = null;
    this.code?.focus();
    cx.notify();
  }

  choose(index, cx) {
    const peek = this.peek, item = peek?.items?.[index];
    if (item) this.jump(peek.from, item.at, cx);
  }

  peekKey(e, cx) {
    const peek = this.peek, count = peek?.items?.length ?? 0;
    if (!peek) return;
    if (e.key === "escape") this.closePeek(cx);
    else if (e.key === "enter") this.choose(peek.index, cx);
    else if ((e.key === "down" || e.key === "up") && count) {
      peek.index = (peek.index + (e.key === "down" ? 1 : count - 1)) % count;
      this.peekScroll.scroll_to_item(peek.index);
      cx.notify();
    } else return;
    cx.stop_propagation();
  }

  // Lines that may declare a name, in the Java and Kotlin files under the shown folder.
  async grep(patterns, { cwd, on }) {
    const expressions = patterns.flatMap(p => ["-e", p]), globs = ["*.java", "*.kt", "*.kts"];
    const git = await exec("git", ["--no-optional-locks", "grep", "-n", "-I", "--null", "--untracked", "--no-color", "-E", ...expressions, "--", ...globs], { cwd, on, timeout: 20000 }).catch(() => null);
    if (git?.code === 0) return parseGrep(git.stdout);
    if (git?.code === 1 && !git.stderr.trim()) return [];
    // Not a Git folder: grep it, without build output.
    const r = await exec("grep", ["-rnIE", "--null", ...globs.map(g => `--include=${g}`), ...SKIPPED.map(d => `--exclude-dir=${d}`), ...expressions, "."], { cwd, on, timeout: 20000 });
    if (r.code > 1) throw new Error(r.stderr.trim() || "grep failed");
    return parseGrep(r.stdout);
  }

  // A small list over the code, below the clicked line, or above it when the
  // code ends too soon: each declaration's file, line, code and kind.
  peekView(t) {
    const peek = this.peek, items = peek.items ?? [], font = settings();
    this.peekDrawn = peek;
    const codeWidth = this.codeWidth || 600, codeHeight = this.codeHeight || 400;
    const width = Math.max(120, Math.min(560, codeWidth - 16));
    const height = 32 + Math.min(Math.max(items.length, 1), PEEK_ROWS) * PEEK_ROW;
    const gap = font.font_size * 0.9;
    const below = peek.anchor.y + gap, above = peek.anchor.y - gap - height;
    const top = below + height <= codeHeight - 8 || above < 8 ? below : above;
    const left = Math.max(8, Math.min(peek.anchor.x - 16, codeWidth - width - 8));
    const title = peek.status ?? `${items.length} ${items.length === 1 ? "declaration" : "declarations"} of ${peek.word}`;
    return v_flex().id("files-peek").absolute().top(top).left(left).w(width).py(4)
      .rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md().text_size(12).text_color(t.foreground)
      .track_focus(this.peekFocus)
      .on_key_down((e, cx) => this.peekKey(e, cx))
      // A press on the list stays on the list; a press anywhere else closes it.
      .on_mouse_down("left", (_e, cx) => { this.pressedPeek = true; cx.stop_propagation(); })
      // The wheel over a short list would scroll the code under it.
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .on_mouse_down_out((_e, cx) => { this.pressedPeek = false; if (this.peek === peek) { this.peek = null; cx.notify(); } })
      .child(h_flex().h(24).flex_none().pl(10).pr(4).gap(8).items_center().text_size(11).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(title))
        .child(div().id("files-peek-close").px(6).rounded(4).cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.closePeek(cx)).child("×")))
      .child(v_flex().id("files-peek-list").max_h(PEEK_ROWS * PEEK_ROW).overflow_y_scrollbar().track_scroll(this.peekScroll)
        .children(items.map((m, i) => h_flex().id(`files-peek-${i}`).h(PEEK_ROW).flex_none().px(10).gap(10).items_center().cursor_pointer()
          .when(i === peek.index, el => el.bg(t.selected))
          .hover(s => s.bg(t.hover))
          .on_click((_e, cx) => this.choose(i, cx))
          .child(div().flex_none().max_w(width * 0.4).truncate().child(`${m.path.split(/[\\/]/).pop()}:${m.line}`))
          .child(div().flex_1().min_w(0).truncate().font_family(font.font_family).text_color(t.muted).child(m.text.trim()))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(KINDS[m.kind] ?? "")))));
  }

  // The files that the search shows. The first search in a folder lists its files first.
  find(cx) {
    const context = this.context;
    if (!this.query.trim() || !context?.cwd) this.found = null;
    else if (this.index?.key === context.key) this.match();
    else this.indexFiles(context, cx);
    cx.notify();
  }

  match() {
    this.found = searchFiles(this.index.paths, this.query, SHOWN, this.index.lower);
    this.at = Math.min(this.at, Math.max(0, this.found.matches.length - 1));
  }

  // Lists the files of the shown folder again. The last list stays in use until the new one is ready.
  // Git still lists the files deleted from the working tree: the marks of the last refresh drop them.
  indexFiles(context, cx) {
    if (this.indexing === context) return;
    this.indexing = context;
    cx.spawn(async cx => {
      try {
        const listed = await listFiles(context.cwd, context.on);
        if (!this.current(context)) return;
        const deleted = Object.values(this.marks).includes("D");
        const paths = deleted ? listed.paths.filter(path => this.marks[under(this.root, path)] !== "D") : listed.paths;
        this.index = { key: context.key, paths, lower: paths.map(path => path.toLowerCase()), limited: listed.limited };
        this.indexError = null;
      } catch (e) { if (this.current(context)) this.indexError = String(e); }
      finally {
        if (this.indexing === context) this.indexing = null;
        if (this.context === context) {
          if (this.query.trim() && this.index?.key === context.key) this.match();
          cx.notify();
        }
      }
    });
  }

  openFound(index, cx) {
    const path = this.found?.matches[index];
    if (path) this.open(path, cx);
    cx.notify();
  }

  clearSearch(cx) {
    this.query = ""; this.found = null; this.at = 0;
    this.search.set_value("");
    cx.notify();
  }

  // In the field, Up and Down choose a match, Enter opens it, and Escape empties the field.
  searchKey(e, cx) {
    const count = this.found?.matches.length ?? 0;
    if (e.key === "escape" && this.query) this.clearSearch(cx);
    else if ((e.key === "down" || e.key === "up") && count) {
      this.at = (this.at + (e.key === "down" ? 1 : count - 1)) % count;
      this.foundScroll.scroll_to_item(this.at);
      cx.notify();
    } else return;
    cx.stop_propagation();
  }

  searchBar(t) {
    return h_flex().id("files-search").flex_none().px(6).pt(6).items_center()
      .on_key_down((e, cx) => this.searchKey(e, cx))
      // A press anywhere in the box, the icon included, puts the keyboard in the field.
      .child(h_flex().id("files-search-box").flex_1().min_w(0).h(28).pl(8).pr(4).gap(6).items_center().rounded(7).border_1()
        .border_color(this.typing ? t.accent : t.border).bg(t.background).cursor_text()
        .on_mouse_down("left", () => this.search.focus())
        .child(svg("mods/files/search.svg").size(13).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).h_full().child(Input.new(this.search).h_full().text_size(12.5).text_color(t.foreground)))
        .when(Boolean(this.query), el => el.child(div().id("files-search-clear").px(5).rounded(4).flex_none().cursor_pointer().text_color(t.dim)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.clearSearch(cx)).child("×"))));
  }

  // The matches, the best first: each file's name, its folder and its Git mark.
  foundView(t) {
    const found = this.found, matches = found?.matches ?? [];
    const note = !this.root ? "No folder"
      : !this.index ? this.indexError || "Searching…"
      : !found?.total ? "No file matches"
      : found.total > matches.length ? `${matches.length} of ${thousands(found.total)} matches · type more to narrow` : null;
    return v_flex().id("files-found").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.foundScroll).p(6)
      .children(matches.map((path, i) => {
        const slash = path.lastIndexOf("/"), mark = this.marks[under(this.root, path)];
        return h_flex().id(`files-found-${i}`).h(28).flex_none().px(8).gap(7).items_center().rounded(7).cursor_pointer()
          .when(i === this.at, el => el.bg(t.selected))
          .hover(s => s.bg(t.hover))
          .on_click((_e, cx) => this.openFound(i, cx))
          .child(svg("mods/files/file.svg").size(14).flex_none().text_color(t.muted))
          .child(div().flex_initial().min_w(0).truncate().child(path.slice(slash + 1)))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(slash < 0 ? "" : path.slice(0, slash)))
          .when(Boolean(mark), el => el.child(div().flex_none().text_size(11).text_color(markColor(mark, t)).child(mark)));
      }))
      .when(Boolean(note), el => el.child(div().p(8).text_size(12).text_color(t.dim).child(note)))
      .when(Boolean(this.index?.limited), el => el.child(div().p(8).text_size(11).text_color(t.dim).child("Too many files: the search covers only part of this folder")));
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)];
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : this.open(path, cx))
        .child(entry.dir ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(markColor(mark, t)).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  render(cx) {
    const asked = shared("files.open");
    if (asked && typeof asked === "object" && asked.at !== this.asked && Date.now() - asked.at < 10000) this.openAsked(asked, cx);
    if (JSON.stringify(this.where()) !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true;
    return v_flex().id("files").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => this.back(cx)).child("←")))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? "")))
      .when(!this.file, el => el.child(this.searchBar(t)).child(this.query.trim() ? this.foundView(t) : v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file), el => el.child(this.code
        ? div().id("files-code").relative().w_full().flex_1().min_h(0).flex().flex_col()
          .on_size_change(size => { const zoom = settings().zoom || 1; this.codeWidth = size.width / zoom; this.codeHeight = size.height / zoom; })
          .on_window_mouse_up("left", (e, cx) => this.clicked(e, cx))
          .child(Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0))
          // The list stays where it opened, so it closes when the code scrolls under it. This layer
          // sees the wheel before the code does and lets it through; the mouse goes through too.
          .when(Boolean(this.peek), el => el.child(div().id("files-peek-wheel").absolute().inset_0()
            .on_scroll_wheel((_e, cx) => { if (this.peek) this.closePeek(cx); })))
          .when(Boolean(this.peek), el => el.child(this.peekView(t)))
        : div().id("files-loading").p(12).text_color(t.dim).track_focus(this.loadFocus).child(this.fileError || "Loading file…")));
  }
}
