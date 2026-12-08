// HERDR: Kotlin highlighting. The grammars bundled with syntect have no Kotlin,
// and syntect reads other grammars only from YAML, through a parser the app
// does not otherwise build. This scanner gives Kotlin source the semantic
// names that the syntect highlighter gives Java.
use std::ops::Range;

/// Keywords that are never names. `import`, `catch`, `finally`, `init`,
/// `constructor`, `where` and `by` are soft keywords, but Kotlin code rarely
/// uses them as names.
const KEYWORDS: &[&str] = &[
    "as", "break", "by", "catch", "class", "constructor", "continue", "do", "else", "finally",
    "for", "fun", "if", "import", "in", "init", "interface", "is", "object", "package", "return",
    "super", "this", "throw", "try", "typealias", "typeof", "val", "var", "when", "where",
    "while",
];

/// Modifiers that code does not use as names.
const MODIFIERS: &[&str] = &[
    "abstract", "companion", "crossinline", "final", "internal", "lateinit", "noinline",
    "override", "private", "protected", "public", "reified", "sealed", "suspend", "tailrec",
    "vararg",
];

/// Modifiers that are also common names (`data`, `value`, `open`): a keyword
/// only when another word follows on the same line (`data class`, `out T`).
const NAME_MODIFIERS: &[&str] = &[
    "actual", "annotation", "const", "data", "enum", "expect", "external", "infix", "inline",
    "inner", "open", "operator", "out", "value",
];

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    /// Code. `template` marks the code of a `${...}` in a string.
    Code { depth: usize, template: bool },
    /// A `"..."` string.
    Line,
    /// A `"""..."""` string.
    Raw,
}

/// Non-overlapping highlights, ordered by start offset.
pub(crate) fn highlights(text: &str) -> Vec<(Range<usize>, &'static str)> {
    let mut scanner = Scanner {
        text,
        bytes: text.as_bytes(),
        out: Vec::new(),
        modes: vec![Mode::Code { depth: 0, template: false }],
        after_fun: false,
        generics: 0,
    };
    let mut i = 0;
    while i < scanner.bytes.len() {
        i = match scanner.modes.last() {
            Some(Mode::Code { .. }) | None => scanner.code(i),
            Some(_) => scanner.string(i),
        };
    }
    scanner.out
}

struct Scanner<'a> {
    text: &'a str,
    bytes: &'a [u8],
    out: Vec<(Range<usize>, &'static str)>,
    modes: Vec<Mode>,
    /// A `fun` waits for its name.
    after_fun: bool,
    /// How deep the scanner is in the `<...>` of a `fun` before its name.
    generics: usize,
}

impl Scanner<'_> {
    fn push(&mut self, range: Range<usize>, name: &'static str) {
        if range.is_empty() {
            return;
        }
        match self.out.last_mut() {
            Some((last, last_name)) if last.end == range.start && *last_name == name => {
                last.end = range.end
            }
            _ => self.out.push((range, name)),
        }
    }

    fn byte(&self, i: usize) -> u8 {
        self.bytes.get(i).copied().unwrap_or(0)
    }

    fn char_len(&self, i: usize) -> usize {
        self.text.get(i..).and_then(|rest| rest.chars().next()).map_or(1, char::len_utf8)
    }

    fn is_name_start(&self, i: usize) -> bool {
        match self.byte(i) {
            b'a'..=b'z' | b'A'..=b'Z' | b'_' => true,
            0..=127 => false,
            _ => self.text.get(i..).and_then(|rest| rest.chars().next()).is_some_and(char::is_alphabetic),
        }
    }

    fn is_name_part(&self, i: usize) -> bool {
        self.byte(i).is_ascii_digit() || self.is_name_start(i)
    }

    /// The byte before `i` belongs to a name or a number.
    fn after_name(&self, i: usize) -> bool {
        matches!(self.bytes[..i].last(), Some(b) if b.is_ascii_alphanumeric() || *b == b'_' || *b >= 128)
    }

    fn name_end(&self, mut i: usize) -> usize {
        while i < self.bytes.len() && self.is_name_part(i) {
            i += self.char_len(i);
        }
        i
    }

    /// The offset of the next byte that is not a space or a tab.
    fn skip_blanks(&self, mut i: usize) -> usize {
        while matches!(self.byte(i), b' ' | b'\t') {
            i += 1;
        }
        i
    }

    fn code(&mut self, i: usize) -> usize {
        let (depth, template) = match self.modes.last() {
            Some(&Mode::Code { depth, template }) => (depth, template),
            _ => (0, false),
        };
        match self.byte(i) {
            b'/' if self.byte(i + 1) == b'/' => {
                let end = self.text[i..].find('\n').map_or(self.bytes.len(), |n| i + n);
                self.push(i..end, "comment");
                end
            }
            b'/' if self.byte(i + 1) == b'*' => {
                // Kotlin block comments nest.
                let (mut j, mut open) = (i + 2, 1);
                while j < self.bytes.len() && open > 0 {
                    if self.bytes[j..].starts_with(b"/*") {
                        open += 1;
                        j += 2;
                    } else if self.bytes[j..].starts_with(b"*/") {
                        open -= 1;
                        j += 2;
                    } else {
                        j += 1;
                    }
                }
                let j = j.min(self.bytes.len());
                self.push(i..j, "comment");
                j
            }
            b'"' => {
                let raw = self.bytes[i..].starts_with(b"\"\"\"");
                self.modes.push(if raw { Mode::Raw } else { Mode::Line });
                let end = i + if raw { 3 } else { 1 };
                self.push(i..end, "string");
                end
            }
            b'\'' => self.character(i),
            b'0'..=b'9' => self.number(i),
            // `.5`, but not the second dot of `1..10`.
            b'.' if self.byte(i + 1).is_ascii_digit()
                && !self.after_name(i)
                && self.bytes[..i].last() != Some(&b'.') =>
            {
                self.number(i)
            }
            // A quoted name is plain, whatever its words.
            b'`' => self.text[i + 1..].find(['`', '\n']).map_or(self.bytes.len(), |n| i + n + 2),
            b'@' if self.is_name_start(i + 1) => {
                // An annotation (`@Test`, `@file:JvmName`) or a label (`return@forEach`).
                let mut end = self.name_end(i + 1);
                if self.byte(end) == b':' && self.is_name_start(end + 1) {
                    end = self.name_end(end + 1);
                }
                self.push(i..end, "keyword");
                end
            }
            b'{' | b'}' => {
                if let Some(Mode::Code { depth, .. }) = self.modes.last_mut() {
                    if self.bytes[i] == b'{' {
                        *depth += 1;
                    } else {
                        *depth = depth.saturating_sub(1);
                    }
                }
                if self.bytes[i] == b'}' && depth == 0 && template {
                    self.modes.pop();
                    self.push(i..i + 1, "string.escape");
                }
                i + 1
            }
            b'(' => {
                self.after_fun = false;
                i + 1
            }
            b'+' | b'-' | b'*' | b'/' | b'%' | b'=' | b'<' | b'>' | b'!' | b'&' | b'|' | b'?'
            | b':' | b'^' | b'~' => {
                if self.after_fun && self.bytes[i] == b'<' {
                    self.generics += 1;
                } else if self.after_fun && self.bytes[i] == b'>' {
                    self.generics = self.generics.saturating_sub(1);
                }
                self.push(i..i + 1, "operator");
                i + 1
            }
            _ if self.is_name_start(i) => self.name(i),
            _ => i + self.char_len(i),
        }
    }

    fn name(&mut self, i: usize) -> usize {
        let end = self.name_end(i);
        let word = &self.text[i..end];
        let before = self.bytes[..i].trim_ascii_end();
        // `list.size`, `user?.name`: a member is never a keyword. `1..end` is a range.
        // After `fun String.`, the name is the function's.
        let member = !self.after_fun && before.ends_with(b".") && !before.ends_with(b"..");
        let next = self.skip_blanks(end);
        let next_word = &self.text[next..self.name_end(next)];
        let keyword = !member
            && (KEYWORDS.contains(&word)
                || MODIFIERS.contains(&word)
                || (NAME_MODIFIERS.contains(&word)
                    && next > end
                    && !next_word.is_empty()
                    && !matches!(next_word, "in" | "is" | "as"))
                || (matches!(word, "get" | "set") && self.accessor(i, next)));
        if keyword {
            if word == "fun" {
                self.after_fun = true;
                self.generics = 0;
            } else if self.generics == 0 {
                self.after_fun = false;
            }
            self.push(i..end, "keyword");
            return end;
        }
        let name = if member {
            None
        } else if matches!(word, "true" | "false" | "null") {
            // Java's grammar names these constants too.
            Some("constant")
        } else if self.after_fun && (self.generics > 0 || self.receiver_after(end)) {
            // A type parameter, or a receiver: `fun <T> List<T>.second()`.
            Some("type")
        } else if self.after_fun {
            self.after_fun = false;
            Some("function")
        } else if constant_name(word) {
            Some("constant")
        } else if word.starts_with(char::is_uppercase) {
            Some("type")
        } else {
            None
        };
        if let Some(name) = name {
            self.push(i..end, name);
        }
        end
    }

    /// A `.` follows the type that ends at `end`, after its `<...>` and `?`.
    fn receiver_after(&self, end: usize) -> bool {
        let mut j = self.skip_blanks(end);
        if self.byte(j) == b'<' {
            let mut open = 0;
            while j < self.bytes.len() {
                match self.bytes[j] {
                    b'<' => open += 1,
                    b'>' => {
                        open -= 1;
                        if open == 0 {
                            j += 1;
                            break;
                        }
                    }
                    b'(' | b'{' | b'=' | b'\n' => return false,
                    _ => {}
                }
                j += 1;
            }
        }
        if self.byte(j) == b'?' {
            j += 1;
        }
        self.byte(j) == b'.'
    }

    /// `get` and `set` start a property accessor (`get() = ...`, `private set`)
    /// only after nothing but modifiers on their line.
    fn accessor(&self, i: usize, next: usize) -> bool {
        let line = self.text[..i].rfind('\n').map_or(0, |n| n + 1);
        let only_modifiers = self.text[line..i]
            .split_whitespace()
            .all(|word| MODIFIERS.contains(&word) || NAME_MODIFIERS.contains(&word));
        only_modifiers && matches!(self.byte(next), b'(' | b'=' | b'{' | b'\n' | b'\r' | 0)
    }

    fn digits(&self, mut j: usize, hex: bool) -> usize {
        while self.byte(j).is_ascii_digit() || self.byte(j) == b'_' || (hex && self.byte(j).is_ascii_hexdigit()) {
            j += 1;
        }
        j
    }

    fn number(&mut self, i: usize) -> usize {
        let mut j;
        if self.byte(i) == b'0' && matches!(self.byte(i + 1), b'x' | b'X' | b'b' | b'B') {
            j = self.digits(i + 2, true);
        } else {
            j = self.digits(i, false);
            // `1..10` is a range, not a fraction.
            if self.byte(j) == b'.' && self.byte(j + 1).is_ascii_digit() {
                j = self.digits(j + 1, false);
            }
            if matches!(self.byte(j), b'e' | b'E') {
                let sign = usize::from(matches!(self.byte(j + 1), b'+' | b'-'));
                if self.byte(j + 1 + sign).is_ascii_digit() {
                    j = self.digits(j + 1 + sign, false);
                }
            }
        }
        while matches!(self.byte(j), b'f' | b'F' | b'L' | b'u' | b'U') {
            j += 1;
        }
        self.push(i..j, "number");
        j
    }

    fn character(&mut self, i: usize) -> usize {
        let mut j = i + 1;
        while j < self.bytes.len() && !matches!(self.bytes[j], b'\'' | b'\n') {
            j += if self.bytes[j] == b'\\' { 1 + self.char_len(j + 1) } else { self.char_len(j) };
        }
        let end = (j + usize::from(self.byte(j) == b'\'')).min(self.bytes.len());
        self.push(i..end, "string");
        end
    }

    fn string(&mut self, i: usize) -> usize {
        let raw = self.modes.last() == Some(&Mode::Raw);
        match self.bytes[i] {
            b'"' if raw && self.bytes[i..].starts_with(b"\"\"\"") => {
                // Quotes right before the closing three belong to the string.
                let mut end = i + 3;
                while self.byte(end) == b'"' {
                    end += 1;
                }
                self.modes.pop();
                self.push(i..end, "string");
                end
            }
            b'"' if !raw => {
                self.modes.pop();
                self.push(i..i + 1, "string");
                i + 1
            }
            b'\n' if !raw => {
                // An unclosed string ends with its line.
                self.modes.pop();
                i + 1
            }
            b'\\' if !raw => {
                let mut end = (i + 1 + self.char_len(i + 1)).min(self.bytes.len());
                if self.byte(i + 1) == b'u' {
                    while end < i + 6 && self.byte(end).is_ascii_hexdigit() {
                        end += 1;
                    }
                }
                self.push(i..end, "string.escape");
                end
            }
            b'$' if self.byte(i + 1) == b'{' => {
                self.push(i..i + 2, "string.escape");
                self.modes.push(Mode::Code { depth: 0, template: true });
                i + 2
            }
            b'$' if self.is_name_start(i + 1) => {
                // `$name`: the sign takes the escape color, the name stays plain.
                self.push(i..i + 1, "string.escape");
                self.name_end(i + 1)
            }
            _ => {
                let end = i + self.char_len(i);
                self.push(i..end, "string");
                end
            }
        }
    }
}

/// `MAX_SIZE`, `PI`: an upper-case name with at least two characters.
fn constant_name(word: &str) -> bool {
    word.len() > 1
        && word.chars().any(|c| c.is_ascii_uppercase())
        && word.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}
