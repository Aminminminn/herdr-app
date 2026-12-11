import { test, expect } from "bun:test";

const review = await import("../defaults/mods/review/review.js");
const syntax = await import("../defaults/mods/review/syntax.js");

const DIFF = ["@@ -3,3 +3,4 @@", " keep", "-old\tx", "+new", "+", "\\ No newline at end of file", " last"];

test("Review numbers each side of a diff and shows tabs as spaces", () => {
  const rows = review.diffRows(DIFF);
  expect(rows.map((r: { kind: string; old?: number; new?: number; text: string }) => [r.kind, r.old ?? null, r.new ?? null, r.text])).toEqual([
    ["@", null, null, "@@ -3,3 +3,4 @@"],
    [" ", 3, 3, "keep"],
    ["-", 4, null, "old x"],
    ["+", null, 4, "new"],
    ["+", null, 5, " "],
    [" ", 5, 6, "last"],
  ]);
  expect(review.sideOf(rows[2])).toBe("old");
  expect(review.numberOn(rows[1], "old")).toBeUndefined();
  expect(review.numberOn(rows[2], "old")).toBe(4);
});

test("Review opens a diff row in Files at the line it stands for in the reviewed file", () => {
  const rows = review.diffRows(DIFF);
  expect(rows.map((_: unknown, i: number) => review.fileLineOf(rows, i))).toEqual([null, 3, 4, 4, 5, 6]);
  // Removed lines at the end of a hunk stand for the line after the last kept one. In a hunk that
  // keeps no line, `+7,0` names the line before the removed ones: line 8 took their place.
  const end = review.diffRows(["@@ -1,3 +1,1 @@", " a", "-b", "-c", "@@ -9,1 +7,0 @@", "-z", "@@ -1,2 +0,0 @@", "-x", "-y"]);
  expect(end.map((_: unknown, i: number) => review.fileLineOf(end, i))).toEqual([null, 1, 2, 2, null, 8, null, 1, 1]);
});

test("Review lists changed files, without mode-only changes, with untracked ones as new", () => {
  const numstat = "1\t2\tsrc/a.rs\0-\t-\timg.png\0" + "0\t0\tmode.sh\0";
  const nameStatus = "M\0src/a.rs\0A\0img.png\0M\0mode.sh\0";
  const files = review.changedFiles(numstat, nameStatus, ["new.txt", "src/a.rs"]);
  expect(files.map((f: { path: string; status: string; add: number | null; binary: boolean; fresh: boolean }) => [f.path, f.status, f.add, f.binary, f.fresh])).toEqual([
    ["img.png", "A", 0, true, false],
    ["new.txt", "A", null, false, true],
    ["src/a.rs", "M", 1, false, false],
  ]);
});

test("Review lists the files as a tree: folders first, a lone folder on its parent's row", () => {
  const files = ["src/main/java/A.java", "src/main/java/b/B.java", "README.md", "src/lib.rs", "Cargo.toml", "docs/x.md"].map((path) => ({ path }));
  const shown = (collapsed?: Set<string>) =>
    review.fileTree(files, collapsed).map((r: { dir: boolean; name: string; depth: number }) => [r.dir ? "d" : "f", r.name, r.depth]);
  expect(shown()).toEqual([
    ["d", "docs", 0], ["f", "x.md", 1],
    ["d", "src", 0], ["d", "main/java", 1], ["d", "b", 2], ["f", "B.java", 3], ["f", "A.java", 2], ["f", "lib.rs", 1],
    ["f", "Cargo.toml", 0], ["f", "README.md", 0],
  ]);
  // A closed folder hides its rows, and still knows every file under it.
  expect(shown(new Set(["src/main/java"]))).toEqual([
    ["d", "docs", 0], ["f", "x.md", 1], ["d", "src", 0], ["d", "main/java", 1], ["f", "lib.rs", 1], ["f", "Cargo.toml", 0], ["f", "README.md", 0],
  ]);
  const java = review.fileTree(files).find((r: { path: string }) => r.path === "src/main/java");
  expect(java.files.map((f: { path: string }) => f.path)).toEqual(["src/main/java/A.java", "src/main/java/b/B.java"]);
  // Next and Prev follow the tree.
  expect(review.treeOrder(files).map((f: { path: string }) => f.path)).toEqual(
    ["docs/x.md", "src/main/java/b/B.java", "src/main/java/A.java", "src/lib.rs", "Cargo.toml", "README.md"]);
  expect(review.foldersOf(files, "src/main/java/b/B.java")).toEqual(["src", "src/main/java", "src/main/java/b"]);
});

test("Review filters the files by words of their path and by their type", () => {
  const files = ["src/Main.java", "src/main.rs", "Cargo.lock", "docs/README.md", ".gitignore", "Makefile", "web/App.TSX"].map((path) => ({ path }));
  const paths = (list: Array<{ path: string }>) => list.map((f) => f.path);
  expect(files.map((f) => review.extensionOf(f.path))).toEqual([".java", ".rs", ".lock", ".md", "", "", ".tsx"]);
  // Every word, in any case, anywhere in the path.
  expect(paths(review.filterFiles(files, "  SRC main ", new Set()))).toEqual(["src/Main.java", "src/main.rs"]);
  expect(paths(review.filterFiles(files, "", new Set([".lock", ""])))).toEqual(["src/Main.java", "src/main.rs", "docs/README.md", "web/App.TSX"]);
  expect(paths(review.filterFiles(files, "main", new Set([".rs"])))).toEqual(["src/Main.java"]);
  expect(review.fileTypes([...files, { path: "a/b.rs" }])).toEqual([
    { type: "", count: 2 }, { type: ".rs", count: 2 }, { type: ".java", count: 1 }, { type: ".lock", count: 1 }, { type: ".md", count: 1 }, { type: ".tsx", count: 1 },
  ]);
});

test("Review finds a moved comment by its code and keeps a gone one as outdated", () => {
  const rows = review.diffRows(DIFF);
  const comment = (id: string, line: number, code: string[], status = "open") =>
    ({ id, file: "a.rs", side: "new", line, end_line: line, code, body: "", status });
  const { at, outdated, marked } = review.placeComments([
    comment("here", 4, ["new"]),
    comment("moved", 10, ["keep"]),
    comment("gone", 4, ["removed since"]),
    comment("done", 6, ["last"], "resolved"),
  ], rows);
  const placed = [...at.values()].flat().map((p: { comment: { id: string }; line: number; start: number }) => [p.comment.id, p.line, p.start]);
  expect(placed.sort()).toEqual([["done", 6, 5], ["here", 4, 3], ["moved", 3, 1]]);
  expect(outdated.map((c: { id: string }) => c.id)).toEqual(["gone"]);
  // A resolved comment marks no line.
  expect([...marked].sort()).toEqual([1, 3]);
});

test("Review reads its file, keeps unknown fields and gives duplicate ids free ones", () => {
  const doc = review.readReview(JSON.stringify({
    mine: true,
    comments: [
      { id: "c1", file: "a.rs", line: 3, body: "x", status: "weird" },
      { id: "c1", file: "a.rs", line: 4, end_line: 2, reply: "  " },
      { file: "a.rs", line: "5" },
    ],
  }), "main");
  expect(doc.mine).toBe(true);
  expect(doc.branch).toBe("main");
  expect(doc.comments.map((c: { id: string; status: string; end_line: number; reply: string | null }) => [c.id, c.status, c.end_line, c.reply])).toEqual([
    ["c1", "open", 3, null],
    ["x1", "open", 4, null],
  ]);
  expect(review.nextId(doc)).toBe("c3");
  expect(() => review.readReview("[]", "main")).toThrow();
  expect(() => review.readReview('{"comments": 3}', "main")).toThrow();
  expect(review.reviewName("feature/x", "0123456789abcdef")).toBe("feature~x");
  expect(review.reviewName(null, "0123456789abcdef")).toBe("HEAD~0123456789ab");
});

test("Review tells the agent where each comment is and how to answer", () => {
  const message = review.reviewMessage({
    branch: "feature/x", base: "main", path: "/repo/.git/herdr-review/feature~x.json", summary: "Looks good",
    comments: [
      { id: "c1", file: "src/a.rs", side: "new", line: 3, end_line: 4, code: ["let a = 1;", "let b = 2;"], body: "Why two?", reply: "Merged them" },
      { id: "c2", file: "src/b.rs", side: "old", line: 7, end_line: 7, code: ["gone();"], body: "Keep this", reply: null },
    ],
  });
  expect(message).toContain("2 comments");
  expect(message).toContain("/repo/.git/herdr-review/feature~x.json");
  expect(message).toContain("1. [c1] src/a.rs:3-4\n   | let a = 1;\n   | let b = 2;\n   Why two?\n   (Your earlier reply: Merged them)");
  expect(message).toContain("2. [c2] src/b.rs, removed line 7 (numbered as in the merge base with main)");
  expect(message).toContain("Overall comment:\n  Looks good");
});

test("Review reads the branch's commits and says where a comment on one commit is", () => {
  const sha = (c: string) => c.repeat(40);
  const stdout = `${sha("a")}\x1faaaaaaa\x1fAdd the tree\x1fAnn\x1f2 hours ago\x1e\n${sha("b")}\x1fbbbbbbb\x1fFix: a \x1f in text?\x1fBo\x1f3 days ago\x1e\n`;
  const commits = review.parseCommits(stdout);
  expect(commits.map((c: { short: string; subject: string; author: string; when: string }) => [c.short, c.subject, c.author, c.when])).toEqual([
    ["aaaaaaa", "Add the tree", "Ann", "2 hours ago"],
    ["bbbbbbb", "Fix: a \x1f in text?", "Bo", "3 days ago"],
  ]);
  expect(review.parseCommits("")).toEqual([]);
  const comment = { file: "src/a.rs", line: 3, end_line: 4, ref: "cccccccccccc", commit: "cccccccccccc" };
  expect(review.where({ ...comment, side: "new" }, "main")).toBe("src/a.rs:3-4 (at commit cccccccccccc)");
  expect(review.where({ ...comment, side: "old" }, "main")).toBe("src/a.rs, removed lines 3-4 (numbered as in the parent of commit cccccccccccc)");
  expect(review.where({ ...comment, side: "old", commit: undefined, ref: "worktree" }, "main")).toBe("src/a.rs, removed lines 3-4 (numbered as in the merge base with main)");
});

test("Review wraps comment text at spaces, and cuts words longer than a line", () => {
  expect(review.wrapText("one two three", 7)).toEqual(["one two", "three"]);
  expect(review.wrapText("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
  expect(review.wrapText("a\n\nb", 5)).toEqual(["a", "", "b"]);
});

test("Review offers the agents in the repository first, Claude Code first among them", () => {
  const stdout = JSON.stringify({ terminals: [
    { address: "t1", state: "live", status: "idle", agent: "codex", cwd: "/repo" },
    { address: "t2", state: "live", status: "idle", agent: "claude-code", cwd: "/elsewhere" },
    { address: "t3", state: "live", status: "working", agent: "claude-code", cwd: "/repo/src" },
    { address: "t4", state: "finished", status: "idle", agent: "claude-code", cwd: "/repo" },
    { address: "t5", state: "live", status: null, agent: null, cwd: "/repo" },
    { address: "t6", state: "live", status: "idle", agent: "pi", cwd: "/repository" },
  ] });
  expect(review.agentChoices(stdout, "/repo").map((a: { address: string; name: string; here: boolean }) => [a.address, a.name, a.here])).toEqual([
    ["t3", "Claude Code", true],
    ["t1", "Codex", true],
    ["t2", "Claude Code", false],
    ["t6", "Pi", false],
  ]);
  expect(review.agentChoices("not json", "/repo")).toEqual([]);
});

const kinds = (line: string, language: string | null, state: unknown = null) =>
  syntax.tokenize(line, language, state).tokens.map((t: { text: string; kind: string | null }) => [t.text, t.kind]);

test("Review colors code by its language, from the file name", () => {
  expect([syntax.languageOf("a/b.rs"), syntax.languageOf("x.TSX"), syntax.languageOf("Makefile"), syntax.languageOf("build.gradle.kts"), syntax.languageOf("notes.txt")])
    .toEqual(["rust", "js", "shell", "kotlin", null]);
  expect(kinds("    let x: u32 = foo(1); // hi", "rust")).toEqual([
    ["    ", null], ["let", "keyword"], [" x: ", null], ["u32", "type"], [" = ", null], ["foo", "function"],
    ["(", null], ["1", "number"], ["); ", null], ["// hi", "comment"],
  ]);
  expect(kinds("@Override public void run() {", "java")).toEqual([
    ["@Override", "keyword"], [" ", null], ["public", "keyword"], [" ", null], ["void", "keyword"], [" ", null], ["run", "function"], ["() {", null],
  ]);
  expect(kinds('  "k": [true, 2]', "json")).toEqual([["  ", null], ['"k"', "function"], [": [", null], ["true", "constant"], [", ", null], ["2", "number"], ["]", null]]);
  expect(kinds("plain text", null)).toEqual([["plain text", null]]);
});

test("Review carries a block comment or a long string over to the next lines", () => {
  const open = syntax.tokenize("x = 1 /* open", "c");
  expect(open.state).toEqual({ end: "*/", kind: "comment" });
  expect(kinds("inside", "c", open.state)).toEqual([["inside", "comment"]]);
  expect(kinds("still */ y", "c", open.state)).toEqual([["still */", "comment"], [" y", null]]);
  const doc = syntax.tokenize('s = """doc', "python");
  expect(kinds('end""" + x  # c', "python", doc.state)).toEqual([['end"""', "string"], [" + x  ", null], ["# c", "comment"]]);
});

test("Review's tokens always give back the whole line", () => {
  const samples = ["", " ", "a /* b */ c // d", "'unterminated", '"esc \\\\" q" x', "0x1F 1.5e-3 a1b2", "é ü 中文 x()", "<!-- c --> <a>", "$ {x}", "a::<B>()!"];
  for (const language of ["rust", "js", "java", "kotlin", "c", "go", "python", "shell", "yaml", "toml", "json", "css", "html", "markdown", "sql"]) {
    for (const line of samples) {
      expect(syntax.tokenize(line, language).tokens.map((t: { text: string }) => t.text).join("")).toBe(line);
    }
  }
});
