//! One line of the log for each entry, whatever the entry quotes.
//!
//! Many entries quote an error as it is worded, and the wording often comes
//! from outside the app: a database server in PostgreSQL mode, the keychain,
//! a file system, a file being imported. A line break in such text would
//! start a line of its own, which could pass for an entry of the app's. So
//! every field of an entry, the message included, is written through
//! [`EscapedFields`], which writes out the characters that end or break a
//! line, and every other control character, as an escape. This holds for
//! every entry, those to come included, without each having to escape what
//! it quotes.
//!
//! What it writes out: the control characters of C0, DEL and C1 apart from
//! the tab, which is no line break and is often in a message, and the line
//! and paragraph separators U+2028 and U+2029. A line feed is `\n` and a
//! carriage return `\r`; the others are `\u{…}` with the code point in hex,
//! as Rust writes them. The logging library writes some of them out itself
//! before this sees them: in the message and in an error with its sources,
//! ESC, BEL, BS, FF and DEL as `\x1b` and the like, and C1 as `\u{…}`; in a
//! field it writes by `Debug`, such as a text given as it is, every control
//! character, in quotation marks. Of a field given by its `Display`, with
//! `%`, it writes out nothing, so there this is all there is. A backslash is
//! not doubled, so text that holds `\n` as written reads the same as a line
//! feed written out: an entry can still read oddly, but it cannot make a
//! line of its own. Nor is anything else taken out that makes text read as
//! other text, such as a bidi override, which reorders a line without
//! ending it.

use std::fmt::{self, Write};

use tracing_subscriber::field::RecordFields;
use tracing_subscriber::fmt::format::{DefaultFields, Writer};
use tracing_subscriber::fmt::FormatFields;

/// The fields of an entry as [`DefaultFields`] writes them, with control
/// characters and line separators written out.
///
/// The fields are written without ANSI colours, also on stdout: a colour is
/// an escape sequence, which this writes out like any other.
#[derive(Debug, Default)]
pub(crate) struct EscapedFields(DefaultFields);

impl EscapedFields {
    pub(crate) fn new() -> Self {
        Self::default()
    }
}

impl<'writer> FormatFields<'writer> for EscapedFields {
    fn format_fields<R: RecordFields>(
        &self,
        mut writer: Writer<'writer>,
        fields: R,
    ) -> fmt::Result {
        let mut escaping = Escaping(&mut writer);
        self.0.format_fields(Writer::new(&mut escaping), fields)
    }
}

/// `text` with what [`EscapedFields`] writes out written out, for a line
/// that goes to stderr before the log is set up, or past it.
pub(crate) fn one_line(text: impl fmt::Display) -> String {
    let mut out = String::new();
    // Writing to a String fails only where `text`'s own formatting does,
    // and what it wrote until then is kept.
    let _ = write!(Escaping(&mut out), "{text}");
    out
}

/// Whether `c` is written out: a control character other than the tab, or
/// a line or paragraph separator.
fn is_escaped(c: char) -> bool {
    (c.is_control() && c != '\t') || c == '\u{2028}' || c == '\u{2029}'
}

/// Passes text on with every character that [`is_escaped`] written out.
struct Escaping<'a, W: Write + ?Sized>(&'a mut W);

impl<W: Write + ?Sized> Write for Escaping<'_, W> {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        let mut rest = s;
        while let Some((at, c)) = rest.char_indices().find(|&(_, c)| is_escaped(c)) {
            self.0.write_str(&rest[..at])?;
            match c {
                '\n' => self.0.write_str("\\n")?,
                '\r' => self.0.write_str("\\r")?,
                c => write!(self.0, "\\u{{{:x}}}", u32::from(c))?,
            }
            rest = &rest[at + c.len_utf8()..];
        }
        self.0.write_str(rest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;
    use std::sync::{Arc, Mutex};
    use tracing_subscriber::layer::SubscriberExt;

    fn escaped(s: &str) -> String {
        let mut out = String::new();
        Escaping(&mut out).write_str(s).unwrap();
        out
    }

    #[test]
    fn writes_out_line_breaks_and_controls_and_keeps_the_rest() {
        assert_eq!(escaped("plain text"), "plain text");
        assert_eq!(escaped("a\nb\r\nc"), "a\\nb\\r\\nc");
        assert_eq!(escaped("tab\tstays"), "tab\tstays");
        assert_eq!(escaped("\u{0b}\u{0c}\u{7f}"), "\\u{b}\\u{c}\\u{7f}");
        assert_eq!(escaped("nel\u{85}c1\u{9b}"), "nel\\u{85}c1\\u{9b}");
        assert_eq!(escaped("ls\u{2028}ps\u{2029}"), "ls\\u{2028}ps\\u{2029}");
        assert_eq!(escaped("\u{1b}[31m"), "\\u{1b}[31m");
        assert_eq!(escaped("ünïcødé ✓ \u{202e}"), "ünïcødé ✓ \u{202e}");
        assert_eq!(escaped("\n"), "\\n");
        assert_eq!(escaped(""), "");
        assert_eq!(
            one_line(format_args!("{} ({})", "a\nb", 7)),
            escaped("a\nb (7)")
        );
    }

    /// Collects what the layer writes, one buffer for the whole test.
    #[derive(Clone, Default)]
    struct Collected(Arc<Mutex<Vec<u8>>>);

    impl io::Write for Collected {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[derive(Debug)]
    struct Worded(&'static str);

    impl fmt::Display for Worded {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str(self.0)
        }
    }

    impl std::error::Error for Worded {}

    /// What a server or a file words cannot start a line of the log, in
    /// the message, in a field or in an error, nor in a span's fields.
    #[test]
    fn an_entry_is_one_line_whatever_it_quotes() {
        let out = Collected::default();
        let layer = tracing_subscriber::fmt::layer()
            .with_ansi(false)
            .fmt_fields(EscapedFields::new())
            .with_writer({
                let out = out.clone();
                move || out.clone()
            });
        let subscriber = tracing_subscriber::registry().with(layer);
        let forged = "x\n2026-12-08T00:00:00Z ERROR shellstation_lib: forged";
        tracing::subscriber::with_default(subscriber, || {
            let span = tracing::info_span!("outer", name = %forged, late = tracing::field::Empty);
            span.record("late", tracing::field::display(forged));
            let _entered = span.enter();
            tracing::warn!("Failed to store the password: {forged}");
            tracing::warn!(path = %forged, "Failed\r\nto open");
            let e = Worded("keychain said\u{2028}no");
            tracing::warn!(error = &e as &dyn std::error::Error, "Keychain error");
            tracing::warn!(shown = %"\u{1b}[2K\u{85}\u{b}\u{7f}", "Wiped\u{1b}[2K\u{85}\u{7f}");
        });
        let text = String::from_utf8(out.0.lock().unwrap().clone()).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 4, "{text}");
        assert!(lines.iter().all(|l| l.contains(" late=x\\n2026")));
        assert!(lines.iter().all(|l| l.contains("outer{name=x\\n2026")));
        assert!(lines[0].ends_with(
            "Failed to store the password: x\\n2026-12-08T00:00:00Z ERROR shellstation_lib: forged"
        ));
        assert!(lines[1].contains("Failed\\r\\nto open path=x\\n2026"));
        assert!(lines[2].contains("error=keychain said\\u{2028}no"));
        // The library writes out ESC and DEL in the message, and nothing in
        // a field given by its Display: this writes out the rest.
        assert!(lines[3].ends_with(r"Wiped\x1b[2K\u{85}\x7f shown=\u{1b}[2K\u{85}\u{b}\u{7f}"));
        assert!(text.ends_with('\n'));
    }
}
