// Go to definition for Java and Kotlin, without a language server: a line
// declares a name when it has the shape of a declaration.

export const LANGUAGES = new Set(["java", "kt", "kts"]);

const NAME = /[\p{L}\p{N}_$]/u;
const KEYWORDS = new Set([
  "abstract", "as", "assert", "boolean", "break", "by", "byte", "case", "catch", "char", "class", "companion",
  "const", "constructor", "continue", "data", "default", "do", "double", "else", "enum", "extends", "false",
  "final", "finally", "float", "for", "fun", "if", "implements", "import", "in", "init", "inline", "instanceof",
  "int", "interface", "internal", "is", "lateinit", "long", "native", "new", "null", "object", "open",
  "override", "package", "private", "protected", "public", "record", "return", "sealed", "short", "static",
  "super", "suspend", "switch", "synchronized", "this", "throw", "throws", "true", "try", "typealias", "val",
  "var", "void", "volatile", "when", "where", "while",
]);
// Words that can come before a call but are not its type: `return foo(`, `new Foo(`.
const NOT_TYPES = new Set([
  "return", "new", "throw", "else", "case", "yield", "await", "in", "is", "as", "assert", "not", "and", "or",
  "to", "when", "if", "while", "for", "do", "try", "catch", "finally", "package", "import", "break", "continue",
  "throws", "extends", "implements", "super", "this", "default", "until", "step", "downTo",
]);
const MODIFIERS = "(?:(?:public|protected|private|internal|static|final|abstract|synchronized|native|default|strictfp|override|open|suspend|inline|operator|infix|transient|volatile|const|lateinit|sealed|data|@[A-Za-z0-9_$.]+(?:\\([^)]*\\))?)\\s+)*";
const TYPE = "([A-Za-z0-9_$.<>\\[\\]?, ]*?[A-Za-z0-9_$>\\]?])";
const BEFORE = "(?:^|[^A-Za-z0-9_$])", AFTER = "(?![A-Za-z0-9_$])";

/** What a line can declare. */
export const TYPE_KIND = "type", FUNCTION_KIND = "function", FIELD_KIND = "field", LOCAL_KIND = "local";

const quote = (word) => word.replace(/\$/g, "\\$");
const firstWord = (type) => type.trim().split(/[\s<.[]/)[0];

/** Whether `line` has `word` as a parameter: `(final Type name,` in Java, `(name: Type` in Kotlin. */
function isParameter(line, word) {
  const w = quote(word);
  return new RegExp(`[(,]\\s*(?:final\\s+)?(?:@[A-Za-z0-9_$.]+\\s+)*[A-Za-z0-9_$.<>\\[\\]?]+\\s+${w}\\s*[,)]`).test(line)
    || new RegExp(`[(,]\\s*${w}\\s*:(?!:)`).test(line);
}

/**
 * The name around `offset` in `text`, or null: `{ word, start, end, call, member }`.
 * `call`: a call follows (`foo(`, `foo<T>(`). `member`: a dot comes before (`user.name`).
 */
export function wordAt(text, offset) {
  let start = Math.max(0, Math.min(offset, text.length)), end = start;
  while (start > 0 && NAME.test(text[start - 1])) start--;
  while (end < text.length && NAME.test(text[end])) end++;
  const word = text.slice(start, end);
  if (!word || /^\p{N}/u.test(word) || KEYWORDS.has(word)) return null;
  const before = text.slice(Math.max(0, start - 3), start);
  return {
    word, start, end,
    call: /^\s*(?:<[^<>()]*>\s*)?\(/.test(text.slice(end, end + 200)),
    member: /\.\s*$/.test(before) && !/\.\.\s*$/.test(before),
  };
}

/** What `line` declares under the name `word`, or null. */
export function declarationKind(line, word) {
  const code = line.slice(0, 400).replace(/(^|[^:])\/\/.*$/, "$1"), trimmed = code.trim();
  if (!trimmed || trimmed.startsWith("*") || trimmed.startsWith("/*")) return null;
  const w = quote(word);
  if (new RegExp(`${BEFORE}(?:class|interface|enum|record|object|typealias)\\s+${w}${AFTER}`).test(code)) return TYPE_KIND;
  if (new RegExp(`${BEFORE}fun\\s+(?:<[^>]*>\\s*)?(?:[A-Za-z0-9_$.<>?, ]*\\.)?${w}\\s*[(<]`).test(code)) return FUNCTION_KIND;
  const method = new RegExp(`^\\s*${MODIFIERS}(?:<[^>]*>\\s+)?${TYPE}\\s+${w}\\s*\\(`).exec(code);
  if (method && !NOT_TYPES.has(firstWord(method[1]))) return FUNCTION_KIND;
  // A Java constructor: `public Foo(int x) {`, never a statement.
  if (/^\p{Lu}/u.test(word) && new RegExp(`^\\s*${MODIFIERS}${w}\\s*\\([^;]*$`).test(code)) return FUNCTION_KIND;
  if (new RegExp(`${BEFORE}(?:val|var)\\s+${w}${AFTER}`).test(code)) return FIELD_KIND;
  const field = new RegExp(`^\\s*(${MODIFIERS})${TYPE}\\s+${w}\\s*(?:=|;|,|$)`).exec(code);
  // Without a modifier, a Java field looks like a local: only its own file finds it.
  if (field && !NOT_TYPES.has(firstWord(field[2]))) return field[1].trim() ? FIELD_KIND : LOCAL_KIND;
  if (isParameter(code, word)) return LOCAL_KIND;
  return null;
}

/**
 * How well a declaration of `kind` answers the click `at`: 0 is best, -1 is
 * not at all. A call names a function, or a type's constructor (`User("x")`).
 * After a dot, a local cannot be meant.
 */
export function preference(kind, at) {
  const capital = /^\p{Lu}/u.test(at.word);
  const order = at.call
    ? (capital ? [TYPE_KIND, FUNCTION_KIND] : [FUNCTION_KIND])
    : capital ? [TYPE_KIND, FIELD_KIND, LOCAL_KIND, FUNCTION_KIND]
    : at.member ? [FIELD_KIND, FUNCTION_KIND, TYPE_KIND]
    : [LOCAL_KIND, FIELD_KIND, FUNCTION_KIND, TYPE_KIND];
  return kind ? order.indexOf(kind) : -1;
}

/** The column of `word` as a whole name in `line`. */
export function column(line, word) {
  const match = new RegExp(`${BEFORE}(${quote(word)})${AFTER}`).exec(line);
  return match ? match.index + match[0].length - word.length : Math.max(0, line.indexOf(word));
}

/**
 * The declarations of the clicked name `at` in `text`, the shown file, best
 * first: `{ line, column, kind }`, 0-based. The clicked name is left out when
 * it is the declaration itself.
 */
export function localDefinitions(text, at) {
  const lines = text.split("\n"), found = [];
  let offset = 0, clickLine = 0;
  const starts = lines.map((line) => { const start = offset; offset += line.length + 1; return start; });
  while (clickLine + 1 < lines.length && starts[clickLine + 1] <= at.start) clickLine++;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes(at.word)) continue;
    const kind = declarationKind(lines[i], at.word), rank = preference(kind, at), col = column(lines[i], at.word);
    if (rank < 0 || starts[i] + col === at.start) continue;
    const scoped = i === clickLine || (i < clickLine && (isParameter(lines[i], at.word)
      ? inBody(text, starts[i] + col, at.start)
      : open(text, starts[i] + lines[i].length, at.start)));
    // A parameter names only what is in its function's body, a local what comes after it in its block.
    if (kind === LOCAL_KIND && !scoped) continue;
    found.push({ line: i, column: col, kind, rank, scoped, distance: Math.abs(clickLine - i) });
  }
  // The nearest declaration in scope hides the others (a local `val` hides a property).
  return found.sort((a, b) => a.rank - b.rank || Number(b.scoped) - Number(a.scoped)
    || (a.scoped ? a.distance - b.distance : a.line - b.line));
}

/**
 * The declarations the list shows from `localDefinitions(text, at)`: a local
 * or a parameter hides the others (the nearest in scope wins), else every
 * declaration of the best kind, such as the overloads of a method.
 */
export function shownDefinitions(found) {
  if (!found.length) return [];
  return found[0].kind === LOCAL_KIND ? found.slice(0, 1) : found.filter((d) => d.rank === found[0].rank);
}

/**
 * Whether the block a declaration line ends in is still open at `to`: a local
 * lives until its block closes. Braces in strings and comments count too: a
 * guess, not a parse.
 */
function open(text, from, to) {
  let depth = 0;
  for (let i = from; i < to; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth < 0) return false;
  }
  return true;
}

/**
 * Whether `to` is in the body of the function whose parameter list holds
 * `from`. The body can open and close on the declaration's line. A function
 * without a body (`;`) has none.
 */
function inBody(text, from, to) {
  let i = from, parens = 0;
  for (; i < to; i++) {
    if (text[i] === "(") parens++;
    else if (text[i] === ")" && --parens < 0) break;
  }
  if (i >= to) return true;
  for (i++; i < to && !"{;=".includes(text[i]); i++);
  if (i >= to || text[i] === ";") return false;
  return text[i] === "{" ? open(text, i + 1, to) : inExpression(text, i + 1, to);
}

/**
 * Whether an expression body that starts at `from` (after `fun f(x: Int) =`)
 * still runs at `to`. It ends at the first line end outside brackets, unless
 * the expression goes on: nothing yet after the `=`, a line that ends with an
 * operator, or a next line that starts with one (`.map { }`, `?: 0`).
 */
function inExpression(text, from, to) {
  let depth = 0, last = "";
  for (let i = from; i < to; i++) {
    const ch = text[i];
    if ("({[".includes(ch)) depth++;
    else if (")}]".includes(ch) && --depth < 0) return false;
    if (ch === "\n" && depth === 0) {
      const next = /\S/.exec(text.slice(i + 1, to))?.[0] ?? "";
      if (last && !"=+-*/%&|<>.,?:".includes(last) && !".?&|+-*/:".includes(next || " ")) return false;
    } else if (!/\s/.test(ch)) last = ch;
  }
  return true;
}

/**
 * Extended regular expressions for `git grep -E` or `grep -E`, one per shape
 * of declaration. They find more than declarations: `declarationKind` decides.
 */
export function searchPatterns(word) {
  const w = quote(word), not = "[^A-Za-z0-9_$]";
  return [
    `(class|interface|enum|record|object|typealias)[[:space:]]+${w}(${not}|$)`,
    `(^|${not})fun[[:space:]](.*${not})?${w}[[:space:]]*[(<]`,
    `[]A-Za-z0-9_$>?][[:space:]]+${w}[[:space:]]*([(=;,]|$)`,
    `^[[:space:]]*((public|protected|private)[[:space:]]+)?${w}[[:space:]]*\\(`,
    `(^|${not})(val|var)[[:space:]]+${w}(${not}|$)`,
  ];
}

/**
 * The best declarations among `matches` from other files, `{ path, line, text }`
 * with 1-based lines. A type whose file bears its name (`Foo.java`, `Foo.kt`)
 * wins among types. Locals of other files never count; `from` is the shown file.
 */
export function rankDefinitions(matches, at, from) {
  const dir = (path) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const named = (path) => path.split("/").pop().replace(/\.(java|kts?)$/, "") === at.word;
  const ranked = matches
    .filter((m) => m.path !== from)
    .map((m) => { const kind = declarationKind(m.text, at.word); return { ...m, kind, rank: kind === LOCAL_KIND ? -1 : preference(kind, at) }; })
    .filter((m) => m.rank >= 0);
  if (!ranked.length) return [];
  const best = Math.min(...ranked.map((m) => m.rank));
  const top = ranked.filter((m) => m.rank === best);
  const owners = top.filter((m) => m.kind === TYPE_KIND && named(m.path));
  return (owners.length ? owners : top).sort((a, b) =>
    Number(named(b.path)) - Number(named(a.path))
    || Number(dir(b.path) === dir(from)) - Number(dir(a.path) === dir(from))
    || a.path.length - b.path.length || a.path.localeCompare(b.path) || a.line - b.line);
}

/** `grep -n --null` output (`path\0line:text`, git grep: `path\0line\0text`) as matches. */
export function parseGrep(stdout, limit = 500) {
  const out = [];
  for (const row of stdout.split("\n")) {
    if (out.length >= limit) break;
    const nul = row.indexOf("\0");
    if (nul < 0) continue;
    const rest = row.slice(nul + 1), match = /^(\d+)[\0:](.*)$/s.exec(rest);
    if (match) out.push({ path: row.slice(0, nul).replace(/^\.\//, ""), line: Number(match[1]), text: match[2] });
  }
  return out;
}
