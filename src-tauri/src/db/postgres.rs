use async_trait::async_trait;
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicI64, Ordering};

use super::models::{
    Credential, CredentialProfile, DataFingerprint, Folder, HighlightProfile, LoginSequence,
    LoginSequenceStep, NewCredentialProfile, NewFolder, NewHighlightProfile, NewLoginSequence,
    NewSession, Session, UpdateCredentialProfile, UpdateHighlightProfile, UpdateLoginSequence,
    UpdateSession,
};
use super::tree_order::{Kind, PlaceOrder};
use super::update_builder::{BindVal, Dialect, SessionColumn, UpdateBuilder};
use super::{
    cmp_hostname, first_of_each, BulkSessionEdit, DatabaseProvider, DbResult, INTO_ITSELF,
};

/// The limits every connection of the app sets for itself, as `name` and
/// value pairs: how long a statement waits for a lock, how long a statement
/// may take, and how long a transaction may sit idle.
///
/// Row and table locks are held by whoever takes them for as long as their
/// transaction is open, and `PostgreSQL` lets a statement wait for one
/// without end. Any role with the app's privileges can take them: a row lock
/// on every shared row with `SELECT … FOR UPDATE`, a lock on a whole table
/// with `LOCK TABLE`. So can a transaction left open in another tool, or a
/// client that stopped in the middle of one. Without a limit, a statement of
/// this app that needs such a lock never returns: the edit hangs and keeps
/// its connection, and a start waits in the setup before there is a window.
///
/// - `lock_timeout`: a statement that cannot get a lock in this time fails,
///   and the edit can be tried again.
/// - `statement_timeout`: the same for a statement that takes this long for
///   any other reason.
/// - `idle_in_transaction_session_timeout`: the server ends a session of
///   this app that has left a transaction open for this long, with the locks
///   it holds. The app's transactions do not wait for the user, so only a
///   client that has stopped gets there.
///
/// These protect the other users from this client and this client from
/// waiting. They do not stop another role from holding a lock: a session
/// sets its own limits, so nothing set here or on the server binds a role
/// that sends its own statements (`docs/ADMIN_GUIDE.md` §7).
const SESSION_TIMEOUTS: [(&str, &str); 3] = [
    ("lock_timeout", "5s"),
    ("statement_timeout", "60s"),
    ("idle_in_transaction_session_timeout", "30s"),
];

/// Sets each of [`SESSION_TIMEOUTS`] that the server has not set. A value
/// from the server, such as one an admin gave the database or the role with
/// `ALTER … SET`, is kept, shorter or longer. A timeout that is off reads as
/// `0`, whether nobody set it or someone set it to `0`, so the server cannot
/// switch one off for the app: the app then sets its own.
fn session_timeouts_sql() -> String {
    let values = SESSION_TIMEOUTS
        .map(|(name, value)| format!("('{name}', '{value}')"))
        .join(", ");
    format!(
        "SELECT pg_catalog.set_config(name, value, false) \
         FROM (VALUES {values}) AS timeouts(name, value) \
         WHERE pg_catalog.current_setting(name) = '0'"
    )
}

/// The options of the pool the app's `PostgreSQL` connections come from.
/// Every connection sets [`SESSION_TIMEOUTS`] before it is used, the ones
/// that run the migrations and the row-level security setup at startup
/// included.
///
/// The timeouts are set by a statement, not as startup parameters of the
/// connection, which a connection pooler in front of the server may refuse.
/// They are settings of the session, so they hold only where the app's
/// connection is one session on the server: directly, or through a pooler
/// that pools sessions. A pooler that hands each transaction to another
/// session does not carry them along.
pub fn pool_options() -> sqlx::postgres::PgPoolOptions {
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(10)
        .acquire_timeout(std::time::Duration::from_secs(5))
        .after_connect(|conn, _meta| {
            Box::pin(async move {
                sqlx::query(sqlx::AssertSqlSafe(session_timeouts_sql()))
                    .execute(&mut *conn)
                    .await?;
                Ok(())
            })
        })
}

/// What a start, and the connection test in Settings, say of a database of
/// the encoding `SQL_ASCII`, which the app does not use.
pub(crate) const SQL_ASCII_REFUSED: &str = "The database has the encoding SQL_ASCII, which \
     ShellStation does not use: it keeps text as bytes without checking them, so that one user \
     could keep every other from loading the session tree. Create the database with ENCODING \
     'UTF8' and move the data into it (ADMIN_GUIDE.md §1 and §6).";

/// Refuse a database of the encoding `SQL_ASCII` ([`SQL_ASCII_REFUSED`]).
///
/// Every other encoding of `PostgreSQL` checks the text it takes, and the
/// server converts it to the UTF-8 the app asks for. `SQL_ASCII` does
/// neither: it takes any bytes and hands them on as they are. A role could
/// then write a text that is no UTF-8, which the app cannot read: every
/// user who can see that row would have no tree. `server_encoding` is the
/// database's encoding, which no session can set.
pub(crate) async fn refuse_sql_ascii<'e, E>(executor: E) -> Result<(), String>
where
    E: sqlx::PgExecutor<'e>,
{
    let encoding = read_encoding(executor)
        .await
        .map_err(failed("Failed to read the database's encoding"))?;
    refuse_encoding(&encoding)
}

/// The database's encoding, for [`refuse_encoding`]. A start asks by this
/// and not by [`refuse_sql_ascii`], so that the error is sqlx's, which it
/// knows by its code (`start_failure_message`).
pub(crate) async fn read_encoding<'e, E>(executor: E) -> Result<String, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_scalar("SELECT pg_catalog.current_setting('server_encoding')")
        .fetch_one(executor)
        .await
}

/// [`SQL_ASCII_REFUSED`] where `encoding` is `SQL_ASCII`.
pub(crate) fn refuse_encoding(encoding: &str) -> Result<(), String> {
    if encoding.eq_ignore_ascii_case("SQL_ASCII") {
        Err(SQL_ASCII_REFUSED.to_string())
    } else {
        Ok(())
    }
}

/// What the user is told of a statement that another transaction kept from
/// its lock, in place of the server's text: that says neither what happened
/// nor that trying again helps, and is in the server's language.
///
/// The window knows this sentence and shows it in the app's language
/// (`src/backendMessage.ts`), so the two have to be the same; a test there
/// compares them.
pub(crate) const LOCK_HELD: &str =
    "Another change to the same data in the database is not finished yet. Please try again in a moment.";

/// What the user is told of a statement that the server ended before it was
/// done, likewise. That is one that took longer than the `statement_timeout`
/// of [`SESSION_TIMEOUTS`], or than a shorter one of the server's, waiting
/// for a lock included; or one that an administrator cancelled. The server
/// has one code for all of these, so the sentence is one that fits each.
pub(crate) const STATEMENT_STOPPED: &str =
    "The database stopped this request, most often because it took too long. Please try again, and tell your database administrator if it keeps happening.";

/// The app's own words for an error of the server's, where it has some:
/// [`LOCK_HELD`] for a statement that gave up on a lock
/// (`lock_not_available`, at the `lock_timeout` of [`SESSION_TIMEOUTS`]) or was
/// ended because it and another each waited for the other
/// (`deadlock_detected`), and [`STATEMENT_STOPPED`] for `query_canceled`. By
/// the code, as the text is in the server's language.
fn own_words(e: &sqlx::Error) -> Option<&'static str> {
    let sqlx::Error::Database(db) = e else {
        return None;
    };
    match db.code().as_deref() {
        Some("55P03" | "40P01") => Some(LOCK_HELD),
        Some("57014") => Some(STATEMENT_STOPPED),
        _ => None,
    }
}

/// The message for the user of a statement that failed, under `what`. Where
/// the app has words of its own for it ([`own_words`]) it is those, and the
/// server's text goes to the application log.
pub(crate) fn failed(what: &'static str) -> impl Fn(sqlx::Error) -> String {
    move |e| {
        if let Some(words) = own_words(&e) {
            tracing::warn!("{what}: {e}");
            format!("{what}: {words}")
        } else {
            format!("{what}: {e}")
        }
    }
}

pub struct PostgresProvider {
    pool: PgPool,
}

impl PostgresProvider {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

/// Let no statement of the transaction on `conn` take longer than `limit_ms`
/// milliseconds, which is more than none. A shorter limit that is in
/// effect, the server's or the app's, stays; the limit set here ends with
/// the transaction, so `conn` has to be in one. Nothing here sees to that:
/// outside of a transaction the limit is gone as soon as it is set, without
/// an error, and nothing is limited.
///
/// What is in effect is read as the number of milliseconds that
/// `pg_settings` gives as text, and compared here, so that the statement
/// compares nothing but two `text`s. The two statements of this function
/// run before the limit is set, with the limit that is in effect.
pub(crate) async fn limit_statement_time(
    conn: &mut sqlx::PgConnection,
    limit_ms: i64,
) -> DbResult<()> {
    debug_assert!(limit_ms > 0, "a limit of 0 is none");
    let current: String = sqlx::query_scalar(
        "SELECT setting FROM pg_catalog.pg_settings WHERE name = 'statement_timeout'",
    )
    .fetch_one(&mut *conn)
    .await
    .map_err(failed("Failed to read the statement timeout"))?;
    // `0` is no limit; so is anything that is no number.
    let current = current.parse::<i64>().unwrap_or(0);
    if current > 0 && current <= limit_ms {
        return Ok(());
    }
    sqlx::query("SELECT pg_catalog.set_config('statement_timeout', $1, true)")
        .bind(limit_ms.to_string())
        .execute(&mut *conn)
        .await
        .map_err(failed("Failed to set the statement timeout"))?;
    Ok(())
}

fn parse_uuid(s: &str) -> DbResult<Uuid> {
    Uuid::parse_str(s).map_err(|e| format!("Invalid UUID '{s}': {e}"))
}

fn parse_optional_uuid(s: Option<&str>) -> DbResult<Option<Uuid>> {
    match s {
        Some(v) => Ok(Some(parse_uuid(v)?)),
        None => Ok(None),
    }
}

/// What a command says when it is given a jump host that is not one of the
/// user's own sessions; see [`check_own_jump_host`]. The data import goes by
/// it to leave such a jump host out and go on.
pub(crate) const NOT_OWN_JUMP_HOST: &str = "A jump host has to be one of your own sessions";

/// Refuses `jump_host` as a session's jump host unless it is a session of
/// the user's own.
///
/// A session's jump host is a session of the same owner: whoever owns a
/// shared session would otherwise decide through which of another user's
/// sessions the people who open it connect, and the owner of a jump host
/// could take it from under another user's session by deleting it. The
/// database refuses the same (`shellstation_own_jump_host`, set up by
/// `setup_postgres_rls`). This is the app's own check, as its statements
/// check a folder: it has a message of its own, and it holds on a database
/// whose owning role has not started the version with that trigger yet.
///
/// `keeps` is the session being changed, if it is one that exists and is the
/// user's own: a jump host it has already is no change, and is let through
/// as the trigger lets it through. Such a session names another user's from
/// before this was refused, and can still be edited; it is not connected
/// through that jump host (`commands::session::jump_host_is_its_owners`).
/// A bulk edit keeps none: it sets one jump host for many sessions, and is
/// refused one that is not the user's own even if a session among them has
/// it already, where the trigger would let that one row through.
///
/// The statement that writes comes after it: a row's owner does not change
/// in between (`shellstation_keep_owner`), and a jump host deleted in between
/// fails the write at the foreign key.
async fn check_own_jump_host<'e, E>(
    executor: E,
    jump_host: Uuid,
    keeps: Option<Uuid>,
) -> DbResult<()>
where
    E: sqlx::PgExecutor<'e>,
{
    let allowed: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM sessions WHERE id = $1 AND owner = current_user) \
             OR EXISTS (SELECT 1 FROM sessions \
                        WHERE id = $2 AND jump_host_id = $1 AND owner = current_user)",
    )
    .bind(jump_host.to_string())
    .bind(keeps.map(|id| id.to_string()))
    .fetch_one(executor)
    .await
    .map_err(failed("Failed to check jump host ownership"))?;
    if allowed {
        Ok(())
    } else {
        Err(NOT_OWN_JUMP_HOST.to_string())
    }
}

fn row_to_folder(row: &PgRow) -> DbResult<Folder> {
    Ok(Folder {
        id: parse_uuid(row.get("id"))?,
        name: row.get("name"),
        parent_id: parse_optional_uuid(row.get("parent_id"))?,
        sort_order: row.get("sort_order"),
        owner: row.get("owner"),
        visibility: row.get("visibility"),
    })
}

fn row_to_session(row: &PgRow) -> DbResult<Session> {
    Ok(Session {
        id: parse_uuid(row.get("id"))?,
        folder_id: parse_uuid(row.get("folder_id"))?,
        name: row.get("name"),
        hostname: row.get("hostname"),
        port: row.get("port"),
        protocol: row.get("protocol"),
        username: row.get("username"),
        auth_method: row.get("auth_method"),
        jump_host_id: parse_optional_uuid(row.get("jump_host_id"))?,
        tags: row.get("tags"),
        icon: row.get("icon"),
        sort_order: row.get("sort_order"),
        highlight_profile_id: parse_optional_uuid(row.get("highlight_profile_id"))?,
        credential_profile_id: parse_optional_uuid(row.get("credential_profile_id"))?,
        legacy_algorithms: row.get::<i32, _>("legacy_algorithms") != 0,
        login_sequence_id: parse_optional_uuid(row.get("login_sequence_id"))?,
        owner: row.get("owner"),
        visibility: row.get("visibility"),
    })
}

fn row_to_credential_profile(row: &PgRow) -> DbResult<CredentialProfile> {
    Ok(CredentialProfile {
        id: parse_uuid(row.get("id"))?,
        name: row.get("name"),
        auth_type: row.get("auth_type"),
        username: row.get("username"),
        keychain_ref: row.get("keychain_ref"),
        key_path: row.get("key_path"),
        sort_order: row.get("sort_order"),
    })
}

fn row_to_highlight_profile(row: &PgRow) -> DbResult<HighlightProfile> {
    Ok(HighlightProfile {
        id: parse_uuid(row.get("id"))?,
        name: row.get("name"),
        rules: row.get("rules"),
        sort_order: row.get("sort_order"),
    })
}

fn row_to_login_sequence(row: &PgRow) -> DbResult<LoginSequence> {
    let steps_json: String = row.get("steps");
    let steps: Vec<LoginSequenceStep> = serde_json::from_str(&steps_json)
        .map_err(|e| format!("Failed to parse login sequence steps: {e}"))?;
    Ok(LoginSequence {
        id: parse_uuid(row.get("id"))?,
        name: row.get("name"),
        send_initial_cr: row.get::<i32, _>("send_initial_cr") != 0,
        steps,
        sort_order: row.get("sort_order"),
    })
}

fn row_to_credential(row: &PgRow) -> DbResult<Credential> {
    Ok(Credential {
        id: parse_uuid(row.get("id"))?,
        session_id: parse_uuid(row.get("session_id"))?,
        username: row.get("username"),
        auth_type: row.get("auth_type"),
        keychain_ref: row.get("keychain_ref"),
    })
}

/// What the app reads of other roles' folder and session rows, of one row
/// and in all (docs/DESIGN.md §4.5.1, "What the app reads").
///
/// Another role can share rows of any length, `PostgreSQL` takes up to 1 GB
/// in one text, and as many rows as it likes; read whole, they could take
/// more memory than the app has, and an app that runs out of it ends with
/// every session open in it. So another role's row is read only if each
/// text in it is no longer than the app writes one, with room to spare
/// ([`folder_fits!`], [`session_fits!`]), and only as far as the texts of
/// the rows read come to no more than [`FOLDER_TEXT_BUDGET`] or
/// [`SESSION_TEXT_BUDGET`] bytes. The role's own rows are always read, as
/// they always were: no one else writes them. They count first, so that
/// they leave less of the budget to the others and are never pushed out by
/// them. What they leave the other roles take in turns
/// ([`in_turns_of_owners!`]), so that one that shares more than its part
/// keeps its own rows out and no one else's. A row that is left out is not
/// listed, not searched, not connected to and not exported, and the
/// application log says how many were ([`note_left_out`]).
///
/// The limits are in bytes, which `octet_length` counts whatever the
/// encoding of the database, and without reading a text that is stored
/// apart. A name or host may have 1024 bytes, where the app's commands
/// take 255, since an earlier mRemoteNG or SecureCRT import cut a name to
/// 255 characters, which can take four bytes each; a user name 4096,
/// since versions before stored one of any length; tags 4096 and an icon
/// 1024, four and eight times what the commands take. The sizes are
/// summed as `bigint`, so that no row's overflows an `integer`, and the
/// window's sum, which `sum` gives as a `numeric`, is cast to a `bigint`
/// again, so that every comparison is of two `integer`s or two `bigint`s,
/// for which `pg_catalog` has an operator of exactly those types (§4.5.1,
/// on operators in `public`).
pub(crate) const FOLDER_TEXT_BUDGET: i64 = 16 * 1024 * 1024;

/// See [`FOLDER_TEXT_BUDGET`].
pub(crate) const SESSION_TEXT_BUDGET: i64 = 64 * 1024 * 1024;

/// The `sort_order` after the largest of the rows a statement selects, as
/// an `integer`: at the end of a place. Summed as a `bigint`, and the
/// largest `integer` where that is the largest already, so that another
/// role's row with that `sort_order`, which is not this role's to change,
/// does not make the sum overflow and every addition to the place fail.
/// The comparison of `LEAST` goes by the type, not by an operator.
macro_rules! next_sort_order {
    () => {
        "pg_catalog.int4(LEAST(COALESCE(pg_catalog.max(sort_order), -1)::pg_catalog.int8 + 1, \
         2147483647))"
    };
}

/// That the ID in the column `$col` is shaped as the app writes one, or is
/// null: 36 characters, of hexadecimal digits in five groups. A row with
/// another ID is none the app can make a folder or session of, and would
/// fail every read that it is in, for every user who can see it. The
/// length comes first, so that a long text is not matched; the pattern is
/// matched by the function `textregexeq`, which resolves no operator.
macro_rules! uuid_shaped {
    ($col:literal) => {
        concat!(
            "CASE WHEN ",
            $col,
            " IS NULL THEN true WHEN pg_catalog.octet_length(",
            $col,
            ") = 36 THEN pg_catalog.textregexeq(",
            $col,
            ", '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$') \
             ELSE false END"
        )
    };
}

/// That each text of the folder `f` is no longer than the app writes one,
/// and each ID shaped as one ([`uuid_shaped!`]).
macro_rules! folder_fits {
    () => {
        concat!(
            uuid_shaped!("f.id"),
            " AND ",
            uuid_shaped!("f.parent_id"),
            " AND pg_catalog.octet_length(f.name) <= 1024 \
             AND pg_catalog.octet_length(f.owner) <= 64 \
             AND pg_catalog.octet_length(f.visibility) <= 32"
        )
    };
}

/// The bytes of the texts of the folder `f`.
macro_rules! folder_size {
    () => {
        "pg_catalog.octet_length(f.id)::pg_catalog.int8 \
         + pg_catalog.octet_length(COALESCE(f.parent_id, ''))::pg_catalog.int8 \
         + pg_catalog.octet_length(f.name)::pg_catalog.int8 \
         + pg_catalog.octet_length(f.owner)::pg_catalog.int8 \
         + pg_catalog.octet_length(f.visibility)::pg_catalog.int8"
    };
}

/// The rows of `sized`, as `readable`, each with the bytes read up to and
/// with it (`read_up_to`): the role's own first, and then the other roles'
/// in turns. `sized` has the bytes of each row's texts (`text_bytes`) and
/// whether the row is the role's own (`own`).
///
/// A row's turn is at the bytes its owner has up to and with it, by place
/// and name (`owner_up_to`). Before the last row of an owner that shares
/// `n` bytes there are thus no more than `n` bytes of any other owner, so
/// all of its rows are read if `n` is no more than an equal part of what the
/// role's own rows leave of the budget, however much the others share. What
/// an owner leaves of its part goes to those that share more.
macro_rules! in_turns_of_owners {
    () => {
        ", by_owner AS (SELECT sized.*, (pg_catalog.sum(text_bytes) \
             OVER (PARTITION BY owner ORDER BY sort_order, name, id \
                 ROWS UNBOUNDED PRECEDING))::pg_catalog.int8 AS owner_up_to FROM sized), \
         readable AS (SELECT by_owner.*, (pg_catalog.sum(text_bytes) \
             OVER (ORDER BY own DESC, owner_up_to, sort_order, name, id \
                 ROWS UNBOUNDED PRECEDING))::pg_catalog.int8 AS read_up_to FROM by_owner) "
    };
}

/// The folders the app may read, as `readable` ([`in_turns_of_owners!`]):
/// the role's own, and the others that fit. A statement keeps to the budget
/// with [`within_folder_budget!`]. The windows go over every such folder, so
/// a row's place in them does not depend on what else the statement asks
/// for.
macro_rules! readable_folders {
    () => {
        concat!(
            "WITH sized AS (SELECT f.id, f.name, f.parent_id, f.sort_order, f.owner, \
                 f.visibility, (f.owner = current_user) AS own, (",
            folder_size!(),
            ") AS text_bytes FROM folders f WHERE f.owner = current_user OR (",
            folder_fits!(),
            "))",
            in_turns_of_owners!()
        )
    };
}

/// That a row of [`readable_folders!`] is read: the role's own, or within
/// the budget. The number is [`FOLDER_TEXT_BUDGET`].
macro_rules! within_folder_budget {
    () => {
        "(own OR read_up_to <= 16777216::pg_catalog.int8)"
    };
}

/// That each text of the session `s` is no longer than the app writes
/// one, and each ID shaped as one ([`uuid_shaped!`]).
macro_rules! session_fits {
    () => {
        concat!(
            uuid_shaped!("s.id"),
            " AND ",
            uuid_shaped!("s.folder_id"),
            " AND ",
            uuid_shaped!("s.jump_host_id"),
            " AND ",
            uuid_shaped!("s.highlight_profile_id"),
            " AND ",
            uuid_shaped!("s.credential_profile_id"),
            " AND ",
            uuid_shaped!("s.login_sequence_id"),
            " AND pg_catalog.octet_length(s.name) <= 1024 \
             AND pg_catalog.octet_length(s.hostname) <= 1024 \
             AND pg_catalog.octet_length(s.protocol) <= 32 \
             AND pg_catalog.octet_length(s.username) <= 4096 \
             AND pg_catalog.octet_length(s.auth_method) <= 32 \
             AND pg_catalog.octet_length(s.tags) <= 4096 \
             AND pg_catalog.octet_length(s.icon) <= 1024 \
             AND pg_catalog.octet_length(s.owner) <= 64 \
             AND pg_catalog.octet_length(s.visibility) <= 32"
        )
    };
}

/// The bytes of the texts of the session `s`.
macro_rules! session_size {
    () => {
        "pg_catalog.octet_length(s.id)::pg_catalog.int8 \
         + pg_catalog.octet_length(s.folder_id)::pg_catalog.int8 \
         + pg_catalog.octet_length(s.name)::pg_catalog.int8 \
         + pg_catalog.octet_length(s.hostname)::pg_catalog.int8 \
         + pg_catalog.octet_length(s.protocol)::pg_catalog.int8 \
         + pg_catalog.octet_length(s.username)::pg_catalog.int8 \
         + pg_catalog.octet_length(s.auth_method)::pg_catalog.int8 \
         + pg_catalog.octet_length(COALESCE(s.jump_host_id, ''))::pg_catalog.int8 \
         + pg_catalog.octet_length(s.tags)::pg_catalog.int8 \
         + pg_catalog.octet_length(s.icon)::pg_catalog.int8 \
         + pg_catalog.octet_length(COALESCE(s.highlight_profile_id, ''))::pg_catalog.int8 \
         + pg_catalog.octet_length(COALESCE(s.credential_profile_id, ''))::pg_catalog.int8 \
         + pg_catalog.octet_length(s.owner)::pg_catalog.int8 \
         + pg_catalog.octet_length(s.visibility)::pg_catalog.int8 \
         + pg_catalog.octet_length(COALESCE(s.login_sequence_id, ''))::pg_catalog.int8"
    };
}

/// The columns of a session that a [`Session`] is made of.
macro_rules! session_columns {
    () => {
        "s.id, s.folder_id, s.name, s.hostname, s.port, s.protocol, s.username, \
         s.auth_method, s.jump_host_id, s.tags, s.icon, s.sort_order, \
         s.highlight_profile_id, s.credential_profile_id, s.legacy_algorithms, s.owner, \
         s.visibility, s.login_sequence_id"
    };
}

/// The sessions the app reads, as [`readable_folders!`] has the folders.
macro_rules! readable_sessions {
    () => {
        concat!(
            "WITH sized AS (SELECT ",
            session_columns!(),
            ", (s.owner = current_user) AS own, (",
            session_size!(),
            ") AS text_bytes FROM sessions s WHERE s.owner = current_user OR (",
            session_fits!(),
            "))",
            in_turns_of_owners!()
        )
    };
}

/// That a row of [`readable_sessions!`] is read: the role's own, or within
/// the budget. The number is [`SESSION_TEXT_BUDGET`].
macro_rules! within_session_budget {
    () => {
        "(own OR read_up_to <= 67108864::pg_catalog.int8)"
    };
}

/// The folders of the tree, with how many folders the role can see in all
/// (`seen`), for [`note_left_out`].
const LIST_FOLDERS: &str = concat!(
    readable_folders!(),
    "SELECT id, name, parent_id, sort_order, owner, visibility, \
         (SELECT pg_catalog.count(*) FROM folders) AS seen \
     FROM readable WHERE ",
    within_folder_budget!(),
    " ORDER BY sort_order ASC, name ASC"
);

/// The sessions of the tree, as [`LIST_FOLDERS`] has the folders.
const LIST_SESSIONS: &str = concat!(
    readable_sessions!(),
    "SELECT id, folder_id, name, hostname, port, protocol, username, auth_method, \
         jump_host_id, tags, icon, sort_order, highlight_profile_id, credential_profile_id, \
         legacy_algorithms, owner, visibility, login_sequence_id, \
         (SELECT pg_catalog.count(*) FROM sessions) AS seen \
     FROM readable WHERE ",
    within_session_budget!(),
    " ORDER BY sort_order ASC, name ASC"
);

/// How many folders the role can see, where [`LIST_FOLDERS`] read none.
const COUNT_FOLDERS: &str = "SELECT pg_catalog.count(*) FROM folders";

/// How many sessions the role can see, where [`LIST_SESSIONS`] read none.
const COUNT_SESSIONS: &str = "SELECT pg_catalog.count(*) FROM sessions";

/// One session, by its ID `$1`, if it is the role's own or each of its
/// texts fits. Another role's session that the tree does not list for the
/// budget is still read here, as the jump host of one it lists can be: one
/// row is not much.
const GET_SESSION: &str = concat!(
    "SELECT ",
    session_columns!(),
    " FROM sessions s WHERE s.id = $1 AND (s.owner = current_user OR (",
    session_fits!(),
    "))"
);

/// The folders the tree lists in the folder `$1`, or at the top level for
/// a null, with their owners.
const FOLDER_OWNERS_IN: &str = concat!(
    readable_folders!(),
    "SELECT id, owner FROM readable WHERE ",
    within_folder_budget!(),
    " AND parent_id IS NOT DISTINCT FROM $1"
);

/// The sessions the tree lists in the folder `$1`, with their owners.
const SESSION_OWNERS_IN: &str = concat!(
    readable_sessions!(),
    "SELECT id, owner FROM readable WHERE ",
    within_session_budget!(),
    " AND folder_id = $1"
);

/// The folders the tree lists in the folders `$1` and, where `$2`, at the
/// top level, by name, each with the place it is in and whether it is the
/// role's own: what a sort by name orders.
const FOLDERS_BY_NAME: &str = concat!(
    readable_folders!(),
    "SELECT id, parent_id AS place, own FROM readable WHERE ",
    within_folder_budget!(),
    " AND (parent_id = ANY($1::text[]) OR ($2::bool AND parent_id IS NULL)) \
     ORDER BY name ASC, id ASC"
);

/// The sessions the tree lists in the folders `$1`, as [`FOLDERS_BY_NAME`]
/// has the folders.
const SESSIONS_BY_NAME: &str = concat!(
    readable_sessions!(),
    "SELECT id, folder_id AS place, own FROM readable WHERE ",
    within_session_budget!(),
    " AND folder_id = ANY($1::text[]) ORDER BY name ASC, id ASC"
);

/// The sessions the tree lists in the folder `$1`, by name.
const SESSION_IDS_BY_NAME: &str = concat!(
    readable_sessions!(),
    "SELECT id FROM readable WHERE ",
    within_session_budget!(),
    " AND folder_id = $1 ORDER BY name ASC, id ASC"
);

/// The sessions the tree lists in the folder `$1`, by name, with their
/// hosts, which a sort by host goes by.
const SESSION_HOSTS_BY_NAME: &str = concat!(
    readable_sessions!(),
    "SELECT id, hostname FROM readable WHERE ",
    within_session_budget!(),
    " AND folder_id = $1 ORDER BY name ASC, id ASC"
);

/// What the check for changes made elsewhere goes by of the folders the
/// tree lists.
const FINGERPRINT_FOLDERS: &str = concat!(
    readable_folders!(),
    "SELECT id, name, sort_order, visibility FROM readable WHERE ",
    within_folder_budget!(),
    " ORDER BY id"
);

/// What the check for changes made elsewhere goes by of the sessions the
/// tree lists.
const FINGERPRINT_SESSIONS: &str = concat!(
    readable_sessions!(),
    "SELECT id, name, hostname, port, folder_id, sort_order, visibility FROM readable WHERE ",
    within_session_budget!(),
    " ORDER BY id"
);

/// How many folders the last read of the tree left out, so that the
/// application log says so once when that changes, and not at every read.
static LEFT_OUT_FOLDERS: AtomicI64 = AtomicI64::new(0);

/// How many sessions the last read of the tree left out, as
/// [`LEFT_OUT_FOLDERS`] has the folders.
static LEFT_OUT_SESSIONS: AtomicI64 = AtomicI64::new(0);

/// Log how many of the `seen` rows of `table` a read of the tree left out,
/// other roles' rows for being longer than the app writes or beyond
/// `budget`, where that is
/// another number than the read before it gave.
fn note_left_out(table: &str, budget: i64, last: &AtomicI64, seen: i64, read: usize) {
    let read = i64::try_from(read).unwrap_or(i64::MAX);
    let left_out = seen.saturating_sub(read).max(0);
    let before = last.swap(left_out, Ordering::Relaxed);
    if left_out > 0 && left_out != before {
        tracing::warn!(
            table,
            left_out,
            budget_mib = budget / (1024 * 1024),
            "Rows of the shared database were not read: a text in them is longer than \
             the app writes one, or they are past what the app reads of the table"
        );
    }
}

/// How many rows the role can see, as a statement with `seen` in each row
/// counted them, or as `count` counts them where there is no row.
async fn seen_rows(pool: &PgPool, rows: &[PgRow], count: &'static str) -> DbResult<i64> {
    match rows.first() {
        Some(row) => row.try_get("seen").map_err(failed("Failed to count rows")),
        None => sqlx::query_scalar(count)
            .fetch_one(pool)
            .await
            .map_err(failed("Failed to count rows")),
    }
}

/// `ids`, the ones that read as IDs.
fn parse_ids(ids: &[String]) -> Vec<Uuid> {
    ids.iter()
        .filter_map(|id| Uuid::parse_str(id).ok())
        .collect()
}

/// The answer to a change of something that the role does not see or that is
/// not its own.
pub(crate) const NOT_FOUND_OR_NOT_OWNER: &str = "Item not found or you are not the owner";

/// Lock the role's own sessions in `folder`, so that two reorders or sorts
/// of it do not interleave. Only the role's own: those are the rows it
/// writes, and waiting for a lock on another user's would let whoever holds
/// it keep this user from ordering a folder of their own.
///
/// `FOR NO KEY UPDATE`, which is what the `UPDATE` of `sort_order` takes
/// anyway: `FOR UPDATE` would also wait for the key share lock of a foreign
/// key, which another user holds on a session of this user's while their
/// transaction that wrote a mapping for it is open (§4.5.3). By `id`, so
/// that two of these lock the rows in the same order.
async fn lock_own_sessions(conn: &mut sqlx::PgConnection, folder: &str) -> DbResult<()> {
    sqlx::query(
        "SELECT id FROM sessions \
         WHERE folder_id = $1 AND owner = current_user \
         ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(folder)
    .fetch_all(&mut *conn)
    .await
    .map_err(failed("Failed to lock sessions for reorder"))?;
    Ok(())
}

/// Lock the role's own folders in `parent` (`None`: the top level), as
/// [`lock_own_sessions`] does sessions.
async fn lock_own_folders(conn: &mut sqlx::PgConnection, parent: Option<&str>) -> DbResult<()> {
    sqlx::query(
        "SELECT id FROM folders \
         WHERE parent_id IS NOT DISTINCT FROM $1 AND owner = current_user \
         ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(parent)
    .fetch_all(&mut *conn)
    .await
    .map_err(failed("Failed to lock folders for reorder"))?;
    Ok(())
}

/// The statement of [`number_own_folders`]: one statement for the whole
/// list, whose rows of other users' match no row it may update. A place
/// lists whatever other users share there, and a statement for each ID
/// would let them make the user's sort as many round trips long, with the
/// user's own rows locked.
///
/// `unnest` of one array is named with its schema: `pg_catalog` has it for
/// any array, and a function of the name in `public` that takes a `text[]`
/// would be preferred to it and run as the user (§4.5.1). With several
/// arrays, as in [`NUMBER_FOLDERS_OF`], it is syntax of `PostgreSQL`'s own
/// and always the built-in one, which a name with a schema is not.
const NUMBER_OWN_FOLDERS: &str = "UPDATE folders SET sort_order = (o.place - 1)::int \
     FROM pg_catalog.unnest($1::text[]) WITH ORDINALITY AS o(id, place) \
     WHERE folders.id = o.id \
     AND folders.parent_id IS NOT DISTINCT FROM $2 \
     AND folders.owner = current_user";

/// As [`NUMBER_OWN_FOLDERS`], for sessions.
const NUMBER_OWN_SESSIONS: &str = "UPDATE sessions SET sort_order = (o.place - 1)::int \
     FROM pg_catalog.unnest($1::text[]) WITH ORDINALITY AS o(id, place) \
     WHERE sessions.id = o.id \
     AND sessions.folder_id = $2 \
     AND sessions.owner = current_user";

/// Number the role's own folders in `parent` by their place in `ids`, as
/// [`number_own_sessions`] does sessions.
async fn number_own_folders(
    conn: &mut sqlx::PgConnection,
    parent: Option<&str>,
    ids: &[String],
) -> DbResult<()> {
    sqlx::query(NUMBER_OWN_FOLDERS)
        .bind(first_of_each(ids))
        .bind(parent)
        .execute(&mut *conn)
        .await
        .map_err(failed("Failed to reorder folders"))?;
    Ok(())
}

/// Number the role's own sessions in `folder` by their place in `ids`, the
/// sessions there in their new order. Another user's are left as they are:
/// a row is its owner's alone to change.
async fn number_own_sessions(
    conn: &mut sqlx::PgConnection,
    folder: &str,
    ids: &[String],
) -> DbResult<()> {
    sqlx::query(NUMBER_OWN_SESSIONS)
        .bind(first_of_each(ids))
        .bind(folder)
        .execute(&mut *conn)
        .await
        .map_err(failed("Failed to reorder sessions"))?;
    Ok(())
}

/// Of `own`, the role's own folders with their parents, the ones below
/// `start` (`None`: the top level), each with how many levels below it is,
/// the nearest first; only those in `start` itself unless `deep`. It goes
/// down through the folders of `own` alone, and into none twice, so it ends
/// on folders that name each other as their parent. `start` is not among
/// them.
fn own_folders_below(
    start: Option<&str>,
    own: &[(String, Option<String>)],
    deep: bool,
) -> Vec<(String, i32)> {
    let mut children: HashMap<Option<&str>, Vec<&str>> = HashMap::new();
    for (id, parent) in own {
        children.entry(parent.as_deref()).or_default().push(id);
    }
    let mut seen: HashSet<&str> = start.into_iter().collect();
    let mut below: Vec<(String, i32)> = Vec::new();
    let mut level = vec![start];
    for depth in 1.. {
        let mut next = Vec::new();
        for parent in level {
            for &child in children.get(&parent).into_iter().flatten() {
                if seen.insert(child) {
                    below.push((child.to_string(), depth));
                    next.push(Some(child));
                }
            }
        }
        if next.is_empty() || !deep {
            break;
        }
        level = next;
    }
    below
}

/// Lock the role's own folders `$1`, the ones at the lowest of the levels
/// `$2` first. A place's folder is thus locked before what is in it, as
/// creating or moving something there locks them, so that a sort and such a
/// change wait for each other at the folder and do not deadlock below it.
const LOCK_FOLDERS_FROM_THE_TOP: &str = "SELECT f.id FROM folders f \
     JOIN unnest($1::text[], $2::int4[]) AS p(id, level) ON f.id = p.id \
     WHERE f.owner = current_user \
     ORDER BY p.level, f.id FOR NO KEY UPDATE OF f";

/// Lock the role's own sessions in the folders `$1`, as
/// [`lock_own_sessions`] does those of one.
const LOCK_SESSIONS_OF: &str = "SELECT id FROM sessions \
     WHERE folder_id = ANY($1::text[]) AND owner = current_user \
     ORDER BY id FOR NO KEY UPDATE";

/// Lock the role's own session `$1` and its own sessions in the folder
/// `$2`, by ID as [`lock_own_sessions`] does: a session that is to go to
/// the folder, or the jump host of a new one there.
const LOCK_SESSION_AND_FOLDER: &str = "SELECT id FROM sessions \
     WHERE (id = $1 OR folder_id = $2) AND owner = current_user \
     ORDER BY id FOR NO KEY UPDATE";

/// Lock what the deletion of the session `$1` changes, as far as it is the
/// role's own: the session, and those that name it as their jump host, which
/// the foreign key takes from them. By ID as [`lock_own_sessions`] does.
const LOCK_FOR_SESSION_DELETION: &str = "SELECT id FROM sessions \
     WHERE (id = $1 OR jump_host_id = $1) AND owner = current_user \
     ORDER BY id FOR NO KEY UPDATE";

/// As [`LOCK_FOR_SESSION_DELETION`], for the sessions in the folders `$1`,
/// which are deleted with them.
const LOCK_FOR_FOLDER_DELETION: &str = "SELECT id FROM sessions \
     WHERE (folder_id = ANY($1::text[]) \
            OR jump_host_id IN (SELECT s.id FROM sessions s \
                                WHERE s.folder_id = ANY($1::text[]))) \
         AND owner = current_user \
     ORDER BY id FOR NO KEY UPDATE";

/// Lock the role's own sessions in the folder `$1` and in the role's own
/// folders below it, and its own session `$2`, if any, by ID as
/// [`lock_own_sessions`] does. `below` is whether a session is in one of the
/// folders.
///
/// The walk down the folders is a `UNION`, not a `UNION ALL`: a folder it
/// has been through is not gone through again, so it ends on folders that
/// name each other as their parent.
const LOCK_SESSIONS_BELOW: &str = "WITH RECURSIVE subtree(id) AS ( \
         SELECT id FROM folders WHERE id = $1 AND owner = current_user \
         UNION \
         SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id \
             WHERE f.owner = current_user \
     ) \
     SELECT id, folder_id IN (SELECT t.id FROM subtree t) AS below FROM sessions \
     WHERE (folder_id IN (SELECT t.id FROM subtree t) OR id = $2) \
         AND owner = current_user \
     ORDER BY id FOR NO KEY UPDATE OF sessions";

/// Lock the role's own sessions in `folder` and in its own folders below it,
/// and return their IDs, for a transaction that changes all of them or what
/// refers to them. `jump_host`, the session of the role's own that they are
/// to get as their jump host, is locked with them: the foreign key takes a
/// lock on it as well, and its deletion locks the sessions that name it.
///
/// An `UPDATE` by itself locks the sessions in the order in which the server
/// comes to them, so that it and a sort, or anything else that locks them by
/// ID, could each hold one that the other waits for.
pub(crate) async fn lock_own_sessions_below(
    conn: &mut sqlx::PgConnection,
    folder: &str,
    jump_host: Option<&str>,
) -> DbResult<Vec<String>> {
    let locked: Vec<(String, bool)> = sqlx::query_as(LOCK_SESSIONS_BELOW)
        .bind(folder)
        .bind(jump_host)
        .fetch_all(conn)
        .await
        .map_err(failed("Failed to lock sessions"))?;
    Ok(locked
        .into_iter()
        .filter_map(|(id, below)| below.then_some(id))
        .collect())
}

/// As [`NUMBER_OWN_FOLDERS`], for several places at once: the number `$3`
/// for the folder `$1` in `$2`.
const NUMBER_FOLDERS_OF: &str = "UPDATE folders SET sort_order = o.n \
     FROM unnest($1::text[], $2::text[], $3::int4[]) AS o(id, place, n) \
     WHERE folders.id = o.id \
     AND folders.parent_id IS NOT DISTINCT FROM o.place \
     AND folders.owner = current_user";

/// As [`NUMBER_FOLDERS_OF`], for sessions.
const NUMBER_SESSIONS_OF: &str = "UPDATE sessions SET sort_order = o.n \
     FROM unnest($1::text[], $2::text[], $3::int4[]) AS o(id, place, n) \
     WHERE sessions.id = o.id \
     AND sessions.folder_id = o.place \
     AND sessions.owner = current_user";

/// What a sort by name read, taken apart by place.
#[derive(Default)]
struct SortedRows {
    /// The role's own rows, each with its place and its number there, which
    /// counts other users' rows as well: the columns of
    /// [`NUMBER_FOLDERS_OF`].
    ids: Vec<String>,
    places: Vec<Option<String>>,
    numbers: Vec<i32>,
    /// What each place lists, and whether another user's row is among it.
    listed: HashMap<Option<String>, (Vec<String>, bool)>,
}

impl SortedRows {
    /// Take `rows` of [`FOLDERS_BY_NAME`] or [`SESSIONS_BY_NAME`] apart.
    fn of(rows: &[PgRow]) -> DbResult<Self> {
        let unread = |e: sqlx::Error| format!("Failed to read a row to sort: {e}");
        let mut sorted = Self::default();
        for row in rows {
            let id: String = row.try_get("id").map_err(unread)?;
            let place: Option<String> = row.try_get("place").map_err(unread)?;
            let own: bool = row.try_get("own").map_err(unread)?;
            sorted.add(id, place, own)?;
        }
        Ok(sorted)
    }

    /// Add a row, the next in the order of its place.
    fn add(&mut self, id: String, place: Option<String>, own: bool) -> DbResult<()> {
        let (listed, mixed) = self.listed.entry(place.clone()).or_default();
        if own {
            let number = i32::try_from(listed.len())
                .map_err(|_| "There are too many items to sort.".to_string())?;
            self.ids.push(id.clone());
            self.places.push(place);
            self.numbers.push(number);
        } else {
            *mixed = true;
        }
        listed.push(id);
        Ok(())
    }

    /// The order of `place` as the local database is to keep it.
    fn order_of(&mut self, kind: Kind, place: Option<&str>) -> DbResult<PlaceOrder> {
        let listed = self.listed.remove(&place.map(str::to_string));
        Ok(PlaceOrder {
            kind,
            place: parse_optional_uuid(place)?,
            ids: match listed {
                Some((ids, true)) => parse_ids(&ids),
                _ => Vec::new(),
            },
        })
    }

    /// Number the rows with `statement`.
    async fn number(
        &self,
        conn: &mut sqlx::PgConnection,
        statement: &'static str,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(statement)
            .bind(&self.ids)
            .bind(&self.places)
            .bind(&self.numbers)
            .execute(conn)
            .await?;
        Ok(())
    }
}

/// How often a change of folders is tried that meets another change of the
/// same moment (see [`try_move_folder`], [`try_sort_by_name`],
/// [`try_delete_folder`], [`try_set_folder_visibility`]).
const ATTEMPTS: u32 = 3;

/// The answer to a folder move that met other changes at every attempt. The
/// server's text, which is in the application log, says nothing more to the
/// user.
pub(crate) const MOVE_GIVEN_UP: &str =
    "The folders changed at the same moment as this move. Please try again.";

/// The answer to a sort that met other changes at every attempt, as
/// [`MOVE_GIVEN_UP`].
pub(crate) const SORT_GIVEN_UP: &str =
    "The folders changed at the same moment as this sort. Please try again.";

/// The answer to a deletion of a folder, or a change of its visibility, that
/// met other changes at every attempt, as [`MOVE_GIVEN_UP`].
pub(crate) const CHANGE_GIVEN_UP: &str =
    "The folders changed at the same moment as this change. Please try again.";

/// Why a change of folders that is tried again, as a move, did not happen.
enum TryFailure {
    /// It could not be serialized with a transaction of the same moment, as
    /// another move of the role's that it could have made a ring with, or
    /// the two each held a lock the other waited for: it is tried again.
    Conflict(String),
    /// Anything else, which is the answer.
    Refused(String),
}

impl From<String> for TryFailure {
    fn from(e: String) -> Self {
        TryFailure::Refused(e)
    }
}

/// What a statement of such a change failed with, under `what`.
fn try_failed(what: &'static str) -> impl Fn(sqlx::Error) -> TryFailure {
    move |e| {
        // A serialization failure, or a deadlock, which the server ends one
        // of the two for.
        let conflict = matches!(
            &e,
            sqlx::Error::Database(db) if matches!(db.code().as_deref(), Some("40001" | "40P01"))
        );
        if conflict {
            TryFailure::Conflict(format!("{what}: {e}"))
        } else {
            TryFailure::Refused(failed(what)(e))
        }
    }
}

/// Carry out `run`, a whole transaction, up to [`ATTEMPTS`] times while it
/// meets other changes of the same moment, and answer `given_up` when the
/// last attempt does too. `what` is its name in the application log.
async fn in_attempts<T, F, R>(what: &str, given_up: &str, run: R) -> DbResult<T>
where
    F: std::future::Future<Output = Result<T, TryFailure>>,
    R: Fn() -> F,
{
    let mut attempt = 1;
    loop {
        match run().await {
            Ok(done) => return Ok(done),
            Err(TryFailure::Conflict(e)) if attempt < ATTEMPTS => {
                tracing::debug!(
                    attempt,
                    "A {what} met another change and is tried again: {e}"
                );
                // A little later each time, so that two that met do not meet
                // again in step.
                tokio::time::sleep(std::time::Duration::from_millis(20 * u64::from(attempt))).await;
                attempt += 1;
            }
            Err(TryFailure::Conflict(e)) => {
                tracing::warn!("A {what} met other changes {ATTEMPTS} times and was given up: {e}");
                return Err(given_up.to_string());
            }
            Err(TryFailure::Refused(e)) => return Err(e),
        }
    }
}

/// Whether the folder `$2` is the target `$1` or one of the folders above
/// it, as far as the role can see them. `UNION` ends the look on a ring.
const IS_ABOVE: &str = "WITH RECURSIVE up AS ( \
         SELECT f.id, f.parent_id FROM folders f WHERE f.id = $1 \
         UNION \
         SELECT f.id, f.parent_id FROM folders f JOIN up ON f.id = up.parent_id) \
     SELECT EXISTS (SELECT 1 FROM up WHERE up.id = $2)";

/// Move the folder `id` to the end of the folders in `new_parent_id`
/// (`None`: the top level), once.
///
/// The look up the tree for a ring is part of the move's transaction, which
/// is `SERIALIZABLE`. Two moves of the same moment, each of a folder into
/// one below the other, lock no row the other does, and at `READ COMMITTED`
/// each looked at the tree as it was before the other and passed, and so
/// did `shellstation_own_folder`, which looks the same way: the two put the
/// folders into a ring. As two serializable transactions, one of the two
/// fails, and is tried again on the tree the other left, where it is
/// refused.
///
/// A ring takes two moves by the same role: the trigger requires every
/// folder above a target to be the moving role's own, so another role's
/// move cannot be one of the two. The `SERIALIZABLE` transaction holds the
/// app's moves to this, and not a role's own statements at another
/// isolation level. It can also fail a move that would make no ring, at a
/// transaction of the same moment that read or wrote the same folders,
/// such as another user's that adds a folder to the top level; that move
/// is tried again as well.
async fn try_move_folder(
    pool: &PgPool,
    id: Uuid,
    new_parent_id: Option<Uuid>,
) -> Result<(), TryFailure> {
    let id_str = id.to_string();
    let parent_str = new_parent_id.map(|u| u.to_string());

    let mut tx = pool
        .begin_with("BEGIN ISOLATION LEVEL SERIALIZABLE")
        .await
        .map_err(try_failed("Failed to begin transaction"))?;

    if sqlx::query("SELECT 1 FROM folders WHERE id = $1 AND owner = current_user FOR NO KEY UPDATE")
        .bind(&id_str)
        .fetch_optional(&mut *tx)
        .await
        .map_err(try_failed("Failed to check folder ownership"))?
        .is_none()
    {
        return Err("You can only move folders you own".to_string().into());
    }

    if let Some(ref target) = parent_str {
        if sqlx::query(
            "SELECT 1 FROM folders WHERE id = $1 AND owner = current_user FOR NO KEY UPDATE",
        )
        .bind(target)
        .fetch_optional(&mut *tx)
        .await
        .map_err(try_failed("Failed to check target folder ownership"))?
        .is_none()
        {
            return Err("You can only move items into your own folders"
                .to_string()
                .into());
        }

        // Into itself or below itself: refused here, on the tree as this
        // transaction sees it. This holds as far as the role can see the
        // folders above the target; for a regular role the trigger requires
        // all of them to be its own, and the owning role, which the trigger
        // lets through, is checked here as well, up to a folder it cannot
        // see.
        let ring: bool = sqlx::query_scalar(IS_ABOVE)
            .bind(target)
            .bind(&id_str)
            .fetch_one(&mut *tx)
            .await
            .map_err(try_failed("Failed to check the folders above the target"))?;
        if ring {
            return Err(INTO_ITSELF.to_string().into());
        }
    }

    // Lock the user's own siblings in the target parent to prevent
    // sort_order races with the app's other statements, which are not
    // serializable; see `create_folder` for why only those.
    sqlx::query(
        "SELECT id FROM folders \
         WHERE parent_id IS NOT DISTINCT FROM $1 AND owner = current_user ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(&parent_str)
    .fetch_all(&mut *tx)
    .await
    .map_err(try_failed("Failed to lock sibling folders"))?;

    let sort_order: i32 = sqlx::query_scalar(concat!(
        "SELECT ",
        next_sort_order!(),
        " FROM folders \
         WHERE parent_id IS NOT DISTINCT FROM $1"
    ))
    .bind(&parent_str)
    .fetch_one(&mut *tx)
    .await
    .map_err(try_failed("Failed to compute sort_order"))?;

    let result = sqlx::query("UPDATE folders SET parent_id = $1, sort_order = $2 WHERE id = $3")
        .bind(&parent_str)
        .bind(sort_order)
        .bind(&id_str)
        .execute(&mut *tx)
        .await
        .map_err(try_failed("Failed to move folder"))?;

    if result.rows_affected() == 0 {
        return Err(format!("Folder {id} not found").into());
    }

    tx.commit().await.map_err(try_failed("Failed to commit"))?;
    Ok(())
}

/// Lock the role's own folders in `start` (`None`: the top level), with
/// `deep` all of them below it, and `start` itself before them, in the order
/// of [`LOCK_FOLDERS_FROM_THE_TOP`]. Returns `start`, whoever's it is, and
/// then the ones below it.
///
/// They are read before they are locked, since where they are says in which
/// order to lock them. One that another client of the role's moves in
/// between counts where it was: a change of visibility does to it what it
/// would have done just before the move. A deletion takes what is in the
/// folder by then, such a folder included, which is then not locked first.
async fn lock_folders_from_the_top(
    conn: &mut sqlx::PgConnection,
    start: Option<&str>,
    deep: bool,
) -> Result<Vec<String>, sqlx::Error> {
    let own: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT id, parent_id FROM folders WHERE owner = current_user")
            .fetch_all(&mut *conn)
            .await?;
    let (mut folders, mut levels): (Vec<String>, Vec<i32>) =
        start.iter().map(|id| ((*id).to_string(), 0)).unzip();
    for (id, level) in own_folders_below(start, &own, deep) {
        folders.push(id);
        levels.push(level);
    }
    sqlx::query(LOCK_FOLDERS_FROM_THE_TOP)
        .bind(&folders)
        .bind(&levels)
        .execute(&mut *conn)
        .await?;
    Ok(folders)
}

/// Delete the folder `id` with what is in it, once.
///
/// The deletion goes on to the folders below, their sessions and the
/// sessions that have one of those as their jump host, in an order of the
/// server's. What of these is the role's own is locked first, in the order
/// in which every change locks folders and sessions.
async fn try_delete_folder(pool: &PgPool, id: Uuid) -> Result<(), TryFailure> {
    let id_str = id.to_string();
    let mut tx = pool
        .begin()
        .await
        .map_err(try_failed("Failed to begin transaction"))?;
    let folders = lock_folders_from_the_top(&mut tx, Some(&id_str), true)
        .await
        .map_err(try_failed("Failed to lock folders to delete"))?;
    sqlx::query(LOCK_FOR_FOLDER_DELETION)
        .bind(&folders)
        .execute(&mut *tx)
        .await
        .map_err(try_failed("Failed to lock sessions to delete"))?;

    let result = sqlx::query("DELETE FROM folders WHERE id = $1")
        .bind(&id_str)
        .execute(&mut *tx)
        .await
        .map_err(try_failed("Failed to delete folder"))?;
    if result.rows_affected() == 0 {
        return Err(format!("Folder {id} not found").into());
    }
    tx.commit().await.map_err(try_failed("Failed to commit"))?;
    Ok(())
}

/// Set the visibility of the role's own folder `id`, and that of its own
/// folders and sessions below it, in one transaction.
pub(crate) async fn set_folder_visibility(
    pool: &PgPool,
    id: Uuid,
    visibility: &str,
) -> DbResult<()> {
    in_attempts("change of visibility", CHANGE_GIVEN_UP, || {
        try_set_folder_visibility(pool, id, visibility)
    })
    .await
}

/// [`set_folder_visibility`], once.
async fn try_set_folder_visibility(
    pool: &PgPool,
    id: Uuid,
    visibility: &str,
) -> Result<(), TryFailure> {
    let id_str = id.to_string();
    let mut tx = pool
        .begin()
        .await
        .map_err(try_failed("Failed to begin transaction"))?;
    let folders = lock_folders_from_the_top(&mut tx, Some(&id_str), true)
        .await
        .map_err(try_failed("Failed to lock folders"))?;
    sqlx::query(LOCK_SESSIONS_OF)
        .bind(&folders)
        .execute(&mut *tx)
        .await
        .map_err(try_failed("Failed to lock sessions"))?;

    let changed: Vec<String> = sqlx::query_scalar(
        "UPDATE folders SET visibility = $1 \
         WHERE id = ANY($2::text[]) AND owner = current_user RETURNING id",
    )
    .bind(visibility)
    .bind(&folders)
    .fetch_all(&mut *tx)
    .await
    .map_err(try_failed("Failed to set visibility"))?;
    // Nothing is changed below a folder that is not the role's own.
    if !changed.contains(&id_str) {
        return Err(NOT_FOUND_OR_NOT_OWNER.to_string().into());
    }
    sqlx::query(
        "UPDATE sessions SET visibility = $1 \
         WHERE folder_id = ANY($2::text[]) AND owner = current_user",
    )
    .bind(visibility)
    .bind(&folders)
    .execute(&mut *tx)
    .await
    .map_err(try_failed("Failed to cascade session visibility"))?;
    tx.commit().await.map_err(try_failed("Failed to commit"))?;
    Ok(())
}

/// Sort by name what is in `parent`, and with `recursive` what is in the
/// role's own folders below it, once ([`DatabaseProvider::sort_by_name`]).
///
/// It reads, locks and numbers what is in all of those folders together: the
/// statements are as many however many folders there are, and other users'
/// folders are not gone into, however many of them another user put below
/// one of the role's own.
///
/// A folder move locks the folder it moves and then the one it goes to,
/// wherever the two are, so a sort can hold the second and wait for the
/// first. The server then ends one of the two, which is tried again.
///
/// A folder that another client of the role's moves before it is locked
/// ([`lock_folders_from_the_top`]) is numbered where it is by then, if the
/// sort goes there, and what is in it can be left as it was.
async fn try_sort_by_name(
    pool: &PgPool,
    parent: Option<Uuid>,
    recursive: bool,
) -> Result<Vec<PlaceOrder>, TryFailure> {
    let start = parent.map(|u| u.to_string());

    let mut tx = pool
        .begin()
        .await
        .map_err(try_failed("Failed to begin transaction"))?;

    // What is locked also without `recursive`, where the ones in the folder
    // are sorted and not gone into.
    let mut folders = lock_folders_from_the_top(&mut tx, start.as_deref(), recursive)
        .await
        .map_err(try_failed("Failed to lock folders to sort"))?;
    if !recursive {
        folders.truncate(usize::from(start.is_some()));
    }
    sqlx::query(LOCK_SESSIONS_OF)
        .bind(&folders)
        .execute(&mut *tx)
        .await
        .map_err(try_failed("Failed to lock sessions to sort"))?;

    let rows = sqlx::query(FOLDERS_BY_NAME)
        .bind(&folders)
        .bind(start.is_none())
        .fetch_all(&mut *tx)
        .await
        .map_err(try_failed("Failed to sort folders"))?;
    let mut sorted_folders = SortedRows::of(&rows)?;
    let rows = sqlx::query(SESSIONS_BY_NAME)
        .bind(&folders)
        .fetch_all(&mut *tx)
        .await
        .map_err(try_failed("Failed to sort sessions"))?;
    let mut sorted_sessions = SortedRows::of(&rows)?;

    sorted_folders
        .number(&mut tx, NUMBER_FOLDERS_OF)
        .await
        .map_err(try_failed("Failed to sort folders"))?;
    sorted_sessions
        .number(&mut tx, NUMBER_SESSIONS_OF)
        .await
        .map_err(try_failed("Failed to sort sessions"))?;

    let mut orders = Vec::new();
    if start.is_none() {
        orders.push(sorted_folders.order_of(Kind::Folder, None)?);
    }
    for folder in &folders {
        orders.push(sorted_folders.order_of(Kind::Folder, Some(folder))?);
        orders.push(sorted_sessions.order_of(Kind::Session, Some(folder))?);
    }
    tx.commit().await.map_err(try_failed("Failed to commit"))?;
    Ok(orders)
}

#[async_trait]
impl DatabaseProvider for PostgresProvider {
    // ── Folders ──────────────────────────────────────────────────────────

    async fn create_folder(&self, folder: NewFolder) -> DbResult<Folder> {
        // The ID the row gets is drawn by the database, for every role but
        // the table owner (`shellstation_draw_id`), and read back.
        let id_str = Uuid::new_v4().to_string();
        let parent_str = folder.parent_id.map(|u| u.to_string());

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;

        if let Some(ref target) = parent_str {
            if sqlx::query(
                "SELECT 1 FROM folders WHERE id = $1 AND owner = current_user FOR NO KEY UPDATE",
            )
            .bind(target)
            .fetch_optional(&mut *tx)
            .await
            .map_err(failed("Failed to check parent folder ownership"))?
            .is_none()
            {
                return Err("You can only create sub-folders in your own folders".to_string());
            }
        }

        // Lock sibling rows to prevent concurrent sort_order races.
        // A row lock cannot be combined with aggregates, so we lock first
        // and then compute the max in a separate query.
        //
        // Only the user's own siblings: at the top level the siblings
        // include every other user's shared folders, and waiting for a lock
        // on one of those would let whoever holds it keep this user from
        // creating a folder of their own. Two users who get the same
        // sort_order there are told apart by name.
        sqlx::query(
            "SELECT id FROM folders \
             WHERE parent_id IS NOT DISTINCT FROM $1 AND owner = current_user ORDER BY id FOR NO KEY UPDATE",
        )
        .bind(&parent_str)
        .fetch_all(&mut *tx)
        .await
        .map_err(failed("Failed to lock sibling folders"))?;

        let sort_order: i32 = sqlx::query_scalar(concat!(
            "SELECT ",
            next_sort_order!(),
            " FROM folders \
             WHERE parent_id IS NOT DISTINCT FROM $1"
        ))
        .bind(&parent_str)
        .fetch_one(&mut *tx)
        .await
        .map_err(failed("Failed to compute sort_order"))?;

        // owner defaults to current_user; visibility defaults to 'personal'.
        let row = sqlx::query(
            "INSERT INTO folders (id, name, parent_id, sort_order, owner, visibility) \
             VALUES ($1, $2, $3, $4, current_user, 'personal') \
             RETURNING id, owner, visibility",
        )
        .bind(&id_str)
        .bind(&folder.name)
        .bind(&parent_str)
        .bind(sort_order)
        .fetch_one(&mut *tx)
        .await
        .map_err(failed("Failed to create folder"))?;

        let id = parse_uuid(row.get("id"))?;
        let owner: String = row.get("owner");
        let visibility: String = row.get("visibility");

        tx.commit().await.map_err(failed("Failed to commit"))?;

        Ok(Folder {
            id,
            name: folder.name,
            parent_id: folder.parent_id,
            sort_order,
            owner,
            visibility,
        })
    }

    async fn list_folders(&self) -> DbResult<Vec<Folder>> {
        let rows = sqlx::query(LIST_FOLDERS)
            .fetch_all(&self.pool)
            .await
            .map_err(failed("Failed to list folders"))?;
        let seen = seen_rows(&self.pool, &rows, COUNT_FOLDERS).await?;
        note_left_out(
            "folders",
            FOLDER_TEXT_BUDGET,
            &LEFT_OUT_FOLDERS,
            seen,
            rows.len(),
        );

        rows.iter().map(row_to_folder).collect()
    }

    async fn folder_owners_in(&self, parent: Option<Uuid>) -> DbResult<Vec<(Uuid, String)>> {
        let rows = sqlx::query(FOLDER_OWNERS_IN)
            .bind(parent.map(|id| id.to_string()))
            .fetch_all(&self.pool)
            .await
            .map_err(failed("Failed to list folders"))?;
        rows.iter()
            .map(|row| Ok((parse_uuid(row.get("id"))?, row.get("owner"))))
            .collect()
    }

    async fn session_owners_in(&self, folder: Uuid) -> DbResult<Vec<(Uuid, String)>> {
        let rows = sqlx::query(SESSION_OWNERS_IN)
            .bind(folder.to_string())
            .fetch_all(&self.pool)
            .await
            .map_err(failed("Failed to list sessions"))?;
        rows.iter()
            .map(|row| Ok((parse_uuid(row.get("id"))?, row.get("owner"))))
            .collect()
    }

    async fn rename_folder(&self, id: Uuid, name: &str) -> DbResult<()> {
        let result =
            sqlx::query("UPDATE folders SET name = $1 WHERE id = $2 AND owner = current_user")
                .bind(name)
                .bind(id.to_string())
                .execute(&self.pool)
                .await
                .map_err(failed("Failed to rename folder"))?;

        if result.rows_affected() == 0 {
            return Err("You can only rename folders you own".to_string());
        }
        Ok(())
    }

    async fn move_folder(&self, id: Uuid, new_parent_id: Option<Uuid>) -> DbResult<()> {
        in_attempts("folder move", MOVE_GIVEN_UP, || {
            try_move_folder(&self.pool, id, new_parent_id)
        })
        .await
    }

    // RLS enforces access: owner_all + shared_delete (owner only).
    async fn delete_folder(&self, id: Uuid) -> DbResult<()> {
        in_attempts("deletion of a folder", CHANGE_GIVEN_UP, || {
            try_delete_folder(&self.pool, id)
        })
        .await
    }

    // ── Sessions ─────────────────────────────────────────────────────────

    async fn create_session(&self, session: NewSession) -> DbResult<Session> {
        // Drawn by the database and read back, as a folder's.
        let id_str = Uuid::new_v4().to_string();
        let folder_str = session.folder_id.to_string();
        let jump_str = session.jump_host_id.map(|u| u.to_string());

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;

        if sqlx::query(
            "SELECT 1 FROM folders WHERE id = $1 AND owner = current_user FOR NO KEY UPDATE",
        )
        .bind(&folder_str)
        .fetch_optional(&mut *tx)
        .await
        .map_err(failed("Failed to check target folder ownership"))?
        .is_none()
        {
            return Err("You can only create sessions in your own folders".to_string());
        }

        if let Some(jump_host) = session.jump_host_id {
            check_own_jump_host(&mut *tx, jump_host, None).await?;
        }

        // Lock the user's own sibling sessions to prevent concurrent
        // sort_order races; see `create_folder` for why only those. The jump
        // host with them, which the foreign key locks as well: its deletion
        // locks it together with the sessions that name it.
        sqlx::query(LOCK_SESSION_AND_FOLDER)
            .bind(&jump_str)
            .bind(&folder_str)
            .execute(&mut *tx)
            .await
            .map_err(failed("Failed to lock sibling sessions"))?;

        let sort_order: i32 = sqlx::query_scalar(concat!(
            "SELECT ",
            next_sort_order!(),
            " FROM sessions WHERE folder_id = $1"
        ))
        .bind(&folder_str)
        .fetch_one(&mut *tx)
        .await
        .map_err(failed("Failed to compute sort_order"))?;

        let row = sqlx::query(
            "INSERT INTO sessions \
                (id, folder_id, name, hostname, port, protocol, username, \
                 auth_method, jump_host_id, tags, icon, sort_order, \
                 highlight_profile_id, credential_profile_id, legacy_algorithms, \
                 login_sequence_id, owner, visibility) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, \
                     current_user, 'personal') \
             RETURNING id, owner, visibility",
        )
        .bind(&id_str)
        .bind(&folder_str)
        .bind(&session.name)
        .bind(&session.hostname)
        .bind(session.port)
        .bind(&session.protocol)
        .bind(&session.username)
        .bind(&session.auth_method)
        .bind(&jump_str)
        .bind(&session.tags)
        .bind(&session.icon)
        .bind(sort_order)
        .bind(session.highlight_profile_id.map(|u| u.to_string()))
        .bind(session.credential_profile_id.map(|u| u.to_string()))
        .bind(i32::from(session.legacy_algorithms))
        .bind(session.login_sequence_id.map(|u| u.to_string()))
        .fetch_one(&mut *tx)
        .await
        .map_err(failed("Failed to create session"))?;

        let id = parse_uuid(row.get("id"))?;
        let owner: String = row.get("owner");
        let visibility: String = row.get("visibility");

        tx.commit().await.map_err(failed("Failed to commit"))?;

        Ok(Session {
            id,
            folder_id: session.folder_id,
            name: session.name,
            hostname: session.hostname,
            port: session.port,
            protocol: session.protocol,
            username: session.username,
            auth_method: session.auth_method,
            jump_host_id: session.jump_host_id,
            tags: session.tags,
            icon: session.icon,
            sort_order,
            highlight_profile_id: session.highlight_profile_id,
            credential_profile_id: session.credential_profile_id,
            legacy_algorithms: session.legacy_algorithms,
            login_sequence_id: session.login_sequence_id,
            owner,
            visibility,
        })
    }

    async fn get_session(&self, id: Uuid) -> DbResult<Option<Session>> {
        let row = sqlx::query(GET_SESSION)
            .bind(id.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(failed("Failed to get session"))?;

        match row {
            Some(r) => Ok(Some(row_to_session(&r)?)),
            None => Ok(None),
        }
    }

    async fn list_all_sessions(&self) -> DbResult<Vec<Session>> {
        let rows = sqlx::query(LIST_SESSIONS)
            .fetch_all(&self.pool)
            .await
            .map_err(failed("Failed to list sessions"))?;
        let seen = seen_rows(&self.pool, &rows, COUNT_SESSIONS).await?;
        note_left_out(
            "sessions",
            SESSION_TEXT_BUDGET,
            &LEFT_OUT_SESSIONS,
            seen,
            rows.len(),
        );

        rows.iter().map(row_to_session).collect()
    }

    // RLS enforces access: only its owner updates a row (docs/DESIGN.md §4.5).
    async fn update_session(&self, id: Uuid, update: UpdateSession) -> DbResult<()> {
        let mut b = UpdateBuilder::new(Dialect::Postgres);
        b.set_text(SessionColumn::Name, update.name.as_ref());
        b.set_text(SessionColumn::Hostname, update.hostname.as_ref());
        b.set_int(SessionColumn::Port, update.port);
        b.set_text(SessionColumn::Protocol, update.protocol.as_ref());
        b.set_text(SessionColumn::Username, update.username.as_ref());
        b.set_text(SessionColumn::AuthMethod, update.auth_method.as_ref());
        b.set_optional_uuid(SessionColumn::JumpHostId, update.jump_host_id.as_ref());
        b.set_text(SessionColumn::Tags, update.tags.as_ref());
        b.set_text(SessionColumn::Icon, update.icon.as_ref());
        b.set_optional_uuid(
            SessionColumn::HighlightProfileId,
            update.highlight_profile_id.as_ref(),
        );
        b.set_optional_uuid(
            SessionColumn::CredentialProfileId,
            update.credential_profile_id.as_ref(),
        );
        b.set_bool_as_int(SessionColumn::LegacyAlgorithms, update.legacy_algorithms);
        b.set_optional_uuid(
            SessionColumn::LoginSequenceId,
            update.login_sequence_id.as_ref(),
        );

        if b.is_empty() {
            return Ok(());
        }

        if let Some(Some(jump_host)) = update.jump_host_id {
            check_own_jump_host(&self.pool, jump_host, Some(id)).await?;
        }

        // RLS: a non-owner attempting to UPDATE will match zero rows, which
        // the caller surfaces as "Session {id} not found" — same shape as a
        // genuinely missing row, no enumeration channel.
        let sql = format!(
            "UPDATE sessions SET {} WHERE id = {} AND owner = current_user",
            b.set_clause(),
            b.where_placeholder(),
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        for val in b.values() {
            query = match val {
                BindVal::Text(s) => query.bind(s.as_str()),
                BindVal::Int(n) => query.bind(*n),
                BindVal::Null => query.bind(None::<String>),
            };
        }
        query = query.bind(id.to_string());

        let result = query
            .execute(&self.pool)
            .await
            .map_err(failed("Failed to update session"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Session {id} not found"));
        }
        Ok(())
    }

    async fn move_session(&self, id: Uuid, new_folder_id: Uuid) -> DbResult<()> {
        let id_str = id.to_string();
        let folder_str = new_folder_id.to_string();

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;

        // The folder first and then the session, the order in which a sort
        // (`sort_by_name`) and the creation of a session lock them, so that
        // two of the user's own changes do not deadlock.
        if sqlx::query(
            "SELECT 1 FROM folders WHERE id = $1 AND owner = current_user FOR NO KEY UPDATE",
        )
        .bind(&folder_str)
        .fetch_optional(&mut *tx)
        .await
        .map_err(failed("Failed to check target folder ownership"))?
        .is_none()
        {
            return Err("You can only move items into your own folders".to_string());
        }

        // The session and the user's own sessions in the target folder, the
        // latter to prevent sort_order races; see `create_folder` for why
        // only those. In one statement and by ID, the order in which every
        // change of several sessions locks them: two moves that cross, each
        // of a session into the folder the other one comes from, lock the
        // same two sessions, and would otherwise each hold the one that the
        // other waits for.
        let locked: Vec<String> = sqlx::query_scalar(LOCK_SESSION_AND_FOLDER)
            .bind(&id_str)
            .bind(&folder_str)
            .fetch_all(&mut *tx)
            .await
            .map_err(failed("Failed to lock sessions"))?;
        if !locked.contains(&id_str) {
            return Err("You can only move sessions you own".to_string());
        }

        let sort_order: i32 = sqlx::query_scalar(concat!(
            "SELECT ",
            next_sort_order!(),
            " FROM sessions WHERE folder_id = $1"
        ))
        .bind(&folder_str)
        .fetch_one(&mut *tx)
        .await
        .map_err(failed("Failed to compute sort_order"))?;

        let result =
            sqlx::query("UPDATE sessions SET folder_id = $1, sort_order = $2 WHERE id = $3")
                .bind(&folder_str)
                .bind(sort_order)
                .bind(&id_str)
                .execute(&mut *tx)
                .await
                .map_err(failed("Failed to move session"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Session {id} not found"));
        }

        tx.commit().await.map_err(failed("Failed to commit"))?;
        Ok(())
    }

    // RLS enforces access: owner_all + shared_delete (owner only).
    async fn delete_session(&self, id: Uuid) -> DbResult<()> {
        let id_str = id.to_string();
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;
        sqlx::query(LOCK_FOR_SESSION_DELETION)
            .bind(&id_str)
            .execute(&mut *tx)
            .await
            .map_err(failed("Failed to lock sessions"))?;
        let result = sqlx::query("DELETE FROM sessions WHERE id = $1")
            .bind(&id_str)
            .execute(&mut *tx)
            .await
            .map_err(failed("Failed to delete session"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Session {id} not found"));
        }
        tx.commit().await.map_err(failed("Failed to commit"))?;
        Ok(())
    }

    // ── Reordering ─────────────────────────────────────────────────────

    // RLS enforces access: only its owner updates a row (docs/DESIGN.md §4.5).
    async fn reorder_folders(
        &self,
        parent_id: Option<Uuid>,
        ordered_ids: Vec<Uuid>,
    ) -> DbResult<()> {
        let parent_str = parent_id.map(|u| u.to_string());

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;

        lock_own_folders(&mut tx, parent_str.as_deref()).await?;
        let ids: Vec<String> = ordered_ids.iter().map(Uuid::to_string).collect();
        number_own_folders(&mut tx, parent_str.as_deref(), &ids).await?;

        tx.commit().await.map_err(failed("Failed to commit"))?;
        Ok(())
    }

    async fn reorder_sessions(&self, folder_id: Uuid, ordered_ids: Vec<Uuid>) -> DbResult<()> {
        let folder_str = folder_id.to_string();

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;

        lock_own_sessions(&mut tx, &folder_str).await?;
        let ids: Vec<String> = ordered_ids.iter().map(Uuid::to_string).collect();
        number_own_sessions(&mut tx, &folder_str, &ids).await?;

        tx.commit().await.map_err(failed("Failed to commit"))?;
        Ok(())
    }

    // A sort is a reorder by the sorted list of everything the place lists
    // that the role can see: its own rows are numbered by their place in it,
    // as `reorder_folders` numbers them, and the list goes back so that
    // where other users' rows come among them is kept as well (`tree_order`).
    async fn sort_by_name(
        &self,
        parent: Option<Uuid>,
        recursive: bool,
    ) -> DbResult<Vec<PlaceOrder>> {
        in_attempts("sort", SORT_GIVEN_UP, || {
            try_sort_by_name(&self.pool, parent, recursive)
        })
        .await
    }

    async fn sort_sessions_alphabetically(&self, folder_id: Uuid) -> DbResult<Vec<Uuid>> {
        let folder_str = folder_id.to_string();

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;

        lock_own_sessions(&mut tx, &folder_str).await?;
        let rows = sqlx::query(SESSION_IDS_BY_NAME)
            .bind(&folder_str)
            .fetch_all(&mut *tx)
            .await
            .map_err(failed("Failed to sort sessions"))?;
        let ids: Vec<String> = rows.iter().map(|row| row.get("id")).collect();

        number_own_sessions(&mut tx, &folder_str, &ids).await?;
        tx.commit().await.map_err(failed("Failed to commit"))?;
        Ok(parse_ids(&ids))
    }

    async fn sort_sessions_by_hostname(&self, folder_id: Uuid) -> DbResult<Vec<Uuid>> {
        let folder_str = folder_id.to_string();

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;

        lock_own_sessions(&mut tx, &folder_str).await?;
        // By name first, so that sessions with the same host come in the
        // same order every time.
        let rows = sqlx::query(SESSION_HOSTS_BY_NAME)
            .bind(&folder_str)
            .fetch_all(&mut *tx)
            .await
            .map_err(failed("Failed to sort sessions"))?;

        let mut pairs: Vec<(String, String)> = rows
            .iter()
            .map(|r| (r.get("id"), r.get("hostname")))
            .collect();
        pairs.sort_by(|a, b| cmp_hostname(&a.1, &b.1));
        let ids: Vec<String> = pairs.into_iter().map(|(id, _)| id).collect();

        number_own_sessions(&mut tx, &folder_str, &ids).await?;
        tx.commit().await.map_err(failed("Failed to commit"))?;
        Ok(parse_ids(&ids))
    }

    // ── Credentials ──────────────────────────────────────────────────────

    async fn upsert_credential(&self, cred: Credential) -> DbResult<()> {
        sqlx::query(
            "INSERT INTO credentials (id, session_id, username, auth_type, keychain_ref) \
             VALUES ($1, $2, $3, $4, $5) \
             ON CONFLICT(session_id) DO UPDATE SET \
               username = EXCLUDED.username, \
               auth_type = EXCLUDED.auth_type, \
               keychain_ref = EXCLUDED.keychain_ref",
        )
        .bind(cred.id.to_string())
        .bind(cred.session_id.to_string())
        .bind(&cred.username)
        .bind(&cred.auth_type)
        .bind(&cred.keychain_ref)
        .execute(&self.pool)
        .await
        .map_err(failed("Failed to upsert credential"))?;

        Ok(())
    }

    async fn get_credential(&self, session_id: Uuid) -> DbResult<Option<Credential>> {
        let row = sqlx::query(
            "SELECT id, session_id, username, auth_type, keychain_ref FROM credentials WHERE session_id = $1",
        )
        .bind(session_id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(failed("Failed to get credential"))?;

        match row {
            Some(r) => Ok(Some(row_to_credential(&r)?)),
            None => Ok(None),
        }
    }

    async fn delete_credential(&self, session_id: Uuid) -> DbResult<()> {
        sqlx::query("DELETE FROM credentials WHERE session_id = $1")
            .bind(session_id.to_string())
            .execute(&self.pool)
            .await
            .map_err(failed("Failed to delete credential"))?;

        Ok(())
    }

    async fn list_all_credentials(&self) -> DbResult<Vec<Credential>> {
        let rows = sqlx::query(
            "SELECT id, session_id, username, auth_type, keychain_ref FROM credentials ORDER BY session_id",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(failed("Failed to list credentials"))?;

        rows.iter().map(row_to_credential).collect()
    }

    // ── Credential Profiles ──────────────────────────────────────────────

    async fn create_credential_profile(
        &self,
        profile: NewCredentialProfile,
    ) -> DbResult<CredentialProfile> {
        let id = Uuid::new_v4();
        let id_str = id.to_string();
        let keychain_ref = format!("credprofile-{id}");

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;

        sqlx::query("SELECT id FROM credential_profiles FOR UPDATE")
            .fetch_all(&mut *tx)
            .await
            .map_err(failed("Failed to lock credential profiles"))?;

        let sort_order: i32 =
            sqlx::query_scalar("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM credential_profiles")
                .fetch_one(&mut *tx)
                .await
                .map_err(failed("Failed to compute sort_order"))?;

        sqlx::query(
            "INSERT INTO credential_profiles (id, name, auth_type, username, keychain_ref, key_path, sort_order) \
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(&id_str)
        .bind(&profile.name)
        .bind(&profile.auth_type)
        .bind(&profile.username)
        .bind(&keychain_ref)
        .bind(&profile.key_path)
        .bind(sort_order)
        .execute(&mut *tx)
        .await
        .map_err(failed("Failed to create credential profile"))?;

        tx.commit().await.map_err(failed("Failed to commit"))?;

        Ok(CredentialProfile {
            id,
            name: profile.name,
            auth_type: profile.auth_type,
            username: profile.username,
            keychain_ref,
            key_path: profile.key_path,
            sort_order,
        })
    }

    async fn list_credential_profiles(&self) -> DbResult<Vec<CredentialProfile>> {
        let rows = sqlx::query(
            "SELECT id, name, auth_type, username, keychain_ref, key_path, sort_order \
             FROM credential_profiles ORDER BY sort_order ASC, name ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(failed("Failed to list credential profiles"))?;

        rows.iter().map(row_to_credential_profile).collect()
    }

    async fn get_credential_profile(&self, id: Uuid) -> DbResult<Option<CredentialProfile>> {
        let row = sqlx::query(
            "SELECT id, name, auth_type, username, keychain_ref, key_path, sort_order \
             FROM credential_profiles WHERE id = $1",
        )
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(failed("Failed to get credential profile"))?;

        match row {
            Some(r) => Ok(Some(row_to_credential_profile(&r)?)),
            None => Ok(None),
        }
    }

    async fn update_credential_profile(
        &self,
        id: Uuid,
        update: UpdateCredentialProfile,
    ) -> DbResult<()> {
        let mut sets = Vec::new();
        let mut values: Vec<String> = Vec::new();
        let mut idx: usize = 1;

        if let Some(ref name) = update.name {
            sets.push(format!("name = ${idx}"));
            values.push(name.clone());
            idx += 1;
        }
        if let Some(ref auth_type) = update.auth_type {
            sets.push(format!("auth_type = ${idx}"));
            values.push(auth_type.clone());
            idx += 1;
        }
        if let Some(ref username) = update.username {
            sets.push(format!("username = ${idx}"));
            values.push(username.clone());
            idx += 1;
        }
        if let Some(ref key_path) = update.key_path {
            sets.push(format!("key_path = ${idx}"));
            values.push(key_path.clone());
            idx += 1;
        }

        if sets.is_empty() {
            return Ok(());
        }

        let sql = format!(
            "UPDATE credential_profiles SET {} WHERE id = ${idx}",
            sets.join(", ")
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        for val in &values {
            query = query.bind(val.as_str());
        }
        query = query.bind(id.to_string());

        let result = query
            .execute(&self.pool)
            .await
            .map_err(failed("Failed to update credential profile"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Credential profile {id} not found"));
        }
        Ok(())
    }

    async fn delete_credential_profile(&self, id: Uuid) -> DbResult<()> {
        let result = sqlx::query("DELETE FROM credential_profiles WHERE id = $1")
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(failed("Failed to delete credential profile"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Credential profile {id} not found"));
        }
        Ok(())
    }

    async fn bulk_set_session_credential_profile(
        &self,
        folder_id: Uuid,
        profile_id: Option<Uuid>,
    ) -> DbResult<u32> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;
        let sessions = lock_own_sessions_below(&mut tx, &folder_id.to_string(), None).await?;
        let result = sqlx::query(
            "UPDATE sessions SET credential_profile_id = $1 \
             WHERE id = ANY($2::text[]) \
                 AND owner = current_user AND protocol != 'telnet'",
        )
        .bind(profile_id.map(|u| u.to_string()))
        .bind(&sessions)
        .execute(&mut *tx)
        .await
        .map_err(failed("Failed to bulk set credential profile"))?;
        tx.commit().await.map_err(failed("Failed to commit"))?;

        Ok(result.rows_affected() as u32)
    }

    async fn bulk_edit_sessions(&self, folder_id: Uuid, edit: BulkSessionEdit) -> DbResult<u32> {
        if edit.jump_host_id.is_none()
            && edit.highlight_profile_id.is_none()
            && edit.icon.is_none()
            && edit.login_sequence_id.is_none()
        {
            return Ok(0);
        }

        // Both passes are one transaction: where the second fails, the first
        // has changed nothing either.
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;
        let jump_host = edit.jump_host_id.flatten();
        if let Some(jump_host) = jump_host {
            check_own_jump_host(&mut *tx, jump_host, None).await?;
        }
        let sessions = lock_own_sessions_below(
            &mut tx,
            &folder_id.to_string(),
            jump_host.map(|u| u.to_string()).as_deref(),
        )
        .await?;

        let mut total: u64 = 0;

        // First pass: highlight_profile_id / icon applied to all rows
        // (SSH + telnet) in the subtree. Positional params start at $2
        // because $1 is the sessions.
        let mut setters: Vec<String> = Vec::new();
        if edit.highlight_profile_id.is_some() {
            setters.push(format!("highlight_profile_id = ${}", setters.len() + 2));
        }
        if edit.icon.is_some() {
            setters.push(format!("icon = ${}", setters.len() + 2));
        }
        if edit.login_sequence_id.is_some() {
            setters.push(format!("login_sequence_id = ${}", setters.len() + 2));
        }

        if !setters.is_empty() {
            let sql = format!(
                "UPDATE sessions SET {} \
                 WHERE id = ANY($1::text[]) AND owner = current_user",
                setters.join(", "),
            );
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str())).bind(&sessions);
            if let Some(hp) = &edit.highlight_profile_id {
                q = q.bind(hp.map(|u| u.to_string()));
            }
            if let Some(icon) = &edit.icon {
                q = q.bind(icon);
            }
            if let Some(ls) = &edit.login_sequence_id {
                q = q.bind(ls.map(|u| u.to_string()));
            }
            let result = q
                .execute(&mut *tx)
                .await
                .map_err(failed("Failed to bulk edit sessions"))?;
            total = result.rows_affected();
        }

        // Second pass: jump_host_id — SSH only.
        if let Some(jh) = &edit.jump_host_id {
            let result = sqlx::query(
                "UPDATE sessions SET jump_host_id = $2 \
                 WHERE id = ANY($1::text[]) \
                     AND owner = current_user AND protocol != 'telnet'",
            )
            .bind(&sessions)
            .bind(jh.map(|u| u.to_string()))
            .execute(&mut *tx)
            .await
            .map_err(failed("Failed to bulk set jump host"))?;
            // See sqlite.rs: report distinct sessions touched, not the
            // sum of both passes (they overlap on SSH rows).
            if setters.is_empty() {
                total = result.rows_affected();
            }
        }
        tx.commit().await.map_err(failed("Failed to commit"))?;

        Ok(total as u32)
    }

    // ── Highlight Profiles ────────────────────────────────────────────────

    async fn create_highlight_profile(
        &self,
        profile: NewHighlightProfile,
    ) -> DbResult<HighlightProfile> {
        let id = Uuid::new_v4();
        let id_str = id.to_string();

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;

        sqlx::query("SELECT id FROM highlight_profiles FOR UPDATE")
            .fetch_all(&mut *tx)
            .await
            .map_err(failed("Failed to lock highlight profiles"))?;

        let sort_order: i32 =
            sqlx::query_scalar("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM highlight_profiles")
                .fetch_one(&mut *tx)
                .await
                .map_err(failed("Failed to compute sort_order"))?;

        sqlx::query(
            "INSERT INTO highlight_profiles (id, name, rules, sort_order) VALUES ($1, $2, $3, $4)",
        )
        .bind(&id_str)
        .bind(&profile.name)
        .bind(&profile.rules)
        .bind(sort_order)
        .execute(&mut *tx)
        .await
        .map_err(failed("Failed to create highlight profile"))?;

        tx.commit().await.map_err(failed("Failed to commit"))?;

        Ok(HighlightProfile {
            id,
            name: profile.name,
            rules: profile.rules,
            sort_order,
        })
    }

    async fn list_highlight_profiles(&self) -> DbResult<Vec<HighlightProfile>> {
        let rows = sqlx::query(
            "SELECT id, name, rules, sort_order FROM highlight_profiles ORDER BY sort_order ASC, name ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(failed("Failed to list highlight profiles"))?;

        rows.iter().map(row_to_highlight_profile).collect()
    }

    async fn get_highlight_profile(&self, id: Uuid) -> DbResult<Option<HighlightProfile>> {
        let row =
            sqlx::query("SELECT id, name, rules, sort_order FROM highlight_profiles WHERE id = $1")
                .bind(id.to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(failed("Failed to get highlight profile"))?;

        match row {
            Some(r) => Ok(Some(row_to_highlight_profile(&r)?)),
            None => Ok(None),
        }
    }

    async fn update_highlight_profile(
        &self,
        id: Uuid,
        update: UpdateHighlightProfile,
    ) -> DbResult<()> {
        let mut sets = Vec::new();
        let mut values: Vec<String> = Vec::new();
        let mut idx: usize = 1;

        if let Some(ref name) = update.name {
            sets.push(format!("name = ${idx}"));
            values.push(name.clone());
            idx += 1;
        }
        if let Some(ref rules) = update.rules {
            sets.push(format!("rules = ${idx}"));
            values.push(rules.clone());
            idx += 1;
        }

        if sets.is_empty() {
            return Ok(());
        }

        let sql = format!(
            "UPDATE highlight_profiles SET {} WHERE id = ${idx}",
            sets.join(", ")
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        for val in &values {
            query = query.bind(val.as_str());
        }
        query = query.bind(id.to_string());

        let result = query
            .execute(&self.pool)
            .await
            .map_err(failed("Failed to update highlight profile"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Highlight profile {id} not found"));
        }
        Ok(())
    }

    async fn delete_highlight_profile(&self, id: Uuid) -> DbResult<()> {
        let result = sqlx::query("DELETE FROM highlight_profiles WHERE id = $1")
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(failed("Failed to delete highlight profile"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Highlight profile {id} not found"));
        }
        Ok(())
    }

    // ── Login Sequences ──────────────────────────────────────────────────

    async fn create_login_sequence(&self, sequence: NewLoginSequence) -> DbResult<LoginSequence> {
        let id = Uuid::new_v4();
        let id_str = id.to_string();
        let steps_json = serde_json::to_string(&sequence.steps)
            .map_err(|e| format!("Failed to serialise login sequence steps: {e}"))?;

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;

        sqlx::query("SELECT id FROM login_sequences FOR UPDATE")
            .fetch_all(&mut *tx)
            .await
            .map_err(failed("Failed to lock login sequences"))?;

        let sort_order: i32 =
            sqlx::query_scalar("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM login_sequences")
                .fetch_one(&mut *tx)
                .await
                .map_err(failed("Failed to compute sort_order"))?;

        sqlx::query(
            "INSERT INTO login_sequences (id, name, send_initial_cr, steps, sort_order) \
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(&id_str)
        .bind(&sequence.name)
        .bind(i32::from(sequence.send_initial_cr))
        .bind(&steps_json)
        .bind(sort_order)
        .execute(&mut *tx)
        .await
        .map_err(failed("Failed to create login sequence"))?;

        tx.commit().await.map_err(failed("Failed to commit"))?;

        Ok(LoginSequence {
            id,
            name: sequence.name,
            send_initial_cr: sequence.send_initial_cr,
            steps: sequence.steps,
            sort_order,
        })
    }

    async fn list_login_sequences(&self) -> DbResult<Vec<LoginSequence>> {
        let rows = sqlx::query(
            "SELECT id, name, send_initial_cr, steps, sort_order \
             FROM login_sequences ORDER BY sort_order ASC, name ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(failed("Failed to list login sequences"))?;

        rows.iter().map(row_to_login_sequence).collect()
    }

    async fn get_login_sequence(&self, id: Uuid) -> DbResult<Option<LoginSequence>> {
        let row = sqlx::query(
            "SELECT id, name, send_initial_cr, steps, sort_order \
             FROM login_sequences WHERE id = $1",
        )
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(failed("Failed to get login sequence"))?;

        match row {
            Some(r) => Ok(Some(row_to_login_sequence(&r)?)),
            None => Ok(None),
        }
    }

    async fn update_login_sequence(&self, id: Uuid, update: UpdateLoginSequence) -> DbResult<()> {
        enum BindVal {
            Text(String),
            Int(i32),
        }
        let mut sets = Vec::new();
        let mut values: Vec<BindVal> = Vec::new();
        let mut idx: usize = 1;

        if let Some(ref name) = update.name {
            sets.push(format!("name = ${idx}"));
            values.push(BindVal::Text(name.clone()));
            idx += 1;
        }
        if let Some(send_initial_cr) = update.send_initial_cr {
            sets.push(format!("send_initial_cr = ${idx}"));
            values.push(BindVal::Int(i32::from(send_initial_cr)));
            idx += 1;
        }
        if let Some(ref steps) = update.steps {
            let json = serde_json::to_string(steps)
                .map_err(|e| format!("Failed to serialise login sequence steps: {e}"))?;
            sets.push(format!("steps = ${idx}"));
            values.push(BindVal::Text(json));
            idx += 1;
        }

        if sets.is_empty() {
            return Ok(());
        }

        let sql = format!(
            "UPDATE login_sequences SET {} WHERE id = ${idx}",
            sets.join(", ")
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        for val in &values {
            match val {
                BindVal::Text(s) => query = query.bind(s.as_str()),
                BindVal::Int(n) => query = query.bind(*n),
            }
        }
        query = query.bind(id.to_string());

        let result = query
            .execute(&self.pool)
            .await
            .map_err(failed("Failed to update login sequence"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Login sequence {id} not found"));
        }
        Ok(())
    }

    async fn delete_login_sequence(&self, id: Uuid) -> DbResult<()> {
        let result = sqlx::query("DELETE FROM login_sequences WHERE id = $1")
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(failed("Failed to delete login sequence"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Login sequence {id} not found"));
        }
        Ok(())
    }

    async fn bulk_set_session_login_sequence(
        &self,
        folder_id: Uuid,
        sequence_id: Option<Uuid>,
    ) -> DbResult<u32> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(failed("Failed to begin transaction"))?;
        let sessions = lock_own_sessions_below(&mut tx, &folder_id.to_string(), None).await?;
        let result = sqlx::query(
            "UPDATE sessions SET login_sequence_id = $1 \
             WHERE id = ANY($2::text[]) AND owner = current_user",
        )
        .bind(sequence_id.map(|u| u.to_string()))
        .bind(&sessions)
        .execute(&mut *tx)
        .await
        .map_err(failed("Failed to bulk set login sequence"))?;
        tx.commit().await.map_err(failed("Failed to commit"))?;

        Ok(result.rows_affected() as u32)
    }

    async fn data_fingerprint(&self) -> DbResult<DataFingerprint> {
        // Without `failed`: the window asks for this every few seconds or
        // minutes and shows no error of it, so a lock that is held for long
        // would fill the application log and be told to no one.
        let folder_rows = sqlx::query(FINGERPRINT_FOLDERS)
            .fetch_all(&self.pool)
            .await
            .map_err(|e| format!("Failed to fingerprint folders: {e}"))?;
        let session_rows = sqlx::query(FINGERPRINT_SESSIONS)
            .fetch_all(&self.pool)
            .await
            .map_err(|e| format!("Failed to fingerprint sessions: {e}"))?;

        let mut hasher = DefaultHasher::new();
        folder_rows.len().hash(&mut hasher);
        for row in &folder_rows {
            let id: String = row.get("id");
            let name: String = row.get("name");
            let sort_order: i32 = row.get("sort_order");
            let visibility: String = row.get("visibility");
            id.hash(&mut hasher);
            name.hash(&mut hasher);
            sort_order.hash(&mut hasher);
            visibility.hash(&mut hasher);
        }
        session_rows.len().hash(&mut hasher);
        for row in &session_rows {
            let id: String = row.get("id");
            let name: String = row.get("name");
            let hostname: String = row.get("hostname");
            let port: i32 = row.get("port");
            let folder_id: String = row.get("folder_id");
            let sort_order: i32 = row.get("sort_order");
            let visibility: String = row.get("visibility");
            id.hash(&mut hasher);
            name.hash(&mut hasher);
            hostname.hash(&mut hasher);
            port.hash(&mut hasher);
            folder_id.hash(&mut hasher);
            sort_order.hash(&mut hasher);
            visibility.hash(&mut hasher);
        }
        Ok(DataFingerprint {
            hash: format!("{:x}", hasher.finish()),
        })
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// An error of the server, in the words of one that is set to German.
    #[derive(Debug)]
    pub(crate) struct ServerError(pub(crate) &'static str);

    impl std::fmt::Display for ServerError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str(sqlx::error::DatabaseError::message(self))
        }
    }

    impl std::error::Error for ServerError {}

    impl sqlx::error::DatabaseError for ServerError {
        fn message(&self) -> &'static str {
            "storniere Anfrage"
        }
        fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
            Some(self.0.into())
        }
        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }
        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }
        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }
        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }

    #[test]
    fn a_held_lock_and_a_stopped_statement_are_told_by_their_codes() {
        let told = |code| {
            let e = sqlx::Error::Database(Box::new(ServerError(code)));
            failed("Failed to rename folder")(e)
        };
        for code in ["55P03", "40P01"] {
            assert_eq!(told(code), format!("Failed to rename folder: {LOCK_HELD}"));
        }
        assert_eq!(
            told("57014"),
            format!("Failed to rename folder: {STATEMENT_STOPPED}")
        );
        // Anything else, such as a constraint: as the server says it.
        let text = told("23505");
        assert!(text.starts_with("Failed to rename folder: "), "{text}");
        assert!(text.ends_with("storniere Anfrage"), "{text}");
        let text = failed("Failed to get session")(sqlx::Error::RowNotFound);
        assert!(!text.contains(LOCK_HELD) && !text.contains(STATEMENT_STOPPED));
    }

    /// `own_folders_below` for folders written as `child<parent`, with `-`
    /// for the top level, as `level:folder`.
    fn below(start: Option<&str>, own: &[&str], deep: bool) -> Vec<String> {
        let own: Vec<(String, Option<String>)> = own
            .iter()
            .map(|folder| {
                let (id, parent) = folder.split_once('<').unwrap();
                let parent = (parent != "-").then(|| parent.to_string());
                (id.to_string(), parent)
            })
            .collect();
        own_folders_below(start, &own, deep)
            .into_iter()
            .map(|(id, level)| format!("{level}:{id}"))
            .collect()
    }

    #[test]
    fn a_sort_goes_down_the_own_folders_from_the_top() {
        // `far` is in a folder that is not among the role's own.
        let own = ["deep<b", "a<top", "b<top", "top<-", "other<-", "far<theirs"];
        assert_eq!(below(Some("top"), &own, true), ["1:a", "1:b", "2:deep"]);
        assert_eq!(below(Some("top"), &own, false), ["1:a", "1:b"]);
        assert_eq!(
            below(None, &own, true),
            ["1:top", "1:other", "2:a", "2:b", "3:deep"]
        );
        assert_eq!(below(None, &own, false), ["1:top", "1:other"]);
        assert_eq!(below(Some("theirs"), &own, true), ["1:far"]);
        assert!(below(Some("deep"), &own, true).is_empty());
        // Folders that name each other, and one that names itself.
        let ring = ["a<b", "b<a", "in<b", "self<self"];
        assert_eq!(below(Some("a"), &ring, true), ["1:b", "2:in"]);
        assert_eq!(below(Some("b"), &ring, true), ["1:a", "1:in"]);
        assert!(below(Some("self"), &ring, true).is_empty());
        assert!(below(None, &ring, true).is_empty());
    }

    #[test]
    fn a_sort_numbers_each_place_by_itself_and_keeps_the_mixed_ones() {
        let [a, b, c, x, lab] = [(); 5].map(|()| Uuid::new_v4().to_string());
        let mut sorted = SortedRows::default();
        for (id, place, own) in [
            (&a, Some(&lab), true),
            (&x, None, false),
            (&b, Some(&lab), true),
            (&c, None, true),
        ] {
            sorted.add(id.clone(), place.cloned(), own).unwrap();
        }
        assert_eq!(sorted.ids, [a, b, c.clone()]);
        assert_eq!(
            sorted.places,
            [Some(lab.clone()), Some(lab.clone()), None::<String>]
        );
        // Another user's row counts, and is not numbered.
        assert_eq!(sorted.numbers, [0, 1, 1]);
        assert_eq!(
            sorted.order_of(Kind::Folder, None).unwrap().ids,
            parse_ids(&[x, c])
        );
        assert!(sorted
            .order_of(Kind::Folder, Some(&lab))
            .unwrap()
            .ids
            .is_empty());
        // A place that lists nothing has no order to keep either.
        let empty = Uuid::new_v4().to_string();
        assert!(sorted
            .order_of(Kind::Folder, Some(&empty))
            .unwrap()
            .ids
            .is_empty());
    }

    #[test]
    fn every_read_of_the_tree_keeps_to_the_budgets() {
        let folders = format!("read_up_to <= {FOLDER_TEXT_BUDGET}::pg_catalog.int8");
        let sessions = format!("read_up_to <= {SESSION_TEXT_BUDGET}::pg_catalog.int8");
        for statement in [
            LIST_FOLDERS,
            FOLDER_OWNERS_IN,
            FOLDERS_BY_NAME,
            FINGERPRINT_FOLDERS,
        ] {
            assert!(statement.contains(&folders), "{statement}");
            assert!(statement.contains(folder_fits!()), "{statement}");
            assert!(statement.contains(in_turns_of_owners!()), "{statement}");
        }
        for statement in [
            LIST_SESSIONS,
            SESSION_OWNERS_IN,
            SESSIONS_BY_NAME,
            SESSION_IDS_BY_NAME,
            SESSION_HOSTS_BY_NAME,
            FINGERPRINT_SESSIONS,
        ] {
            assert!(statement.contains(&sessions), "{statement}");
            assert!(statement.contains(session_fits!()), "{statement}");
            assert!(statement.contains(in_turns_of_owners!()), "{statement}");
        }
        assert!(GET_SESSION.contains(session_fits!()));
    }

    #[test]
    fn rows_left_out_are_logged_when_their_number_changes() {
        let last = AtomicI64::new(0);
        note_left_out("t", 1, &last, 10, 10);
        assert_eq!(last.load(Ordering::Relaxed), 0);
        note_left_out("t", 1, &last, 12, 10);
        assert_eq!(last.load(Ordering::Relaxed), 2);
        // Rows that came in between the read and the count are no less.
        note_left_out("t", 1, &last, 9, 10);
        assert_eq!(last.load(Ordering::Relaxed), 0);
    }
}
