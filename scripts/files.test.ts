import { test, expect } from "bun:test";
import { readFile, mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = await readFile(new URL("../defaults/mods/files/main.js", import.meta.url), "utf8");
const directorySource = source.slice(source.indexOf("async function directory("), source.indexOf("\nexport default class"));
const loadDirectory = (exec: Function, platform: string, settings = {}) => new Function("exec", "window", "settings", `${directorySource}; return directory;`)(exec, () => ({ platform }), () => settings);
// Hidden like the app's spawns: a visible console would give PowerShell UTF-8 and hide code page bugs.
const execHere = async (command: string, args: string[], options: { cwd?: string } = {}) => {
  const p = Bun.spawn([command, ...args], { cwd: options.cwd, stdout: "pipe", stderr: "pipe", windowsHide: true });
  const [code, stdout, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code, stdout, stderr };
};
const hostPlatform = process.platform === "win32" ? "windows" : process.platform;
const directory = loadDirectory(execHere, hostPlatform);

test("Files previews guest files under / without constructing a UNC path", async () => {
  const reads: string[] = [];
  const Files = new Function("View", "readTextFile", `${source.replace(/^import .*;$/gm, "").replace("export default class", "class")}; return Files;`)(
    class {}, async (path: string) => { reads.push(path); return null; },
  );
  const files = new Files();
  files.root = "/";
  files.current = () => true;
  let pending: Promise<void> | undefined;
  files.show("etc/hosts", { spawn: (f: (cx: { notify(): void }) => Promise<void>) => { pending = f({ notify() {} }); } });
  await pending;
  expect(reads).toEqual(["/etc/hosts"]);
});

test("Files retries a remote Windows directory with PowerShell on that machine", async () => {
  const calls: { command: string; args: string[]; on: string }[] = [];
  const list = loadDirectory(async (command: string, args: string[], options: { on: string }) => {
    calls.push({ command, args, on: options.on });
    if (command === "sh") throw new Error("herdr.exec: cannot start sh: program not found");
    return { code: 0, stdout: '{"name":"中文.txt","dir":false}', stderr: "" };
  }, "linux");
  const path = "C:/O’Brien's $folder";
  expect(await list(path, "winvm")).toEqual([{ name: "中文.txt", dir: false }]);
  expect(calls.map(c => [c.command, c.on])).toEqual([["sh", "winvm"], ["powershell", "winvm"]]);
  expect(calls[0].args.at(-1)).toBe(path);
  expect(calls[1].args.at(-1)).toContain("'C:/O’’Brien''s $folder'");
  expect(calls[1].args.at(-1)).toContain("[Console]::OutputEncoding");
});

test("Files does not mask remote command failures with PowerShell", async () => {
  for (const failure of [new Error("connection lost"), new Error("cannot start sh: permission denied"), { code: 1, stdout: "", stderr: "folder denied" }]) {
    const calls: string[] = [];
    const list = loadDirectory(async (command: string) => {
      calls.push(command);
      if (failure instanceof Error) throw failure;
      return failure;
    }, "linux");
    await expect(list("/folder", "linuxvm")).rejects.toThrow(failure instanceof Error ? failure.message : failure.stderr);
    expect(calls).toEqual(["sh"]);
  }
});

test("Files keeps remote POSIX directory listings on sh", async () => {
  const calls: string[] = [];
  const list = loadDirectory(async (command: string) => {
    calls.push(command);
    return { code: 0, stdout: "d\0folder\0f\0file.txt\0", stderr: "" };
  }, "windows");
  expect(await list("/folder", "linuxvm")).toEqual([{ name: "folder", dir: true }, { name: "file.txt", dir: false }]);
  expect(calls).toEqual(["sh"]);
});

test("Files lists literal folder names, not shell expressions", async () => {
  const root = await mkdtemp(join(process.platform === "linux" ? "/var/tmp" : tmpdir(), "herdr-files-"));
  try {
    for (const name of ["Test Folder (ACME)", "O'Brien $folder; (ACME)", "O’Brien ‘quoted’ ‚low‛"]) {
      const folder = join(root, name);
      await mkdir(join(folder, "child"), { recursive: true });
      await writeFile(join(folder, "hello.txt"), "hello");
      const entries = await directory(folder, null);
      expect(entries.sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name))).toEqual([
        { name: "child", dir: true }, { name: "hello.txt", dir: false },
      ]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Files preserves Unicode names when listing and expanding folders", async () => {
  const root = await mkdtemp(join(tmpdir(), "herdr-files-unicode-"));
  try {
    const folder = "中文目录 O'Brien (测试)", file = "项目说明.txt", child = "子文件.txt";
    await mkdir(join(root, folder));
    await writeFile(join(root, file), "hello");
    await writeFile(join(root, folder, child), "hello");
    const entries = await directory(root, null);
    expect(entries).toHaveLength(2);
    expect(entries).toContainEqual({ name: folder, dir: true });
    expect(entries).toContainEqual({ name: file, dir: false });
    expect(await directory(join(root, folder), null)).toEqual([{ name: child, dir: false }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Files follows directory links one level at a time", async () => {
  const root = await mkdtemp(join(tmpdir(), "herdr-files-links-"));
  try {
    const target = join(root, "versions");
    await mkdir(target);
    for (let minor = 1; minor <= 9; minor++) {
      await mkdir(join(target, `0.${minor}.0`));
    }
    await writeFile(join(target, "0.9.0", "STORY.md"), "story preview");
    await mkdir(join(root, ".hidden"));
    await writeFile(join(root, "ordinary.txt"), "ordinary");
    await symlink("versions", join(root, ".kb"), "dir");
    if (process.platform === "win32") await symlink(target, join(root, "junction"), "junction");
    await symlink(join(root, "ordinary.txt"), join(root, "file-link"), "file");
    await symlink(join(root, "missing"), join(root, "dangling"), "dir");
    // A cycle must be listed without recursively walking it.
    await symlink(target, join(target, "loop"), "dir");

    const entries = await directory(root, null);
    expect(entries).toHaveLength(process.platform === "win32" ? 7 : 6);
    if (process.platform === "win32") expect(entries).toContainEqual({ name: "junction", dir: true });
    expect(entries).toContainEqual({ name: ".kb", dir: true });
    expect(entries).toContainEqual({ name: "versions", dir: true });
    expect(entries).toContainEqual({ name: ".hidden", dir: true });
    expect(entries).toContainEqual({ name: "ordinary.txt", dir: false });
    expect(entries).toContainEqual({ name: "file-link", dir: false });
    expect(entries).toContainEqual({ name: "dangling", dir: false });
    const versions = await directory(join(root, ".kb"), null);
    expect(versions).toHaveLength(10);
    for (let minor = 1; minor <= 9; minor++) {
      expect(versions).toContainEqual({ name: `0.${minor}.0`, dir: true });
    }
    expect(versions).toContainEqual({ name: "loop", dir: true });
    expect(await directory(join(root, ".kb", "0.9.0"), null)).toEqual([{ name: "STORY.md", dir: false }]);
    expect(await readFile(join(root, ".kb", "0.9.0", "STORY.md"), "utf8")).toBe("story preview");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Files uses guest shell only for WSL or remote folders on Windows", async () => {
  for (const [platform, wsl, on, command] of [
    ["windows", null, null, "powershell"],
    ["windows", "Ubuntu", null, "sh"],
    ["windows", null, "remote", "sh"],
    ["linux", null, null, "sh"],
    ["macos", null, null, "sh"],
  ]) {
    const calls: [string, string[], unknown][] = [];
    const list = loadDirectory(
      async (name: string, args: string[], options: unknown) => {
        calls.push([name, args, options]);
        return { code: 0, stdout: name === "sh" ? "f\0note.txt\0" : '[{"name":"note.txt","dir":false}]', stderr: "" };
      }, platform as string, { wsl },
    );
    const path = "/home/O'Brien [literal]/中文";
    expect(await list(path, on)).toEqual([{ name: "note.txt", dir: false }]);
    expect(calls[0][0]).toBe(command);
    if (command === "sh") {
      expect(calls[0][1].at(-1)).toBe(path);
      expect(calls[0][2]).toEqual({ on });
    }
  }
});

const search = await import("../defaults/mods/files/search.js");
const loadListFiles = (exec: Function, platform: string, settings = {}) =>
  new Function("exec", "window", "settings", "parsePaths", "WALK", "WALK_POWERSHELL", `${directorySource}; return listFiles;`)(
    exec, () => ({ platform }), () => settings, search.parsePaths, search.WALK, search.WALK_POWERSHELL,
  );

test("Files search lists each path once and drops a path that exec cut", () => {
  expect(search.parsePaths("a.txt\0src/b.js\0a.txt\0")).toEqual({ paths: ["a.txt", "src/b.js"], limited: false });
  expect(search.parsePaths("./x/y.md\0./z\0")).toEqual({ paths: ["x/y.md", "z"], limited: false });
  expect(search.parsePaths("a\0b/ha")).toEqual({ paths: ["a"], limited: true });
  expect(search.parsePaths("")).toEqual({ paths: [], limited: false });
  const many = search.parsePaths(Array.from({ length: search.MAX_FILES + 5 }, (_, i) => `f${i}\0`).join(""));
  expect([many.paths.length, many.limited]).toEqual([search.MAX_FILES, true]);
});

test("Files search finds every word in the path, file names first", () => {
  const paths = ["src/main.js", "docs/main-notes.md", "src/mains/x.txt", "tests/remain.js", "README.md", "src/Main.java"];
  // Names that start with the word, the shorter path first, then names that hold it, then folders that hold it.
  expect(search.searchFiles(paths, "main")).toEqual({
    matches: ["src/main.js", "src/Main.java", "docs/main-notes.md", "tests/remain.js", "src/mains/x.txt"], total: 5,
  });
  expect(search.searchFiles(paths, "src JS").matches).toEqual(["src/main.js"]);
  expect(search.searchFiles(paths, "main", 2)).toEqual({ matches: ["src/main.js", "src/Main.java"], total: 5 });
  expect(search.searchFiles(paths, "  ")).toEqual({ matches: [], total: 0 });
  const lower = paths.map((path) => path.toLowerCase());
  expect(search.searchFiles(paths, "MAIN", search.SHOWN, lower)).toEqual(search.searchFiles(paths, "main"));
});

test("Files search walks a folder outside Git without build output or folder links, and asks Git inside one", async () => {
  const root = await mkdtemp(join(tmpdir(), "herdr-files-search-"));
  const list = loadListFiles(execHere, hostPlatform);
  try {
    for (const path of ["src/a.js", "src/deep/b.txt", "build/c.o", "node_modules/p/i.js", "src/build", "中文 O'Brien.md"]) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), "x");
    }
    await symlink(join(root, "src"), join(root, "src-link"), process.platform === "win32" ? "junction" : "dir");
    const walked = await list(root, null);
    expect(walked.paths.sort()).toEqual(["src/a.js", "src/build", "src/deep/b.txt", "中文 O'Brien.md"].sort());
    expect(walked.limited).toBe(false);
    await rm(join(root, "src-link"), { recursive: false, force: true });
    await writeFile(join(root, ".gitignore"), "*.txt\n");
    expect((await execHere("git", ["init", "-q"], { cwd: root })).code).toBe(0);
    // Git's tracked and untracked files, without the ignored ones: Git decides what is build output.
    expect((await list(root, null)).paths.sort()).toEqual(
      [".gitignore", "build/c.o", "node_modules/p/i.js", "src/a.js", "src/build", "中文 O'Brien.md"].sort(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Files search walks only when Git lists nothing, with PowerShell where Windows has no sh", async () => {
  for (const [platform, wsl, on, git, walker] of [
    ["linux", null, null, { code: 0, stdout: "a.txt\0" }, null],
    ["linux", null, null, { code: 128, stdout: "" }, "sh"],
    // A folder that Git ignores as a whole.
    ["linux", null, null, { code: 0, stdout: "" }, "sh"],
    ["windows", null, null, { code: 128, stdout: "" }, "powershell"],
    ["windows", "Ubuntu", null, { code: 128, stdout: "" }, "sh"],
    ["linux", null, "winvm", { code: 128, stdout: "" }, "powershell"],
  ] as [string, string | null, string | null, { code: number; stdout: string }, string | null][]) {
    const calls: { command: string; args: string[]; options: { cwd?: string; on?: string | null } }[] = [];
    const list = loadListFiles(async (command: string, args: string[], options: { cwd?: string; on?: string | null }) => {
      calls.push({ command, args, options });
      if (command === "git") return { ...git, stderr: "" };
      if (command === "sh" && on === "winvm") throw new Error("herdr.exec: cannot start sh: program not found");
      return { code: 0, stdout: "b.txt\0", stderr: "" };
    }, platform, { wsl });
    const root = "C:/O’Brien's $folder";
    expect((await list(root, on)).paths).toEqual(walker ? ["b.txt"] : ["a.txt"]);
    expect(calls[0]).toMatchObject({ command: "git", options: { cwd: root, on } });
    if (!walker) expect(calls).toHaveLength(1);
    else {
      const last = calls.at(-1)!;
      expect(last.command).toBe(walker);
      if (walker === "sh") expect(last).toMatchObject({ args: ["-c", search.WALK], options: { cwd: root, on } });
      else expect(last.args.at(-1)).toContain(`& { ${search.WALK_POWERSHELL} } 'C:/O’’Brien''s $folder'`);
    }
  }
});

const reveal = await import("../defaults/mods/menu/reveal.js");

test("Open in Files shows the layout's Files block and every node above it", async () => {
  const changes = { id: "changes", type: "block", content: { mod: "changes" } };
  const body = { id: "panel-body", type: "stack", active: "changes", children: [{ id: "files", type: "block", content: { mod: "files" } }, changes] };
  const root = { id: "root", type: "row", children: [{ id: "main", type: "block", content: { mod: "pane" } }, { id: "panel", type: "column", hidden: true, children: [body] }] };
  expect(reveal.revealSteps(root, "files")).toEqual({ steps: [["layout.show", { id: "panel" }], ["layout.select", { stack: "panel-body", child: "files" }]] });
  expect(reveal.revealSteps({ ...root, children: [root.children[0], { ...root.children[1], hidden: false, children: [{ ...body, active: "files" }] }] }, "files")).toEqual({ steps: [] });
  expect(reveal.revealSteps({ id: "root", type: "row", children: [changes] }, "files")).toEqual({ error: "missing" });
  // The commands name nodes by id: a stack to switch or a hidden node without one cannot change.
  const { id: _stack, ...nameless } = body;
  expect(reveal.revealSteps({ ...root, children: [root.children[0], { ...root.children[1], hidden: false, children: [nameless] }] }, "files")).toEqual({ error: "no-id" });
  const { id: _panel, ...hiddenNameless } = root.children[1];
  expect(reveal.revealSteps({ ...root, children: [root.children[0], { ...hiddenNameless, children: [{ ...body, active: "files" }] }] }, "files")).toEqual({ error: "no-id" });
  // A layout option that sets the panel's visibility wins over its own `hidden`: layout.show refuses it.
  const options = { side: { kind: "switch", label: "Side panel", default: false, set: { on: { panel: { hidden: false } }, off: { panel: { hidden: true } } } } };
  expect(reveal.revealSteps({ ...root, options }, "files")).toEqual({ error: "option", label: "Side panel" });
  expect(reveal.revealSteps({ ...root, options }, "files", { side: true })).toEqual({ steps: [["layout.select", { stack: "panel-body", child: "files" }]] });
  // The shipped main layout keeps Files in its hidden side panel.
  const main = JSON.parse(await readFile(new URL("../defaults/layouts/main.json", import.meta.url), "utf8"));
  expect(reveal.revealSteps(main, "files")).toEqual({ steps: [["layout.show", { id: "panel" }]] });
});

test("Files shows the file that Open in Files asks for, in its folder, until the focus moves", () => {
  let focus = { space: "s1", tab: "review", pane: "p9", terminal: null, cwd: null };
  const cleared: unknown[] = [];
  const Files = new Function("View", "spaces", "panes", "focused", "setShared", `${source.replace(/^import .*;$/gm, "").replace("export default class", "class")}; return Files;`)(
    class {}, () => [{ id: "s1", active: true, folder: "/home/me", machine: null }], () => [], () => focus,
    (key: string, value: unknown) => cleared.push([key, value]),
  );
  const files = new Files(), shown: unknown[] = [];
  files.refresh = () => {};
  files.show = (path: string, _cx: unknown, at: unknown) => shown.push([path, at]);
  const home = { cwd: "/home/me", on: null, space: "s1" };
  expect(files.where()).toEqual(home);
  // A request without a folder or a file changes nothing.
  files.openAsked({ folder: 3, file: "src/a.rs", at: 1 }, {});
  expect([shown, files.where()]).toEqual([[], home]);
  // Each request is cleared once seen: the value is persisted, and a restart must not show it again.
  expect(cleared).toEqual([["files.open", null]]);
  files.openAsked({ folder: "/repo", file: "src/a.rs", on: null, line: 12, at: 2 }, {});
  expect(shown).toEqual([["src/a.rs", { file: "src/a.rs", line: 11, column: 0, length: 0 }]]);
  expect(files.asked).toBe(2);
  expect(files.where()).toEqual({ cwd: "/repo", on: null, space: "s1" });
  // Another tab in the same folder ends it, and coming back does not bring it back.
  focus = { ...focus, tab: "t2", pane: "p1" };
  expect(files.where()).toEqual(home);
  focus = { ...focus, tab: "review", pane: "p9" };
  expect(files.where()).toEqual(home);
  files.openAsked({ folder: "/repo", file: "README.md", on: "devbox", line: null, at: 3 }, {});
  expect(shown.at(-1)).toEqual(["README.md", null]);
  expect(files.where()).toEqual({ cwd: "/repo", on: "devbox", space: "s1" });
  expect(cleared.length).toBe(3);
});

test("Files shows the last line when asked for a line past the end", async () => {
  const Files = new Function("View", "settings", `${source.replace(/^import .*;$/gm, "").replace("export default class", "class")}; return Files;`)(
    class {}, () => ({ font_size: 13 }),
  );
  const files = new Files(), selected: unknown[] = [];
  const state = { value: () => "a\nbb\nccc\n", set_selected_range: (range: unknown) => selected.push(range) };
  files.code = state;
  const reveal = async (line: number) => {
    let done: Promise<unknown> = Promise.resolve();
    files.reveal(state, { line, column: 0, length: 0 }, { spawn: (f: (cx: unknown) => Promise<unknown>) => { done = f({ sleep: async () => {} }); } });
    await done;
    return selected.at(-1);
  };
  // Lines removed at the end of a file stand for the line after the last one: the last line shows.
  expect(await reveal(9)).toEqual({ start: 5, end: 5 });
  expect(await reveal(1)).toEqual({ start: 2, end: 2 });
});

const definitions = await import("../defaults/mods/files/definitions.js");
// The click on the `nth` whole-name occurrence of `word`, one character in.
const clickOn = (text: string, word: string, nth = 0) => {
  const all = [...text.matchAll(new RegExp(`(?<![A-Za-z0-9_$])${word}(?![A-Za-z0-9_$])`, "g"))];
  return definitions.wordAt(text, all[nth].index! + 1);
};
const lineWith = (text: string, needle: string) => text.split("\n").findIndex(line => line.includes(needle));
const declaredAt = (text: string, word: string, nth: number) => definitions.localDefinitions(text, clickOn(text, word, nth))[0]?.line ?? null;

const JAVA = `package demo;

public class Greeter extends Base implements Speaker {
    private static final int MAX_SIZE = 3;
    private final String name;

    public Greeter(String name) {
        this.name = name;
    }

    @Override
    public String greet(String other, int times) {
        String message = "Hi " + other;
        for (int i = 0; i < times; i++) {
            message = helper(message);
        }
        return message + name + MAX_SIZE;
    }

    private static <T> List<T> helper(T value) {
        return List.of(value);
    }
}`;

const KOTLIN = `package demo

data class User(val name: String, val age: Int) {
    fun greet(other: User): String {
        val text = "Hi \${other.name}"
        return shout(text) + name
    }
}

fun User.shout(value: String) = value.uppercase()

fun main() {
    val user = User("Ann", 3)
    println(user.greet(user))
}`;

test("Files finds Java declarations in the shown file, in scope", () => {
  expect(declaredAt(JAVA, "helper", 0)).toBe(lineWith(JAVA, "List<T> helper("));
  expect(declaredAt(JAVA, "message", 3)).toBe(lineWith(JAVA, "String message ="));
  // The constructor's parameter is out of scope in greet: the field is meant.
  expect(declaredAt(JAVA, "name", 4)).toBe(lineWith(JAVA, "private final String name;"));
  expect(declaredAt(JAVA, "name", 3)).toBe(lineWith(JAVA, "public Greeter(String name)"));
  expect(declaredAt(JAVA, "MAX_SIZE", 1)).toBe(lineWith(JAVA, "MAX_SIZE = 3"));
  expect(definitions.localDefinitions(JAVA, clickOn(JAVA, "greet", 0))).toEqual([]);
  expect(definitions.wordAt(JAVA, JAVA.indexOf("return") + 2)).toBeNull();
});

test("Files keeps a parameter to its function's body, also on one line", () => {
  const text = `class A {
  String name;
  A(String name) { this.name = name; }
  void f() { print(name); }
  void g(int a) {}
  void g(String b) { g(1); }
  int twice(int n) { return n * 2; }
  void h() { twice(n); }
}`;
  const shown = (word: string, nth: number) =>
    definitions.shownDefinitions(definitions.localDefinitions(text, clickOn(text, word, nth))).map((d: { line: number }) => d.line);
  // The constructor's parameter is out of scope in f: the field is meant.
  expect(shown("name", 4)).toEqual([lineWith(text, "String name;")]);
  // In the constructor's body, the parameter hides the field.
  expect(shown("name", 3)).toEqual([lineWith(text, "A(String name)")]);
  // A call lists every overload.
  expect(shown("g", 2)).toEqual([lineWith(text, "void g(String b)"), lineWith(text, "void g(int a)")]);
  // Outside twice, its parameter declares nothing.
  expect(shown("n", 2)).toEqual([]);
});

test("Files finds Kotlin declarations in the shown file", () => {
  expect(declaredAt(KOTLIN, "shout", 0)).toBe(lineWith(KOTLIN, "fun User.shout("));
  expect(declaredAt(KOTLIN, "text", 1)).toBe(lineWith(KOTLIN, "val text ="));
  expect(declaredAt(KOTLIN, "name", 1)).toBe(lineWith(KOTLIN, "data class User("));
  expect(declaredAt(KOTLIN, "other", 1)).toBe(lineWith(KOTLIN, "fun greet(other"));
  expect(declaredAt(KOTLIN, "User", 3)).toBe(lineWith(KOTLIN, "data class User("));
  expect(declaredAt(KOTLIN, "value", 1)).toBe(lineWith(KOTLIN, "fun User.shout("));
});

test("Files keeps a Kotlin parameter to an expression body on several lines", () => {
  const text = `class Shape(val width: Int) {
    fun area(width: Int, height: Int): Int =
        width * height

    fun label(width: Int) = when (width) {
        0 -> "none"
        else -> "w" + width
    }

    fun chain(width: Int) = listOf(width)
        .map { it + width }

    fun other() = width
}`;
  expect(declaredAt(text, "width", 2)).toBe(lineWith(text, "fun area("));
  expect(declaredAt(text, "width", 5)).toBe(lineWith(text, "fun label("));
  expect(declaredAt(text, "width", 8)).toBe(lineWith(text, "fun chain("));
  // After the bodies end, their parameters declare nothing: the property is meant.
  expect(declaredAt(text, "width", 9)).toBe(lineWith(text, "class Shape("));
});

test("Files tells declarations from calls", () => {
  const kind = definitions.declarationKind;
  expect(kind("    public Greeter(String name) {", "Greeter")).toBe(definitions.FUNCTION_KIND);
  expect(kind("    public static <K, V> Map<K, List<V>> group(List<V> items) {", "group")).toBe(definitions.FUNCTION_KIND);
  expect(kind("    void run(int times);", "run")).toBe(definitions.FUNCTION_KIND);
  expect(kind("inline fun <reified T> List<T>.second(): T? = null", "second")).toBe(definitions.FUNCTION_KIND);
  expect(kind("object Registry {", "Registry")).toBe(definitions.TYPE_KIND);
  for (const [line, word] of [["            message = helper(message);", "helper"], ["        return helper(x);", "helper"],
    ["        Foo f = new Foo(1);", "Foo"], ["    // class Greeter is old", "Greeter"], ["    val x = shout(text)", "shout"]]) {
    expect(kind(line, word)).toBeNull();
  }
});

test("Files ranks declarations from other files", () => {
  const base = { word: "Base", call: false, member: false };
  expect(definitions.rankDefinitions([
    { path: "src/a/Base.java", line: 3, text: "public abstract class Base {" },
    { path: "src/b/Other.java", line: 10, text: "class Base2 extends Base {" },
    { path: "src/c/Util.kt", line: 1, text: "typealias Base = String" },
  ], base, "src/a/Greeter.java").map((m: { path: string }) => m.path)).toEqual(["src/a/Base.java"]);
  const run = { word: "run", call: true, member: true };
  expect(definitions.rankDefinitions([
    { path: "x/far/Task.java", line: 4, text: "    public void run() {" },
    { path: "src/a/Job.kt", line: 2, text: "    override fun run() = Unit" },
    { path: "src/a/Greeter.java", line: 7, text: "    void run() {" },
    { path: "x/Y.java", line: 5, text: "        String run = null;" },
    { path: "x/Z.java", line: 5, text: "        task.run();" },
  ], run, "src/a/Greeter.java").map((m: { path: string; line: number }) => `${m.path}:${m.line}`)).toEqual(["src/a/Job.kt:2", "x/far/Task.java:4"]);
  expect(definitions.parseGrep("src/A.java\u00003\u0000class A {\n./B.kt\u000012:fun b() = 1:2\n")).toEqual([
    { path: "src/A.java", line: 3, text: "class A {" }, { path: "B.kt", line: 12, text: "fun b() = 1:2" },
  ]);
});
