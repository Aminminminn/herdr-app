import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { spaces, exec, readTextFile, writeTextFile, watchFolder, knownAgents, theme, settings, window, props, run, openOverlay } from "herdr";
import { languageOf, tokenize } from "./syntax.js";
import { READ, diffRows, numberOn, fileLineOf, wrapText, changedFiles, fileTree, treeOrder, foldersOf, filterFiles, fileTypes, parseCommits, placeComments, reviewName, readReview, reviewText, nextId, where, reviewMessage, agentChoices } from "./review.js";

// A branch's changes since its base, with comments on lines for an agent to address.
// The comments live in <git common dir>/herdr-review/<branch>.json, where the agent answers.

// A virtual list takes at most 10000 item heights: the diff keeps room for its comments.
const MAX_FILES = 1000, MAX_COMMITS = 500, MAX_ROWS = 9000, MAX_ITEMS = 10000, CODE_LINES = 20;
// The diff and the file list draw only their visible items, so each item's height is known in advance:
// code lines break at a character count (a generous monospace width), comment text at spaces.
const rowHeight = (size) => Math.ceil(size * 1.7), charWidth = (size) => size * 0.64, textWidth = (size) => size * 0.56;
const TREE_INDENT = 14, SIDE_ROW = 28, NOTE_ROW = 46, CARD_HEAD = 20, CARD_LINE = 19, REPLY_HEAD = 16, CARD_MAX = 30, REPLY_MAX = 10;
const message = (e) => String(e?.message ?? e).trim();
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const fileColor = (t, status) => status === "A" ? t.ansi2 : status === "D" || status === "U" ? t.ansi1 : t.blocked;
const viewedMark = (file) => `${file.fresh ? "new" : file.add}/${file.del}`;
// The types hidden in every review tab, as the filter menu saved them.
function hiddenTypes() {
  try {
    const saved = JSON.parse(localStorage.getItem("hidden-types") ?? "[]");
    return Array.isArray(saved) ? saved.filter((type) => typeof type === "string") : [];
  } catch { return []; }
}
const BUSY = "Add or cancel the comment you are writing first.";
const ORDER = { open: 0, addressed: 1, resolved: 2 };

export default class Review extends View {
  init(_props, cx) {
    const p = props() ?? {}, active = spaces().find((s) => s.active);
    // The tab reviews the folder it was opened for, else the folder of the space that shows it first.
    const space = typeof p.space === "string" ? spaces().find((s) => s.id === p.space) ?? active : active;
    this.space = space?.id ?? null;
    this.folder = typeof p.folder === "string" && p.folder ? p.folder : space?.folder || null;
    this.on = space?.machine ?? null;
    this.mac = window()?.platform === "macos";
    this.repo = null; this.base = null; this.range = []; this.path = null;
    // The commit reviewed alone (its full hash), or null for every change since the base; the branch's commits, newest first.
    this.commit = null; this.commits = []; this.commitsClosedAt = 0;
    this.files = []; this.open = null; this.rows = []; this.rowsKey = null; this.fileNote = null; this.gutter = 3;
    this.tokens = null; this.selected = null; this.shiftDown = false; this.diffWidth = 0; this.docRev = 0; this.layout = null;
    this.doc = null; this.docText = null; this.docError = null; this.writing = Promise.resolve(); this.writes = 0; this.saving = 0;
    this.composer = null; this.picker = null; this.refs = []; this.choices = []; this.target = null; this.reveal = null;
    this.note = null; this.error = null; this.loading = false; this.sending = false; this.away = false;
    this.pollAt = 0; this.dirtyAt = 0; this.gen = 0; this.detected = new Map();
    this.scope = localStorage.getItem("scope") === "committed" ? "committed" : "all";
    this.handle = cx.focus_handle();
    this.diffScroll = VirtualListScrollHandle.new();
    this.sideScroll = VirtualListScrollHandle.new();
    // The folders closed in the file tree, by path; the tree's rows are built again only when these or the files change.
    this.collapsed = new Set(); this.tree = null; this.treeKey = null;
    // The file filter: words to find in the paths, and the types (".lock") hidden in every review tab.
    // A search has its own closed folders, so that it starts with every folder open.
    this.query = ""; this.searchCollapsed = new Set(); this.hidden = new Set(hiddenTypes()); this.visible = []; this.visibleKey = null;
    this.typesClosedAt = 0;
    this.search = InputState.new({ placeholder: "Filter files" });
    this.search.on("change", (_e, cx) => {
      if (this.search.value() === this.query) return;
      this.query = this.search.value(); this.searchCollapsed = new Set();
      cx.notify();
    });
    this.text = TextareaState.new({ placeholder: `Comment for the agent. ${this.mac ? "⌘Enter" : "Ctrl+Enter"} adds it, Escape cancels.`, rows: 3 });
    this.text.set_auto_grow(3, 14);
    this.text.on("submit", (e, cx) => {
      if (!e.secondary) return;
      // Ctrl+Enter also typed a newline at the cursor: it is not part of the comment.
      const value = this.text.value(), at = this.text.selected_range().start;
      if (value[at - 1] === "\n") this.text.set_value(value.slice(0, at - 1) + value.slice(at));
      this.saveComment(cx);
    });
    this.summary = InputState.new({ placeholder: "Overall comment for the agent (optional)" });
    this.summaryText = "";
    this.summary.on("change", (_e, cx) => {
      const had = Boolean(this.summaryText.trim());
      this.summaryText = this.summary.value();
      if (had !== Boolean(this.summaryText.trim())) cx.notify();
    });
    this.summary.on("focus", () => { this.summaryFocused = true; });
    this.summary.on("blur", (_e, cx) => { this.summaryFocused = false; this.saveSummary(cx); });
    this.summary.on("submit", (_e, cx) => this.saveSummary(cx));
    this.commitInput = InputState.new({ placeholder: "Filter by hash, message or author" });
    this.commitInput.on("change", (_e, cx) => cx.notify());
    this.baseInput = InputState.new({ placeholder: "Branch, tag or commit" });
    this.baseInput.on("change", (_e, cx) => cx.notify());
    this.baseInput.on("submit", (_e, cx) => this.setBase(this.baseInput.value().trim(), cx));
    this.refresh(cx);
    cx.timer.every(1500, (cx) => this.tick(cx));
  }

  gitIn(root, on) {
    const git = (args) => exec("git", [...READ, ...args], { cwd: root, on, timeout: 60000 });
    git.ok = async (args) => {
      const r = await git(args);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `git ${args[0]} failed`);
      return r.stdout;
    };
    return git;
  }

  // A full refresh every 10 seconds (longer after a slow one), soon after a change in the folder,
  // and when the window comes back. The review file alone is read more often: the agent writes there.
  // Nothing runs while the window is not on screen; a window without the focus still shows replies.
  tick(cx) {
    const w = window(), shown = !w || w.visible !== false;
    const back = shown && this.away;
    this.away = !shown;
    if (!shown || this.loading) return;
    const now = Date.now();
    if (back || (this.dirtyAt && now >= this.dirtyAt) || now >= this.pollAt) this.refresh(cx);
    else if (this.path && this.repo && !this.repo.on) this.reloadReview(cx);
  }

  watch(root, cx) {
    if (this.on || this.watching === root) return;
    this.watchCall?.cancel();
    this.watching = root;
    cx.spawn(async () => {
      try {
        while (this.watching === root) {
          this.watchCall = watchFolder(root);
          const paths = await this.watchCall;
          if (paths.length && this.watching === root) this.dirtyAt = Date.now() + 300;
        }
      } catch {
        if (this.watching === root) this.watching = null;
      }
    });
  }

  refresh(cx) {
    if (this.loading) { this.again = true; return; }
    this.loading = true; this.again = false; this.dirtyAt = 0;
    const started = Date.now(), gen = ++this.gen, before = this.signature();
    cx.spawn(async (cx) => {
      try {
        await this.load(gen, cx);
        if (gen === this.gen) this.error = null;
      } catch (e) {
        if (gen === this.gen) { this.error = message(e); this.errorBase = Boolean(e?.base); this.files = []; this.rows = []; this.rowsKey = null; }
      } finally {
        this.loading = false;
        this.pollAt = Date.now() + Math.max(10000, 5 * (Date.now() - started));
        if (this.signature() !== before || !this.drawn) { this.drawn = true; cx.notify(); }
        if (this.again) this.refresh(cx);
      }
    });
  }

  signature() {
    return JSON.stringify([this.repo, this.base, this.commit, this.commits, this.error, this.files, this.open, this.rowsKey, this.fileNote, this.docText, this.docError]);
  }

  async load(gen, cx) {
    const folder = this.folder, on = this.on;
    if (!folder) throw new Error("This space has no folder. Open the review from a terminal in a git repository.");
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
    if (top.code !== 0) throw new Error(`Not a git repository: ${folder}`);
    const root = top.stdout.trim(), git = this.gitIn(root, on);
    const common = (await git.ok(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    const head = (await git(["rev-parse", "-q", "--verify", "HEAD"])).stdout.trim();
    if (!head) throw new Error("This repository has no commit yet.");
    const symbolic = await git(["symbolic-ref", "-q", "--short", "HEAD"]);
    const branch = symbolic.code === 0 ? symbolic.stdout.trim() : null;
    const path = `${common}/herdr-review/${reviewName(branch, head)}.json`;
    if (gen !== this.gen) return;
    if (path !== this.path) {
      // Another repository or branch: another review.
      this.path = path; this.doc = null; this.docText = null; this.docError = null;
      this.composer = null; this.selected = null; this.open = null; this.rows = []; this.rowsKey = null; this.target = null; this.commit = null;
      this.summary.set_value(""); this.summaryText = "";
    }
    this.repo = { root, on, branch, head, name: branch ?? `detached at ${head.slice(0, 7)}` };
    this.watch(root, cx);
    const writes = this.writes, text = await readTextFile(path, { on });
    if (gen !== this.gen) return;
    // A read during a write of ours may be older than the review shown.
    if (!this.doc || (text !== this.docText && !this.saving && writes === this.writes)) this.takeReview(text);

    let base = this.doc?.base ?? this.detected.get(path);
    if (!base) {
      base = await this.detectBase(git, branch);
      if (base) this.detected.set(path, base);
    }
    if (gen !== this.gen) return;
    this.base = base;
    if (!base) throw Object.assign(new Error("Pick a base to compare with: the branch, tag or commit this branch started from."), { base: true });
    const mergeBase = await git(["merge-base", base, "HEAD"]);
    if (mergeBase.code !== 0) throw Object.assign(new Error(`Cannot compare with ${base}: no such branch, tag or commit, or no shared history. Pick another base.`), { base: true });
    const since = mergeBase.stdout.trim();
    const log = await git(["log", "--no-color", "-n", String(MAX_COMMITS), "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ar%x1e", `${since}..HEAD`]);
    if (gen !== this.gen) return;
    this.commits = log.code === 0 ? parseCommits(log.stdout) : [];
    // A commit no longer on the branch (a rebase, a reset): back to every change.
    if (this.commit && !this.commits.some((c) => c.sha === this.commit)) {
      this.commit = null;
      this.note = { text: "The commit you reviewed is no longer on this branch: the tab shows every change again." };
    }
    // One commit: its changes against its first parent, without the working tree.
    const commit = this.commit;
    const range = commit ? [`${commit}^`, commit] : this.scope === "committed" ? [since, "HEAD"] : [since];
    const numstat = await git.ok(["diff", "--numstat", "-z", "--no-renames", ...range, "--"]);
    const names = await git.ok(["diff", "--name-status", "-z", "--no-renames", ...range, "--"]);
    const untracked = !commit && this.scope === "all" ? (await git.ok(["ls-files", "--others", "--exclude-standard", "-z"])).split("\0") : [];
    if (gen !== this.gen || commit !== this.commit) return;
    const files = changedFiles(numstat, names, untracked);
    this.limited = files.length > MAX_FILES;
    this.files = treeOrder(files.slice(0, MAX_FILES));
    this.range = range;
    if (!this.files.some((f) => f.path === this.open)) {
      this.open = (this.visibleFiles()[0] ?? this.files[0])?.path ?? null;
      this.diffScroll.scroll_to_item(0);
    }
    await this.loadFile(gen, cx);
  }

  // The closest of the usual base branches (the fewest commits since it), else the last tag.
  async detectBase(git, branch) {
    const names = [];
    const origin = await git(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
    if (origin.code === 0) names.push(origin.stdout.trim());
    names.push("origin/main", "origin/master", "origin/develop", "main", "master", "develop", "trunk");
    const upstream = await git(["rev-parse", "-q", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
    if (upstream.code === 0) names.push(upstream.stdout.trim());
    let best = null;
    for (const name of new Set(names)) {
      if (!name || name === branch) continue;
      if ((await git(["rev-parse", "-q", "--verify", `${name}^{commit}`])).code !== 0) continue;
      const mergeBase = await git(["merge-base", name, "HEAD"]);
      if (mergeBase.code !== 0) continue;
      const count = Number((await git(["rev-list", "--count", `${mergeBase.stdout.trim()}..HEAD`])).stdout.trim());
      if (Number.isFinite(count) && (!best || count < best.count)) best = { name, count };
    }
    if (best) return best.name;
    const tag = await git(["describe", "--tags", "--abbrev=0", "HEAD"]);
    return tag.code === 0 ? tag.stdout.trim() || null : null;
  }

  async loadFile(gen, cx) {
    const repo = this.repo, file = this.files.find((f) => f.path === this.open);
    let rows = [], note = null, key = "", cut = 0;
    if (!repo || !file) { /* nothing to show */ }
    else if (file.fresh) {
      const text = await readTextFile(`${repo.root}/${file.path}`, { on: repo.on }).catch(() => null);
      if (text === null) note = "Cannot show this file: it is binary, larger than 1 MiB, or unreadable.";
      else if (!text) note = "Empty file.";
      else if (text.includes("\0")) note = "Binary file.";
      else {
        const lines = text.replace(/\n$/, "").split("\n");
        file.add = text ? lines.length : 0;
        key = text;
        rows = diffRows([`@@ -0,0 +1,${lines.length} @@`, ...lines.slice(0, MAX_ROWS).map((l) => `+${l}`)]);
        cut = Math.max(0, lines.length - MAX_ROWS);
      }
    } else if (file.binary) note = "Binary file changed.";
    else {
      const diff = await this.gitIn(repo.root, repo.on).ok(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U3", ...this.range, "--", file.path]);
      const lines = diff.replace(/\n$/, "").split("\n"), first = lines.findIndex((l) => l.startsWith("@@"));
      if (first < 0) note = "No change in the text: only the mode or the file type changed.";
      else {
        key = diff;
        rows = diffRows(lines.slice(first, first + MAX_ROWS).map((l) => l.length > 3000 ? `${l.slice(0, 3000)} … (line cut)` : l));
        cut = Math.max(0, lines.length - first - MAX_ROWS);
      }
    }
    if (gen !== this.gen || file?.path !== this.open) return;
    if (key === this.rowsKey && note === this.fileNote) return;
    this.rows = rows; this.rowsKey = key; this.fileNote = note; this.rowsCut = cut;
    this.highlight(file?.path, cx);
    this.gutter = Math.max(3, String(rows.reduce((n, r) => Math.max(n, r.old ?? 0, r.new ?? 0), 0)).length);
  }

  // Colors come after the rows, in slices of about 100 ms, so a long diff never holds the window.
  // Each side of the diff carries its own state from line to line (a comment or a string left open).
  highlight(path, cx) {
    const rows = this.rows, language = languageOf(path);
    this.tokens = null;
    if (!language || !rows.length) return;
    const tokens = this.tokens = new Array(rows.length);
    cx.spawn(async (cx) => {
      let old = null, now = null, i = 0;
      while (i < rows.length && rows === this.rows) {
        const until = Date.now() + 100;
        for (; i < rows.length && (i % 50 || Date.now() < until); i++) {
          const row = rows[i];
          if (row.kind === "@") { old = now = null; continue; }
          if (!row.kind) continue;
          const r = tokenize(row.text, language, row.kind === "-" ? old : now);
          tokens[i] = r.tokens;
          if (row.kind === " ") old = old === now ? r.state : tokenize(row.text, language, old).state;
          if (row.kind === "-") old = r.state;
          else now = r.state;
        }
        if (rows !== this.rows) return;
        cx.notify();
        if (i < rows.length) await new Promise((resolve) => cx.timer.after(0, () => resolve()));
      }
    });
  }

  takeReview(text) {
    try {
      this.doc = readReview(text, this.repo?.branch ?? "HEAD");
      this.docError = null;
    } catch (e) {
      this.docError = `The review file is not valid (${message(e)}). Fix it or delete it: ${this.path}`;
      this.doc ??= readReview(null, this.repo?.branch ?? "HEAD");
    }
    this.docText = text;
    this.docRev++;
    if (!this.summaryFocused && this.summaryText !== this.doc.summary) { this.summary.set_value(this.doc.summary); this.summaryText = this.doc.summary; }
  }

  reloadReview(cx) {
    const path = this.path, writes = this.writes;
    if (this.saving) return;
    cx.spawn(async (cx) => {
      const text = await readTextFile(path).catch(() => undefined);
      if (text === undefined || path !== this.path || text === this.docText || this.loading || this.saving || writes !== this.writes) return;
      this.takeReview(text);
      cx.notify();
    });
  }

  // Applies a change at once, then to the file's latest text, so what the agent wrote meanwhile stays.
  change(edit, cx) {
    if (!this.doc || !this.path || !this.repo) return false;
    if (this.docError) { this.note = { error: true, text: this.docError }; cx.notify(); return false; }
    const path = this.path, on = this.repo.on, branch = this.repo.branch ?? "HEAD", previous = this.writing;
    edit(this.doc);
    this.docRev++;
    this.writes++; this.saving++;
    let done;
    this.writing = new Promise((resolve) => { done = resolve; });
    cx.spawn(async (cx) => {
      await previous;
      try {
        for (let attempt = 1; ; attempt++) {
          const latest = await readTextFile(path, { on });
          const doc = readReview(latest, branch);
          edit(doc);
          const text = reviewText(doc);
          try {
            await this.write(path, text, latest, on);
            // A later change waits behind this one: the shown review already has it.
            if (path === this.path && this.saving === 1) { this.doc = doc; this.docText = text; this.docRev++; }
            break;
          } catch (e) {
            if (attempt >= 3) throw e;
          }
        }
      } catch (e) {
        // The next read shows the file again, without the change that was not saved.
        if (path === this.path) { this.note = { error: true, text: `Cannot save the review: ${message(e)}` }; this.docText = null; }
      } finally {
        this.saving--;
        done();
        cx.notify();
      }
    });
    cx.notify();
    return true;
  }

  // writeTextFile writes on this computer only: a review on another machine goes through its shell.
  async write(path, text, expected, on) {
    if (!on) return writeTextFile(path, text, expected);
    const r = await exec("sh", ["-c", 'mkdir -p "$(dirname "$1")" && printf %s "$2" > "$1.tmp" && mv -f "$1.tmp" "$1"', "sh", path, text], { on });
    if (r.code !== 0) throw new Error(r.stderr.trim() || "the write failed");
  }

  // The right-click menu of a file: Open in Files shows it in the Files panel, at `line` (1-based,
  // as in the reviewed version) when given. A file that the review shows as deleted has nothing to
  // show. A comment's file can be missing from the list (the agent reverted it, or another commit
  // is shown): it opens as the working tree has it.
  fileMenu(path, line) {
    if (!this.repo || !path || this.files.find((f) => f.path === path)?.status === "D") return;
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 60, props: { tab: "file", target: { folder: this.repo.root, file: path, on: this.repo.on, line } } });
  }

  // The menu of a comment (key "c:<id>", in the list or under its line): its file, at its line
  // when the comment is on the branch's side.
  commentMenu(key) {
    const c = key.startsWith("c:") ? this.doc?.comments.find((o) => o.id === key.slice(2)) : null;
    if (c) this.fileMenu(c.file, c.side === "new" ? c.line : null);
  }

  // `reveal`: a comment to show, from the list of comments. `follow`: the file list scrolls to the file,
  // when the tab picks it (a click in the file list leaves the list where it is).
  select(path, cx, reveal = null, follow = Boolean(reveal)) {
    const busy = this.composer && this.text.value().trim();
    if (busy && (this.composer.file !== path || reveal)) { this.note = { text: BUSY }; cx.notify(); return; }
    if (this.composer?.file !== path || reveal) this.composer = null;
    this.reveal = reveal;
    if (follow) {
      const closed = this.closedFolders();
      for (const folder of foldersOf(this.visibleFiles(), path)) closed.delete(folder);
      const at = this.treeRows().findIndex((row) => row.path === path && !row.dir);
      if (at >= 0) this.sideScroll.scroll_to_item(at + 1, "center");
    }
    if (reveal) this.selected = reveal;
    else if (this.selectedComment()?.file !== path) this.selected = null;
    this.picker = null;
    if (path !== this.open) {
      this.open = path; this.rows = []; this.rowsKey = null; this.fileNote = null;
      this.diffScroll.scroll_to_item(0);
      const gen = ++this.gen;
      cx.spawn(async (cx) => {
        try { await this.loadFile(gen, cx); }
        catch (e) { if (gen === this.gen && this.open === path) this.fileNote = `Cannot show this diff: ${message(e)}`; }
        cx.notify();
      });
    }
    cx.notify();
  }

  // The files the filter shows, in the tree's order. Next, Prev and Viewed go through these.
  visibleFiles() {
    const key = [this.files, this.query, [...this.hidden].join("\n")];
    if (!this.visibleKey || key.some((part, i) => part !== this.visibleKey[i])) {
      this.visible = filterFiles(this.files, this.query, this.hidden);
      this.visibleKey = key;
    }
    return this.visible;
  }

  closedFolders() { return this.query.trim() ? this.searchCollapsed : this.collapsed; }

  treeRows() {
    const closed = this.closedFolders(), key = [this.visibleFiles(), closed, [...closed].join("\n")];
    if (!this.treeKey || key.some((part, i) => part !== this.treeKey[i])) {
      this.tree = fileTree(key[0], closed);
      this.treeKey = key;
    }
    return this.tree;
  }

  toggleFolder(path, cx) {
    const closed = this.closedFolders();
    if (!closed.delete(path)) closed.add(path);
    cx.notify();
  }

  // From a file the filter hides, Next goes to the first file shown.
  step(by, cx) {
    const files = this.visibleFiles(), i = files.findIndex((f) => f.path === this.open);
    const next = i < 0 ? (by > 0 ? files[0] : null) : files[i + by];
    if (next) this.select(next.path, cx, null, true);
  }

  clearSearch(cx) {
    this.search.set_value("");
    this.query = ""; this.searchCollapsed = new Set();
    cx.notify();
  }

  // The menu closes on any press outside it, the Types button's too: that press only closes it.
  openTypes(cx) {
    if (this.picker === "types" || Date.now() - this.typesClosedAt < 400) { this.picker = null; cx.notify(); return; }
    this.picker = "types";
    cx.notify();
  }

  toggleType(type, cx) {
    if (!this.hidden.delete(type)) this.hidden.add(type);
    localStorage.setItem("hidden-types", JSON.stringify([...this.hidden]));
    cx.notify();
  }

  // Shows the types of this change again; types hidden for other repositories stay hidden.
  showAllTypes(cx) {
    for (const { type } of fileTypes(this.files)) this.hidden.delete(type);
    localStorage.setItem("hidden-types", JSON.stringify([...this.hidden]));
    cx.notify();
  }

  clickLine(side, line, shift, cx) {
    const c = this.composer;
    this.picker = null;
    if (shift && c && !c.id && c.file === this.open && c.side === side) {
      c.line = Math.min(c.anchor, line); c.end = Math.max(c.anchor, line);
      cx.notify();
      return;
    }
    if (c && c.file === this.open && c.side === side && line >= c.line && line <= c.end) { this.text.focus(); return; }
    if (c && this.text.value().trim()) { this.note = { text: BUSY }; cx.notify(); return; }
    this.composer = { file: this.open, side, line, end: line, anchor: line, id: null };
    this.selected = null; this.note = null;
    this.text.set_value("");
    this.text.focus();
    cx.notify();
  }

  selectedComment() {
    return this.selected ? this.doc?.comments.find((o) => o.id === this.selected) ?? null : null;
  }

  // A click on a comment shows it under the diff, with what can be done to it.
  openComment(id, cx) {
    if (this.composer?.id === id) return;
    if (this.composer && this.text.value().trim()) { this.note = { text: BUSY }; cx.notify(); return; }
    this.composer = null;
    this.selected = this.selected === id ? null : id;
    cx.notify();
  }

  // A click in the diff: a line opens the comment box (Shift extends its range), a comment opens it.
  clickItem(key, cx) {
    if (key.startsWith("c:")) { this.openComment(key.slice(2), cx); return; }
    const row = key.startsWith("r:") ? this.rows[Number(key.slice(2))] : null;
    if (!row || row.kind === "@" || !row.kind) return;
    const side = row.kind === "-" ? "old" : "new";
    this.clickLine(side, numberOn(row, side), this.shiftDown, cx);
  }

  editComment(id, cx) {
    const comment = this.doc?.comments.find((o) => o.id === id);
    if (!comment) return;
    if (this.composer && this.composer.id !== id && this.text.value().trim()) { this.note = { text: BUSY }; cx.notify(); return; }
    const placed = comment.file === this.open ? this.layout?.placed.get(id) : null;
    const line = placed?.line ?? comment.line, end = placed?.end_line ?? comment.end_line;
    this.composer = { file: comment.file, side: comment.side, line, end, anchor: line, id };
    this.selected = null;
    this.text.set_value(comment.body);
    this.text.focus();
    cx.notify();
  }

  // After an edit, the comment shows again.
  cancelComment(cx) {
    this.selected = this.composer?.id ?? null;
    this.composer = null;
    this.text.set_value("");
    this.handle.focus();
    cx.notify();
  }

  saveComment(cx) {
    const c = this.composer, body = this.text.value().trim();
    if (!c || !body) return;
    let saved;
    if (c.id) {
      const id = c.id, now = new Date().toISOString();
      saved = this.change((doc) => {
        const comment = doc.comments.find((o) => o.id === id);
        if (comment && comment.body !== body) Object.assign(comment, { body, sent: null, updated: now });
      }, cx);
    } else {
      const code = this.rows.filter((r) => { const n = numberOn(r, c.side); return n !== undefined && n >= c.line && n <= c.end; }).map((r) => r.raw).slice(0, CODE_LINES);
      const comment = {
        file: c.file, side: c.side, line: c.line, end_line: c.end, code, body, status: "open", reply: null,
        ref: this.commit ? this.commit.slice(0, 12) : this.scope === "committed" ? this.repo.head.slice(0, 12) : "worktree",
        ...(this.commit ? { commit: this.commit.slice(0, 12) } : {}), created: new Date().toISOString(), sent: null,
      };
      saved = this.change((doc) => { doc.comments.push({ id: nextId(doc), ...comment }); }, cx);
    }
    if (saved) this.cancelComment(cx);
  }

  setStatus(id, status, cx) {
    this.change((doc) => {
      const comment = doc.comments.find((o) => o.id === id);
      if (comment) { comment.status = status; if (status === "open") comment.sent = null; }
    }, cx);
  }

  remove(id, cx) {
    if (this.composer?.id === id) this.cancelComment(cx);
    if (this.selected === id) this.selected = null;
    this.change((doc) => { doc.comments = doc.comments.filter((o) => o.id !== id); }, cx);
  }

  isViewed(file) { return this.doc?.viewed?.[file.path] === viewedMark(file); }

  // Marking a file viewed goes on to the next file not viewed yet.
  toggleViewed(file, cx) {
    const mark = viewedMark(file), viewed = this.isViewed(file);
    this.change((doc) => { if (viewed) delete doc.viewed[file.path]; else doc.viewed[file.path] = mark; }, cx);
    if (viewed) return;
    const files = this.visibleFiles(), i = files.indexOf(file);
    const next = [...files.slice(i + 1), ...files.slice(0, Math.max(0, i))].find((f) => f !== file && !this.isViewed(f));
    if (next) this.select(next.path, cx, null, true);
  }

  saveSummary(cx) {
    const text = this.summaryText;
    if (this.doc && text !== this.doc.summary) this.change((doc) => { doc.summary = text; }, cx);
  }

  setScope(scope, cx) {
    if (scope === this.scope && !this.commit) return;
    if (this.commit && !this.leaveCommit(cx)) return;
    this.commit = null;
    this.scope = scope;
    localStorage.setItem("scope", scope);
    this.rows = []; this.rowsKey = null;
    this.refresh(cx);
    cx.notify();
  }

  // A comment being written belongs to the commit shown: it is added or cancelled first.
  leaveCommit(cx) {
    if (this.composer && this.text.value().trim()) { this.note = { text: BUSY }; cx.notify(); return false; }
    this.composer = null; this.selected = null;
    return true;
  }

  // null: every change since the base, as the scope says.
  chooseCommit(sha, cx) {
    this.picker = null;
    this.handle.focus();
    if (sha === this.commit || !this.leaveCommit(cx)) { cx.notify(); return; }
    this.commit = sha;
    this.rows = []; this.rowsKey = null; this.fileNote = null; this.files = [];
    this.refresh(cx);
    cx.notify();
  }

  // The list is newest first: `by` 1 goes to the older commit.
  stepCommit(by, cx) {
    const i = this.commits.findIndex((c) => c.sha === this.commit), next = this.commits[i + by];
    if (i >= 0 && next) this.chooseCommit(next.sha, cx);
  }

  // The menu closes on any press outside it, its button's too: that press only closes it.
  openCommits(cx) {
    if (this.picker === "commits" || Date.now() - this.commitsClosedAt < 400) { this.picker = null; cx.notify(); return; }
    this.picker = "commits";
    this.commitInput.set_value("");
    this.commitInput.focus();
    cx.notify();
  }

  openBase(cx) {
    if (this.picker === "base") { this.picker = null; cx.notify(); return; }
    this.picker = "base";
    this.refs = [];
    this.baseInput.set_value("");
    this.baseInput.focus();
    const repo = this.repo;
    if (repo) cx.spawn(async (cx) => {
      const r = await this.gitIn(repo.root, repo.on)(["for-each-ref", "--sort=-committerdate", "--count=300", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"]).catch(() => null);
      this.refs = (r?.stdout ?? "").split("\n").filter((ref) => ref && !ref.endsWith("/HEAD")).map((ref) => ref.replace(/^refs\/(heads|remotes|tags)\//, ""));
      cx.notify();
    });
    cx.notify();
  }

  setBase(base, cx) {
    if (!base) return;
    this.picker = null;
    this.handle.focus();
    if (this.doc && !this.docError) this.change((doc) => { doc.base = base; }, cx);
    else if (this.path) this.detected.set(this.path, base);
    this.rows = []; this.rowsKey = null;
    this.refresh(cx);
    cx.notify();
  }

  // What Send delivers: the comments not sent yet, and the overall comment when it changed;
  // else every open comment again.
  batch() {
    if (!this.doc) return null;
    const open = this.doc.comments.filter((c) => c.status === "open"), fresh = open.filter((c) => !c.sent);
    const summary = this.summaryText.trim(), newSummary = Boolean(summary) && summary !== this.doc.summary_sent;
    if (fresh.length || newSummary) return { comments: fresh, summary: newSummary ? summary : "", again: false };
    if (open.length) return { comments: open, summary: "", again: true };
    return null;
  }

  send(cx, choose = false) {
    const repo = this.repo;
    if (!repo || this.sending || !this.batch()) return;
    this.sending = true; this.note = null; this.picker = null;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("hc", ["ls", "--json"], { on: repo.on });
        if (r.code !== 0) throw new Error(r.stderr.trim() || "hc ls failed");
        // `hc send` runs on the agent's machine with its own address; agent.focus takes the app's.
        const choices = agentChoices(r.stdout, repo.root).map((a) => ({ ...a, app: repo.on ? `${repo.on}/${a.address}` : a.address }));
        const here = choices.filter((a) => a.here);
        const target = choose ? null : choices.find((a) => a.address === this.target?.address) ?? (here.length === 1 ? here[0] : null);
        if (target) await this.deliver(target, cx);
        else { this.choices = choices; this.picker = "agent"; this.handle.focus(); }
      } catch (e) {
        this.note = { error: true, text: `Cannot send the review: ${message(e)}` };
      } finally {
        this.sending = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  messageFor(batch) {
    return reviewMessage({ branch: this.repo.name, base: this.base, path: this.path, summary: batch.summary, comments: batch.comments });
  }

  async deliver(agent, cx) {
    const batch = this.batch(), repo = this.repo;
    if (!batch || !repo) return;
    // `hc send` pastes the text and presses Enter, after anything the person is still typing there.
    const r = await exec("hc", ["send", agent.address, this.messageFor(batch)], { on: repo.on, timeout: 120000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "hc send failed");
    this.target = agent;
    this.markSent(batch, cx);
    this.note = { text: `Sent ${batch.comments.length ? plural(batch.comments.length, "comment") : "the overall comment"} to ${agent.name}${agent.where ? ` in ${agent.where}` : ""}.`, agent };
  }

  pickAgent(agent, cx) {
    this.picker = null; this.sending = true;
    cx.spawn(async (cx) => {
      try { await this.deliver(agent, cx); }
      catch (e) { this.note = { error: true, text: `Cannot send the review: ${message(e)}` }; }
      finally { this.sending = false; cx.notify(); }
    });
    cx.notify();
  }

  startAgent(cx) {
    const repo = this.repo, batch = this.batch();
    if (!repo || !batch) return;
    this.picker = null; this.sending = true;
    cx.spawn(async (cx) => {
      try {
        const known = await knownAgents({ on: repo.on }).catch(() => []);
        const argv = known.find((a) => a.key === "claude")?.run ?? ["claude"];
        run("tab.new", { ...(this.space ? { space: this.space } : {}), folder: repo.root, argv, task: this.messageFor(batch), focus: false });
        this.target = null;
        this.markSent(batch, cx);
        this.note = { text: "Started Claude Code with the review in a new tab of this space." };
      } catch (e) {
        this.note = { error: true, text: `Cannot start Claude Code: ${message(e)}` };
      } finally {
        this.sending = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  markSent(batch, cx) {
    const ids = new Set(batch.comments.map((c) => c.id)), now = new Date().toISOString(), summary = this.summaryText;
    this.change((doc) => {
      for (const c of doc.comments) if (ids.has(c.id)) c.sent = now;
      doc.summary = summary;
      if (batch.summary) doc.summary_sent = batch.summary;
    }, cx);
  }

  key(e, cx) {
    if (e.key !== "escape") return;
    if (this.picker) { this.picker = null; this.handle.focus(); cx.notify(); }
    else if (this.composer) this.cancelComment(cx);
    else if (this.selected) { this.selected = null; cx.notify(); }
    else if (this.query) this.clearSearch(cx);
    else return;
    cx.stop_propagation();
  }

  // ---- drawing ----

  button(id, label, onClick, { primary = false, enabled = true } = {}) {
    const t = theme();
    return div().id(id).h(28).px(10).flex().flex_none().items_center().rounded(6).text_size(12)
      .when(primary, (el) => el.bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim))
      .when(!primary, (el) => el.border_1().border_color(t.border).text_color(enabled ? t.foreground : t.dim))
      .when(enabled, (el) => el.cursor_pointer().when(!primary, (el) => el.hover((s) => s.bg(t.hover))).on_click((e, cx) => onClick(e, cx)))
      .child(label);
  }

  link(id, label, onClick) {
    const t = theme();
    return div().id(id).px(6).py(2).rounded(4).flex_none().text_size(11.5).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((e, cx) => onClick(e, cx)).child(label);
  }

  header(t) {
    const add = this.files.reduce((n, f) => n + (f.add ?? 0), 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const segment = (scope, label) => div().id(`review-scope-${scope}`).h_full().px(8).flex().items_center().rounded(5).cursor_pointer()
      .when(!this.commit && this.scope === scope, (el) => el.bg(t.background).text_color(t.foreground))
      .when(Boolean(this.commit) || this.scope !== scope, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
      .on_click((_e, cx) => this.setScope(scope, cx)).child(label);
    return h_flex().h(44).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().font_semibold().child("Review"))
      .child(div().max_w(260).truncate().px(7).py(2).rounded(5).bg(t.raised).text_size(12).child(this.repo?.name ?? "…"))
      .child(div().text_size(12).text_color(t.dim).child("against"))
      .child(h_flex().id("review-base").h(24).px(7).gap(6).items_center().rounded(5).border_1().text_size(12).cursor_pointer()
        .border_color(this.picker === "base" ? t.accent : t.border).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.openBase(cx))
        .child(div().max_w(220).truncate().child(this.base ?? "pick a base")).child(div().text_color(t.dim).child("▾")))
      .when(Boolean(this.base) && !this.error, (el) => el.child(this.commitButton(t)))
      .when(this.files.length > 0, (el) => el
        .child(div().pl(4).text_size(12).text_color(t.muted).child(plural(this.files.length, "file")))
        .child(div().text_size(12).text_color(t.ansi2).child(`+${add}`))
        .child(div().text_size(12).text_color(t.ansi1).child(`−${del}`)))
      .child(div().flex_1())
      .child(h_flex().h(26).p(2).gap(2).flex_none().rounded(7).bg(t.raised).text_size(12)
        .child(segment("all", "With uncommitted"))
        .child(segment("committed", "Commits only")))
      .child(this.button("review-refresh", this.loading ? "Refreshing…" : "Refresh", (_e, cx) => this.refresh(cx), { enabled: !this.loading }));
  }

  // Which commits the tab shows: all of them, or one, with the older and newer one beside it.
  commitButton(t) {
    const i = this.commits.findIndex((c) => c.sha === this.commit), c = this.commits[i];
    const label = c ? null : this.commits.length ? `All ${plural(this.commits.length, "commit")}` : "No commit yet";
    return h_flex().gap(2).items_center()
      .child(h_flex().id("review-commit").h(24).px(7).gap(6).items_center().rounded(5).border_1().text_size(12).cursor_pointer()
        .border_color(this.picker === "commits" || c ? t.accent : t.border).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.openCommits(cx))
        .when(Boolean(c), (el) => el.child(div().flex_none().font_family(settings().font_family ?? "JetBrains Mono").text_color(t.accent).child(c.short))
          .child(div().max_w(240).truncate().child(c.subject)))
        .when(!c, (el) => el.child(div().child(label)))
        .child(div().text_color(t.dim).child("▾")))
      .when(Boolean(c), (el) => el
        .child(this.link("review-commit-older", "‹", (_e, cx) => this.stepCommit(1, cx)).when(i >= this.commits.length - 1, (el) => el.opacity(0.4)))
        .child(this.link("review-commit-newer", "›", (_e, cx) => this.stepCommit(-1, cx)).when(i <= 0, (el) => el.opacity(0.4))));
  }

  // The commits since the base, newest first, under "All commits": a click shows that commit alone.
  commitsPicker(t) {
    const query = this.commitInput.value().trim().toLowerCase(), mono = settings().font_family ?? "JetBrains Mono";
    const commits = this.commits.filter((c) => !query || c.sha.startsWith(query) || c.subject.toLowerCase().includes(query) || c.author.toLowerCase().includes(query));
    const all = this.scope === "all" ? "Every change since the base, uncommitted ones too" : "Every commit since the base";
    return v_flex().id("review-commits-picker").absolute().top(40).left(150).w(560).p(6).gap(4)
      .rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md().text_size(12.5)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down_out((_e, cx) => { if (this.picker === "commits") { this.picker = null; this.commitsClosedAt = Date.now(); cx.notify(); } })
      .child(div().h(30).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent).bg(t.background)
        .child(Input.new(this.commitInput).h_full().text_size(12.5).text_color(t.foreground)))
      .child(v_flex().id("review-commit-list").max_h(360).overflow_y_scrollbar()
        .child(h_flex().id("review-commit-all").h(30).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer()
          .when(!this.commit, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.chooseCommit(null, cx))
          .child(div().flex_none().font_medium().child(`All ${plural(this.commits.length, "commit")}`))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(all)))
        .child(div().h(1).mx(4).my(3).flex_none().bg(t.border))
        .children(commits.map((c) => h_flex().id(`review-commit-${c.sha}`).h(30).flex_none().px(8).gap(10).items_center().rounded(6).cursor_pointer()
          .when(c.sha === this.commit, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.chooseCommit(c.sha, cx))
          .child(div().flex_none().font_family(mono).text_size(12).text_color(t.accent).child(c.short))
          .child(div().flex_1().min_w(0).truncate().child(c.subject))
          .child(div().flex_none().max_w(110).truncate().text_size(11).text_color(t.dim).child(c.author))
          .child(div().flex_none().w(84).text_right().text_size(11).text_color(t.dim).child(c.when))))
        .when(!commits.length, (el) => el.child(div().px(8).py(6).text_color(t.dim).child(this.commits.length ? "No commit matches." : `No commit since ${this.base}.`))))
      .when(this.commits.length >= MAX_COMMITS, (el) => el.child(div().px(8).text_size(11).text_color(t.dim).child(`The ${MAX_COMMITS} newest commits.`)));
  }

  // The files, and under them the comments: two lists that build only their visible rows.
  sidebar(t) {
    const comments = this.doc?.comments ?? [], counts = new Map();
    for (const c of comments) if (c.status !== "resolved") counts.set(c.file, (counts.get(c.file) ?? 0) + 1);
    const viewed = this.files.filter((f) => this.isViewed(f)).length;
    const open = comments.filter((c) => c.status === "open").length;
    const listed = [...comments].sort((a, b) => ORDER[a.status] - ORDER[b.status] || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
    const shown = this.visibleFiles().length, total = this.files.length;
    const detail = !total ? "" : shown < total ? `${shown} of ${total} shown` : `${viewed} of ${total} viewed`;
    const files = [{ key: "h:files", h: 34, head: "Files", detail }];
    for (const row of this.treeRows()) files.push({ key: `${row.dir ? "d" : "f"}:${row.path}`, h: SIDE_ROW, row });
    if (total && !shown) files.push({ key: "h:none", h: 26, text: "No changed file matches the filter" });
    if (this.limited) files.push({ key: "h:limited", h: 26, text: `Showing the first ${MAX_FILES} changed files` });
    const notes = [{ key: "h:comments", h: 34, head: "Comments", detail: `${open} open` }];
    for (const c of listed.slice(0, MAX_ITEMS - 1)) notes.push({ key: `c:${c.id}`, h: NOTE_ROW, comment: c });
    const list = (id, items, scroll) => [
      v_virtual_list(id, items.length, items.map((it) => it.h), (i) => items[i].key,
        (range) => items.slice(range.start, range.end).map((it) => this.sideItem(it, counts, t)))
        .when(Boolean(scroll), (el) => el.track_scroll(scroll)).absolute().inset_0().pb(6)
        .on_item_click((key, cx) => {
          if (key.startsWith("f:")) { this.select(key.slice(2), cx); return; }
          if (key.startsWith("d:")) { this.toggleFolder(key.slice(2), cx); return; }
          const c = key.startsWith("c:") ? this.doc?.comments.find((o) => o.id === key.slice(2)) : null;
          if (c) this.select(c.file, cx, c.id);
        })
        // A file, or a comment on a line of the branch's side, opens in the Files panel.
        .on_item_secondary_click((key) => {
          if (key.startsWith("f:")) this.fileMenu(key.slice(2), null);
          else this.commentMenu(key);
        }),
      Scrollbar.vertical(id).mode("always").absolute().inset_0(),
    ];
    return v_flex().relative().w(300).flex_none().min_h(0).border_r(1).border_color(t.border)
      .when(total > 0, (el) => el.child(this.filterBar(t)))
      .child(div().relative().flex_1().min_h(0).children(list("review-side", files, this.sideScroll)))
      .when(comments.length > 0, (el) => el.child(div().relative().flex_none().border_t(1).border_color(t.border)
        .h(Math.min(300, notes.reduce((n, it) => n + it.h, 0) + 6)).children(list("review-notes", notes))))
      .when(this.picker === "types", (el) => el.child(this.typesMenu(t)));
  }

  // The search field, and the button of the types menu: it says how many types of this change are hidden.
  filterBar(t) {
    const hidden = fileTypes(this.files).filter(({ type }) => this.hidden.has(type)).length;
    return h_flex().h(42).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(h_flex().flex_1().min_w(0).h(28).pl(8).pr(4).gap(4).items_center().rounded(6).border_1().border_color(t.border).bg(t.background)
        .child(div().flex_1().min_w(0).h_full().child(Input.new(this.search).h_full().text_size(12.5).text_color(t.foreground)))
        .when(Boolean(this.query), (el) => el.child(div().id("review-search-clear").px(5).rounded(4).flex_none().cursor_pointer().text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.clearSearch(cx)).child("×"))))
      .child(div().id("review-types").h(28).px(8).flex().flex_none().items_center().rounded(6).border_1().text_size(12).cursor_pointer()
        .border_color(this.picker === "types" || hidden ? t.accent : t.border).text_color(hidden ? t.accent : t.muted)
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.openTypes(cx))
        .child(hidden ? `${hidden} hidden ▾` : "Types ▾"));
  }

  // Each type of this change with its number of files: a click hides it, or shows it again.
  typesMenu(t) {
    const row = ({ type, count }) => {
      const shown = !this.hidden.has(type);
      return h_flex().id(`review-type-${type || "none"}`).h(28).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.toggleType(type, cx))
        .child(div().size(14).flex_none().flex().items_center().justify_center().rounded(3).border_1().text_size(10)
          .border_color(shown ? t.accent : t.border).when(shown, (el) => el.bg(t.accent).text_color(t.accent_foreground)).child(shown ? "✓" : ""))
        .child(div().flex_1().min_w(0).truncate().when(!shown, (el) => el.text_color(t.dim)).child(type || "No extension"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(String(count)));
    };
    const types = fileTypes(this.files), anyHidden = types.some(({ type }) => this.hidden.has(type));
    return v_flex().id("review-types-menu").absolute().top(40).left(8).right(8).p(6).gap(2)
      .rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md().text_size(12.5)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down_out((_e, cx) => { if (this.picker === "types") { this.picker = null; this.typesClosedAt = Date.now(); cx.notify(); } })
      .child(h_flex().h(26).pl(8).items_center().text_size(11).text_color(t.dim)
        .child(div().flex_1().child("File types in this change"))
        .when(anyHidden, (el) => el.child(this.link("review-types-all", "Show all", (_e, cx) => this.showAllTypes(cx)))))
      .child(v_flex().id("review-types-list").max_h(320).overflow_y_scrollbar().children(types.map(row)))
      .child(div().px(8).pt(4).text_size(11).text_color(t.dim).child("Hidden types stay hidden in every review tab."));
  }

  sideItem(it, counts, t) {
    if (it.row?.dir) return this.folderRow(it.row, counts, t);
    if (it.row) return this.fileRow(it.row, counts.get(it.row.path) ?? 0, t);
    if (it.comment) return this.commentRow(it.comment, t);
    if (it.text) return div().id(`review-side-${it.key}`).h(it.h).px(14).flex().items_center().text_size(11).text_color(t.dim).child(it.text);
    return v_flex().id(`review-side-${it.key}`).h(it.h).px(6).justify_end()
      .child(h_flex().h(28).px(8).items_center().text_size(11).text_color(t.dim)
        .child(div().flex_1().font_medium().child(it.head)).child(div().child(it.detail)));
  }

  // A folder of the tree. Closed, it shows the open comments under it, and a check when every file under it is viewed.
  folderRow(row, counts, t) {
    const closed = this.collapsed.has(row.path);
    const count = closed ? row.files.reduce((n, f) => n + (counts.get(f.path) ?? 0), 0) : 0;
    const viewed = row.files.every((f) => this.isViewed(f));
    return h_flex().id(`review-dir-${row.path}`).h(SIDE_ROW).mx(6).pl(4 + row.depth * TREE_INDENT).pr(8).gap(6).items_center().rounded(7)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .child(svg(`mods/review/chevron-${closed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
      .child(svg("mods/review/folder.svg").size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).when(viewed, (el) => el.opacity(0.5)).child(row.name))
      .when(count > 0, (el) => el.child(div().px(6).rounded(8).flex_none().bg(t.accent).text_color(t.accent_foreground).text_size(10.5).child(String(count))))
      .child(div().w(12).flex_none().text_size(11).text_color(t.done).child(closed && viewed ? "✓" : ""));
  }

  // A file of the tree, under its folder: its status letter, its name, its open comments, and a check once viewed.
  fileRow(row, count, t) {
    const f = row.file, viewed = this.isViewed(f);
    return h_flex().id(`review-file-${f.path}`).h(SIDE_ROW).mx(6).pl(4 + row.depth * TREE_INDENT + 18).pr(8).gap(8).items_center().rounded(7).cursor_pointer()
      .when(this.open === f.path, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
      .child(div().w(12).flex_none().text_size(11).text_color(fileColor(t, f.status)).child(f.status))
      .child(div().flex_1().min_w(0).truncate().when(viewed, (el) => el.opacity(0.5)).child(row.name))
      .when(count > 0, (el) => el.child(div().px(6).rounded(8).flex_none().bg(t.accent).text_color(t.accent_foreground).text_size(10.5).child(String(count))))
      .child(div().w(12).flex_none().text_size(11).text_color(t.done).child(viewed ? "✓" : ""));
  }

  status(c, t) {
    if (c.status === "resolved") return { label: "Resolved", color: t.dim };
    if (c.status === "addressed") return { label: "Addressed", color: t.done };
    return c.sent ? { label: "Sent", color: t.working } : { label: "Not sent", color: t.blocked };
  }

  commentRow(c, t) {
    const s = this.status(c, t), line = c.end_line > c.line ? `${c.line}-${c.end_line}` : `${c.line}`;
    return v_flex().id(`review-note-${c.id}`).h(NOTE_ROW).mx(6).px(8).gap(2).justify_center().rounded(7).cursor_pointer().hover((st) => st.bg(t.hover))
      .when(this.selected === c.id, (el) => el.bg(t.selected))
      .when(c.status === "resolved", (el) => el.opacity(0.55))
      .child(h_flex().gap(6).items_center().text_size(11)
        .child(div().size(6).flex_none().rounded_full().bg(s.color))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`${c.file.split("/").pop()}:${line}`))
        .child(div().flex_none().text_color(s.color).child(s.label)))
      .child(div().truncate().text_size(12).child(c.body.split("\n")[0]));
  }

  fileHeader(file, t) {
    const files = this.visibleFiles(), i = files.indexOf(file), viewed = this.isViewed(file);
    return h_flex().id("review-file-header").h(36).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border).bg(t.surface)
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.fileMenu(file.path, null); })
      .child(div().w(12).flex_none().text_size(11).text_color(fileColor(t, file.status)).child(file.status))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(file.path))
      .child(div().flex_none().text_size(11).text_color(t.ansi2).child(file.fresh ? "new" : `+${file.add}`))
      .when(!file.fresh, (el) => el.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${file.del}`)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child("Click a line to comment, Shift+click to extend"))
      .child(h_flex().id("review-viewed").h(24).px(8).gap(6).flex_none().items_center().rounded(5).border_1().text_size(12).cursor_pointer()
        .border_color(viewed ? t.done : t.border).text_color(viewed ? t.done : t.muted).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.toggleViewed(file, cx))
        .child(viewed ? "✓ Viewed" : "Viewed"))
      .child(this.link("review-prev", "‹ Prev", (_e, cx) => this.step(-1, cx)).when(i <= 0, (el) => el.opacity(0.4)))
      .child(this.link("review-next", "Next ›", (_e, cx) => this.step(1, cx)).when(i >= files.length - 1, (el) => el.opacity(0.4)));
  }

  // The diff as a list of items whose heights are known: row indexes, comments, and a heading
  // above the comments whose lines are no longer in the diff. Built again only when they change.
  diffLayout(file, font) {
    const width = this.diffWidth || 900, size = font.size;
    const key = [this.rows, this.docRev, file.path, width, size, this.gutter, this.commit];
    if (this.layout && this.layout.key.every((v, i) => v === key[i])) return this.layout;
    const rh = rowHeight(size), gw = Math.ceil(this.gutter * charWidth(size)) + 8, indent = 3 + 2 * gw + 16;
    const cols = Math.max(20, Math.floor((width - indent - 24) / charWidth(size)));
    const { at, outdated: lost, marked } = placeComments((this.doc?.comments ?? []).filter((c) => c.file === file.path), this.rows);
    const outdated = this.commit ? lost.filter((c) => c.commit && this.commit.startsWith(c.commit)) : lost;
    const items = [], sizes = [], cards = new Map(), placed = new Map();
    const card = (comment, where, left) => {
      const it = this.cardItem(comment, where, left, width);
      cards.set(comment.id, items.length);
      items.push(it);
      sizes.push(it.h);
    };
    if (outdated.length) {
      items.push({ key: "outdated", outdated: true });
      sizes.push(32);
      for (const comment of outdated) card(comment, null, 12);
    }
    for (let i = 0; i < this.rows.length; i++) {
      const row = this.rows[i];
      items.push(i);
      sizes.push(row.kind === "@" || !row.kind ? rh : Math.max(1, Math.ceil(row.text.length / cols)) * rh);
      for (const p of at.get(i) ?? []) { placed.set(p.comment.id, p); card(p.comment, p, indent); }
    }
    if (items.length >= MAX_ITEMS) { items.length = MAX_ITEMS - 1; sizes.length = MAX_ITEMS - 1; }
    if (this.rowsCut || items.length === MAX_ITEMS - 1) { items.push({ key: "cut", cut: true }); sizes.push(44); }
    this.layout = { key, items, sizes, cards, placed, marked, rh, gw, cols };
    return this.layout;
  }

  cardItem(comment, placed, left, width) {
    const cols = Math.max(16, Math.floor((width - left - 46) / textWidth(13)));
    const cut = (lines, max) => lines.length > max ? [...lines.slice(0, max - 1), "…"] : lines;
    const body = cut(wrapText(comment.body, cols), CARD_MAX);
    const reply = comment.reply ? cut(wrapText(comment.reply, cols - 2), REPLY_MAX) : [];
    const h = 34 + CARD_HEAD + 6 + body.length * CARD_LINE + (reply.length ? 6 + REPLY_HEAD + reply.length * CARD_LINE : 0);
    return { key: `c:${comment.id}`, comment, placed, left, body, reply, h };
  }

  lines(comment, placed) {
    if (!placed) return where(comment, this.base ?? "the base");
    return `${comment.side === "old" ? "removed " : ""}${placed.end_line > placed.line ? `lines ${placed.line}-${placed.end_line}` : `line ${placed.line}`}`;
  }

  diffItem(it, L, t, font) {
    if (typeof it === "number") return this.drawRow(it, L, t, font);
    if (it.cut) {
      return div().id("review-cut").h(44).w_full().px(14).flex().items_center().text_size(12).text_color(t.dim)
        .child(`The diff is cut here${this.rowsCut ? `: ${plural(this.rowsCut, "more line")}` : ""}. Open the file to read the rest.`);
    }
    if (it.outdated) {
      return div().id("review-outdated").h(32).w_full().px(14).pt(12).text_size(11.5).text_color(t.dim)
        .child("Comments on lines that are no longer in this diff");
    }
    return this.drawCard(it, t);
  }

  drawRow(i, L, t, font) {
    const row = this.rows[i], rh = L.rh, height = `${rh}px`;
    if (row.kind === "@" || !row.kind) {
      return div().id(`review-row-${i}`).w_full().h(rh).px(12).line_height(height).font_family(font.family).text_size(font.size).truncate()
        .text_color(t.dim).when(row.kind === "@", (el) => el.bg(t.raised)).child(row.text);
    }
    const side = row.kind === "-" ? "old" : "new", number = numberOn(row, side), c = this.composer;
    const chosen = c && c.file === this.open && c.side === side && number >= c.line && number <= c.end;
    // A line longer than the column is cut into pieces of L.cols characters, as its height says.
    const parts = [];
    for (let at = 0; at < row.text.length || !parts.length; at += L.cols) parts.push([at, Math.min(row.text.length, at + L.cols)]);
    // Once the highlight task reached this row, each token of a piece draws in its color.
    const tokens = this.tokens?.[i];
    const colors = tokens && { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 };
    const piece = (el, [from, to]) => {
      if (!tokens) return el.child(row.text.slice(from, to));
      let at = 0;
      for (const token of tokens) {
        const end = at + token.text.length;
        if (end > from && at < to) {
          const text = token.text.slice(Math.max(0, from - at), Math.min(token.text.length, to - at));
          el = el.child(token.kind ? div().flex_none().text_color(colors[token.kind]).child(text) : div().flex_none().child(text));
        }
        at = end;
        if (at >= to) break;
      }
      return el;
    };
    return h_flex().id(`review-row-${i}`).w_full().h(parts.length * rh).items_start().line_height(height).font_family(font.family).text_size(font.size).cursor_pointer()
      .border_l(3).border_color(L.marked.has(i) ? t.accent : "#00000000")
      .when(chosen, (el) => el.bg(t.selection))
      .when(!chosen && row.kind === "+", (el) => el.bg(t.ansi2 + "1c"))
      .when(!chosen && row.kind === "-", (el) => el.bg(t.ansi1 + "1c"))
      .hover((s) => s.bg(t.hover))
      .child(div().w(L.gw).flex_none().pr(6).text_right().text_color(t.dim).child(row.old === undefined ? "" : String(row.old)))
      .child(div().w(L.gw).flex_none().pr(6).text_right().text_color(t.dim).child(row.new === undefined ? "" : String(row.new)))
      .child(div().w(16).flex_none().text_color(row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim).child(row.kind === " " ? "" : row.kind))
      .child(parts.length === 1 ? piece(h_flex().flex_1().min_w(0).pr(12).whitespace_nowrap().overflow_hidden(), parts[0])
        : v_flex().flex_1().min_w(0).pr(12).children(parts.map((part) => piece(h_flex().h(rh).whitespace_nowrap().overflow_hidden(), part))));
  }

  drawCard(it, t) {
    const c = it.comment, s = this.status(c, t), chosen = this.selected === c.id || this.composer?.id === c.id;
    const line = (text) => div().h(CARD_LINE).line_height(`${CARD_LINE}px`).truncate().child(text || " ");
    return div().id(`review-card-${c.id}`).h(it.h).w_full().py(6).pl(it.left).pr(14)
      .child(v_flex().size_full().overflow_hidden().p(10).gap(6).rounded(8).border_1().cursor_pointer()
        .border_color(chosen ? t.accent : t.border).bg(t.surface).text_size(13)
        .hover((st) => st.border_color(t.accent))
        .when(c.status === "resolved", (el) => el.opacity(0.6))
        .child(h_flex().h(CARD_HEAD).flex_none().gap(6).items_center().text_size(11.5)
          .child(div().size(7).flex_none().rounded_full().bg(s.color))
          .child(div().flex_none().text_color(s.color).child(s.label))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(this.lines(c, it.placed))))
        .child(v_flex().flex_none().children(it.body.map(line)))
        .when(it.reply.length > 0, (el) => el.child(v_flex().flex_none().pl(10).border_l(2).border_color(t.done)
          .child(div().h(REPLY_HEAD).line_height(`${REPLY_HEAD}px`).text_size(11).text_color(t.done).child("Agent"))
          .children(it.reply.map((text) => line(text).text_color(t.muted))))));
  }

  // The diff area's content: the list, or a line that says why there is none.
  diffBody(file, t, font) {
    const empty = (text) => [div().p(16).text_color(t.dim).child(text)];
    if (this.error) {
      return [v_flex().p(16).gap(10).items_start().child(div().text_color(t.ansi1).child(this.error))
        .when(Boolean(this.repo) && this.errorBase, (el) => el.child(this.button("review-pick-base", "Pick a base", (_e, cx) => this.openBase(cx))))];
    }
    if (!this.repo) return empty(this.loading ? "Loading the branch…" : "");
    if (!this.files.length) {
      return empty(this.loading ? "Loading the branch…" : this.commit ? "This commit changes no file." : this.scope === "all" ? `No changes since ${this.base}.` : `No commits since ${this.base}. "With uncommitted" also shows the files you changed.`);
    }
    if (!file) return empty("Pick a file.");
    if (!this.rows.length) return empty(this.fileNote ?? "Loading the diff…");
    const L = this.diffLayout(file, font);
    if (this.reveal) {
      const at = L.cards.get(this.reveal);
      if (at !== undefined) this.diffScroll.scroll_to_item(at, "center");
      this.reveal = null;
    }
    const key = (i) => typeof L.items[i] === "number" ? `r:${L.items[i]}` : L.items[i].key;
    return [
      v_virtual_list("review-diff", L.items.length, L.sizes, key, (range) => {
        const out = [];
        for (let i = range.start; i < range.end; i++) out.push(this.diffItem(L.items[i], L, t, font));
        return out;
      }).track_scroll(this.diffScroll).absolute().inset_0().on_item_click((k, cx) => this.clickItem(k, cx))
        .on_item_secondary_click((k) => {
          if (k.startsWith("r:")) this.fileMenu(file.path, fileLineOf(this.rows, Number(k.slice(2))));
          else this.commentMenu(k);
        }),
      Scrollbar.vertical("review-diff").mode("always").absolute().inset_0(),
    ];
  }

  // Under the diff: the comment being written, or the comment clicked with what can be done to it.
  panel(t) {
    if (this.composer) return this.composerView(t);
    const c = this.selectedComment(), s = this.status(c, t), id = c.id;
    const placed = c.file === this.open ? this.layout?.placed.get(id) : null;
    return v_flex().id("review-panel").flex_none().border_t(1).border_color(t.border).bg(t.surface).px(14).py(10).gap(8).text_size(13)
      .child(h_flex().gap(6).items_center().text_size(11.5)
        .child(div().size(7).flex_none().rounded_full().bg(s.color))
        .child(div().flex_none().text_color(s.color).child(s.label))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(placed ? `${c.file}, ${this.lines(c, placed)}` : this.lines(c, null)))
        .when(c.status !== "resolved", (el) => el.child(this.link("review-resolve", "Resolve", (_e, cx) => this.setStatus(id, "resolved", cx))))
        .when(c.status !== "open", (el) => el.child(this.link("review-reopen", "Reopen", (_e, cx) => this.setStatus(id, "open", cx))))
        .child(this.link("review-edit", "Edit", (_e, cx) => this.editComment(id, cx)))
        .child(this.link("review-delete", "Delete", (_e, cx) => this.remove(id, cx)))
        .child(this.link("review-panel-close", "×", (_e, cx) => { this.selected = null; cx.notify(); })))
      .child(v_flex().id("review-panel-text").max_h(220).overflow_y_scrollbar().gap(2)
        .children(c.body.split("\n").map((text) => div().child(text || " ")))
        .when(Boolean(c.reply), (el) => el.child(v_flex().mt(6).pl(10).py(2).gap(2).border_l(2).border_color(t.done)
          .child(div().text_size(11).text_color(t.done).child("Agent"))
          .children(c.reply.split("\n").map((text) => div().text_color(t.muted).child(text || " "))))));
  }

  composerView(t) {
    const c = this.composer;
    const lines = c.end > c.line ? `lines ${c.line}-${c.end}` : `line ${c.line}`;
    return v_flex().id("review-composer").flex_none().border_t(1).border_color(t.accent).bg(t.surface).px(14).py(10).gap(8).text_size(13)
      .child(h_flex().gap(8).items_center().text_size(11.5)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`${c.id ? "Edit the comment on" : "Comment on"} ${c.side === "old" ? "removed " : ""}${lines} of ${c.file}`))
        .when(!c.id, (el) => el.child(div().flex_none().text_color(t.dim).child("Shift+click another line for a range"))))
      .child(div().w_full().px(8).py(6).rounded(6).border_1().border_color(t.border).bg(t.background)
        .child(Textarea.new(this.text).w_full().text_size(13).text_color(t.foreground)))
      .child(h_flex().gap(8).justify_end()
        .child(this.button("review-cancel", "Cancel", (_e, cx) => this.cancelComment(cx)))
        .child(this.button("review-save", c.id ? "Save" : "Add comment", (_e, cx) => this.saveComment(cx), { primary: true })));
  }

  footer(t) {
    const comments = this.doc?.comments ?? [], batch = this.batch();
    const fresh = comments.filter((c) => c.status === "open" && !c.sent).length;
    const sent = comments.filter((c) => c.status === "open" && c.sent).length;
    const addressed = comments.filter((c) => c.status === "addressed").length;
    const counts = [fresh && `${fresh} not sent`, sent && `${sent} sent`, addressed && `${addressed} addressed`].filter(Boolean).join(" · ");
    const label = this.sending ? "Sending…"
      : !batch ? "Nothing to send"
      : batch.again ? `Send ${plural(batch.comments.length, "open comment")} again`
      : batch.comments.length ? `Send ${plural(batch.comments.length, "comment")}`
      : "Send the overall comment";
    const to = this.target ? ` to ${this.target.name}` : "";
    const note = this.docError ? { error: true, text: this.docError } : this.note;
    return v_flex().flex_none().border_t(1).border_color(t.border)
      .when(Boolean(note), (el) => el.child(h_flex().px(14).pt(8).gap(8).items_center().text_size(12)
        .child(div().flex_1().min_w(0).text_color(note.error ? t.ansi1 : t.muted).child(note.text))
        .when(Boolean(note.agent), (el) => el.child(this.link("review-show-agent", "Show", () => run("agent.focus", { terminal: note.agent.app }))))
        .when(!this.docError, (el) => el.child(this.link("review-note-close", "×", (_e, cx) => { this.note = null; cx.notify(); })))))
      .child(h_flex().h(52).px(12).gap(10).items_center()
        .child(div().id("review-summary").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(7).border_1().border_color(t.border).bg(t.background).cursor_text()
          .child(Input.new(this.summary).h_full().text_size(12.5).text_color(t.foreground)))
        .when(Boolean(counts), (el) => el.child(div().flex_none().text_size(12).text_color(t.muted).child(counts)))
        .child(h_flex().flex_none()
          .child(this.button("review-send", `${label}${batch && !this.sending ? to : ""}`, (_e, cx) => this.send(cx), { primary: true, enabled: Boolean(batch) && !this.sending && Boolean(this.repo) }))
          .when(Boolean(this.target) && Boolean(batch) && !this.sending, (el) => el.child(div().w(4))
            .child(this.button("review-send-to", "▾", (_e, cx) => this.send(cx, true))))));
  }

  basePicker(t) {
    const typed = this.baseInput.value().trim(), query = typed.toLowerCase();
    const refs = this.refs.filter((ref) => ref.toLowerCase().includes(query)).slice(0, 60);
    return v_flex().id("review-base-picker").absolute().top(40).left(150).w(380).p(6).gap(4)
      .rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md().text_size(12.5)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down_out((_e, cx) => { if (this.picker === "base") { this.picker = null; cx.notify(); } })
      .child(div().h(30).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent).bg(t.background)
        .child(Input.new(this.baseInput).h_full().text_size(12.5).text_color(t.foreground)))
      .child(div().px(8).text_size(11).text_color(t.dim).child("Compare this branch with the point where it left this one. Enter takes what you typed."))
      .child(v_flex().id("review-base-list").max_h(300).overflow_y_scrollbar()
        .children(refs.map((ref) => h_flex().id(`review-ref-${ref}`).h(28).flex_none().px(8).items_center().rounded(6).cursor_pointer()
          .when(ref === this.base, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.setBase(ref, cx))
          .child(div().truncate().child(ref))))
        .when(!refs.length, (el) => el.child(div().px(8).py(6).text_color(t.dim).child(this.refs.length ? "No branch or tag matches. Enter compares with what you typed." : "Loading branches and tags…"))));
  }

  agentPicker(t) {
    const here = this.choices.filter((a) => a.here), elsewhere = this.choices.filter((a) => !a.here);
    const item = (a) => h_flex().id(`review-agent-${a.address}`).h(32).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.pickAgent(a, cx))
      .child(div().size(7).flex_none().rounded_full().bg(t[a.status] ?? t.idle))
      .child(div().flex_none().child(a.name))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(a.where))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(a.status));
    const title = (text) => div().px(8).pt(6).pb(2).text_size(11).text_color(t.dim).child(text);
    return v_flex().id("review-agent-picker").absolute().bottom(56).right(12).w(420).p(6).gap(1)
      .rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md().text_size(12.5)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down_out((_e, cx) => { if (this.picker === "agent") { this.picker = null; cx.notify(); } })
      .child(v_flex().id("review-agent-list").max_h(320).overflow_y_scrollbar()
        .child(title(here.length ? "Agents in this repository" : "No agent works in this repository"))
        .children(here.map(item))
        .when(elsewhere.length > 0, (el) => el.child(title("Other agents")).children(elsewhere.map(item))))
      .child(div().h(1).mx(4).my(4).bg(t.border))
      .child(h_flex().id("review-agent-new").h(32).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.startAgent(cx))
        .child(div().w(7).flex_none().child("+")).child(div().child("Start Claude Code with the review in a new tab")));
  }

  render(cx) {
    const t = theme(), s = settings();
    const font = { family: s.font_family ?? "JetBrains Mono", size: s.font_size ?? 14 };
    const file = this.files.find((f) => f.path === this.open);
    return v_flex().id("review").relative().size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .child(this.header(t))
      .child(h_flex().flex_1().min_h(0).items_stretch()
        .child(this.sidebar(t))
        .child(v_flex().flex_1().min_w(0).min_h(0)
          .when(Boolean(file) && !this.error, (el) => el.child(this.fileHeader(file, t)))
          .child(div().id("review-diff-box").flex_1().min_h(0).relative()
            // The width sets where long lines and comments break; Shift on the press extends a range.
            .on_size_change((size, cx) => { if (Math.abs(size.width - this.diffWidth) >= 1) { this.diffWidth = size.width; cx.notify(); } })
            .on_mouse_down("left", (e) => { this.shiftDown = Boolean(e.modifiers?.shift); })
            .children(this.diffBody(file, t, font)))
          .when(Boolean(this.composer || this.selectedComment()), (el) => el.child(this.panel(t)))))
      .child(this.footer(t))
      .when(this.picker === "base", (el) => el.child(this.basePicker(t)))
      .when(this.picker === "commits", (el) => el.child(this.commitsPicker(t)))
      .when(this.picker === "agent", (el) => el.child(this.agentPicker(t)));
  }
}
