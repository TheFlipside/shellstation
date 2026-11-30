pub mod models;
pub mod postgres;
pub mod session_highlights;
pub mod sqlite;
pub mod tree_order;
pub mod update_builder;

use std::cmp::Ordering;
use std::fmt;
use std::net::IpAddr;
use std::sync::Arc;

use async_trait::async_trait;
use serde::de::{self, DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use uuid::Uuid;

use models::{
    Credential, CredentialProfile, DataFingerprint, Folder, HighlightProfile, LoginSequence,
    NewCredentialProfile, NewFolder, NewHighlightProfile, NewLoginSequence, NewSession, Session,
    UpdateCredentialProfile, UpdateHighlightProfile, UpdateLoginSequence, UpdateSession,
};

pub type DbResult<T> = Result<T, String>;

/// `c` as a search compares it: its lower case, so that a search ignores
/// case.
///
/// By the character, and not by the text as a whole, so that what a letter
/// becomes does not go by its neighbours, and a text is as many characters
/// folded as it was before. A character whose lower case is more than one
/// character is its first: that is `İ` alone, which is then found by `i`,
/// as its simple lower case in Unicode has it. The sigma that Greek writes
/// at the end of a word (`ς`) is a sigma, which is the lower case of the
/// one capital the two have: `ΟΔΟΣ` would not find `οδος` otherwise.
///
/// Nothing else is made alike. `ß` is not `ss`, and a letter with an accent
/// is not the letter and a combining accent: `İ` is found by `i`, but not
/// by an `i` that a combining dot follows. The long s and the Greek symbol
/// letters are not the letters they are forms of.
fn folded_char(c: char) -> char {
    match c.to_lowercase().next().unwrap_or(c) {
        'ς' => 'σ',
        lower => lower,
    }
}

/// `text` with each character as [`folded_char`] has it.
fn folded(text: &str) -> String {
    text.chars().map(folded_char).collect()
}

/// How much of a text a search folds at a time, in bytes, beside the length
/// of the query ([`SearchNeedle::is_in`]). A name, a host, a user name or a
/// tag as the app saves them is shorter, and is folded at once.
const FOLDED_AT_ONCE: usize = 4096;

/// The longest text of a session's tags that a search reads as a JSON list,
/// in bytes ([`SearchNeedle::is_in_a_tag`]). The app's commands take 1024
/// characters of tags; a text beyond this is another role's, or a file's,
/// and is looked at as it is. The `PostgreSQL` statement of a search names
/// the same number, of characters, which are no more than the bytes.
pub(crate) const TAGS_READ_AS_A_LIST: usize = 65_536;

/// How far a search looks into a name, a host or a user name, in
/// characters. The app's commands take 255 bytes of a name and of a host;
/// what is longer than this is another role's, or a file's. With such a
/// limit the `PostgreSQL` statements of a search can send the beginning of
/// a text in place of the text, and a row that another role has sent for
/// every search is no longer than these limits.
pub(crate) const TEXT_LOOKED_AT: usize = 4096;

/// How far a search looks into tags that it does not read as a list, in
/// characters: one more than can be read as one, so that tags cut to this
/// length are still told from tags that are read as a list.
pub(crate) const TAGS_LOOKED_AT: usize = TAGS_READ_AS_A_LIST + 1;

/// How many rows a search compares before the runtime's other work has its
/// turn. The comparing waits for nothing, and the rows can be many.
const ROWS_COMPARED_AT_A_TIME: usize = 256;

/// How many bytes of rows a search compares before that, where the rows
/// are long: in `PostgreSQL` mode another role decides how long.
const BYTES_COMPARED_AT_A_TIME: usize = 1 << 20;

/// What a search has compared since the runtime's other work last had its
/// turn, by which it gives that work its turn again ([`Self::took`]).
///
/// A row is compared in one piece, so this is between rows. How long one
/// row keeps the thread goes by how far a search looks into its texts
/// ([`TEXT_LOOKED_AT`], [`TAGS_LOOKED_AT`]), and not by how long they are.
#[derive(Default)]
pub(crate) struct SearchTurn {
    rows: usize,
    bytes: usize,
}

impl SearchTurn {
    /// To be awaited after a row with `bytes` of text was compared. It
    /// lets the other work run if [`ROWS_COMPARED_AT_A_TIME`] rows or
    /// [`BYTES_COMPARED_AT_A_TIME`] bytes were compared since it last did.
    pub(crate) async fn took(&mut self, bytes: usize) {
        self.rows += 1;
        self.bytes = self.bytes.saturating_add(bytes);
        if self.rows >= ROWS_COMPARED_AT_A_TIME || self.bytes >= BYTES_COMPARED_AT_A_TIME {
            *self = Self::default();
            tokio::task::yield_now().await;
        }
    }
}

/// The rows of `rows` that `finds` finds, in their order, with the pauses
/// of a [`SearchTurn`] between them. `bytes` is how much text of a row is
/// compared.
async fn found_among<T: Send>(
    rows: Vec<T>,
    bytes: impl Fn(&T) -> usize + Send,
    finds: impl Fn(&T) -> bool + Send,
) -> Vec<T> {
    let mut turn = SearchTurn::default();
    let mut found = Vec::new();
    for row in rows {
        let compared = bytes(&row);
        if finds(&row) {
            found.push(row);
        }
        turn.took(compared).await;
    }
    found
}

/// Whether a folded character is one a database can look for by itself
/// ([`SearchNeedle::database_part`]): a character of ASCII that only a
/// character of ASCII folds to. `i` and `k` are not, since `İ` folds to the
/// one and the Kelvin sign (U+212A) to the other, and a database that makes
/// the letters of ASCII lower case leaves those two as they are. A test goes
/// through every character for this.
fn plain_to_a_database(folded: char) -> bool {
    folded.is_ascii() && !matches!(folded, 'i' | 'k')
}

/// What a search looks for, and how it tells whether a folder or a session
/// has it.
///
/// The app compares, and not the database: the two backends cannot be asked
/// the same thing. `SQLite`'s `LIKE` ignores case for the letters of ASCII
/// alone, and `PostgreSQL`'s `ILIKE` goes by the locale of the database, so
/// a search found `ZÜRICH` by `zürich` on some databases and not on others.
/// And a session's tags are one column of JSON text (`["core","lab"]`),
/// which a pattern matched as that text: `"`, `[` or `,` found nearly every
/// session.
///
/// The query is looked for anywhere in a text, whatever the case
/// ([`folded_char`]), and is taken as written: no character of it stands
/// for another.
pub(crate) struct SearchNeedle {
    /// The query, folded.
    folded: String,
    /// See [`Self::database_part`].
    database_part: String,
}

impl SearchNeedle {
    /// `None` for a query with a NUL in it, which finds nothing: no name,
    /// host, user name or tag has one, and `PostgreSQL` has no text with one.
    pub(crate) fn new(query: &str) -> Option<Self> {
        if query.contains('\0') {
            return None;
        }
        let folded = folded(query);
        let database_part = folded
            .split(|c| !plain_to_a_database(c))
            .fold("", |longest, run| {
                if run.len() > longest.len() {
                    run
                } else {
                    longest
                }
            })
            .to_string();
        Some(Self {
            folded,
            database_part,
        })
    }

    /// A part of the query by which a database can leave out rows that
    /// cannot be found, so that a shared one need not send every row for
    /// every search: the longest run of the folded query's characters that
    /// are [`plain_to_a_database`], and empty where it has none.
    ///
    /// A text that has the query in it has this part in it once its letters
    /// of ASCII are made lower case, and no others. Folding gives a
    /// character for a character, and a character of the part is one that
    /// only its own letter of ASCII folds to, so where the folded text has
    /// the part, the text has those letters at that place.
    ///
    /// For a session's tags the same holds of the text they are stored as,
    /// as long as that text has no backslash: a tag is then in it as it
    /// reads. A JSON text with a backslash can write any character as an
    /// escape, so a row with one has to be looked at here, whatever the
    /// part, unless its text is longer than [`TAGS_READ_AS_A_LIST`], which
    /// is looked at as it is and so needs the part like any other text.
    ///
    /// What a database leaves out by this is not found by the comparing
    /// here either, so a search finds the same with it as without. The
    /// reverse does not hold: every row a database lets through is still
    /// compared.
    pub(crate) fn database_part(&self) -> &str {
        &self.database_part
    }

    /// Whether `text` has the query in it, once both are folded.
    fn is_in(&self, text: &str) -> bool {
        self.is_in_the_first(usize::MAX, text)
    }

    /// Whether the first `chars` characters of `text` have the query in
    /// them, once both are folded.
    ///
    /// The text is folded a stretch at a time ([`FOLDED_AT_ONCE`]), and of
    /// a stretch that has not got the query, the end is kept that could be
    /// the beginning of it. A folded copy of the whole text is never made:
    /// the text can be another role's or a file's, at any length.
    fn is_in_the_first(&self, chars: usize, text: &str) -> bool {
        let query = self.folded.as_str();
        let full = FOLDED_AT_ONCE + query.len();
        let mut stretch = String::with_capacity(text.len().min(full) + 4);
        let mut rest = text.chars().take(chars);
        loop {
            while stretch.len() < full {
                match rest.next() {
                    Some(c) => stretch.push(folded_char(c)),
                    None => return stretch.contains(query),
                }
            }
            if stretch.contains(query) {
                return true;
            }
            // The query is not in the stretch, so it can only begin in the
            // bytes that are fewer than its own at the end. Keep those,
            // from the character that the first of them is in.
            let mut keep_from = stretch.len() - query.len().saturating_sub(1);
            while !stretch.is_char_boundary(keep_from) {
                keep_from -= 1;
            }
            stretch.drain(..keep_from);
        }
    }

    /// Whether one of the tags has the query in it. `tags` is a session's
    /// column of them: a JSON list of texts, each of which is looked at by
    /// itself, so that the query is found neither in the list's own
    /// brackets, quotation marks and commas nor across two tags. An element
    /// that is no text is not looked at. Text that is no JSON list, as an
    /// import's empty text or a row written by other means, is looked at as
    /// it is, which is how the session dialog shows it; so is a list that
    /// the reader does not take, as one with a number beyond its range.
    ///
    /// The list is read an element at a time, and nothing is kept of it:
    /// in `PostgreSQL` mode the text is another role's to write, at any
    /// length, and a list read into memory as a whole takes many times the
    /// room of its text where its elements are short ([`TagList`]).
    ///
    /// Text longer than [`TAGS_READ_AS_A_LIST`] is not read as a list, and
    /// is looked at as it is: reading a text with escapes, or with lists
    /// inside lists, takes room that grows with it. Such text is looked at
    /// as far as [`TAGS_LOOKED_AT`].
    fn is_in_a_tag(&self, tags: &str) -> bool {
        if tags.len() <= TAGS_READ_AS_A_LIST {
            let mut json = serde_json::Deserializer::from_str(tags);
            let found = TagList(self)
                .deserialize(&mut json)
                .and_then(|found| json.end().map(|()| found));
            if let Ok(found) = found {
                return found;
            }
        }
        self.is_in_the_first(TAGS_LOOKED_AT, tags)
    }

    /// A folder is found by its own name, as far as [`TEXT_LOOKED_AT`], and
    /// not by the names of the folders above it.
    pub(crate) fn finds_folder_named(&self, name: &str) -> bool {
        self.is_in_the_first(TEXT_LOOKED_AT, name)
    }

    /// A session is found by its name, host or user name, each as far as
    /// [`TEXT_LOOKED_AT`], or by one of its tags, and not by the name of
    /// its folder. `tags` is the text its row holds them as.
    pub(crate) fn finds_session_with(
        &self,
        name: &str,
        hostname: &str,
        username: &str,
        tags: &str,
    ) -> bool {
        self.is_in_the_first(TEXT_LOOKED_AT, name)
            || self.is_in_the_first(TEXT_LOOKED_AT, hostname)
            || self.is_in_the_first(TEXT_LOOKED_AT, username)
            || self.is_in_a_tag(tags)
    }
}

/// Reads a JSON list for [`SearchNeedle::is_in_a_tag`]: whether one of its
/// elements is a text with the query in it. The whole list is read, so that
/// text which is no list is told from one, but no element is kept, and one
/// that is no text is read past.
struct TagList<'a>(&'a SearchNeedle);

impl<'de> DeserializeSeed<'de> for TagList<'_> {
    type Value = bool;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<bool, D::Error> {
        deserializer.deserialize_seq(self)
    }
}

impl<'de> Visitor<'de> for TagList<'_> {
    type Value = bool;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a list of tags")
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut list: A) -> Result<bool, A::Error> {
        let mut found = false;
        while let Some(has_it) = list.next_element_seed(Tag {
            needle: self.0,
            look: !found,
        })? {
            found |= has_it;
        }
        Ok(found)
    }
}

/// One element of a [`TagList`]: whether it is a text with the query in it.
/// `look` is false once a tag was found, after which the rest is only read.
struct Tag<'a> {
    needle: &'a SearchNeedle,
    look: bool,
}

impl<'de> DeserializeSeed<'de> for Tag<'_> {
    type Value = bool;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<bool, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Tag<'_> {
    type Value = bool;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a tag")
    }

    fn visit_str<E: de::Error>(self, tag: &str) -> Result<bool, E> {
        Ok(self.look && self.needle.is_in(tag))
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_unit<E: de::Error>(self) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut list: A) -> Result<bool, A::Error> {
        while list.next_element::<IgnoredAny>()?.is_some() {}
        Ok(false)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(false)
    }
}

/// The refusal of a folder move that would put the folder into itself or
/// below itself,
/// which each backend's `move_folder` checks in the move itself.
pub(crate) const INTO_ITSELF: &str =
    "A folder cannot be moved into itself or one of its descendants.";

/// `ids` with each one where it comes first. A reorder or sort numbers a row
/// by its place in the list, in one statement for the whole list, so the
/// list gives each row one place.
pub(crate) fn first_of_each(ids: &[String]) -> Vec<&str> {
    let mut seen = std::collections::HashSet::new();
    ids.iter()
        .map(String::as_str)
        .filter(|id| seen.insert(*id))
        .collect()
}

/// Compare two hostnames with numeric IP-address awareness.
/// IPv4 addresses sort before IPv6 (enum variant order of `IpAddr`), both
/// sort before non-IP hostnames.  Among IPs, octets/hextets are compared
/// numerically (so 10.0.0.2 < 10.0.0.10).  Non-IP hostnames fall back to
/// case-insensitive lexicographic order.
pub fn cmp_hostname(a: &str, b: &str) -> Ordering {
    match (a.parse::<IpAddr>(), b.parse::<IpAddr>()) {
        (Ok(ia), Ok(ib)) => ia.cmp(&ib),
        (Ok(_), Err(_)) => Ordering::Less,
        (Err(_), Ok(_)) => Ordering::Greater,
        (Err(_), Err(_)) => a.to_lowercase().cmp(&b.to_lowercase()),
    }
}

/// Fields that can be updated in a bulk edit. `None` means "leave alone"; for
/// nullable columns, `Some(None)` means "clear to NULL".
#[derive(Debug, Default)]
pub struct BulkSessionEdit {
    pub jump_host_id: Option<Option<Uuid>>,
    pub highlight_profile_id: Option<Option<Uuid>>,
    pub login_sequence_id: Option<Option<Uuid>>,
    pub icon: Option<String>,
}

/// Tauri managed state wrapping the database provider (folders + sessions).
pub struct DbState(pub Arc<dyn DatabaseProvider>);

/// Tauri managed state wrapping the local credential provider.
/// Credentials are always stored locally (never in a shared central DB)
/// so each user keeps their own secrets.
pub struct CredentialDbState(pub Arc<dyn DatabaseProvider>);

/// Tauri managed state wrapping the local login sequence provider.
/// Login sequences are always stored locally, same as credentials.
pub struct LoginSequenceDbState(pub Arc<dyn DatabaseProvider>);

/// Tauri managed state wrapping the provider that keeps the highlight
/// profiles. In `SQLite` mode that is the one database. In `PostgreSQL` mode
/// it is the local one, as for credentials: a profile's patterns run in the
/// window of whoever uses it, so each user keeps their own, out of reach of
/// the other roles of a shared database. Which profile a session is shown
/// with is then kept locally as well, see [`session_highlights`].
pub struct HighlightDbState(pub Arc<dyn DatabaseProvider>);

/// Direct access to the `PostgreSQL` connection pool for operations that
/// bypass the `DatabaseProvider` trait (e.g. `session_credentials` table).
/// `None` in `SQLite` mode.
pub struct PgPoolState(pub Option<sqlx::PgPool>);

/// The `PostgreSQL` `current_user` at connection time. Used by the frontend
/// to determine item ownership, and by `session_connect` to tell the user's
/// own sessions from other users' shared ones. `None` in `SQLite` mode.
pub struct PgUserState(pub Option<String>);

#[async_trait]
pub trait DatabaseProvider: Send + Sync {
    // ── Folders ──────────────────────────────────────────────────────────

    async fn create_folder(&self, folder: NewFolder) -> DbResult<Folder>;
    async fn list_folders(&self) -> DbResult<Vec<Folder>>;

    /// The folders in `parent` (`None`: the top level) that can be seen, by
    /// ID with their owner. A provider for a large shared database reads
    /// only that place; this one reads every folder.
    async fn folder_owners_in(&self, parent: Option<Uuid>) -> DbResult<Vec<(Uuid, String)>> {
        Ok(self
            .list_folders()
            .await?
            .into_iter()
            .filter(|f| f.parent_id == parent)
            .map(|f| (f.id, f.owner))
            .collect())
    }

    /// The sessions in `folder` that can be seen, by ID with their owner, as
    /// [`Self::folder_owners_in`] has the folders.
    async fn session_owners_in(&self, folder: Uuid) -> DbResult<Vec<(Uuid, String)>> {
        Ok(self
            .list_all_sessions()
            .await?
            .into_iter()
            .filter(|s| s.folder_id == folder)
            .map(|s| (s.id, s.owner))
            .collect())
    }
    async fn rename_folder(&self, id: Uuid, name: &str) -> DbResult<()>;
    async fn move_folder(&self, id: Uuid, new_parent_id: Option<Uuid>) -> DbResult<()>;
    async fn delete_folder(&self, id: Uuid) -> DbResult<()>;

    // ── Sessions ─────────────────────────────────────────────────────────

    async fn create_session(&self, session: NewSession) -> DbResult<Session>;
    async fn get_session(&self, id: Uuid) -> DbResult<Option<Session>>;
    async fn list_all_sessions(&self) -> DbResult<Vec<Session>>;
    async fn update_session(&self, id: Uuid, update: UpdateSession) -> DbResult<()>;
    async fn move_session(&self, id: Uuid, new_folder_id: Uuid) -> DbResult<()>;
    async fn delete_session(&self, id: Uuid) -> DbResult<()>;
    /// What a search for `query` finds: the folders and the sessions that
    /// [`SearchNeedle`] finds among those of [`Self::list_folders`] and
    /// [`Self::list_all_sessions`], in their order and read one after the
    /// other. This is what the app searches by. As it is here it sets no
    /// limit to the two reads, which is how `SQLite` is searched, where the
    /// database is the user's own file. The `PostgreSQL` provider has its
    /// own, in which the statements have a time limit shorter than the one
    /// the app's other statements have, and the server sends no more of a
    /// row than is looked at; a provider for a database that is shared
    /// needs the same.
    async fn search(&self, query: &str) -> DbResult<(Vec<Folder>, Vec<Session>)> {
        let Some(needle) = SearchNeedle::new(query) else {
            return Ok((Vec::new(), Vec::new()));
        };
        let folders = self.list_folders().await?;
        let folders = found_among(
            folders,
            |folder| folder.name.len(),
            |folder| needle.finds_folder_named(&folder.name),
        )
        .await;
        let sessions = self.list_all_sessions().await?;
        let sessions = found_among(
            sessions,
            |session| {
                session.name.len()
                    + session.hostname.len()
                    + session.username.len()
                    + session.tags.len()
            },
            |session| {
                needle.finds_session_with(
                    &session.name,
                    &session.hostname,
                    &session.username,
                    &session.tags,
                )
            },
        )
        .await;
        Ok((folders, sessions))
    }

    // ── Reordering ───────────────────────────────────────────────────────

    /// Persist a custom order for sibling folders under the given parent.
    /// `ordered_ids` contains every folder `ID` in the desired sequence. In
    /// `PostgreSQL` mode only the user's own folders are numbered, by their
    /// place in it; where other users' come among them is kept locally
    /// (`tree_order`).
    async fn reorder_folders(
        &self,
        parent_id: Option<Uuid>,
        ordered_ids: Vec<Uuid>,
    ) -> DbResult<()>;

    /// Persist a custom order for sessions inside the given folder.
    async fn reorder_sessions(&self, folder_id: Uuid, ordered_ids: Vec<Uuid>) -> DbResult<()>;

    /// Reset `sort_order` for sibling folders so they appear alphabetically.
    /// Returns the folders there in that order, as a reorder takes them:
    /// in `PostgreSQL` mode other users' as well, which are not numbered.
    async fn sort_folders_alphabetically(&self, parent_id: Option<Uuid>) -> DbResult<Vec<Uuid>>;

    /// Reset `sort_order` for sessions inside a folder so they appear
    /// alphabetically. Returns them in that order, as
    /// [`Self::sort_folders_alphabetically`] does.
    async fn sort_sessions_alphabetically(&self, folder_id: Uuid) -> DbResult<Vec<Uuid>>;

    /// Reset `sort_order` for sessions inside a folder so they appear sorted by
    /// hostname, with proper numeric ordering for IP addresses. Returns them
    /// in that order, as [`Self::sort_folders_alphabetically`] does.
    async fn sort_sessions_by_hostname(&self, folder_id: Uuid) -> DbResult<Vec<Uuid>>;

    // ── Credentials (metadata — secrets live in OS keychain) ─────────────
    //
    // Legacy per-session credentials. These methods remain only so that the
    // one-shot `migrate_legacy_credentials` routine can drain the old table
    // into `credential_profiles`. Do not call from new code.

    async fn upsert_credential(&self, cred: Credential) -> DbResult<()>;
    #[allow(dead_code)]
    async fn get_credential(&self, session_id: Uuid) -> DbResult<Option<Credential>>;
    async fn delete_credential(&self, session_id: Uuid) -> DbResult<()>;
    async fn list_all_credentials(&self) -> DbResult<Vec<Credential>>;

    // ── Credential Profiles ──────────────────────────────────────────────

    async fn create_credential_profile(
        &self,
        profile: NewCredentialProfile,
    ) -> DbResult<CredentialProfile>;
    async fn list_credential_profiles(&self) -> DbResult<Vec<CredentialProfile>>;
    async fn get_credential_profile(&self, id: Uuid) -> DbResult<Option<CredentialProfile>>;
    async fn update_credential_profile(
        &self,
        id: Uuid,
        update: UpdateCredentialProfile,
    ) -> DbResult<()>;
    async fn delete_credential_profile(&self, id: Uuid) -> DbResult<()>;

    /// Assign `profile_id` to every session in `folder_id` and its descendants.
    /// Telnet sessions are skipped. Returns the number of sessions updated.
    async fn bulk_set_session_credential_profile(
        &self,
        folder_id: Uuid,
        profile_id: Option<Uuid>,
    ) -> DbResult<u32>;

    /// Bulk-update optional session fields across `folder_id` and all its
    /// descendants. Each field is set only when its outer `Option` is `Some`;
    /// the inner `Option` distinguishes "clear to NULL" from "leave alone"
    /// for nullable columns. `jump_host_id` is skipped for telnet sessions.
    /// Returns the number of sessions touched.
    async fn bulk_edit_sessions(&self, folder_id: Uuid, edit: BulkSessionEdit) -> DbResult<u32>;

    // ── Highlight Profiles ────────────────────────────────────────────────

    async fn create_highlight_profile(
        &self,
        profile: NewHighlightProfile,
    ) -> DbResult<HighlightProfile>;
    async fn list_highlight_profiles(&self) -> DbResult<Vec<HighlightProfile>>;
    async fn get_highlight_profile(&self, id: Uuid) -> DbResult<Option<HighlightProfile>>;
    async fn update_highlight_profile(
        &self,
        id: Uuid,
        update: UpdateHighlightProfile,
    ) -> DbResult<()>;
    async fn delete_highlight_profile(&self, id: Uuid) -> DbResult<()>;

    // ── Login Sequences ───────────────────────────────────────────────

    async fn create_login_sequence(&self, sequence: NewLoginSequence) -> DbResult<LoginSequence>;
    async fn list_login_sequences(&self) -> DbResult<Vec<LoginSequence>>;
    async fn get_login_sequence(&self, id: Uuid) -> DbResult<Option<LoginSequence>>;
    async fn update_login_sequence(&self, id: Uuid, update: UpdateLoginSequence) -> DbResult<()>;
    async fn delete_login_sequence(&self, id: Uuid) -> DbResult<()>;

    /// Assign `sequence_id` to every session in `folder_id` and its descendants.
    /// Returns the number of sessions updated.
    async fn bulk_set_session_login_sequence(
        &self,
        folder_id: Uuid,
        sequence_id: Option<Uuid>,
    ) -> DbResult<u32>;

    /// Return a lightweight fingerprint derived from row counts and a hash of
    /// all folder/session IDs and names.  The frontend polls this to decide
    /// whether a full `loadAll()` is needed, avoiding the cost of serialising
    /// and transferring thousands of rows every few seconds.
    async fn data_fingerprint(&self) -> DbResult<DataFingerprint>;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn finds(query: &str, text: &str) -> bool {
        SearchNeedle::new(query).is_some_and(|needle| needle.is_in(text))
    }

    fn finds_tag(query: &str, tags: &str) -> bool {
        SearchNeedle::new(query)
            .is_some_and(|needle| needle.finds_session_with("s", "h", "u", tags))
    }

    fn database_part(query: &str) -> String {
        SearchNeedle::new(query)
            .unwrap()
            .database_part()
            .to_string()
    }

    #[test]
    fn a_search_ignores_case_in_any_script() {
        // ASCII, which both backends' own comparisons ignored the case of.
        assert!(finds("core", "CORE-sw1"));
        assert!(finds("CORE", "core-sw1"));
        // Beyond it, which SQLite's did not and PostgreSQL's did by the
        // database's locale.
        assert!(finds("zürich", "ZÜRICH"));
        assert!(finds("ZÜRICH", "Zürich-gw"));
        assert!(finds("ÅNGSTRÖM", "ångström"));
        assert!(finds("москва", "МОСКВА-1"));
        assert!(finds("ΑΘΗΝΑ", "αθηνα"));
        // The sigma at the end of a word is a sigma: the capital of the
        // two is one letter, so a query in capitals finds a word as it is
        // written in small letters, and the other way round.
        assert!(finds("ΟΔΟΣ", "οδος 5"));
        assert!(finds("οδος", "ΟΔΟΣ"));
        assert!(finds("οδοσ", "οδος"));
        assert!(finds("οδος", "οδοσ"));
        assert!(finds("Σ", "ς"));
        // The dotted capital I is found by an i, and finds one.
        assert!(finds("istanbul", "İstanbul"));
        assert!(finds("İSTANBUL", "istanbul"));
        // Letters without a case.
        assert!(finds("東京", "dc-東京-1"));
        assert!(!finds("東京", "dc-京東-1"));
        // Nothing else is made alike.
        assert!(!finds("strasse", "Straße"));
        assert!(!finds("zurich", "Zürich"));
        assert!(!finds("e\u{301}", "\u{e9}"));
        assert!(!finds("i\u{307}stanbul", "İstanbul"));
        assert!(!finds("s", "\u{17f}"));
        assert!(!finds("θ", "\u{3d1}"));
    }

    #[test]
    fn folding_gives_a_character_for_a_character() {
        // `folded_char` takes the first character of a lower case, which
        // loses nothing as long as the dotted capital I is the one
        // character whose lower case is longer.
        let longer: Vec<char> = ('\0'..=char::MAX)
            .filter(|c| c.to_lowercase().count() > 1)
            .collect();
        assert_eq!(longer, ['\u{130}']);
        assert_eq!(folded("\u{130}"), "i");
        // What is folded is not changed by folding it again.
        assert!(('\0'..=char::MAX).all(|c| folded_char(folded_char(c)) == folded_char(c)));
        // The final sigma is the one character that is folded further than
        // to its lower case.
        let further: Vec<char> = ('\0'..=char::MAX)
            .filter(|c| c.to_lowercase().next() != Some(folded_char(*c)))
            .collect();
        assert_eq!(further, ['ς']);
    }

    #[test]
    fn only_its_own_letter_of_ascii_folds_to_a_character_a_database_looks_for() {
        // What `SearchNeedle::database_part` rests on: a character that
        // folds to one a database is given is a character of ASCII, and
        // making it lower case as ASCII has it gives the same.
        for c in '\0'..=char::MAX {
            let folded = folded_char(c);
            if plain_to_a_database(folded) {
                assert!(c.is_ascii(), "{c:?} folds to {folded:?}");
                assert_eq!(c.to_ascii_lowercase(), folded, "{c:?}");
            }
        }
        // The characters beyond ASCII that fold into it, which is why `i`
        // and `k` are left out.
        let into_ascii: Vec<(char, char)> = ('\u{80}'..=char::MAX)
            .map(|c| (c, folded_char(c)))
            .filter(|(_, folded)| folded.is_ascii())
            .collect();
        assert_eq!(into_ascii, [('\u{130}', 'i'), ('\u{212a}', 'k')]);
    }

    #[test]
    fn the_part_for_a_database_is_the_longest_run_it_can_look_for() {
        assert_eq!(database_part("core"), "core");
        assert_eq!(database_part("CORE-sw1.Example"), "core-sw1.example");
        // What a pattern would have read as a wildcard or an escape is
        // looked for as it is.
        assert_eq!(database_part(r#"50%_a\"b"#), r#"50%_a\"b"#);
        // Not across an `i`, a `k` or a character beyond ASCII, and the
        // first of two runs of one length.
        assert_eq!(database_part("kelvin"), "elv");
        assert_eq!(database_part("Istanbul"), "stanbul");
        assert_eq!(database_part("zürich"), "ch");
        assert_eq!(database_part("abicd"), "ab");
        assert_eq!(database_part("dc-東京-123"), "-123");
        // None where the query has no such character, or is empty.
        assert_eq!(database_part("ii"), "");
        assert_eq!(database_part("KİK"), "");
        assert_eq!(database_part("東京"), "");
        assert_eq!(database_part(""), "");
    }

    /// Every text of up to `longest` characters of `alphabet`.
    fn texts_of(alphabet: &[char], longest: usize) -> Vec<String> {
        let mut all = vec![String::new()];
        let mut last = all.clone();
        for _ in 0..longest {
            last = last
                .iter()
                .flat_map(|text| alphabet.iter().map(move |c| format!("{text}{c}")))
                .collect();
            all.extend(last.iter().cloned());
        }
        all
    }

    #[test]
    fn a_text_that_is_found_has_the_part_for_a_database() {
        // The characters that fold into ASCII from beyond it, their
        // letters, the two sigmas, and letters that are plain.
        let alphabet = ['a', 'B', 'i', 'I', '\u{130}', 'k', '\u{212a}', 'ς', 'Σ'];
        let texts = texts_of(&alphabet, 3);
        let mut found = 0;
        for query in texts_of(&alphabet, 2) {
            let needle = SearchNeedle::new(&query).unwrap();
            for text in &texts {
                if needle.is_in(text) {
                    found += 1;
                    // As a database has it that makes the letters of ASCII
                    // lower case and no others.
                    assert!(
                        text.to_ascii_lowercase().contains(needle.database_part()),
                        "{query:?} in {text:?}"
                    );
                }
            }
        }
        assert!(found > 1000, "{found}");
    }

    #[test]
    fn tags_that_are_found_have_the_part_for_a_database_or_a_backslash() {
        // `u` begins a JSON escape of a character by its number.
        let u = format!("{}u", '\\');
        let tags = [
            r#"["core","lab"]"#.to_string(),
            format!(r#"["Core \"A\"","K{u}0131"]"#),
            format!(r#"["c{u}006fre"]"#),
            format!(r#"["{u}212a"]"#),
            r#"["x\\y","50%"]"#.to_string(),
            "[\"\u{212a}elvin\",\"\u{130}st\"]".to_string(),
            r#"["core",7,["lab"]]"#.to_string(),
            "core, lab".to_string(),
            r#"["core","lab""#.to_string(),
            String::new(),
            "[]".to_string(),
        ];
        let queries = [
            "core", "CORE", "lab", "a", "\"", "\\", "x\\y", "kelvin", "elv", "ist", "st", "k", "i",
            "kı", "50%", "7", ",", "[", "o", "",
        ];
        let mut found = 0;
        for query in queries {
            let needle = SearchNeedle::new(query).unwrap();
            for text in &tags {
                if needle.is_in_a_tag(text) {
                    found += 1;
                    assert!(
                        text.to_ascii_lowercase().contains(needle.database_part())
                            || text.contains('\\'),
                        "{query:?} in {text:?}"
                    );
                }
            }
        }
        assert!(found > 30, "{found}");
        // A tag that is written with escapes is found as it reads, which
        // the text it is stored as does not show.
        assert!(finds_tag("core", &format!(r#"["c{u}006fre"]"#)));
        assert!(!finds_tag("006f", &format!(r#"["c{u}006fre"]"#)));
        assert!(finds_tag("kelvin", &format!(r#"["{u}212aelvin"]"#)));
    }

    #[test]
    fn a_search_takes_its_query_as_written() {
        // Anywhere in the text.
        assert!(finds("re-s", "core-sw1"));
        assert!(finds("core-sw1", "core-sw1"));
        assert!(!finds("core-sw12", "core-sw1"));
        // No character stands for another: these were a pattern's
        // wildcards and its escape.
        assert!(finds("%", "50%"));
        assert!(!finds("%", "fifty"));
        assert!(finds("a_b", "a_b"));
        assert!(!finds("a_b", "axb"));
        assert!(finds(r"CORP\admin", r"corp\Admin"));
        assert!(!finds(r"CORP\admin", "CORPadmin"));
        assert!(!finds(r"\%", "50%"));
        // An empty query is in every text.
        assert!(finds("", "core"));
        assert!(finds("", ""));
        // A query with a NUL in it finds nothing.
        assert!(SearchNeedle::new("core\0").is_none());
        assert!(SearchNeedle::new("\0").is_none());
        assert!(!finds("core\0", "core\0"));
    }

    #[test]
    fn a_folder_is_found_by_its_name() {
        let needle = SearchNeedle::new("LAB").unwrap();
        assert!(needle.finds_folder_named("Core lab"));
        assert!(!needle.finds_folder_named("Core"));
    }

    #[test]
    fn a_session_is_found_by_its_name_host_user_name_or_a_tag() {
        let found = |query: &str| {
            SearchNeedle::new(query).unwrap().finds_session_with(
                "Edge router",
                "gw1.example.net",
                r"CORP\netadmin",
                r#"["Prod","eu-west"]"#,
            )
        };
        assert!(found("edge ROUTER"));
        assert!(found("GW1.example"));
        assert!(found(r"corp\NET"));
        assert!(found("prod"));
        assert!(found("EU-"));
        assert!(!found("lab"));
        // Each field by itself.
        assert!(!found("routergw1"));
        assert!(!found("net corp"));
    }

    #[test]
    fn a_tag_is_looked_at_by_itself() {
        let tags = r#"["core","lab"]"#;
        assert!(finds_tag("core", tags));
        assert!(finds_tag("LA", tags));
        // What the list is written with is no part of a tag. Each of these
        // found a session with these tags, and the first two every session
        // the app has saved.
        for query in ["[", "]", "\"", ",", "[\"", "\"]", "\",\""] {
            assert!(!finds_tag(query, tags), "{query}");
        }
        assert!(!finds_tag("[]", "[]"));
        assert!(!finds_tag("\"", "[]"));
        // Not across two tags, with or without what is between them.
        assert!(!finds_tag("core\",\"lab", tags));
        assert!(!finds_tag("corelab", tags));
        assert!(!finds_tag("core,lab", tags));
        // A tag that has such a character is found by it, as it reads and
        // not as it is stored.
        let odd = format!(r#"["a\"b","c\\d","x,y","[z]","t{}u00fcr"]"#, '\\');
        let odd = odd.as_str();
        assert!(finds_tag("a\"b", odd));
        assert!(!finds_tag("a\\\"b", odd));
        assert!(finds_tag(r"c\d", odd));
        assert!(!finds_tag(r"c\\d", odd));
        assert!(finds_tag("x,y", odd));
        assert!(finds_tag("[Z]", odd));
        assert!(finds_tag("TÜR", odd));
        assert!(!finds_tag("u00fc", odd));
        // The last tag as the first, and a query that more than one tag
        // has.
        assert!(finds_tag("lab", tags));
        assert!(finds_tag("a", r#"["abc","bca","xyz"]"#));
        assert!(finds_tag("xyz", r#"["abc","bca","xyz"]"#));
    }

    #[test]
    fn a_long_text_is_looked_through_a_stretch_at_a_time() {
        // The query at every place of a text of more than two stretches,
        // and so across every place a stretch can end at, after characters
        // of one, two and three bytes.
        let needle = SearchNeedle::new("Nadel-ÄÖ").unwrap();
        for filler in ["x", "ü", "東"] {
            let places = (2 * FOLDED_AT_ONCE + 64) / filler.len();
            let before = filler.repeat(places);
            let more_than_a_stretch = filler.repeat(FOLDED_AT_ONCE / filler.len() + 64);
            for place in 0..=places {
                let start = &before[..place * filler.len()];
                assert!(
                    needle.is_in(&format!("{start}nADEL-äö{filler}")),
                    "{filler} {place}"
                );
                // And not what is the query but for its last character,
                // with more to look through after it. A stretch is a piece
                // of the folded text as it is, so this does not go by
                // where one ends, and every seventh place is enough.
                if place % 7 == 0 {
                    assert!(
                        !needle.is_in(&format!("{start}nADEL-ä{more_than_a_stretch}")),
                        "{filler} {place}"
                    );
                }
            }
        }
        // A query that begins again inside itself, at the end of a
        // stretch: what is kept of the stretch is where it can begin.
        let needle = SearchNeedle::new("aab").unwrap();
        for before in FOLDED_AT_ONCE - 8..FOLDED_AT_ONCE + 8 {
            let text = format!("{}aab", "a".repeat(before));
            assert!(needle.is_in(&text), "{before}");
            assert!(!needle.is_in(&"a".repeat(before + 3)), "{before}");
        }
        // A query of one byte keeps nothing of a stretch, and needs none.
        let needle = SearchNeedle::new("Q").unwrap();
        for before in [0, 1, FOLDED_AT_ONCE - 1, FOLDED_AT_ONCE, FOLDED_AT_ONCE + 1] {
            assert!(
                needle.is_in(&format!("{}q", "x".repeat(before))),
                "{before}"
            );
            assert!(!needle.is_in(&"x".repeat(before)), "{before}");
        }
        // The same as folding the whole text at once, with the query put
        // into a text of awkward characters, three stretches long, that
        // has not got it.
        let alphabet = ['a', 'I', '\u{130}', '\u{212a}', 'ς', 'Σ', 'ü', '東'];
        let long: Vec<char> = (0..3 * FOLDED_AT_ONCE)
            .map(|n| alphabet[(n * n + n / 7) % alphabet.len()])
            .collect();
        let needle = SearchNeedle::new("Q東q").unwrap();
        assert!(!needle.is_in(&long.iter().collect::<String>()));
        for place in (0..=long.len()).step_by(13) {
            let mut text: String = long[..place].iter().collect();
            text.push_str("q東Q");
            text.extend(&long[place..]);
            assert!(folded(&text).contains(&folded("Q東q")));
            assert!(needle.is_in(&text), "{place}");
        }
    }

    #[test]
    fn a_search_looks_into_a_text_as_far_as_its_limit() {
        let needle = SearchNeedle::new("CORE").unwrap();
        // A name, a host and a user name: the query where it ends at the
        // limit, and one character further, in characters and not bytes.
        for filler in ["x", "東"] {
            let within = format!("{}core", filler.repeat(TEXT_LOOKED_AT - 4));
            let beyond = format!("{}core", filler.repeat(TEXT_LOOKED_AT - 3));
            assert!(needle.finds_folder_named(&within), "{filler}");
            assert!(!needle.finds_folder_named(&beyond), "{filler}");
            assert!(needle.finds_session_with(&within, "", "", "[]"));
            assert!(needle.finds_session_with("", &within, "", "[]"));
            assert!(needle.finds_session_with("", "", &within, "[]"));
            assert!(!needle.finds_session_with(&beyond, &beyond, &beyond, "[]"));
        }
        // The limit where a stretch is full, to the byte: the query is of
        // three bytes, and the text is as many bytes as a stretch takes
        // with it, in as many characters as the limit.
        let wide = SearchNeedle::new("東").unwrap();
        let full = format!("{}ü東", "x".repeat(TEXT_LOOKED_AT - 2));
        assert_eq!(
            (full.chars().count(), full.len()),
            (TEXT_LOOKED_AT, FOLDED_AT_ONCE + 3)
        );
        assert!(wide.finds_folder_named(&full));
        assert!(!wide.finds_folder_named(&format!("x{full}")));
        assert!(!wide.finds_folder_named(&full.replace('東', "京")));
        // Tags that are not read as a list, likewise.
        let within = format!("{}core", "x".repeat(TAGS_LOOKED_AT - 4));
        let beyond = format!("{}core", "x".repeat(TAGS_LOOKED_AT - 3));
        assert!(within.len() > TAGS_READ_AS_A_LIST);
        assert!(finds_tag("core", &within));
        assert!(!finds_tag("core", &beyond));
        let within = format!("{}core", "東".repeat(TAGS_LOOKED_AT - 4));
        let beyond = format!("{}core", "東".repeat(TAGS_LOOKED_AT - 3));
        assert!(finds_tag("core", &within));
        assert!(!finds_tag("core", &beyond));
        // The server's statements send that much of a text, and no more,
        // and of an ID what is more than one of the app's has.
        for statement in [postgres::FOLDERS_FOR_SEARCH, postgres::SESSIONS_FOR_SEARCH] {
            assert!(statement.starts_with("SELECT pg_catalog.left(id, 64) AS id,"));
        }
        assert!(Uuid::new_v4().to_string().len() < 64);
        assert!(postgres::FOLDERS_FOR_SEARCH
            .contains(&format!("pg_catalog.left(name, {TEXT_LOOKED_AT}) AS name ")));
        for column in ["name", "hostname", "username"] {
            assert!(postgres::SESSIONS_FOR_SEARCH.contains(&format!(
                "pg_catalog.left({column}, {TEXT_LOOKED_AT}) AS {column},"
            )));
        }
        assert!(postgres::SESSIONS_FOR_SEARCH
            .contains(&format!("pg_catalog.left(tags, {TAGS_LOOKED_AT}) AS tags ")));
    }

    #[test]
    fn tags_longer_than_the_app_reads_as_a_list_are_looked_at_as_they_are() {
        // A list as long as is read as one, and one a byte longer.
        let list = |len: usize| format!("[\"core\",\"{}\"]", "x".repeat(len - 11));
        let read = list(TAGS_READ_AS_A_LIST);
        let unread = list(TAGS_READ_AS_A_LIST + 1);
        assert_eq!(
            (read.len(), unread.len()),
            (TAGS_READ_AS_A_LIST, TAGS_READ_AS_A_LIST + 1)
        );
        assert!(finds_tag("core", &read) && finds_tag("core", &unread));
        assert!(!finds_tag("\"core\"", &read));
        assert!(finds_tag("\"core\"", &unread));
        assert!(!finds_tag("[", &read));
        assert!(finds_tag("[", &unread));
        // A tag that is written with escapes is not found in tags that
        // are not read as a list, and what is found there has the part
        // for a database: the server sends such a row for the part alone,
        // whatever backslash its tags have.
        let unread = format!(
            "[\"{}u212aelvin\",\"{}\"]",
            '\\',
            "x".repeat(TAGS_READ_AS_A_LIST)
        );
        assert!(!finds_tag("kelvin", &unread));
        for query in ["elvin", "ELV", "u212a", "xx", "\\", "\"", "kelvin", "q", ""] {
            let needle = SearchNeedle::new(query).unwrap();
            if needle.is_in_a_tag(&unread) {
                assert!(
                    unread.to_ascii_lowercase().contains(needle.database_part()),
                    "{query}"
                );
            }
        }
        assert!(finds_tag("elvin", &unread) && finds_tag("u212a", &unread));
        // The server's statement lets a row with a backslash in its tags
        // through for tags of that many characters, which are no more
        // than the bytes counted here.
        assert!(postgres::SESSIONS_FOR_SEARCH.contains(&format!(
            "pg_catalog.length(tags) <= {TAGS_READ_AS_A_LIST} "
        )));
    }

    #[tokio::test]
    async fn the_other_work_has_its_turn_between_the_rows_of_a_search() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Mutex;

        // Another task, which counts its turns. The runtime of a test has
        // one thread, so it has a turn only when the search gives it one,
        // and it has one turn then: a task that yields on that runtime
        // goes to the end of the line, behind the one it yields to. The
        // counts below are exact by that, and are not on a runtime with
        // more threads.
        let turns = Arc::new(AtomicUsize::new(0));
        let other = tokio::spawn({
            let turns = Arc::clone(&turns);
            async move {
                loop {
                    turns.fetch_add(1, Ordering::SeqCst);
                    tokio::task::yield_now().await;
                }
            }
        });

        // Short rows: a turn after every so many of them, and the rows
        // that are found in their order.
        let seen = Mutex::new(Vec::new());
        let rows: Vec<usize> = (0..3 * ROWS_COMPARED_AT_A_TIME + 5).collect();
        let found = found_among(
            rows,
            |_| 1,
            |n| {
                seen.lock().unwrap().push(turns.load(Ordering::SeqCst));
                n % 3 == 0
            },
        )
        .await;
        assert_eq!(found.len(), ROWS_COMPARED_AT_A_TIME + 2);
        assert!(found.windows(2).all(|pair| pair[0] + 3 == pair[1]));
        let seen = seen.into_inner().unwrap();
        assert_eq!(seen.len(), 3 * ROWS_COMPARED_AT_A_TIME + 5);
        for (row, turns) in seen.iter().enumerate() {
            assert_eq!(*turns, row / ROWS_COMPARED_AT_A_TIME, "{row}");
        }

        // Long rows: a turn as soon as that many bytes were compared,
        // which here is after every second row.
        let before = turns.load(Ordering::SeqCst);
        let seen = Mutex::new(Vec::new());
        let found = found_among(
            (0..9).collect::<Vec<usize>>(),
            |_| BYTES_COMPARED_AT_A_TIME / 2,
            |_| {
                seen.lock().unwrap().push(turns.load(Ordering::SeqCst));
                true
            },
        )
        .await;
        assert_eq!(found, (0..9).collect::<Vec<usize>>());
        let seen = seen.into_inner().unwrap();
        for (row, turns) in seen.iter().enumerate() {
            assert_eq!(*turns - before, row / 2, "{row}");
        }

        assert!(found_among(Vec::<usize>::new(), |_| 1, |_| true)
            .await
            .is_empty());
        other.abort();
    }

    #[test]
    fn tags_that_are_no_list_of_texts_are_looked_at_as_they_can_be() {
        // An element that is no text is not looked at; the texts beside it
        // are, before it and after it.
        let mixed = r#"["core",7,-1.5e3,null,true,["nested"],{"k":"v","n":[1]},"lab"]"#;
        assert!(finds_tag("core", mixed));
        assert!(finds_tag("lab", mixed));
        for query in ["7", "1.5", "null", "true", "nested", "k", "v", "n"] {
            assert!(!finds_tag(query, mixed), "{query}");
        }
        // Text that is no list is looked at as it is: empty, as an import
        // leaves it, plain text, JSON that is no list, a list that does not
        // end, and a list with something after it, also where a tag of it
        // had been found by then.
        assert!(!finds_tag("core", ""));
        assert!(finds_tag("EDGE, dmz", "edge, dmz"));
        assert!(finds_tag(",", "edge, dmz"));
        assert!(finds_tag("\"core\"", "\"core\""));
        assert!(finds_tag("{", r#"{"core":1}"#));
        assert!(finds_tag("[\"core", r#"["core","lab""#));
        assert!(finds_tag("] x", r#"["core"] x"#));
        assert!(finds_tag("core\"", r#"["core"] x"#));
        assert!(finds_tag("[", r#"["core",}"#));
        // So is text that only looks like lists: a word without its
        // quotation marks is no JSON.
        let no_json = format!("{}core{}", "[".repeat(500), "]".repeat(500));
        assert!(finds_tag("core", &no_json));
        assert!(finds_tag("[[", &no_json));
        // A tag inside lists inside the list is no tag of the session: the
        // list has one element, which is no text.
        let deep = format!("{}\"core\"{}", "[".repeat(500), "]".repeat(500));
        assert!(!finds_tag("core", &deep));
        assert!(!finds_tag("[[", &deep));
        // An element that is nested, as deep as a text that is read as a
        // list has room for, is one that is no text: it is read past,
        // without a call for each level of it.
        let deep_element = format!(
            r#"["core",{}{},"lab"]"#,
            "[".repeat(30_000),
            "]".repeat(30_000)
        );
        assert!(deep_element.len() <= TAGS_READ_AS_A_LIST);
        assert!(finds_tag("core", &deep_element));
        assert!(finds_tag("lab", &deep_element));
        assert!(!finds_tag("[[", &deep_element));
    }

    #[test]
    fn a_long_list_of_tags_is_read_without_being_kept() {
        // A list of as many elements that are no texts as a text that is
        // read as a list has room for, as another role can write one, with
        // a tag at its end. Nothing here measures the room it takes; that
        // no element is kept is in how it is read.
        let long = format!("[{}\"core\"]", "0,".repeat(30_000));
        assert!(long.len() <= TAGS_READ_AS_A_LIST);
        assert!(finds_tag("core", &long));
        assert!(!finds_tag("0", &long));
        assert!(!finds_tag(",", &long));
        let texts = format!("[{}\"core\"]", "\"\",".repeat(20_000));
        assert!(texts.len() <= TAGS_READ_AS_A_LIST);
        assert!(finds_tag("core", &texts));
        assert!(!finds_tag("\"", &texts));
        // A longer one is not read as a list at all, and is looked at as
        // far as tags that are no list are.
        let longer = format!("[{}\"core\"]", "0,".repeat(1_000_000));
        assert!(finds_tag("0,0", &longer));
        assert!(!finds_tag("core", &longer));
    }
}
