// The review tab's pure parts: no Herdr or GPUI calls, so a test can load them alone.

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

// Text draws a tab as nothing: pad each to the next 4-column stop.
export const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// One row per diff line. `old` numbers the base's lines, `new` the branch's.
// `raw` is the line as the file has it; `text` is what the tab shows.
export function diffRows(lines) {
  let old = 0, next = 0;
  const rows = [];
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) { old = +hunk[1]; next = +hunk[2]; rows.push({ kind: "@", text: line }); continue; }
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    const kind = line[0], raw = line.slice(1);
    const text = untab(raw.replace(/\r$/, "")) || " ";
    if (kind === "-") rows.push({ kind, old: old++, raw, text });
    else if (kind === "+") rows.push({ kind, new: next++, raw, text });
    else if (kind === " ") rows.push({ kind, old: old++, new: next++, raw, text });
    else rows.push({ kind: "", text: line });
  }
  return rows;
}

// A comment on a removed line is on the "old" side; every other line is on the "new" side.
export const sideOf = (row) => row.kind === "-" ? "old" : "new";
export const numberOn = (row, side) => side === "old" ? (row.kind === "-" ? row.old : undefined) : row.new;

// The line of the reviewed file that diff row `i` stands for, 1-based, for Open in Files. A
// removed line stands for the line that took its place: the next line of its hunk, else the line
// after the last one before it, else the line after the one that a `+N,0` hunk header names (a
// hunk that keeps no line). null for a hunk header. A line past the end is the Files panel's to
// limit: it does not know the file.
export function fileLineOf(rows, i) {
  const row = rows[i];
  if (!row?.kind || row.kind === "@") return null;
  if (row.new !== undefined) return row.new;
  for (let j = i + 1; j < rows.length && rows[j].kind !== "@"; j++) if (rows[j].new !== undefined) return rows[j].new;
  for (let j = i - 1; j >= 0; j--) {
    if (rows[j].new !== undefined) return rows[j].new + 1;
    // A hunk that keeps no line: `+N,0` names the line before the removed ones.
    if (rows[j].kind === "@") { const m = /\+(\d+)(?:,(\d+))?/.exec(rows[j].text); return m ? Number(m[1]) + (m[2] === "0" ? 1 : 0) || 1 : null; }
  }
  return null;
}

// Lines of at most `cols` characters, broken at spaces where possible: the script knows each
// line, so it knows the height of the text before the window draws it.
export function wrapText(text, cols) {
  const out = [];
  for (const paragraph of String(text).split("\n")) {
    let rest = paragraph;
    while (rest.length > cols) {
      let cut = rest.lastIndexOf(" ", cols);
      if (cut <= 0) cut = cols;
      out.push(rest.slice(0, cut).trimEnd());
      rest = rest.slice(cut).replace(/^ +/, "");
    }
    if (rest || rest === paragraph) out.push(rest);
  }
  return out;
}

// The changed files, from `git diff --numstat -z` and `--name-status -z` (both with --no-renames),
// with the untracked files as new ones. Files that git lists with no change in their text
// (only their stat data or their mode changed) stay out.
export function changedFiles(numstat, nameStatus, untracked = []) {
  const stats = new Map();
  for (const entry of numstat.split("\0")) {
    const [add, del, ...path] = entry.split("\t");
    if (path.length) stats.set(path.join("\t"), { add: add === "-" ? 0 : +add, del: del === "-" ? 0 : +del, binary: add === "-" });
  }
  const files = [], parts = nameStatus.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i][0], path = parts[i + 1], stat = stats.get(path) ?? { add: 0, del: 0, binary: false };
    if (!path || (status === "M" && !stat.add && !stat.del && !stat.binary)) continue;
    files.push({ path, status: status === "U" || status === "T" ? status : status === "A" || status === "D" ? status : "M", ...stat, fresh: false });
  }
  for (const path of untracked) {
    if (path && !files.some((f) => f.path === path)) files.push({ path, status: "A", add: null, del: 0, binary: false, fresh: true });
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

const byName = (a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : a < b ? -1 : a > b ? 1 : 0;

// The changed files as a tree, as rows in the order the list shows them: in each folder, its
// folders first, then its files, each by name. A folder that holds only one folder shares its row
// ("src/main/java"). A folder in `collapsed` (by path) shows no rows under it.
// Rows: { dir: true, path, name, depth, files } (files: every file under it) or { dir: false, file, path, name, depth }.
export function fileTree(files, collapsed = new Set()) {
  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push(file);
  }
  const under = (node) => [...node.files, ...[...node.dirs.values()].flatMap(under)];
  const rows = [];
  const walk = (node, prefix, depth) => {
    for (const name of [...node.dirs.keys()].sort(byName)) {
      let child = node.dirs.get(name), label = name, path = prefix + name;
      while (!child.files.length && child.dirs.size === 1) {
        const [next, only] = child.dirs.entries().next().value;
        label += `/${next}`; path += `/${next}`; child = only;
      }
      rows.push({ dir: true, path, name: label, depth, files: under(child) });
      if (!collapsed.has(path)) walk(child, `${path}/`, depth + 1);
    }
    const named = node.files.map((file) => ({ file, name: file.path.slice(prefix.length) }));
    for (const { file, name } of named.sort((a, b) => byName(a.name, b.name))) rows.push({ dir: false, file, path: file.path, name, depth });
  };
  walk(root, "", 0);
  return rows;
}

// A file's type for the filter: its extension in lower case (".rs"), or "" when it has none.
// A name whose only dot starts it (".gitignore") has none.
export function extensionOf(path) {
  const name = path.slice(path.lastIndexOf("/") + 1), dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

// The files that the filter shows: every word of `query` is in the path (case ignored),
// and the type is not in `hidden`.
export function filterFiles(files, query, hidden) {
  const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return files.filter((f) => !hidden.has(extensionOf(f.path)) && words.every((w) => f.path.toLowerCase().includes(w)));
}

// The types of the files, the most common first: [{ type, count }].
export function fileTypes(files) {
  const counts = new Map();
  for (const f of files) { const type = extensionOf(f.path); counts.set(type, (counts.get(type) ?? 0) + 1); }
  return [...counts].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count || byName(a.type, b.type));
}

// The files in the order the tree shows them: Next and Prev follow it.
export const treeOrder = (files) => fileTree(files).filter((row) => !row.dir).map((row) => row.file);

// The folders above a file, by path, as the tree names them: those to open to show it.
export const foldersOf = (files, path) =>
  fileTree(files).filter((row) => row.dir && path.startsWith(`${row.path}/`)).map((row) => row.path);

// Where each comment shows in a file's rows: under the last line it covers.
// A comment whose line moved is found again by its code, at the nearest line
// with the same text. A comment whose code is gone from the diff is outdated.
export function placeComments(comments, rows) {
  const index = new Map();
  rows.forEach((row, i) => {
    for (const side of ["old", "new"]) {
      const number = numberOn(row, side);
      if (number !== undefined) index.set(`${side}:${number}`, i);
    }
  });
  const at = new Map(), outdated = [], marked = new Set();
  for (const comment of comments) {
    const span = Math.max(0, (comment.end_line ?? comment.line) - comment.line);
    const first = comment.code?.[0];
    let start = index.get(`${comment.side}:${comment.line}`);
    if (start !== undefined && first !== undefined && rows[start].raw !== first) start = undefined;
    if (start === undefined && first?.trim()) {
      let best = Infinity;
      rows.forEach((row, i) => {
        const number = numberOn(row, comment.side);
        if (number === undefined || row.raw !== first) return;
        const distance = Math.abs(number - comment.line);
        if (distance < best) { best = distance; start = i; }
      });
    }
    if (start === undefined) { outdated.push(comment); continue; }
    const from = numberOn(rows[start], comment.side);
    const end = index.get(`${comment.side}:${from + span}`) ?? start;
    const placed = { comment, start, end, line: from, end_line: from + (end === start ? 0 : span) };
    at.set(end, [...(at.get(end) ?? []), placed]);
    if (comment.status !== "resolved") for (let i = start; i <= end; i++) marked.add(i);
  }
  return { at, outdated, marked };
}

// The review file's name for a branch. Git refuses "~" in branch names, so "/" can become one.
export const reviewName = (branch, head) => branch ? branch.replaceAll("/", "~") : `HEAD~${head.slice(0, 12)}`;

const STATUSES = ["open", "addressed", "resolved"];

// The review as Herdr keeps it, from the file's text. Fields Herdr does not know stay.
// Throws when the text is not a review, so a hand edit gone wrong is never overwritten.
export function readReview(text, branch) {
  const doc = text === null ? {} : JSON.parse(text);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("not a JSON object");
  if (doc.comments !== undefined && !Array.isArray(doc.comments)) throw new Error("\"comments\" is not a list");
  const comments = (doc.comments ?? []).filter((c) => c && typeof c.file === "string" && Number.isInteger(c.line)).map((c) => ({
    ...c,
    id: String(c.id ?? ""),
    side: c.side === "old" ? "old" : "new",
    end_line: Number.isInteger(c.end_line) && c.end_line > c.line ? c.end_line : c.line,
    code: Array.isArray(c.code) ? c.code.map(String) : [],
    body: String(c.body ?? ""),
    status: STATUSES.includes(c.status) ? c.status : "open",
    reply: typeof c.reply === "string" && c.reply.trim() ? c.reply : null,
    sent: c.sent ?? null,
  }));
  // A comment without an id, or with the id of an earlier one, gets a free one.
  const taken = new Set(comments.map((c) => c.id).filter(Boolean)), seen = new Set();
  let n = 0;
  for (const c of comments) {
    if (c.id && !seen.has(c.id)) { seen.add(c.id); continue; }
    do c.id = `x${++n}`; while (taken.has(c.id));
    taken.add(c.id);
    seen.add(c.id);
  }
  return {
    ...doc,
    version: 1,
    branch: doc.branch ?? branch,
    base: typeof doc.base === "string" && doc.base ? doc.base : null,
    summary: typeof doc.summary === "string" ? doc.summary : "",
    summary_sent: typeof doc.summary_sent === "string" ? doc.summary_sent : "",
    viewed: doc.viewed && typeof doc.viewed === "object" && !Array.isArray(doc.viewed) ? doc.viewed : {},
    comments,
  };
}

export const reviewText = (doc) => JSON.stringify(doc, null, 2) + "\n";

export function nextId(doc) {
  const used = new Set(doc.comments.map((c) => c.id));
  let n = doc.comments.length + 1;
  while (used.has(`c${n}`)) n++;
  return `c${n}`;
}

// The commits of `git log --format=%H%x1f%h%x1f%s%x1f%an%x1f%ar%x1e`, newest first.
export function parseCommits(stdout) {
  return String(stdout).split("\x1e").map((record) => record.replace(/^\n/, "").split("\x1f"))
    .filter((fields) => fields.length >= 5 && /^[0-9a-f]{7,}$/.test(fields[0]))
    // The message is what lies between the short hash and the author: it keeps any character.
    .map((f) => ({ sha: f[0], short: f[1], subject: f.slice(2, -2).join("\x1f"), author: f.at(-2), when: f.at(-1) }));
}

// "src/a.rs:12-14", or the removed lines' numbers in the base. A comment made on one commit
// (`commit`) has the numbers of that commit, or of its parent for removed lines.
export function where(comment, base) {
  const lines = comment.end_line > comment.line ? `${comment.line}-${comment.end_line}` : `${comment.line}`;
  if (comment.side === "old") {
    const numbered = comment.commit ? `the parent of commit ${comment.commit}` : `the merge base with ${base}`;
    return `${comment.file}, removed line${comment.end_line > comment.line ? "s" : ""} ${lines} (numbered as in ${numbered})`;
  }
  return `${comment.file}:${lines}${comment.ref && comment.ref !== "worktree" ? ` (at commit ${comment.ref})` : ""}`;
}

// What the agent reads: the comments with their code, and how to answer in the review file.
export function reviewMessage({ branch, base, path, summary, comments }) {
  const count = comments.length === 1 ? "1 comment" : `${comments.length} comments`;
  const out = [
    `Code review of branch \`${branch}\` against \`${base}\`, from the Herdr review tab: ${count}.` +
      " Line numbers are those of the files in the working tree unless a comment names a commit.",
    `Address each comment. Then answer in the review file ${path}: for each comment id that you handled,` +
      ` set "status" to "addressed" and set "reply" to one line that says what you changed, or why you changed nothing.` +
      " Change no other field. Herdr shows your replies next to the comments.",
  ];
  if (summary?.trim()) out.push("", "Overall comment:", ...summary.trim().split("\n").map((l) => `  ${l}`));
  comments.forEach((c, i) => {
    out.push("", `${i + 1}. [${c.id}] ${where(c, base)}`);
    for (const line of c.code.slice(0, 12)) out.push(`   | ${line.replace(/\r$/, "")}`);
    if (c.code.length > 12) out.push(`   | … ${c.code.length - 12} more lines`);
    for (const line of c.body.trim().split("\n")) out.push(`   ${line}`);
    if (c.reply) out.push(`   (Your earlier reply: ${c.reply})`);
  });
  return out.join("\n");
}

// The program name a person knows, from `hc ls --json`'s `agent`.
export function agentName(agent) {
  const known = { "claude-code": "Claude Code", claude: "Claude Code", codex: "Codex", pi: "Pi", gemini: "Gemini", opencode: "OpenCode", cursor: "Cursor", amp: "Amp" };
  return known[agent] ?? (agent ? agent[0].toUpperCase() + agent.slice(1) : "Agent");
}

// The agents of `hc ls --json`: those in the repository first, Claude Code first among them.
export function agentChoices(stdout, root) {
  let terminals = [];
  try { terminals = JSON.parse(stdout).terminals ?? []; } catch { return []; }
  const inside = (cwd) => typeof cwd === "string" && (cwd === root || cwd.startsWith(root.endsWith("/") ? root : `${root}/`));
  return terminals
    .filter((t) => t.state === "live" && t.status && t.address)
    .map((t) => ({ address: t.address, name: agentName(t.agent), where: t.where ?? "", status: t.status, here: inside(t.cwd), claude: t.agent === "claude-code" }))
    .sort((a, b) => Number(b.here) - Number(a.here) || Number(b.claude) - Number(a.claude));
}
