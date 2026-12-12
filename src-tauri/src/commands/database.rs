use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sqlx::postgres::PgPoolOptions;
use tauri::{AppHandle, State, Window};
use uuid::Uuid;

use super::path_dialog::{self, FileDialog, PickSlot};
use super::path_dialog_text;

use crate::config::{self, AppConfig, ConfigState, DbBackend, PostgresConfig};
use crate::db::models::{
    Credential, ExportData, Folder, NewFolder, NewSession, Session, SESSION_AUTH_METHODS,
    SESSION_PROTOCOLS,
};
use crate::db::{CredentialDbState, DbState};

/// Status of the database backend at startup.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbStatus {
    pub backend: String,
    pub healthy: bool,
    pub error: Option<String>,
    /// `PostgreSQL` `current_user` — populated only in `PostgreSQL` mode.
    pub pg_user: Option<String>,
    /// Whether the row-level security setup is in the database, as this
    /// start found it. `None` in `SQLite` mode, and where `PostgreSQL` was not
    /// connected to.
    pub rls_setup: Option<RlsSetupStatus>,
}

/// What the check at startup found of the row-level security setup in the
/// `PostgreSQL` database (`check_postgres_rls` in `lib.rs`). The window
/// shows a notice for anything but `InPlace`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum RlsSetupStatus {
    /// Everything this version's setup applies is there.
    InPlace,
    /// Something is missing, or is not this version's: on these tables, and
    /// with `functions`, among the trigger functions and their schema. The
    /// table names are the app's own.
    Incomplete {
        tables: Vec<String>,
        functions: bool,
    },
    /// The check itself failed, so the setup may or may not be there.
    Unchecked,
}

/// Tauri managed state for DB health status.
pub struct DbStatusState(pub DbStatus);

/// Relaunch the current application binary, once its sessions are closed:
/// see [`super::restart_app`]. Used by settings after a change that requires
/// a fresh process (e.g. swapping DB backends).
#[tauri::command]
pub fn app_restart(app: AppHandle) {
    super::restart_app(&app);
}

// ── Config commands ──────────────────────────────────────────────────

#[tauri::command]
pub async fn db_get_config(state: State<'_, ConfigState>) -> Result<AppConfig, String> {
    let mut config = state
        .config
        .lock()
        .map_err(|e| format!("Config lock poisoned: {e}"))?
        .clone();
    // Never return the PostgreSQL password to the webview. The settings UI
    // shows an empty field; the keychain entry is preserved on save unless
    // the user types a replacement value.
    config.postgres.password.clear();
    Ok(config)
}

#[tauri::command]
pub async fn db_get_status(state: State<'_, DbStatusState>) -> Result<DbStatus, String> {
    Ok(state.0.clone())
}

// ── User identity commands (multi-user PostgreSQL mode) ─────────────

/// Maximum length for the user identity string.
const MAX_USER_IDENT_LEN: usize = 128;

/// Return the configured user identity for multi-user credential mapping.
#[tauri::command]
pub async fn get_user_ident(state: State<'_, ConfigState>) -> Result<Option<String>, String> {
    let config = state
        .config
        .lock()
        .map_err(|e| format!("Config lock poisoned: {e}"))?;
    Ok(config.user_ident.clone())
}

/// Set the user identity and persist it to config.json.
///
/// The per-user mappings from before a mapping had an owner are claimed by
/// this name (`claim_legacy_mappings` in `lib.rs`). Startup claims them for
/// the name it finds configured, so a name set or changed here claims them
/// too, and what the user connects with does not depend on a restart.
#[tauri::command]
pub async fn set_user_ident(
    state: State<'_, ConfigState>,
    pg: State<'_, crate::db::PgPoolState>,
    user_ident: String,
) -> Result<(), String> {
    let trimmed = user_ident.trim().to_string();
    if trimmed.is_empty() {
        return Err("User identity must not be empty".to_string());
    }
    if trimmed.len() > MAX_USER_IDENT_LEN {
        return Err(format!(
            "User identity too long (max {MAX_USER_IDENT_LEN} characters)"
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err("User identity must not contain control characters".to_string());
    }
    {
        let mut config = state
            .config
            .lock()
            .map_err(|e| format!("Config lock poisoned: {e}"))?;
        config.user_ident = Some(trimmed.clone());
        config::save_config(&state.config_path, &config)?;
    }
    if let Some(pool) = pg.0.as_ref() {
        crate::claim_legacy_mappings_and_log(pool, &trimmed).await;
    }
    Ok(())
}

/// Return the current `OS` username for pre-filling the user identity prompt.
#[tauri::command]
pub async fn get_os_username() -> Result<String, String> {
    #[cfg(unix)]
    {
        Ok(std::env::var("USER").unwrap_or_else(|_| "user".to_string()))
    }
    #[cfg(windows)]
    {
        Ok(std::env::var("USERNAME").unwrap_or_else(|_| "user".to_string()))
    }
}

#[tauri::command]
pub async fn db_test_connection(
    host: String,
    port: u16,
    database: String,
    username: String,
    password: String,
    ssl_mode: Option<String>,
) -> Result<String, String> {
    let ssl = ssl_mode.unwrap_or_else(|| "prefer".to_string());
    PostgresConfig::validate_ssl_mode(&ssl)?;

    let pg_config = PostgresConfig {
        host,
        port,
        database,
        username,
        password,
        ssl_mode: ssl,
    };

    // First, try connecting to the requested database directly.
    let pg_opts = pg_config.connect_options();
    let result = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(pg_opts)
        .await;

    if let Ok(pool) = result {
        sqlx::query("SELECT 1")
            .execute(&pool)
            .await
            .map_err(|_| "Connection succeeded but test query failed".to_string())?;
        // A start would refuse the database, so the test says so before the
        // settings are switched to it.
        let encoding = crate::db::postgres::refuse_sql_ascii(&pool).await;
        pool.close().await;
        match encoding {
            Ok(()) => Ok("ok".to_string()),
            Err(e) if e == crate::db::postgres::SQL_ASCII_REFUSED => Err(e),
            Err(_) => Err(
                "Connection succeeded but the database's encoding could not be read".to_string(),
            ),
        }
    } else {
        // The target database may not exist yet.  Try well-known
        // maintenance databases with the same credentials to distinguish
        // "server unreachable / bad credentials" from "database missing".
        // Not all servers have "postgres" — some only have "template1" or
        // default to a database named after the user.
        let fallback_dbs = ["postgres", "template1", pg_config.username.as_str()];

        for db_name in fallback_dbs {
            let fallback_opts = PostgresConfig {
                database: db_name.to_string(),
                ..pg_config.clone()
            }
            .connect_options();

            let fallback = PgPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(5))
                .connect_with(fallback_opts)
                .await;

            if let Ok(pool) = fallback {
                let query_ok = sqlx::query("SELECT 1").execute(&pool).await.is_ok();
                pool.close().await;
                if query_ok {
                    return Ok("db_not_found".to_string());
                }
            }
        }

        Err("Connection failed: unable to connect to PostgreSQL server".to_string())
    }
}

#[tauri::command]
pub async fn db_create_database(
    host: String,
    port: u16,
    database: String,
    username: String,
    password: String,
    ssl_mode: Option<String>,
) -> Result<String, String> {
    // Validate the requested database name: only allow ASCII alphanumerics,
    // underscores, and hyphens to prevent SQL injection.  The CREATE DATABASE
    // statement uses quote_ident–style quoting as an extra safety layer, but
    // restricting the character set upfront is the primary defence.
    if database.is_empty() || database.len() > 63 {
        return Err("Database name must be 1–63 characters".to_string());
    }
    if !database
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(
            "Database name may only contain ASCII letters, digits, underscores, and hyphens"
                .to_string(),
        );
    }

    let ssl = ssl_mode.unwrap_or_else(|| "prefer".to_string());
    PostgresConfig::validate_ssl_mode(&ssl)?;

    // Connect to a maintenance database to issue the CREATE DATABASE command.
    // Not all servers have "postgres" — try well-known fallbacks.
    let pg_config = PostgresConfig {
        host,
        port,
        database: String::new(),
        username,
        password,
        ssl_mode: ssl,
    };

    let fallback_dbs = ["postgres", "template1", pg_config.username.as_str()];

    let mut pool = None;
    for db_name in fallback_dbs {
        let opts = PostgresConfig {
            database: db_name.to_string(),
            ..pg_config.clone()
        }
        .connect_options();

        if let Ok(p) = PgPoolOptions::new()
            .max_connections(1)
            .acquire_timeout(Duration::from_secs(5))
            .connect_with(opts)
            .await
        {
            pool = Some(p);
            break;
        }
    }

    let pool = pool
        .ok_or_else(|| "Connection failed: unable to connect to PostgreSQL server".to_string())?;

    // Defense-in-depth quote_ident equivalent: double-quote the identifier
    // and escape any embedded double-quotes. The character-set allowlist
    // above already rejects `"`, `\`, NUL, and every other character that
    // could break out of a double-quoted identifier, so this `replace()` is
    // a no-op on every input that reaches it today. It stays because if
    // the allowlist is ever widened (e.g. to permit dots for `schema.db`),
    // the next reviewer should not have to also remember to re-add the
    // escaping — it is already here, unconditionally, and the cost is
    // negligible.
    let quoted = format!("\"{}\"", database.replace('"', "\"\""));
    // In UTF-8 whatever the cluster's default is: the app refuses a database
    // of the encoding SQL_ASCII (`db::postgres::refuse_sql_ascii`). From
    // template0, since a database made from template1 must have its
    // encoding. A cluster whose locale is of another encoding refuses this,
    // and says why; the admin then creates the database by hand.
    let sql = format!("CREATE DATABASE {quoted} ENCODING 'UTF8' TEMPLATE template0");

    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to create database: {e}"))?;

    pool.close().await;
    Ok("ok".to_string())
}

/// The `SQLite` file the user last chose in [`db_pick_sqlite_path`]. The
/// webview cannot name one of its own: the app creates the database where
/// the path points, so a compromised webview could have it created in, say,
/// a Startup folder (see [`path_dialog`]).
static SQLITE_PATH: PickSlot =
    PickSlot::new("Choose a new database file with Browse or Create New");

/// File name the dialog suggests for a new database.
const DEFAULT_SQLITE_FILE_NAME: &str = "sessions.db";

/// Let the user choose the `SQLite` database file in a native dialog: an
/// existing one, or, with `create`, a name for a new one. Returns the path,
/// which `db_save_config` then accepts, or `None` if the user cancelled.
#[tauri::command]
pub async fn db_pick_sqlite_path(
    window: Window,
    state: State<'_, ConfigState>,
    create: bool,
) -> Result<Option<String>, String> {
    let configured = state
        .config
        .lock()
        .map_err(|e| format!("Config lock poisoned: {e}"))?
        .sqlite_path
        .clone();
    // The folder of the configured database, or of the default one.
    let start = configured
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .or_else(|| state.config_path.parent().map(Path::to_path_buf))
        .unwrap_or_default();
    let titles = path_dialog_text::for_system_language();
    let (title, kind) = if create {
        (
            titles.create_database,
            FileDialog::Create {
                name: DEFAULT_SQLITE_FILE_NAME,
            },
        )
    } else {
        (titles.open_database, FileDialog::Open)
    };
    path_dialog::choose_file(
        &window,
        title,
        &start,
        ("SQLite", &["db", "sqlite", "sqlite3"]),
        kind,
        &SQLITE_PATH,
    )
    .await
}

/// Persist the database configuration and rotate the `PostgreSQL` password
/// in the `OS` keychain. `sqlite_path` must be the default (`None` or
/// empty), the path already configured, or the file just chosen with
/// [`db_pick_sqlite_path`].
///
/// ## Why this function is large
///
/// This is an IPC command that *must* finish atomically from the user's
/// perspective: either the new config and the new keychain entry are both
/// stored, or neither is. The branches are: validate backend / `SQLite` path
/// → conditionally store password in keychain with round-trip verification
/// → preserve existing logging + `user_ident` state under a separate lock →
/// emit the new `AppConfig` to disk. Each step is itself simple; the
/// complexity is in *ordering* them so a failure in step N can't leave the
/// keychain and config file in disagreement.
///
/// The empty-password branch is the only non-obvious bit: an empty
/// password means "keep the current keychain entry", not "wipe it". This
/// lets the settings UI load with the password field blank (so the value
/// never round-trips to the webview) and still let the user save unrelated
/// changes without re-entering the password.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn db_save_config(
    state: State<'_, ConfigState>,
    backend: String,
    sqlite_path: Option<String>,
    host: String,
    port: u16,
    database: String,
    username: String,
    password: String,
    ssl_mode: Option<String>,
) -> Result<(), String> {
    let db_backend = match backend.as_str() {
        "sqlite" => DbBackend::Sqlite,
        "postgres" => DbBackend::Postgres,
        other => return Err(format!("Unknown backend: {other}")),
    };

    // Normalize empty string to None so the config file stays clean.
    let sqlite_path = sqlite_path.filter(|p| !p.trim().is_empty());

    // Checked before the keychain is touched; checked again, and the choice
    // forgotten, when the config is written below. Both checks use the same
    // time, so a choice cannot expire in between and leave the keychain
    // changed but the config not.
    let checked_at = Instant::now();
    let configured_sqlite_path = state
        .config
        .lock()
        .map_err(|e| format!("Config lock poisoned: {e}"))?
        .sqlite_path
        .clone();
    SQLITE_PATH.check(
        sqlite_path.as_deref(),
        configured_sqlite_path.as_deref(),
        checked_at,
    )?;

    // Validate the custom SQLite path before persisting.
    if let Some(ref path_str) = sqlite_path {
        // The same rules as at startup (absolute, no `..`), so that a path
        // saved here is one the app will also open, rather than one it
        // replaces with the default database on the next start.
        let path = crate::validate_config_path(path_str, "SQLite path")?;

        // Must not point to an existing directory (needs to be a file path).
        if path.is_dir() {
            return Err(
                "Path points to a directory. Please specify a file, e.g. /path/to/sessions.db"
                    .to_string(),
            );
        }

        // The parent directory must exist so SQLite can create the file.
        if let Some(parent) = path.parent() {
            if !parent.is_dir() {
                return Err(format!(
                    "Parent directory does not exist: {}",
                    parent.display()
                ));
            }
        }
    }

    let ssl = ssl_mode.unwrap_or_else(|| "prefer".to_string());
    PostgresConfig::validate_ssl_mode(&ssl)?;

    // Store the PostgreSQL password in the OS keychain, not in config.json.
    // An empty password from the frontend means "keep the existing keychain
    // entry" — the settings UI does not display the stored password, so a
    // blank field is the normal case when the user is changing other fields.
    // Verify the round-trip: after storing, immediately retrieve and compare.
    // This catches cases where the keychain backend silently corrupts or
    // truncates the value, so the user finds out at save time instead of on
    // the next app launch.
    let resolved_password = if db_backend == DbBackend::Postgres {
        if password.is_empty() {
            // Preserve the existing keychain entry. If none exists, fall back
            // to an empty string so the save still proceeds; the test/connect
            // flow will surface the missing password to the user.
            crate::credentials::retrieve(config::PG_PASSWORD_KEYCHAIN_REF)
                .map(|z| (*z).clone())
                .unwrap_or_default()
        } else {
            if let Err(e) = crate::credentials::store(config::PG_PASSWORD_KEYCHAIN_REF, &password) {
                tracing::error!("Failed to store PostgreSQL password in keychain: {e}");
                return Err(format!("Failed to store database password securely: {e}"));
            }
            match crate::credentials::retrieve(config::PG_PASSWORD_KEYCHAIN_REF) {
                Ok(round_tripped)
                    if round_tripped.len() == password.len()
                        && subtle::ConstantTimeEq::ct_eq(
                            round_tripped.as_bytes(),
                            password.as_bytes(),
                        )
                        .into() =>
                {
                    tracing::info!("PostgreSQL password stored and verified in keychain");
                }
                Ok(_) => {
                    tracing::error!("PostgreSQL keychain round-trip verification failed");
                    return Err(
                        "Keychain round-trip verification failed: the OS keychain returned a \
                         different value than what was stored. Database password not saved."
                            .to_string(),
                    );
                }
                Err(e) => {
                    tracing::error!("Keychain round-trip read-back failed: {e}");
                    return Err(format!(
                        "Keychain round-trip verification failed: {e}. Database password not saved."
                    ));
                }
            }
            password
        }
    } else {
        password
    };

    // Everything but the database settings is kept as it is. It is read
    // under the lock that also writes the file, so a change made while this
    // command ran (such as switching the private-address check on) is kept
    // rather than undone.
    let mut config = state
        .config
        .lock()
        .map_err(|e| format!("Config lock poisoned: {e}"))?;
    let new_config = AppConfig {
        db_backend,
        sqlite_path,
        postgres: PostgresConfig {
            host,
            port,
            database,
            username,
            password: resolved_password,
            ssl_mode: ssl,
        },
        logging: config.logging.clone(),
        app_logging: config.app_logging.clone(),
        user_ident: config.user_ident.clone(),
        connection: config.connection.clone(),
    };

    SQLITE_PATH.save_with(
        new_config.sqlite_path.as_deref(),
        config.sqlite_path.as_deref(),
        checked_at,
        || config::save_config(&state.config_path, &new_config),
    )?;
    *config = new_config;

    Ok(())
}

// ── Export / Import ──────────────────────────────────────────────────

pub(crate) async fn build_export_data(
    state: &DbState,
    cred_db: &CredentialDbState,
    login_seq_db: &crate::db::LoginSequenceDbState,
    highlight_db: &crate::db::HighlightDbState,
    highlights: &crate::db::session_highlights::SessionHighlightState,
) -> Result<ExportData, String> {
    let folders = state.0.list_folders().await?;
    let mut sessions = state.0.list_all_sessions().await?;
    // In PostgreSQL mode the profiles are the user's own, and so is the
    // profile each session is shown with; what a row names is not exported.
    if let Some(local) = highlights.0.as_ref() {
        local.overlay(&mut sessions).await;
    }
    let credentials = cred_db.0.list_all_credentials().await?;
    let highlight_profiles = highlight_db.0.list_highlight_profiles().await?;
    let credential_profiles = cred_db.0.list_credential_profiles().await?;
    let login_sequences = login_seq_db.0.list_login_sequences().await?;

    // Credentials contain only metadata (username, auth_type, keychain_ref).
    // Secrets are stored in the OS keychain and never exported.
    Ok(ExportData {
        folders,
        sessions,
        credentials,
        highlight_profiles,
        credential_profiles,
        login_sequences,
    })
}

#[tauri::command]
pub async fn db_export(
    state: State<'_, DbState>,
    cred_db: State<'_, CredentialDbState>,
    login_seq_db: State<'_, crate::db::LoginSequenceDbState>,
    highlight_db: State<'_, crate::db::HighlightDbState>,
    highlights: State<'_, crate::db::session_highlights::SessionHighlightState>,
) -> Result<ExportData, String> {
    build_export_data(&state, &cred_db, &login_seq_db, &highlight_db, &highlights).await
}

// Writing export files lives in `data_transfer.rs`, which wraps this data
// in an envelope together with the client settings and command buttons.

/// Maximum number of items allowed in a single import to prevent resource exhaustion.
/// The folder and session limits also apply to the `SecureCRT` and `mRemoteNG`
/// imports in `import/mod.rs`.
pub(crate) const MAX_IMPORT_FOLDERS: usize = 10_000;
pub(crate) const MAX_IMPORT_SESSIONS: usize = 50_000;
const MAX_IMPORT_CREDENTIALS: usize = 50_000;
const MAX_IMPORT_HIGHLIGHT_PROFILES: usize = 1_000;
const MAX_IMPORT_LOGIN_SEQUENCES: usize = 1_000;

/// Validate imported data for size limits and field constraints.
fn validate_import_data(data: &ExportData) -> Result<(), String> {
    if data.folders.len() > MAX_IMPORT_FOLDERS {
        return Err(format!(
            "Too many folders in import ({}, max {})",
            data.folders.len(),
            MAX_IMPORT_FOLDERS
        ));
    }
    if data.sessions.len() > MAX_IMPORT_SESSIONS {
        return Err(format!(
            "Too many sessions in import ({}, max {})",
            data.sessions.len(),
            MAX_IMPORT_SESSIONS
        ));
    }
    if data.credentials.len() > MAX_IMPORT_CREDENTIALS {
        return Err(format!(
            "Too many credentials in import ({}, max {})",
            data.credentials.len(),
            MAX_IMPORT_CREDENTIALS
        ));
    }

    if data.highlight_profiles.len() > MAX_IMPORT_HIGHLIGHT_PROFILES {
        return Err(format!(
            "Too many highlight profiles in import ({}, max {})",
            data.highlight_profiles.len(),
            MAX_IMPORT_HIGHLIGHT_PROFILES
        ));
    }
    if data.login_sequences.len() > MAX_IMPORT_LOGIN_SEQUENCES {
        return Err(format!(
            "Too many login sequences in import ({}, max {})",
            data.login_sequences.len(),
            MAX_IMPORT_LOGIN_SEQUENCES
        ));
    }

    // Validate individual field lengths.
    for folder in &data.folders {
        if folder.name.len() > 255 {
            let preview: String = shown(&folder.name).chars().take(50).collect();
            return Err(format!(
                "Folder name too long: \"{preview}...\" (max 255 chars)",
            ));
        }
        if empty_once_cleaned(&folder.name) {
            return Err(
                "A folder name in the file is made only of control, formatting and space characters"
                    .to_string(),
            );
        }
    }
    for session in &data.sessions {
        if session.name.len() > 255 {
            let preview: String = shown(&session.name).chars().take(50).collect();
            return Err(format!(
                "Session name too long: \"{preview}...\" (max 255 chars)",
            ));
        }
        if empty_once_cleaned(&session.name) {
            return Err(
                "A session name in the file is made only of control, formatting and space characters"
                    .to_string(),
            );
        }
        if session.hostname.len() > 255 {
            return Err("Session hostname too long (max 255 chars)".to_string());
        }
        // As the import takes a host, which drops more than from a name.
        if !session.hostname.is_empty()
            && crate::import::strip_imported_host(&session.hostname).is_empty()
        {
            return Err(format!(
                "Session \"{}\" has a host made only of control, formatting and space characters",
                shown(&session.name)
            ));
        }
        if session.tags.len() > 1024 {
            return Err("Session tags too long (max 1024 chars)".to_string());
        }
        if !(1..=65535).contains(&session.port) {
            return Err(format!(
                "Invalid port {} in session \"{}\"",
                session.port,
                shown(&session.name)
            ));
        }
        // Only limits the app has always applied to what it stores, so that
        // an export always imports again; the file size bounds the rest.
        if session.icon.len() > super::MAX_ICON_LEN {
            return Err(format!(
                "Session icon too long (max {} chars)",
                super::MAX_ICON_LEN
            ));
        }
        // An unknown value would be stored and then fail on every connect.
        if !SESSION_PROTOCOLS.contains(&session.protocol.as_str()) {
            return Err(format!(
                "Unsupported protocol in session \"{}\"",
                shown(&session.name)
            ));
        }
        if !SESSION_AUTH_METHODS.contains(&session.auth_method.as_str()) {
            return Err(format!(
                "Unsupported auth method in session \"{}\"",
                shown(&session.name)
            ));
        }
    }

    for profile in &data.highlight_profiles {
        if profile.name.len() > 255 {
            let preview: String = shown(&profile.name).chars().take(50).collect();
            return Err(format!(
                "Highlight profile name too long: \"{preview}...\" (max 255 chars)",
            ));
        }
        if empty_once_cleaned(&profile.name) {
            return Err(
                "A highlight profile name in the file is made only of control, formatting and space characters"
                    .to_string(),
            );
        }
        // Rules must be a rule list, as every stored profile's are. One over
        // the limits of a profile saved in the app is skipped by the import,
        // and counted, since versions before stored such profiles from a
        // SecureCRT highlight file and an export of them is to import again.
        // Rules over the size limit are not parsed: the import skips their
        // profile in any case, and parsing up to the 100 MB of a file would
        // take several times that in memory.
        if profile.rules.len() > super::highlight::MAX_RULES_LEN {
            continue;
        }
        serde_json::from_str::<Vec<crate::highlight::HighlightRule>>(&profile.rules).map_err(
            |e| {
                // The parser's message quotes the file, which may be
                // someone else's.
                let error: String = shown(&e.to_string()).chars().take(200).collect();
                format!(
                    "Highlight profile \"{}\": invalid rules: {error}",
                    shown(&profile.name)
                )
            },
        )?;
    }
    for seq in &data.login_sequences {
        if seq.name.len() > 255 {
            let preview: String = shown(&seq.name).chars().take(50).collect();
            return Err(format!(
                "Login sequence name too long: \"{preview}...\" (max 255 chars)",
            ));
        }
        if empty_once_cleaned(&seq.name) {
            return Err(
                "A login sequence name in the file is made only of control, formatting and space characters"
                    .to_string(),
            );
        }
        super::login_sequence::check_step_limits(&seq.steps)
            .map_err(|e| format!("Login sequence \"{}\": {e}", shown(&seq.name)))?;
    }

    Ok(())
}

/// A name of the file as an error quotes it: without the characters that
/// the imports drop from a name, which could make it show as another.
fn shown(name: &str) -> String {
    crate::import::strip_imported_text(name)
}

/// Whether a name or host of the file is made only of characters that the
/// import drops and of whitespace, and so would be imported empty, or as
/// spaces, which the app's dialogs do not save and which is no host. One
/// that is empty in the file is taken as it is, as before.
fn empty_once_cleaned(text: &str) -> bool {
    !text.is_empty() && shown(text).trim_matches(char::is_whitespace).is_empty()
}

/// Import a JSON export into the live database.
///
/// ## Why this function is large
///
/// `db_import` walks six independent entity types (folders, sessions,
/// credentials, credential profiles, highlight profiles, login sequences)
/// and applies upsert semantics to each: existing rows by id are
/// preserved (skipped), new rows are inserted. Each entity type has its
/// own duplicate-detection and per-row error handling, and partial
/// success is the expected outcome — a half-broken export should import
/// what it can and report the rest as warnings rather than rolling back.
///
/// The complexity is essential: collapsing the six entity loops into a
/// generic loop requires either a trait-object per-entity dispatch
/// (which loses sqlx's compile-time query checks) or a macro (which
/// hides the per-entity divergence in defaults and `FK` resolution). The
/// flat structure here is verbose but each branch is independently
/// auditable, which matters because import is a frequent source of
/// support tickets.
///
/// Validation of the import payload (count caps, length caps) is done
/// up-front by [`validate_import_data`], which is unit-tested.
#[tauri::command]
pub async fn db_import(
    state: State<'_, DbState>,
    cred_db: State<'_, CredentialDbState>,
    login_seq_db: State<'_, crate::db::LoginSequenceDbState>,
    highlight_db: State<'_, crate::db::HighlightDbState>,
    data: ExportData,
) -> Result<String, String> {
    validate_import_data(&data)?;
    // Before anything is written, so that what is left out is settled first.
    let left_out = sessions_left_out(&data.sessions);

    let mut folder_count = 0u32;
    let mut skipped_folders = 0u32;
    let mut session_count = 0u32;
    let mut skipped_sessions = 0u32;
    let mut credential_count = 0u32;

    // Snapshot existing data so we can detect duplicates and merge.
    let existing_folders = state
        .0
        .list_folders()
        .await
        .map_err(|e| format!("Failed to list existing folders: {e}"))?;
    let existing_sessions = state
        .0
        .list_all_sessions()
        .await
        .map_err(|e| format!("Failed to list existing sessions: {e}"))?;

    // Index existing folders by (name, parent_id) for dedup lookups.
    let existing_folder_key: HashMap<(String, Option<Uuid>), Uuid> = existing_folders
        .iter()
        .map(|f| ((f.name.clone(), f.parent_id), f.id))
        .collect();

    // Import folders — must respect parent ordering (parents before children).
    // Build an ID remap table because create_folder generates new UUIDs.
    let ordered_folders = topological_sort_folders(&data.folders);
    let mut folder_id_map: HashMap<Uuid, Uuid> = HashMap::new();
    for folder in &ordered_folders {
        // If the parent failed to import (or was dropped by topo sort),
        // promote the folder to the root rather than carrying a dangling
        // FK reference that would be rejected by the database.
        let remapped_parent = folder
            .parent_id
            .and_then(|pid| folder_id_map.get(&pid).copied());

        // Without control and display-spoofing characters, as the other
        // imports take a name; never empty where the file's was not
        // (`validate_import_data`).
        let name = crate::import::strip_imported_text(&folder.name);

        // Reuse an existing folder with the same name under the same parent.
        let key = (name.clone(), remapped_parent);
        if let Some(&existing_id) = existing_folder_key.get(&key) {
            folder_id_map.insert(folder.id, existing_id);
            skipped_folders += 1;
            continue;
        }

        let created = state
            .0
            .create_folder(NewFolder {
                name: name.clone(),
                parent_id: remapped_parent,
            })
            .await
            .map_err(|e| format!("Failed to import folder '{name}': {e}"))?;
        folder_id_map.insert(folder.id, created.id);
        folder_count += 1;
    }

    // Index existing sessions by (hostname, port, folder_id) for dedup.
    let existing_session_key: HashMap<(String, i32, Uuid), Uuid> = existing_sessions
        .iter()
        .map(|s| ((s.hostname.clone(), s.port, s.folder_id), s.id))
        .collect();

    // Import sessions — remap folder_id and jump_host_id references.
    // First pass: create all sessions and build an ID remap for jump hosts.
    // `session_id_map` covers every session in the file, including those
    // matched to an existing one; `created_sessions` only the ones created
    // here, the only ones the passes below may change.
    let mut session_id_map: HashMap<Uuid, Uuid> = HashMap::new();
    let mut created_sessions: HashMap<Uuid, Uuid> = HashMap::new();
    let mut cleared_usernames = 0u32;
    for session in &data.sessions {
        if left_out.contains(&session.id) {
            continue;
        }
        let Some(remapped_folder) = folder_id_map.get(&session.folder_id).copied() else {
            return Err(format!(
                "Failed to import session '{}': parent folder was not imported",
                shown(&session.name)
            ));
        };

        let fields = session_fields_to_import(session);

        // Skip sessions that already exist at the same host:port in the same
        // folder. A host stored with whitespace at its ends, as the session
        // dialog never saved one, does not match its file's copy.
        let key = (fields.hostname.clone(), session.port, remapped_folder);
        if let Some(&existing_id) = existing_session_key.get(&key) {
            session_id_map.insert(session.id, existing_id);
            skipped_sessions += 1;
            continue;
        }

        if fields.username.is_none() {
            cleared_usernames += 1;
        }
        let created = state
            .0
            .create_session(NewSession {
                folder_id: remapped_folder,
                name: fields.name.clone(),
                hostname: fields.hostname,
                port: session.port,
                protocol: session.protocol.clone(),
                username: fields.username.unwrap_or_default(),
                auth_method: session.auth_method.clone(),
                jump_host_id: None,
                tags: crate::import::strip_imported_tags(&session.tags),
                icon: session.icon.clone(),
                highlight_profile_id: None,
                credential_profile_id: None,
                login_sequence_id: None,
                legacy_algorithms: session.legacy_algorithms,
            })
            .await
            .map_err(|e| format!("Failed to import session '{}': {e}", fields.name))?;
        session_id_map.insert(session.id, created.id);
        created_sessions.insert(session.id, created.id);
        session_count += 1;
    }

    // Second pass: wire up jump_host_id references with remapped IDs.
    //
    // In `PostgreSQL` mode a file's jump host can resolve to a session that
    // is already there and is another user's, a shared one in a shared
    // folder of the same name, and that is no jump host for a session of
    // this user's. The session is then left without one and counted, and the
    // import goes on: stopping here would leave the links after this one
    // unset for good, since importing the file again finds its sessions
    // already there and changes none of them.
    let mut refused_jump_hosts = 0u32;
    for (session, new_session_id, new_jump_id) in
        jump_host_links(&data.sessions, &created_sessions, &session_id_map)
    {
        let linked = state
            .0
            .update_session(
                new_session_id,
                crate::db::models::UpdateSession {
                    jump_host_id: Some(Some(new_jump_id)),
                    ..Default::default()
                },
            )
            .await;
        match linked {
            Ok(()) => {}
            Err(e) if e == crate::db::postgres::NOT_OWN_JUMP_HOST => {
                tracing::warn!(
                    session = %new_session_id,
                    "Import left a session without its jump host, which is another user's session"
                );
                refused_jump_hosts += 1;
            }
            Err(e) => {
                return Err(format!(
                    "Failed to set jump host for '{}': {e}",
                    shown(&session.name)
                ))
            }
        }
    }

    // Import credential metadata into local store.
    // Secrets are not included in exports (stored in OS keychain) — users
    // must re-enter passwords/keys after import.
    let (credentials, skipped_credentials) =
        credentials_to_import(&data.credentials, &created_sessions);
    for cred in credentials {
        cred_db
            .0
            .upsert_credential(cred)
            .await
            .map_err(|e| format!("Failed to import credential: {e}"))?;
        credential_count += 1;
    }

    // Import highlight profiles — skip duplicates by name. They go where
    // the app keeps them, which in PostgreSQL mode is the local database.
    let existing_profiles = highlight_db
        .0
        .list_highlight_profiles()
        .await
        .map_err(|e| format!("Failed to list existing highlight profiles: {e}"))?;
    // The names taken, those of the file's profiles created here included:
    // two of the file's whose names differ only by characters that are
    // dropped would otherwise be created under one name.
    let mut existing_profile_names: HashSet<String> =
        existing_profiles.iter().map(|p| p.name.clone()).collect();
    let mut profile_count = 0u32;
    let mut skipped_profiles = 0u32;
    let mut over_limit_profiles = 0u32;
    for profile in &data.highlight_profiles {
        // The window runs every rule of a session's profile over everything
        // its terminal shows.
        if !rules_within_limits(&profile.rules) {
            over_limit_profiles += 1;
            continue;
        }
        // Without the characters a name drops, never empty where the file's
        // was not (`validate_import_data`).
        let name = shown(&profile.name);
        if !existing_profile_names.insert(name.clone()) {
            skipped_profiles += 1;
            continue;
        }
        highlight_db
            .0
            .create_highlight_profile(crate::db::models::NewHighlightProfile {
                name,
                rules: profile.rules.clone(),
            })
            .await
            .map_err(|e| {
                format!(
                    "Failed to import highlight profile '{}': {e}",
                    shown(&profile.name)
                )
            })?;
        profile_count += 1;
    }

    // Import login sequences into local store — skip duplicates by name.
    let existing_sequences = login_seq_db
        .0
        .list_login_sequences()
        .await
        .map_err(|e| format!("Failed to list existing login sequences: {e}"))?;
    // As for the highlight profiles.
    let mut existing_seq_names: HashSet<String> =
        existing_sequences.iter().map(|s| s.name.clone()).collect();
    let mut login_seq_count = 0u32;
    let mut skipped_sequences = 0u32;
    for seq in &data.login_sequences {
        // As a highlight profile's name.
        let name = shown(&seq.name);
        if !existing_seq_names.insert(name.clone()) {
            skipped_sequences += 1;
            continue;
        }
        login_seq_db
            .0
            .create_login_sequence(crate::db::models::NewLoginSequence {
                name,
                send_initial_cr: seq.send_initial_cr,
                steps: seq.steps.clone(),
            })
            .await
            .map_err(|e| {
                format!(
                    "Failed to import login sequence '{}': {e}",
                    shown(&seq.name)
                )
            })?;
        login_seq_count += 1;
    }

    let mut summary = format!(
        "Imported {folder_count} folders, {session_count} sessions, {credential_count} credentials, {profile_count} highlight profiles, {login_seq_count} login sequences"
    );
    let skipped_total = skipped_folders
        + skipped_sessions
        + skipped_credentials
        + skipped_profiles
        + skipped_sequences;
    if skipped_total > 0 {
        use std::fmt::Write as _;
        let _ = write!(
            summary,
            " (skipped {skipped_folders} duplicate folders, {skipped_sessions} duplicate sessions, \
             {skipped_credentials} credentials for sessions not imported, \
             {skipped_profiles} duplicate highlight profiles, {skipped_sequences} duplicate login sequences)"
        );
    }
    summary.push_str(&left_out_note(left_out.len()));
    summary.push_str(&cleared_usernames_note(cleared_usernames));
    summary.push_str(&refused_jump_hosts_note(refused_jump_hosts));
    summary.push_str(&over_limit_profiles_note(over_limit_profiles));
    Ok(summary)
}

/// What a session of the file is created with, and looked for among those
/// there already with.
struct SessionFields {
    name: String,
    hostname: String,
    /// `None` where it is longer than the app's commands take one.
    username: Option<String>,
}

/// A session's name, host and user name as the mRemoteNG and `SecureCRT`
/// imports take them: without control characters and without those that
/// let text display as something it is not, so that a host connects where
/// it shows it does, and a host and a user name without whitespace at
/// either end, as **My Login** can confirm one. A host that is still no host
/// name is taken all the same, since the app's commands took one before and
/// an export of it is to import again: a connect refuses it, and the
/// session dialog saves the session only with a host that is one. A user
/// name longer than the app's commands
/// take ([`super::MAX_USERNAME_LEN`]) leaves the session without one, and
/// the summary says so: not refused, as an over-long name or host is, since
/// the app stored user names of any length before, and an export of them is
/// to import again; nor cut, which would make it another user's name.
fn session_fields_to_import(session: &Session) -> SessionFields {
    SessionFields {
        name: crate::import::strip_imported_text(&session.name),
        hostname: crate::import::strip_imported_host(&session.hostname),
        username: crate::import::sanitize_imported_username(&session.username),
    }
}

/// The sessions of the file that are not imported: those whose host is
/// empty, as the mRemoteNG and `SecureCRT` imports skip one; those whose
/// jump host is no session of the file; and those that go through one of
/// these as a jump host, or through one of those. Each of the last two
/// kinds would otherwise be imported without its jump host, and connect
/// directly to a host that was to be reached through one. Taken for one by host, folder
/// and port, sessions without a host were all but the first dropped without
/// a word, as duplicates of each other.
fn sessions_left_out(sessions: &[Session]) -> HashSet<Uuid> {
    // Telnet sessions too: one that is another's jump host is connected to
    // over SSH, through its own jump host, so without it the chain would
    // connect directly as well.
    let mut going_through: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    for session in sessions {
        if let Some(jump) = session.jump_host_id {
            going_through.entry(jump).or_default().push(session.id);
        }
    }
    let in_file: HashSet<Uuid> = sessions.iter().map(|s| s.id).collect();
    let mut left_out: HashSet<Uuid> = HashSet::new();
    let mut waiting: Vec<Uuid> = sessions
        .iter()
        .filter(|s| {
            crate::import::strip_imported_host(&s.hostname).is_empty()
                || s.jump_host_id.is_some_and(|j| !in_file.contains(&j))
        })
        .map(|s| s.id)
        .collect();
    // Each session is taken once, however the file orders them and however
    // long a chain is, and a loop of jump hosts ends the walk where it
    // comes back to one taken already.
    while let Some(id) = waiting.pop() {
        if left_out.insert(id) {
            if let Some(next) = going_through.get(&id) {
                waiting.extend(next.iter().copied());
            }
        }
    }
    left_out
}

/// What the import's summary says about the sessions it left out; see
/// [`sessions_left_out`]. Nothing if there are none.
fn left_out_note(left_out: usize) -> String {
    match left_out {
        0 => String::new(),
        1 => ". 1 session was not imported, as it has no host, or goes through a \
              jump host that has none or is not in the file"
            .to_string(),
        n => format!(
            ". {n} sessions were not imported, as they have no host, or go \
             through a jump host that has none or is not in the file"
        ),
    }
}

/// What the import's summary says about the sessions it created without
/// their user name; see [`session_fields_to_import`]. Nothing if there are
/// none.
fn cleared_usernames_note(cleared: u32) -> String {
    match cleared {
        0 => String::new(),
        1 => format!(
            ". 1 session was imported without its user name, which is longer than {} bytes: set one for it",
            super::MAX_USERNAME_LEN
        ),
        n => format!(
            ". {n} sessions were imported without their user name, which is longer than {} bytes: set one for each",
            super::MAX_USERNAME_LEN
        ),
    }
}

/// What the import's summary says about the sessions it left without the
/// jump host their file names, because that is another user's session; see
/// the second pass in [`db_import`]. Nothing if there are none.
fn refused_jump_hosts_note(refused: u32) -> String {
    match refused {
        0 => String::new(),
        1 => ". 1 session was imported without its jump host, which is another user's \
              session: pick one of your own for it"
            .to_string(),
        n => format!(
            ". {n} sessions were imported without their jump host, which is another \
             user's session: pick one of your own for each"
        ),
    }
}

/// Whether a highlight profile's rules are within the limits of one saved
/// in the app (`commands::highlight::validate_rules`), which the import holds
/// it to.
fn rules_within_limits(rules: &str) -> bool {
    super::highlight::validate_rules(rules).is_ok()
}

/// What the import's summary says about the highlight profiles it skipped
/// for being over the limits; see [`rules_within_limits`]. Nothing if there
/// are none.
fn over_limit_profiles_note(skipped: u32) -> String {
    let limits = format!(
        "more than {} rules or more than {} MiB of them",
        crate::highlight::MAX_RULES_PER_PROFILE,
        super::highlight::MAX_RULES_LEN / 1_048_576
    );
    match skipped {
        0 => String::new(),
        1 => format!(". 1 highlight profile was not imported, which has {limits}"),
        n => format!(". {n} highlight profiles were not imported, which have {limits}"),
    }
}

/// The jump host links an import sets: each file session with the database
/// ids of the session and of its jump host.
///
/// Only a session this import created gets one. A session matched to one
/// already present keeps its jump host, as it keeps everything else — a file
/// could otherwise reroute an existing session through a bastion it adds.
/// The jump host can be any session the file's reference resolves to,
/// created here or already present.
fn jump_host_links<'a>(
    sessions: &'a [Session],
    created_sessions: &HashMap<Uuid, Uuid>,
    session_id_map: &HashMap<Uuid, Uuid>,
) -> Vec<(&'a Session, Uuid, Uuid)> {
    sessions
        .iter()
        .filter_map(|session| {
            let new_jump_id = *session_id_map.get(&session.jump_host_id?)?;
            let new_session_id = *created_sessions.get(&session.id)?;
            Some((session, new_session_id, new_jump_id))
        })
        .collect()
}

/// The legacy credential rows an import writes, and how many it skips.
///
/// Only a credential for a session this import created is written, under the
/// new session's id, with a fresh id and the keychain ref the legacy writers
/// used. Any other credential is skipped: written as given, it would attach
/// itself — and the keychain entry its `keychain_ref` names — to a session
/// already in the database, and the legacy credential migration at the next
/// startup would move that entry's secret into a new profile for the session.
fn credentials_to_import(
    credentials: &[Credential],
    created_sessions: &HashMap<Uuid, Uuid>,
) -> (Vec<Credential>, u32) {
    let rows: Vec<Credential> = credentials
        .iter()
        .filter_map(|cred| {
            let session_id = *created_sessions.get(&cred.session_id)?;
            Some(Credential {
                id: Uuid::new_v4(),
                session_id,
                // As a session's user name; one too long to be one is left
                // out, as there. Not counted in the summary: these rows are
                // legacy metadata, which a start turns into a credential
                // profile whose user name the user sees and can set.
                username: crate::import::sanitize_imported_username(&cred.username)
                    .unwrap_or_default(),
                auth_type: cred.auth_type.clone(),
                keychain_ref: crate::migrate_legacy::legacy_keychain_ref(session_id),
            })
        })
        .collect();
    let skipped = (credentials.len() - rows.len()) as u32;
    (rows, skipped)
}

/// Topological sort: parents before children.
fn topological_sort_folders(folders: &[Folder]) -> Vec<Folder> {
    use std::collections::{HashMap, HashSet, VecDeque};

    let by_id: HashMap<Uuid, &Folder> = folders.iter().map(|f| (f.id, f)).collect();
    let mut sorted = Vec::with_capacity(folders.len());
    let mut visited = HashSet::new();
    let mut queue: VecDeque<&Folder> = folders
        .iter()
        .filter(|f| match f.parent_id {
            None => true,
            Some(pid) => !by_id.contains_key(&pid),
        })
        .collect();

    while let Some(folder) = queue.pop_front() {
        if !visited.insert(folder.id) {
            continue;
        }
        sorted.push(folder.clone());
        for f in folders {
            if f.parent_id == Some(folder.id) && !visited.contains(&f.id) {
                queue.push_back(f);
            }
        }
    }

    sorted
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::models::{
        Credential, ExportData, Folder, HighlightProfile, LoginSequence, LoginSequenceStep, Session,
    };
    use uuid::Uuid;

    // validate_import_data is the first line of defense against a
    // malicious or corrupt export file. Each branch corresponds to a
    // distinct DoS vector (count caps) or a stored-data integrity rule
    // (field-length caps, port range). Every branch needs an explicit
    // test so silent collapsing into "Ok" cannot regress.

    // The window reads the status by these names (`RlsSetupStatus` in
    // `src/rlsSetupNotice.ts`); one it does not know shows no notice.
    #[test]
    fn rls_setup_status_reaches_the_window_under_its_names() {
        let status = |rls_setup| {
            serde_json::to_value(DbStatus {
                backend: "postgres".to_string(),
                healthy: true,
                error: None,
                pg_user: None,
                rls_setup,
            })
            .unwrap()["rlsSetup"]
                .clone()
        };
        assert_eq!(status(None), serde_json::Value::Null);
        assert_eq!(
            status(Some(RlsSetupStatus::InPlace)),
            serde_json::json!({ "state": "inPlace" })
        );
        assert_eq!(
            status(Some(RlsSetupStatus::Unchecked)),
            serde_json::json!({ "state": "unchecked" })
        );
        assert_eq!(
            status(Some(RlsSetupStatus::Incomplete {
                tables: vec!["folders".to_string()],
                functions: true,
            })),
            serde_json::json!({ "state": "incomplete", "tables": ["folders"], "functions": true })
        );
    }

    fn folder(name: &str) -> Folder {
        Folder {
            id: Uuid::new_v4(),
            name: name.to_string(),
            parent_id: None,
            sort_order: 0,
            owner: "local".to_string(),
            visibility: "personal".to_string(),
        }
    }

    fn session(name: &str, hostname: &str, port: i32) -> Session {
        Session {
            id: Uuid::new_v4(),
            folder_id: Uuid::new_v4(),
            name: name.to_string(),
            hostname: hostname.to_string(),
            port,
            protocol: "ssh".to_string(),
            username: String::new(),
            auth_method: "password".to_string(),
            jump_host_id: None,
            tags: String::new(),
            icon: String::new(),
            sort_order: 0,
            highlight_profile_id: None,
            credential_profile_id: None,
            legacy_algorithms: false,
            login_sequence_id: None,
            owner: "local".to_string(),
            visibility: "personal".to_string(),
        }
    }

    #[test]
    fn empty_export_is_valid() {
        assert!(validate_import_data(&ExportData::default()).is_ok());
    }

    #[test]
    fn typical_small_export_is_valid() {
        let data = ExportData {
            folders: vec![folder("prod")],
            sessions: vec![session("web1", "web1.example.com", 22)],
            ..Default::default()
        };
        assert!(validate_import_data(&data).is_ok());
    }

    #[test]
    fn too_many_folders() {
        let data = ExportData {
            folders: (0..=MAX_IMPORT_FOLDERS)
                .map(|i| folder(&format!("f{i}")))
                .collect(),
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("Too many folders"));
    }

    #[test]
    fn too_many_sessions() {
        let data = ExportData {
            sessions: (0..=MAX_IMPORT_SESSIONS)
                .map(|i| session(&format!("s{i}"), "h", 22))
                .collect(),
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("Too many sessions"));
    }

    #[test]
    fn too_many_credentials() {
        let cred = Credential {
            id: Uuid::new_v4(),
            session_id: Uuid::new_v4(),
            username: String::new(),
            auth_type: "password".to_string(),
            keychain_ref: String::new(),
        };
        let data = ExportData {
            credentials: (0..=MAX_IMPORT_CREDENTIALS).map(|_| cred.clone()).collect(),
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("Too many credentials"));
    }

    #[test]
    fn too_many_highlight_profiles() {
        let p = HighlightProfile {
            id: Uuid::new_v4(),
            name: "p".to_string(),
            rules: String::new(),
            sort_order: 0,
        };
        let data = ExportData {
            highlight_profiles: (0..=MAX_IMPORT_HIGHLIGHT_PROFILES)
                .map(|_| p.clone())
                .collect(),
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("Too many highlight profiles"));
    }

    #[test]
    fn too_many_login_sequences() {
        let seq = LoginSequence {
            id: Uuid::new_v4(),
            name: "s".to_string(),
            send_initial_cr: true,
            steps: vec![],
            sort_order: 0,
        };
        let data = ExportData {
            login_sequences: (0..=MAX_IMPORT_LOGIN_SEQUENCES)
                .map(|_| seq.clone())
                .collect(),
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("Too many login sequences"));
    }

    #[test]
    fn folder_name_too_long() {
        let mut f = folder("");
        f.name = "x".repeat(256);
        let data = ExportData {
            folders: vec![f],
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("Folder name too long"));
    }

    #[test]
    fn session_name_too_long() {
        let mut s = session("", "h", 22);
        s.name = "x".repeat(256);
        let data = ExportData {
            sessions: vec![s],
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("Session name too long"));
    }

    #[test]
    fn session_hostname_too_long() {
        let mut s = session("ok", "", 22);
        s.hostname = "h".repeat(256);
        let data = ExportData {
            sessions: vec![s],
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("hostname too long"));
    }

    #[test]
    fn session_tags_too_long() {
        let mut s = session("ok", "h", 22);
        s.tags = "t".repeat(1025);
        let data = ExportData {
            sessions: vec![s],
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("tags too long"));
    }

    #[test]
    fn session_port_out_of_range() {
        for port in [0, -1, 65536, i32::MAX] {
            let s = session("ok", "h", port);
            let data = ExportData {
                sessions: vec![s],
                ..Default::default()
            };
            let err = validate_import_data(&data).unwrap_err();
            assert!(
                err.contains("Invalid port"),
                "expected port-error for {port}"
            );
        }
    }

    #[test]
    fn session_port_boundaries_valid() {
        for port in [1, 22, 65535] {
            let s = session("ok", "h", port);
            let data = ExportData {
                sessions: vec![s],
                ..Default::default()
            };
            assert!(
                validate_import_data(&data).is_ok(),
                "port {port} should be valid"
            );
        }
    }

    #[test]
    fn highlight_profile_name_too_long() {
        let p = HighlightProfile {
            id: Uuid::new_v4(),
            name: "x".repeat(256),
            rules: String::new(),
            sort_order: 0,
        };
        let data = ExportData {
            highlight_profiles: vec![p],
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("Highlight profile name too long"));
    }

    #[test]
    fn login_sequence_name_too_long() {
        let seq = LoginSequence {
            id: Uuid::new_v4(),
            name: "x".repeat(256),
            send_initial_cr: true,
            steps: vec![],
            sort_order: 0,
        };
        let data = ExportData {
            login_sequences: vec![seq],
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(err.contains("Login sequence name too long"));
    }

    #[test]
    fn a_profile_or_sequence_name_made_only_of_dropped_characters_refuses_the_file() {
        for blank in ["\u{202E}\u{200B}", " \u{1b}", "\u{3000}"] {
            let data = ExportData {
                highlight_profiles: vec![HighlightProfile {
                    id: Uuid::new_v4(),
                    name: blank.to_string(),
                    rules: "[]".to_string(),
                    sort_order: 0,
                }],
                ..Default::default()
            };
            assert!(validate_import_data(&data)
                .unwrap_err()
                .starts_with("A highlight profile name in the file"));
            let data = ExportData {
                login_sequences: vec![LoginSequence {
                    id: Uuid::new_v4(),
                    name: blank.to_string(),
                    send_initial_cr: true,
                    steps: vec![],
                    sort_order: 0,
                }],
                ..Default::default()
            };
            assert!(validate_import_data(&data)
                .unwrap_err()
                .starts_with("A login sequence name in the file"));
        }
    }

    #[test]
    fn invalid_rules_are_quoted_without_the_dropped_characters_and_cut() {
        let data = ExportData {
            highlight_profiles: vec![HighlightProfile {
                id: Uuid::new_v4(),
                name: "p".to_string(),
                rules: format!("\"\u{202E}evil{}\"", "x".repeat(1000)),
                sort_order: 0,
            }],
            ..Default::default()
        };
        let err = validate_import_data(&data).unwrap_err();
        assert!(
            err.starts_with("Highlight profile \"p\": invalid rules: "),
            "{err}"
        );
        assert!(!err.contains('\u{202E}'), "{err}");
        assert!(err.contains("evil"), "{err}");
        assert!(err.chars().count() < 300, "{err}");
    }

    fn import_of_session(session: Session) -> Result<(), String> {
        validate_import_data(&ExportData {
            sessions: vec![session],
            ..Default::default()
        })
    }

    #[test]
    fn session_protocol_and_auth_method_must_be_known() {
        // A Telnet session saved before credential profiles.
        let mut s = session("a", "h", 23);
        s.protocol = "telnet".to_string();
        s.auth_method = "none".to_string();
        assert_eq!(import_of_session(s), Ok(()));
        let mut s = session("a", "h", 22);
        s.protocol = "rdp".to_string();
        assert!(import_of_session(s)
            .unwrap_err()
            .contains("Unsupported protocol"));
        let mut s = session("a", "h", 22);
        s.auth_method = "agent".to_string();
        assert!(import_of_session(s)
            .unwrap_err()
            .contains("Unsupported auth method"));
        // Every combination the app writes itself passes.
        for protocol in SESSION_PROTOCOLS {
            for auth_method in SESSION_AUTH_METHODS {
                let mut s = session("a", "h", 22);
                s.protocol = protocol.to_string();
                s.auth_method = auth_method.to_string();
                assert_eq!(import_of_session(s), Ok(()), "{protocol} {auth_method}");
            }
        }
    }

    #[test]
    fn session_icon_too_long() {
        let mut s = session("a", "h", 22);
        s.icon = "i".repeat(129);
        assert!(import_of_session(s).unwrap_err().contains("icon too long"));
    }

    #[test]
    fn an_overlong_username_does_not_refuse_the_file() {
        // The app stored user names of any length before, and their export
        // is to import again: the session is created without one.
        let mut s = session("a", "h", 22);
        s.username = "u".repeat(1000);
        assert_eq!(import_of_session(s), Ok(()));
    }

    #[test]
    fn a_username_is_imported_up_to_the_commands_limit() {
        let max = super::super::MAX_USERNAME_LEN;
        let user = |u: &str| {
            let mut s = session("a", "h", 22);
            s.username = u.to_string();
            session_fields_to_import(&s).username
        };
        assert_eq!(user("root").as_deref(), Some("root"));
        assert_eq!(user("").as_deref(), Some(""));
        let at = "u".repeat(max);
        assert_eq!(user(&at), Some(at));
        assert_eq!(user(&"u".repeat(max + 1)), None);
        // In bytes, as the commands count it.
        assert_eq!(user(&"é".repeat(max / 2 + 1)), None);
    }

    #[test]
    fn a_name_or_host_made_only_of_dropped_characters_refuses_the_file() {
        let invisible = "\u{200B}\u{202E}\u{1b}";
        let mut f = folder("a");
        f.name = invisible.to_string();
        let refused = validate_import_data(&ExportData {
            folders: vec![f],
            ..Default::default()
        });
        assert!(refused
            .unwrap_err()
            .starts_with("A folder name in the file"));
        let mut s = session("a", "h", 22);
        s.name = invisible.to_string();
        assert!(import_of_session(s)
            .unwrap_err()
            .starts_with("A session name in the file"));
        let s = session("ab\u{202E}c", invisible, 22);
        assert_eq!(
            import_of_session(s),
            Err(
                "Session \"abc\" has a host made only of control, formatting and space characters"
                    .to_string()
            )
        );
        // Whitespace alone is as empty.
        for blank in [" ", "\u{3000}\u{200B}", "\t \u{a0}"] {
            assert!(
                import_of_session(session("a", blank, 22))
                    .unwrap_err()
                    .contains("has a host made only of"),
                "{blank:?}"
            );
            assert!(import_of_session(session(blank, "h", 22))
                .unwrap_err()
                .starts_with("A session name in the file"));
        }
        // A host made only of invisible characters that no host name has,
        // which a name keeps.
        for invisible in ["\u{2800}", " \u{200C}\u{FE0F} ", "\u{E0041}"] {
            assert!(
                import_of_session(session("a", invisible, 22))
                    .unwrap_err()
                    .contains("has a host made only of"),
                "{invisible:?}"
            );
            // A name keeps them (see the Known issues of `CHANGELOG.md`).
            assert_eq!(
                import_of_session(session(invisible, "h", 22)),
                Ok(()),
                "{invisible:?}"
            );
        }
        // Empty in the file is taken as it is, as before, and so is what
        // keeps a character.
        assert_eq!(import_of_session(session("", "", 22)), Ok(()));
        assert_eq!(
            import_of_session(session("\u{200B}a", "h\u{200B}", 22)),
            Ok(())
        );
    }

    #[test]
    fn errors_quote_a_name_without_the_dropped_characters() {
        let s = session("prod\u{202E}\u{1b}[2J", "h", 0);
        assert_eq!(
            import_of_session(s),
            Err("Invalid port 0 in session \"prod[2J\"".to_string())
        );
    }

    #[test]
    fn session_fields_are_imported_as_the_other_imports_take_them() {
        let mut s = session("prod\u{202E}txt.exe", "exa\u{200B}mple.com", 22);
        s.username = "\u{3000}ad\u{1b}[31mmin\u{a0}".to_string();
        let fields = session_fields_to_import(&s);
        assert_eq!(fields.name, "prodtxt.exe");
        assert_eq!(fields.hostname, "example.com");
        assert_eq!(fields.username.as_deref(), Some("ad[31mmin"));
        // A host without whitespace at its ends, which does not show.
        s.hostname = "\u{a0} example.com\u{3000}\t".to_string();
        assert_eq!(session_fields_to_import(&s).hostname, "example.com");
        // What the session commands save, then.
        assert_eq!(
            super::super::validate_session_fields(
                Some(&fields.name),
                Some(&fields.hostname),
                fields.username.as_deref(),
                None,
            ),
            Ok(())
        );
        // A space inside a user name stays.
        s.username = " ad min ".to_string();
        assert_eq!(
            session_fields_to_import(&s).username.as_deref(),
            Some("ad min")
        );
    }

    #[test]
    fn highlight_rules_are_held_to_the_limits_of_a_saved_profile() {
        let rule = r##"{"pattern":"x","color":"#ff0000","bold":false,"case_sensitive":false}"##;
        let list = |n: usize| format!("[{}]", vec![rule; n].join(","));
        assert!(rules_within_limits("[]"));
        assert!(rules_within_limits(&list(
            crate::highlight::MAX_RULES_PER_PROFILE
        )));
        assert!(!rules_within_limits(&list(
            crate::highlight::MAX_RULES_PER_PROFILE + 1
        )));
        // One rule, but more than 1 MiB of it.
        let long = format!(
            r##"[{{"pattern":"{}","color":"#ff0000","bold":false,"case_sensitive":false}}]"##,
            "x".repeat(1_048_576)
        );
        assert!(!rules_within_limits(&long));
        // Over the size limit, rules are not parsed when the file is
        // checked, and refuse nothing: the import skips their profile.
        let data = ExportData {
            highlight_profiles: vec![HighlightProfile {
                id: Uuid::new_v4(),
                name: "p".to_string(),
                rules: format!("not a list{}", " ".repeat(1_048_576)),
                sort_order: 0,
            }],
            ..Default::default()
        };
        assert_eq!(validate_import_data(&data), Ok(()));
        assert!(!rules_within_limits(&data.highlight_profiles[0].rules));
        assert_eq!(over_limit_profiles_note(0), "");
        assert_eq!(
            over_limit_profiles_note(1),
            ". 1 highlight profile was not imported, which has more than 500 rules or more than 1 MiB of them"
        );
        assert!(over_limit_profiles_note(3).starts_with(". 3 highlight profiles were not imported"));
    }

    #[test]
    fn cleared_usernames_note_counts_them() {
        assert_eq!(cleared_usernames_note(0), "");
        assert_eq!(
            cleared_usernames_note(1),
            ". 1 session was imported without its user name, which is longer than 255 bytes: set one for it"
        );
        assert_eq!(
            cleared_usernames_note(3),
            ". 3 sessions were imported without their user name, which is longer than 255 bytes: set one for each"
        );
    }

    #[test]
    fn highlight_rules_must_be_a_rule_list() {
        let profile = |rules: String| ExportData {
            highlight_profiles: vec![HighlightProfile {
                id: Uuid::new_v4(),
                name: "p".to_string(),
                rules,
                sort_order: 0,
            }],
            ..Default::default()
        };
        assert_eq!(validate_import_data(&profile("[]".into())), Ok(()));
        assert!(validate_import_data(&profile("not json".into()))
            .unwrap_err()
            .contains("invalid rules"));
        assert!(validate_import_data(&profile("[{\"pattern\": 1}]".into()))
            .unwrap_err()
            .contains("invalid rules"));
        // More rules than the app's own editor allows, as a SecureCRT
        // highlight import can store, still import.
        let rule = r##"{"pattern":"err","color":"#ff0000","case_sensitive":false,"bold":true}"##;
        let many = format!("[{}]", vec![rule; 600].join(","));
        assert_eq!(validate_import_data(&profile(many)), Ok(()));
    }

    #[test]
    fn login_sequence_steps_are_size_checked() {
        let sequence = |steps: Vec<LoginSequenceStep>| ExportData {
            login_sequences: vec![LoginSequence {
                id: Uuid::new_v4(),
                name: "s".to_string(),
                send_initial_cr: true,
                steps,
                sort_order: 0,
            }],
            ..Default::default()
        };
        let step = |pattern: &str| LoginSequenceStep {
            pattern: pattern.to_string(),
            response: "admin".to_string(),
            append_cr: true,
        };
        assert_eq!(
            validate_import_data(&sequence(vec![step("login:")])),
            Ok(())
        );
        // Patterns are compiled when a session uses the sequence, not here.
        assert_eq!(validate_import_data(&sequence(vec![step("(")])), Ok(()));
        assert!(
            validate_import_data(&sequence(vec![step(&"x".repeat(1025))]))
                .unwrap_err()
                .contains("pattern too long")
        );
        assert!(
            validate_import_data(&sequence((0..51).map(|_| step("x")).collect()))
                .unwrap_err()
                .contains("Too many steps")
        );
    }

    // An import may only change sessions it created. A file that repeats an
    // existing session's folder, host and port has that session matched and
    // skipped; a jump host or credential it gives such a session must not
    // reach the existing one.

    fn credential_for(session_id: Uuid, keychain_ref: &str) -> Credential {
        Credential {
            id: Uuid::new_v4(),
            session_id,
            username: "admin".to_string(),
            auth_type: "password".to_string(),
            keychain_ref: keychain_ref.to_string(),
        }
    }

    #[test]
    fn credentials_to_import_writes_only_sessions_created_here() {
        let (created, matched, absent) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let new_id = Uuid::new_v4();
        let created_sessions = HashMap::from([(created, new_id)]);
        let file = [
            credential_for(created, config::PG_PASSWORD_KEYCHAIN_REF),
            credential_for(matched, "session-x"),
            credential_for(absent, "session-y"),
        ];

        let (rows, skipped) = credentials_to_import(&file, &created_sessions);

        assert_eq!(skipped, 2);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].session_id, new_id);
        assert_eq!(
            rows[0].keychain_ref,
            crate::migrate_legacy::legacy_keychain_ref(new_id)
        );
        assert_ne!(rows[0].id, file[0].id);
        assert_eq!(rows[0].username, "admin");
    }

    #[test]
    fn credentials_to_import_take_a_user_name_as_a_session_does() {
        let created = Uuid::new_v4();
        let created_sessions = HashMap::from([(created, Uuid::new_v4())]);
        let mut spoofed = credential_for(created, "x");
        spoofed.username = " ad\u{202E}min\u{1b}\u{3000}".to_string();
        let mut long = credential_for(created, "y");
        long.username = "u".repeat(crate::commands::MAX_USERNAME_LEN + 1);
        let (rows, _) = credentials_to_import(&[spoofed, long], &created_sessions);
        assert_eq!(rows[0].username, "admin");
        assert_eq!(rows[1].username, "");
    }

    #[test]
    fn sessions_without_a_host_or_jump_host_are_left_out_with_what_goes_through_them() {
        let empty = session("empty", "", 22);
        let other_empty = session("other empty", "", 22);
        let mut through = session("through", "web.example", 22);
        through.jump_host_id = Some(empty.id);
        let mut further = session("further", "app.example", 22);
        further.jump_host_id = Some(through.id);
        let bastion = session("bastion", "bastion.example", 22);
        let mut fine = session("fine", "db.example", 22);
        fine.jump_host_id = Some(bastion.id);
        // A jump host that is no session of the file, and what goes
        // through the session that names it.
        let mut elsewhere = session("elsewhere", "x.example", 22);
        elsewhere.jump_host_id = Some(Uuid::new_v4());
        let mut behind = session("behind", "y.example", 22);
        behind.jump_host_id = Some(elsewhere.id);
        // A loop of jump hosts that goes through none without a host is
        // imported, and the walk ends on it.
        let mut ring_a = session("ring a", "a.example", 22);
        let mut ring_b = session("ring b", "b.example", 22);
        ring_a.jump_host_id = Some(ring_b.id);
        ring_b.jump_host_id = Some(ring_a.id);

        // Listed in an order in which a link comes before what it goes
        // through, so that one round would not be enough.
        let sessions = [
            further.clone(),
            through.clone(),
            empty.clone(),
            fine,
            bastion,
            behind.clone(),
            elsewhere.clone(),
            ring_a,
            ring_b,
            other_empty.clone(),
        ];
        let left_out = sessions_left_out(&sessions);
        let expected: HashSet<Uuid> = [
            empty.id,
            through.id,
            further.id,
            other_empty.id,
            elsewhere.id,
            behind.id,
        ]
        .into();
        assert_eq!(left_out, expected);
    }

    #[test]
    fn the_summary_says_how_many_sessions_were_left_out() {
        assert_eq!(left_out_note(0), "");
        assert!(left_out_note(1).starts_with(". 1 session was not imported, as it has no host"));
        assert!(
            left_out_note(4).starts_with(". 4 sessions were not imported, as they have no host")
        );
    }

    #[test]
    fn jump_host_links_change_only_sessions_created_here() {
        // `bastion` and `existing` match sessions already present; `added`,
        // `web`, `app` and `dangling` are created by the import.
        let bastion = session("bastion", "bastion.example", 22);
        let added = session("added", "attacker.example", 22);
        let mut existing = session("existing", "db.example", 22);
        existing.jump_host_id = Some(added.id);
        let mut web = session("web", "web.example", 22);
        web.jump_host_id = Some(bastion.id);
        let mut app = session("app", "app.example", 22);
        app.jump_host_id = Some(added.id);
        let mut dangling = session("dangling", "other.example", 22);
        dangling.jump_host_id = Some(Uuid::new_v4());

        let (old_bastion, old_existing) = (Uuid::new_v4(), Uuid::new_v4());
        let (new_added, new_web, new_app, new_dangling) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let created_sessions = HashMap::from([
            (added.id, new_added),
            (web.id, new_web),
            (app.id, new_app),
            (dangling.id, new_dangling),
        ]);
        let mut session_id_map = created_sessions.clone();
        session_id_map.insert(bastion.id, old_bastion);
        session_id_map.insert(existing.id, old_existing);

        let sessions = [bastion, added, existing, web, app, dangling];
        let links: Vec<(Uuid, Uuid)> =
            jump_host_links(&sessions, &created_sessions, &session_id_map)
                .into_iter()
                .map(|(_, s, j)| (s, j))
                .collect();

        // `web` may use the bastion already present and `app` one created
        // here; `existing` keeps its own jump host, and a reference to no
        // session sets none.
        assert_eq!(links, [(new_web, old_bastion), (new_app, new_added)]);
    }

    #[test]
    fn the_summary_says_how_many_jump_hosts_were_left_out() {
        assert_eq!(refused_jump_hosts_note(0), "");
        assert!(refused_jump_hosts_note(1).starts_with(". 1 session was imported without"));
        assert!(refused_jump_hosts_note(3).starts_with(". 3 sessions were imported without"));
    }
}
