// Colors for diff lines, without the file around them: a small tokenizer per language finds
// comments, strings, numbers, keywords, constants, types and calls. A line starts in the state that
// the line before it left open (a block comment, or a string on several lines). Pure: no imports.

const words = (text) => new Set(text.split(/\s+/).filter(Boolean));

const C_LIKE = { line: "//", block: ["/*", "*/"], quotes: ['"', "'"] };
// `plain`: words are colored only when a list names them (no guess from case or a call).
const LANGS = {
  rust: {
    ...C_LIKE, quotes: ['"', "'"], lifetimes: true, macros: true,
    keywords: words("as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while"),
    constants: words("true false None Some Ok Err"),
    types: words("i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str"),
  },
  js: {
    ...C_LIKE, quotes: ["`", '"', "'"], multiline: ["`"],
    keywords: words("as async await break case catch class const continue debugger default delete do else enum export extends finally for from function get if implements import in instanceof interface let new of private protected public readonly return set static super switch this throw try type typeof var void while with yield"),
    constants: words("true false null undefined NaN Infinity"),
  },
  java: {
    ...C_LIKE, quotes: ['"""', '"', "'"], multiline: ['"""'], annotations: true,
    keywords: words("abstract assert break case catch class continue default do else enum extends final finally for if implements import instanceof interface native new non-sealed package permits private protected public record return sealed static strictfp super switch synchronized this throw throws transient try var void volatile while yield def"),
    constants: words("true false null"),
    types: words("boolean byte char double float int long short"),
  },
  kotlin: {
    ...C_LIKE, quotes: ['"""', '"', "'"], multiline: ['"""'], annotations: true,
    keywords: words("abstract actual annotation as break by catch class companion const constructor continue crossinline data do else enum expect external final finally for fun get if import in infix init inline inner interface internal is lateinit noinline object open operator out override package private protected public reified return sealed set super suspend tailrec this throw try typealias val var vararg when where while"),
    constants: words("true false null"),
  },
  c: {
    ...C_LIKE, directives: true,
    keywords: words("auto break case catch class const constexpr continue default delete do else enum explicit extern for friend goto if inline namespace new noexcept operator private protected public register return sizeof static struct switch template this throw try typedef typename union using virtual volatile while"),
    constants: words("true false NULL nullptr"),
    types: words("bool char double float int long short signed unsigned void size_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t"),
  },
  go: {
    ...C_LIKE, quotes: ["`", '"', "'"], multiline: ["`"],
    keywords: words("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var"),
    constants: words("true false nil iota"),
    types: words("any bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr"),
  },
  python: {
    line: "#", quotes: ['"""', "'''", '"', "'"], multiline: ['"""', "'''"], annotations: true,
    keywords: words("and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield"),
    constants: words("True False None self cls"),
  },
  shell: {
    line: "#", hashAfterSpace: true, quotes: ['"', "'"], variables: true, plain: true,
    keywords: words("alias break case continue declare do done elif else esac exit export fi for function if in local readonly return set shift source then unset until while"),
    constants: words("true false"),
  },
  yaml: { line: "#", hashAfterSpace: true, quotes: ['"', "'"], keys: true, plain: true, constants: words("true false null yes no on off") },
  toml: { line: "#", quotes: ['"""', '"', "'"], multiline: ['"""'], keys: true, sections: true, plain: true, constants: words("true false") },
  json: { quotes: ['"'], quotedKeys: true, plain: true, constants: words("true false null") },
  css: { block: ["/*", "*/"], quotes: ['"', "'"], keys: true, plain: true },
  html: { block: ["<!--", "-->"], quotes: ['"'], tags: true, plain: true },
  markdown: { headings: true, quotes: ["`"], plain: true },
  sql: {
    line: "--", block: ["/*", "*/"], quotes: ["'", '"'], caseless: true, plain: true,
    keywords: words("add all alter and as asc between by case column create delete desc distinct drop else end exists foreign from group having in index inner insert into is join key left like limit not null offset on or order outer primary references right select set table then union update values view when where"),
    constants: words("true false"),
  },
};

const EXT = {
  rs: "rust", js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "js", tsx: "js", mts: "js", cts: "js",
  java: "java", groovy: "java", gradle: "java", kt: "kotlin", kts: "kotlin",
  c: "c", h: "c", cc: "c", cpp: "c", cxx: "c", hpp: "c", hh: "c", hxx: "c", m: "c", mm: "c",
  go: "go", py: "python", pyi: "python", sh: "shell", bash: "shell", zsh: "shell", fish: "shell",
  yml: "yaml", yaml: "yaml", toml: "toml", properties: "toml", ini: "toml", json: "json", jsonc: "json", json5: "json",
  css: "css", scss: "css", less: "css", html: "html", htm: "html", xml: "html", svg: "html", vue: "html", svelte: "html",
  md: "markdown", markdown: "markdown", sql: "sql",
};
const NAMES = { Dockerfile: "shell", Makefile: "shell", makefile: "shell", justfile: "shell", Justfile: "shell", ".bashrc": "shell", ".zshrc": "shell", ".profile": "shell", ".bash_profile": "shell" };

// The language of a file, by its name, or null: then the lines keep one color.
export function languageOf(path) {
  const name = String(path ?? "").split("/").pop();
  if (NAMES[name]) return NAMES[name];
  const dot = name.lastIndexOf(".");
  return dot > 0 ? EXT[name.slice(dot + 1).toLowerCase()] ?? null : null;
}

// The word after one of these names a function or a type, wherever its call is.
const DEFINES = { fn: "function", def: "function", fun: "function", function: "function", func: "function",
  class: "type", struct: "type", enum: "type", trait: "type", interface: "type", type: "type", object: "type", record: "type" };
const IDENT = /[A-Za-z_$][\w$]*/y;
const NUMBER = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)\w*/y;
const isWord = (ch) => /[\w$]/.test(ch);

function kindOf(word, lang, line, end, after) {
  const key = lang.caseless ? word.toLowerCase() : word;
  if (lang.keywords?.has(key)) return "keyword";
  if (lang.constants?.has(key)) return "constant";
  if (lang.types?.has(word)) return "type";
  if (lang.plain) return null;
  if (after) return after;
  if (word.length > 1 && /^[A-Z][A-Z0-9_]*$/.test(word)) return "constant";
  let next = end;
  while (line[next] === " ") next++;
  if (line[next] === "(" || (lang.macros && line[next] === "!" && line[next + 1] !== "=")) return "function";
  return /^[A-Z]/.test(word) ? "type" : null;
}

// One line as [{ text, kind }], where kind is null for plain text, and the state the next line
// starts in. `state` is what the line before left open: null, or { end, kind }.
export function tokenize(line, language, state = null) {
  const lang = LANGS[language], out = [];
  if (!lang) return { tokens: [{ text: line, kind: null }], state: null };
  const push = (text, kind) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ text, kind });
  };
  // The index after `end`, from `from` on, or -1. Strings skip escaped characters; comments do not.
  const close = (from, end, escapes) => {
    for (let j = from; j < line.length; j++) {
      if (escapes && line[j] === "\\") { j++; continue; }
      if (line.startsWith(end, j)) return j + end.length;
    }
    return -1;
  };
  let i = 0, defines = null;
  if (state) {
    const j = close(0, state.end, state.kind === "string");
    if (j < 0) return { tokens: [{ text: line, kind: state.kind }], state };
    push(line.slice(0, j), state.kind);
    i = j;
  } else if (lang.keys) {
    // A key at the start of a line: `name:` (YAML, CSS) or `name =` (TOML).
    const m = /^(\s*(?:-\s+)?)([A-Za-z_][\w.-]*)(?=\s*[:=](?:\s|$))/.exec(line);
    if (m) { push(m[1], null); push(m[2], "function"); i = m[0].length; }
  }
  while (i < line.length) {
    const ch = line[i], prev = i ? line[i - 1] : "", rest = () => line.slice(i);
    if (lang.line && line.startsWith(lang.line, i) && (!lang.hashAfterSpace || i === 0 || /\s/.test(prev))) {
      push(line.slice(i), "comment");
      break;
    }
    if (lang.block && line.startsWith(lang.block[0], i)) {
      const j = close(i + lang.block[0].length, lang.block[1], false);
      if (j < 0) { push(line.slice(i), "comment"); return { tokens: out, state: { end: lang.block[1], kind: "comment" } }; }
      push(line.slice(i, j), "comment");
      i = j;
      continue;
    }
    if (lang.headings && i === 0 && /^#{1,6}\s/.test(line)) { push(line, "keyword"); break; }
    if (lang.sections && ch === "[" && !line.slice(0, i).trim()) { push(line.slice(i), "type"); break; }
    let m = null;
    if (lang.lifetimes && ch === "'" && (m = /^'[A-Za-z_]\w*(?!')/.exec(rest()))) { push(m[0], "keyword"); i += m[0].length; continue; }
    if (lang.directives && ch === "#" && !line.slice(0, i).trim() && (m = /^#\s*\w+/.exec(rest()))) { push(m[0], "keyword"); i += m[0].length; continue; }
    if (lang.annotations && ch === "@" && (m = /^@[A-Za-z_][\w.]*/.exec(rest()))) { push(m[0], "keyword"); i += m[0].length; continue; }
    if (lang.variables && ch === "$" && (m = /^\$(?:\{[^}]*\}|[A-Za-z_]\w*|[0-9#?@*!$-])/.exec(rest()))) { push(m[0], "constant"); i += m[0].length; continue; }
    if (lang.tags && ch === "<" && (m = /^<\/?[A-Za-z][\w:.-]*/.exec(rest()))) { push(m[0], "keyword"); i += m[0].length; continue; }
    const quote = lang.quotes?.find((q) => line.startsWith(q, i));
    if (quote) {
      const j = close(i + quote.length, quote, true);
      if (j < 0) {
        push(line.slice(i), "string");
        return { tokens: out, state: lang.multiline?.includes(quote) ? { end: quote, kind: "string" } : null };
      }
      // A quoted key before a colon (JSON) takes the key color.
      push(line.slice(i, j), lang.quotedKeys && /^\s*:/.test(line.slice(j)) ? "function" : "string");
      i = j;
      continue;
    }
    if (/\d/.test(ch) && !isWord(prev)) {
      NUMBER.lastIndex = i;
      const n = NUMBER.exec(line)[0];
      push(n, "number");
      i += n.length;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch) && !isWord(prev)) {
      IDENT.lastIndex = i;
      const word = IDENT.exec(line)[0];
      i += word.length;
      push(word, kindOf(word, lang, line, i, defines));
      defines = lang.keywords?.has(word) ? DEFINES[word] ?? null : null;
      continue;
    }
    push(ch, null);
    if (ch !== " " && ch !== "\t") defines = null;
    i++;
  }
  return { tokens: out, state: null };
}
