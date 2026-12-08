use async_trait::async_trait;
use sqlx::sqlite::SqliteRow;
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use super::models::{
    Credential, CredentialProfile, DataFingerprint, Folder, HighlightProfile, LoginSequence,
    LoginSequenceStep, NewCredentialProfile, NewFolder, NewHighlightProfile, NewLoginSequence,
    NewSession, Session, UpdateCredentialProfile, UpdateHighlightProfile, UpdateLoginSequence,
    UpdateSession,
};
use super::update_builder::{BindVal, Dialect, SessionColumn, UpdateBuilder};
use super::{
    cmp_hostname, first_of_each, BulkSessionEdit, DatabaseProvider, DbResult, INTO_ITSELF,
};

pub struct SqliteProvider {
    pool: SqlitePool,
}

impl SqliteProvider {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

fn parse_uuid(s: &str) -> DbResult<Uuid> {
    Uuid::parse_str(s).map_err(|e| format!("Invalid UUID '{s}': {e}"))
}

/// The `id` column of `rows`, as IDs; one that does not read as one is left
/// out.
fn ids_of(rows: &[SqliteRow]) -> Vec<Uuid> {
    rows.iter()
        .filter_map(|row| Uuid::parse_str(row.get("id")).ok())
        .collect()
}

/// The statement of [`number_folders`]: one statement for the whole list,
/// as in `PostgreSQL`. The list is bound as a JSON array, and `json_each`
/// gives each ID its place in it, from 0. A statement for each ID made a
/// reorder as many statements long as the list it was given, with the
/// database's write lock held throughout.
const NUMBER_FOLDERS: &str = "UPDATE folders SET sort_order = o.key \
     FROM json_each(?1) AS o \
     WHERE folders.id = o.value AND folders.parent_id IS ?2";

/// As [`NUMBER_FOLDERS`], for sessions.
const NUMBER_SESSIONS: &str = "UPDATE sessions SET sort_order = o.key \
     FROM json_each(?1) AS o \
     WHERE sessions.id = o.value AND sessions.folder_id = ?2";

/// The statement of [`SqliteProvider::move_folder`]: the folder `?1` to the
/// end of the folders in `?2` (`NULL`: the top level), unless `?1` is `?2`
/// or one of the folders above it. The look up the tree and the move are one
/// statement, and so one write: a look that came before the move, as it did,
/// let two moves at the same moment each pass on the tree as it was before
/// the other, and so put two folders each below the other. `UNION` ends the
/// look on a ring above `?2`, which statements past the app can leave.
const MOVE_FOLDER: &str = "WITH RECURSIVE above(id) AS ( \
         SELECT ?2 WHERE ?2 IS NOT NULL \
         UNION \
         SELECT f.parent_id FROM folders f JOIN above ON f.id = above.id \
         WHERE f.parent_id IS NOT NULL) \
     UPDATE folders SET parent_id = ?2, \
         sort_order = (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM folders \
                       WHERE parent_id IS ?2) \
     WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM above WHERE above.id = ?1)";

/// `ids`, each where it comes first, as the JSON array that
/// [`NUMBER_FOLDERS`] and [`NUMBER_SESSIONS`] take.
fn id_array(ids: &[String]) -> DbResult<String> {
    serde_json::to_string(&first_of_each(ids)).map_err(|e| format!("Failed to list IDs: {e}"))
}

/// Number the folders in `parent` (`None`: the top level) by their place in
/// `ids`; an ID that is not one of them numbers nothing.
async fn number_folders(
    conn: &mut sqlx::SqliteConnection,
    parent: Option<&str>,
    ids: &[String],
) -> DbResult<()> {
    sqlx::query(NUMBER_FOLDERS)
        .bind(id_array(ids)?)
        .bind(parent)
        .execute(&mut *conn)
        .await
        .map_err(|e| format!("Failed to reorder folders: {e}"))?;
    Ok(())
}

/// As [`number_folders`], for the sessions in `folder`.
async fn number_sessions(
    conn: &mut sqlx::SqliteConnection,
    folder: &str,
    ids: &[String],
) -> DbResult<()> {
    sqlx::query(NUMBER_SESSIONS)
        .bind(id_array(ids)?)
        .bind(folder)
        .execute(&mut *conn)
        .await
        .map_err(|e| format!("Failed to reorder sessions: {e}"))?;
    Ok(())
}

fn parse_optional_uuid(s: Option<&str>) -> DbResult<Option<Uuid>> {
    match s {
        Some(v) => Ok(Some(parse_uuid(v)?)),
        None => Ok(None),
    }
}

fn row_to_folder(row: &SqliteRow) -> DbResult<Folder> {
    Ok(Folder {
        id: parse_uuid(row.get("id"))?,
        name: row.get("name"),
        parent_id: parse_optional_uuid(row.get("parent_id"))?,
        sort_order: row.get("sort_order"),
        owner: row.get("owner"),
        visibility: row.get("visibility"),
    })
}

fn row_to_session(row: &SqliteRow) -> DbResult<Session> {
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
        legacy_algorithms: row.get::<i64, _>("legacy_algorithms") != 0,
        login_sequence_id: parse_optional_uuid(row.get("login_sequence_id"))?,
        owner: row.get("owner"),
        visibility: row.get("visibility"),
    })
}

fn row_to_credential_profile(row: &SqliteRow) -> DbResult<CredentialProfile> {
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

fn row_to_highlight_profile(row: &SqliteRow) -> DbResult<HighlightProfile> {
    Ok(HighlightProfile {
        id: parse_uuid(row.get("id"))?,
        name: row.get("name"),
        rules: row.get("rules"),
        sort_order: row.get("sort_order"),
    })
}

fn row_to_login_sequence(row: &SqliteRow) -> DbResult<LoginSequence> {
    let steps_json: String = row.get("steps");
    let steps: Vec<LoginSequenceStep> = serde_json::from_str(&steps_json)
        .map_err(|e| format!("Failed to parse login sequence steps: {e}"))?;
    Ok(LoginSequence {
        id: parse_uuid(row.get("id"))?,
        name: row.get("name"),
        send_initial_cr: row.get::<i64, _>("send_initial_cr") != 0,
        steps,
        sort_order: row.get("sort_order"),
    })
}

fn row_to_credential(row: &SqliteRow) -> DbResult<Credential> {
    Ok(Credential {
        id: parse_uuid(row.get("id"))?,
        session_id: parse_uuid(row.get("session_id"))?,
        username: row.get("username"),
        auth_type: row.get("auth_type"),
        keychain_ref: row.get("keychain_ref"),
    })
}

#[async_trait]
impl DatabaseProvider for SqliteProvider {
    // ── Folders ──────────────────────────────────────────────────────────

    async fn create_folder(&self, folder: NewFolder) -> DbResult<Folder> {
        let id = Uuid::new_v4();
        let id_str = id.to_string();
        let parent_str = folder.parent_id.map(|u| u.to_string());

        // Place new folder at the end of its sibling list.
        let sort_order: i32 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM folders WHERE parent_id IS ?",
        )
        .bind(&parent_str)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| format!("Failed to compute sort_order: {e}"))?;

        sqlx::query("INSERT INTO folders (id, name, parent_id, sort_order) VALUES (?, ?, ?, ?)")
            .bind(&id_str)
            .bind(&folder.name)
            .bind(&parent_str)
            .bind(sort_order)
            .execute(&self.pool)
            .await
            .map_err(|e| format!("Failed to create folder: {e}"))?;

        Ok(Folder {
            id,
            name: folder.name,
            parent_id: folder.parent_id,
            sort_order,
            owner: "local".to_string(),
            visibility: "personal".to_string(),
        })
    }

    async fn list_folders(&self) -> DbResult<Vec<Folder>> {
        let rows = sqlx::query(
            "SELECT id, name, parent_id, sort_order, owner, visibility \
             FROM folders ORDER BY sort_order ASC, name ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| format!("Failed to list folders: {e}"))?;

        rows.iter().map(row_to_folder).collect()
    }

    async fn rename_folder(&self, id: Uuid, name: &str) -> DbResult<()> {
        let result = sqlx::query("UPDATE folders SET name = ? WHERE id = ?")
            .bind(name)
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(|e| format!("Failed to rename folder: {e}"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Folder {id} not found"));
        }
        Ok(())
    }

    async fn move_folder(&self, id: Uuid, new_parent_id: Option<Uuid>) -> DbResult<()> {
        let id_str = id.to_string();
        let parent_str = new_parent_id.map(|u| u.to_string());

        let result = sqlx::query(MOVE_FOLDER)
            .bind(&id_str)
            .bind(&parent_str)
            .execute(&self.pool)
            .await
            .map_err(|e| format!("Failed to move folder: {e}"))?;
        if result.rows_affected() > 0 {
            return Ok(());
        }

        // Nothing moved: the folder is not there, or the move would have put
        // it into itself or below itself.
        let exists = sqlx::query("SELECT 1 FROM folders WHERE id = ?")
            .bind(&id_str)
            .fetch_optional(&self.pool)
            .await
            .map_err(|e| format!("Failed to move folder: {e}"))?
            .is_some();
        if exists {
            Err(INTO_ITSELF.to_string())
        } else {
            Err(format!("Folder {id} not found"))
        }
    }

    async fn delete_folder(&self, id: Uuid) -> DbResult<()> {
        let result = sqlx::query("DELETE FROM folders WHERE id = ?")
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(|e| format!("Failed to delete folder: {e}"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Folder {id} not found"));
        }
        Ok(())
    }

    // ── Sessions ─────────────────────────────────────────────────────────

    async fn create_session(&self, session: NewSession) -> DbResult<Session> {
        let id = Uuid::new_v4();
        let id_str = id.to_string();
        let folder_str = session.folder_id.to_string();
        let jump_str = session.jump_host_id.map(|u| u.to_string());

        // Place new session at the end of its folder.
        let sort_order: i32 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM sessions WHERE folder_id = ?",
        )
        .bind(&folder_str)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| format!("Failed to compute sort_order: {e}"))?;

        sqlx::query(
            "INSERT INTO sessions (id, folder_id, name, hostname, port, protocol, username, auth_method, jump_host_id, tags, icon, sort_order, highlight_profile_id, credential_profile_id, legacy_algorithms, login_sequence_id) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        .bind(i64::from(session.legacy_algorithms))
        .bind(session.login_sequence_id.map(|u| u.to_string()))
        .execute(&self.pool)
        .await
        .map_err(|e| format!("Failed to create session: {e}"))?;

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
            owner: "local".to_string(),
            visibility: "personal".to_string(),
        })
    }

    async fn get_session(&self, id: Uuid) -> DbResult<Option<Session>> {
        let row = sqlx::query(
            "SELECT id, folder_id, name, hostname, port, protocol, username, auth_method, jump_host_id, tags, icon, sort_order, highlight_profile_id, credential_profile_id, legacy_algorithms, owner, visibility, login_sequence_id \
             FROM sessions WHERE id = ?",
        )
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| format!("Failed to get session: {e}"))?;

        match row {
            Some(r) => Ok(Some(row_to_session(&r)?)),
            None => Ok(None),
        }
    }

    async fn list_all_sessions(&self) -> DbResult<Vec<Session>> {
        let rows = sqlx::query(
            "SELECT id, folder_id, name, hostname, port, protocol, username, auth_method, jump_host_id, tags, icon, sort_order, highlight_profile_id, credential_profile_id, legacy_algorithms, owner, visibility, login_sequence_id \
             FROM sessions ORDER BY sort_order ASC, name ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| format!("Failed to list sessions: {e}"))?;

        rows.iter().map(row_to_session).collect()
    }

    /// `SQLite` `update_session` has no owner guard in its `WHERE` clause —
    /// only `WHERE id = ?`. This is correct for the single-user `SQLite`
    /// deployment model: there is no `current_user` concept in `SQLite` and
    /// every row in `sessions` belongs to the local user by definition.
    /// If `SQLite` is ever used in a shared / multi-tenant context, this
    /// function must grow an ownership filter before it can be reused —
    /// otherwise any caller can overwrite any session by `UUID`.
    async fn update_session(&self, id: Uuid, update: UpdateSession) -> DbResult<()> {
        let mut b = UpdateBuilder::new(Dialect::Sqlite);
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

        let sql = format!(
            "UPDATE sessions SET {} WHERE id = {}",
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
            .map_err(|e| format!("Failed to update session: {e}"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Session {id} not found"));
        }
        Ok(())
    }

    async fn move_session(&self, id: Uuid, new_folder_id: Uuid) -> DbResult<()> {
        let folder_str = new_folder_id.to_string();

        // Append at end of new folder's session list.
        let sort_order: i32 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM sessions WHERE folder_id = ?",
        )
        .bind(&folder_str)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| format!("Failed to compute sort_order: {e}"))?;

        let result = sqlx::query("UPDATE sessions SET folder_id = ?, sort_order = ? WHERE id = ?")
            .bind(&folder_str)
            .bind(sort_order)
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(|e| format!("Failed to move session: {e}"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Session {id} not found"));
        }
        Ok(())
    }

    async fn delete_session(&self, id: Uuid) -> DbResult<()> {
        let result = sqlx::query("DELETE FROM sessions WHERE id = ?")
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(|e| format!("Failed to delete session: {e}"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Session {id} not found"));
        }
        Ok(())
    }

    // ── Reordering ─────────────────────────────────────────────────────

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
            .map_err(|e| format!("Failed to begin transaction: {e}"))?;

        let ids: Vec<String> = ordered_ids.iter().map(Uuid::to_string).collect();
        number_folders(&mut tx, parent_str.as_deref(), &ids).await?;

        tx.commit()
            .await
            .map_err(|e| format!("Failed to commit: {e}"))?;
        Ok(())
    }

    async fn reorder_sessions(&self, folder_id: Uuid, ordered_ids: Vec<Uuid>) -> DbResult<()> {
        let folder_str = folder_id.to_string();

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| format!("Failed to begin transaction: {e}"))?;

        let ids: Vec<String> = ordered_ids.iter().map(Uuid::to_string).collect();
        number_sessions(&mut tx, &folder_str, &ids).await?;

        tx.commit()
            .await
            .map_err(|e| format!("Failed to commit: {e}"))?;
        Ok(())
    }

    async fn sort_folders_alphabetically(&self, parent_id: Option<Uuid>) -> DbResult<Vec<Uuid>> {
        let parent_str = parent_id.map(|u| u.to_string());

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| format!("Failed to begin transaction: {e}"))?;

        let rows =
            sqlx::query("SELECT id FROM folders WHERE parent_id IS ? ORDER BY name ASC, id ASC")
                .bind(&parent_str)
                .fetch_all(&mut *tx)
                .await
                .map_err(|e| format!("Failed to sort folders: {e}"))?;

        let ids: Vec<String> = rows.iter().map(|row| row.get("id")).collect();
        number_folders(&mut tx, parent_str.as_deref(), &ids).await?;

        tx.commit()
            .await
            .map_err(|e| format!("Failed to commit: {e}"))?;
        Ok(ids_of(&rows))
    }

    async fn sort_sessions_alphabetically(&self, folder_id: Uuid) -> DbResult<Vec<Uuid>> {
        let folder_str = folder_id.to_string();

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| format!("Failed to begin transaction: {e}"))?;

        let rows =
            sqlx::query("SELECT id FROM sessions WHERE folder_id = ? ORDER BY name ASC, id ASC")
                .bind(&folder_str)
                .fetch_all(&mut *tx)
                .await
                .map_err(|e| format!("Failed to sort sessions: {e}"))?;

        let ids: Vec<String> = rows.iter().map(|row| row.get("id")).collect();
        number_sessions(&mut tx, &folder_str, &ids).await?;

        tx.commit()
            .await
            .map_err(|e| format!("Failed to commit: {e}"))?;
        Ok(ids_of(&rows))
    }

    async fn sort_sessions_by_hostname(&self, folder_id: Uuid) -> DbResult<Vec<Uuid>> {
        let folder_str = folder_id.to_string();

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| format!("Failed to begin transaction: {e}"))?;

        let rows = sqlx::query(
            "SELECT id, hostname FROM sessions WHERE folder_id = ? ORDER BY name ASC, id ASC",
        )
        .bind(&folder_str)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| format!("Failed to sort sessions: {e}"))?;

        let mut pairs: Vec<(String, String)> = rows
            .iter()
            .map(|r| (r.get("id"), r.get("hostname")))
            .collect();
        pairs.sort_by(|a, b| cmp_hostname(&a.1, &b.1));

        let ids: Vec<String> = pairs.into_iter().map(|(id, _)| id).collect();
        number_sessions(&mut tx, &folder_str, &ids).await?;

        tx.commit()
            .await
            .map_err(|e| format!("Failed to commit: {e}"))?;
        Ok(ids
            .iter()
            .filter_map(|id| Uuid::parse_str(id).ok())
            .collect())
    }

    // ── Credentials ──────────────────────────────────────────────────────

    async fn upsert_credential(&self, cred: Credential) -> DbResult<()> {
        sqlx::query(
            "INSERT INTO credentials (id, session_id, username, auth_type, keychain_ref) \
             VALUES (?, ?, ?, ?, ?) \
             ON CONFLICT(session_id) DO UPDATE SET \
               username = excluded.username, \
               auth_type = excluded.auth_type, \
               keychain_ref = excluded.keychain_ref",
        )
        .bind(cred.id.to_string())
        .bind(cred.session_id.to_string())
        .bind(&cred.username)
        .bind(&cred.auth_type)
        .bind(&cred.keychain_ref)
        .execute(&self.pool)
        .await
        .map_err(|e| format!("Failed to upsert credential: {e}"))?;

        Ok(())
    }

    async fn get_credential(&self, session_id: Uuid) -> DbResult<Option<Credential>> {
        let row = sqlx::query(
            "SELECT id, session_id, username, auth_type, keychain_ref FROM credentials WHERE session_id = ?",
        )
        .bind(session_id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| format!("Failed to get credential: {e}"))?;

        match row {
            Some(r) => Ok(Some(row_to_credential(&r)?)),
            None => Ok(None),
        }
    }

    async fn delete_credential(&self, session_id: Uuid) -> DbResult<()> {
        sqlx::query("DELETE FROM credentials WHERE session_id = ?")
            .bind(session_id.to_string())
            .execute(&self.pool)
            .await
            .map_err(|e| format!("Failed to delete credential: {e}"))?;

        Ok(())
    }

    async fn list_all_credentials(&self) -> DbResult<Vec<Credential>> {
        let rows = sqlx::query(
            "SELECT id, session_id, username, auth_type, keychain_ref FROM credentials ORDER BY session_id",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| format!("Failed to list credentials: {e}"))?;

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

        let sort_order: i32 =
            sqlx::query_scalar("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM credential_profiles")
                .fetch_one(&self.pool)
                .await
                .map_err(|e| format!("Failed to compute sort_order: {e}"))?;

        sqlx::query(
            "INSERT INTO credential_profiles (id, name, auth_type, username, keychain_ref, key_path, sort_order) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id_str)
        .bind(&profile.name)
        .bind(&profile.auth_type)
        .bind(&profile.username)
        .bind(&keychain_ref)
        .bind(&profile.key_path)
        .bind(sort_order)
        .execute(&self.pool)
        .await
        .map_err(|e| format!("Failed to create credential profile: {e}"))?;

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
        .map_err(|e| format!("Failed to list credential profiles: {e}"))?;

        rows.iter().map(row_to_credential_profile).collect()
    }

    async fn get_credential_profile(&self, id: Uuid) -> DbResult<Option<CredentialProfile>> {
        let row = sqlx::query(
            "SELECT id, name, auth_type, username, keychain_ref, key_path, sort_order \
             FROM credential_profiles WHERE id = ?",
        )
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| format!("Failed to get credential profile: {e}"))?;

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

        if let Some(ref name) = update.name {
            sets.push("name = ?");
            values.push(name.clone());
        }
        if let Some(ref auth_type) = update.auth_type {
            sets.push("auth_type = ?");
            values.push(auth_type.clone());
        }
        if let Some(ref username) = update.username {
            sets.push("username = ?");
            values.push(username.clone());
        }
        if let Some(ref key_path) = update.key_path {
            sets.push("key_path = ?");
            values.push(key_path.clone());
        }

        if sets.is_empty() {
            return Ok(());
        }

        let sql = format!(
            "UPDATE credential_profiles SET {} WHERE id = ?",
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
            .map_err(|e| format!("Failed to update credential profile: {e}"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Credential profile {id} not found"));
        }
        Ok(())
    }

    async fn delete_credential_profile(&self, id: Uuid) -> DbResult<()> {
        let result = sqlx::query("DELETE FROM credential_profiles WHERE id = ?")
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(|e| format!("Failed to delete credential profile: {e}"))?;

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
            .map_err(|e| format!("Failed to begin transaction: {e}"))?;

        // Collect folder_id and all descendant folder IDs via BFS.
        let mut folder_ids: Vec<String> = vec![folder_id.to_string()];
        let mut frontier: Vec<String> = vec![folder_id.to_string()];
        while !frontier.is_empty() {
            let placeholders = vec!["?"; frontier.len()].join(",");
            let sql = format!("SELECT id FROM folders WHERE parent_id IN ({placeholders})");
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            for f in &frontier {
                q = q.bind(f);
            }
            let rows = q
                .fetch_all(&mut *tx)
                .await
                .map_err(|e| format!("Failed to walk folder tree: {e}"))?;
            frontier = rows.iter().map(|r| r.get::<String, _>("id")).collect();
            folder_ids.extend(frontier.clone());
        }

        let placeholders = vec!["?"; folder_ids.len()].join(",");
        let sql = format!(
            "UPDATE sessions SET credential_profile_id = ? \
             WHERE folder_id IN ({placeholders}) AND protocol != 'telnet'"
        );
        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        q = q.bind(profile_id.map(|u| u.to_string()));
        for f in &folder_ids {
            q = q.bind(f);
        }
        let result = q
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Failed to bulk set credential profile: {e}"))?;

        tx.commit()
            .await
            .map_err(|e| format!("Failed to commit: {e}"))?;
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

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| format!("Failed to begin transaction: {e}"))?;

        // Collect folder_id and all descendant folder IDs via BFS.
        let mut folder_ids: Vec<String> = vec![folder_id.to_string()];
        let mut frontier: Vec<String> = vec![folder_id.to_string()];
        while !frontier.is_empty() {
            let placeholders = vec!["?"; frontier.len()].join(",");
            let sql = format!("SELECT id FROM folders WHERE parent_id IN ({placeholders})");
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            for f in &frontier {
                q = q.bind(f);
            }
            let rows = q
                .fetch_all(&mut *tx)
                .await
                .map_err(|e| format!("Failed to walk folder tree: {e}"))?;
            frontier = rows.iter().map(|r| r.get::<String, _>("id")).collect();
            folder_ids.extend(frontier.clone());
        }

        // jump_host_id applies only to non-telnet sessions. If only
        // jump_host_id is being set, skip telnet rows; otherwise run two
        // UPDATEs so icon/highlight still reach telnet sessions.
        let setters_all: Vec<&str> = {
            let mut v: Vec<&str> = Vec::new();
            if edit.highlight_profile_id.is_some() {
                v.push("highlight_profile_id = ?");
            }
            if edit.icon.is_some() {
                v.push("icon = ?");
            }
            if edit.login_sequence_id.is_some() {
                v.push("login_sequence_id = ?");
            }
            v
        };

        let placeholders = vec!["?"; folder_ids.len()].join(",");
        let mut total: u64 = 0;

        // First pass: apply highlight_profile_id and/or icon to all rows
        // (including telnet) in the subtree.
        if !setters_all.is_empty() {
            let sql = format!(
                "UPDATE sessions SET {} WHERE folder_id IN ({placeholders})",
                setters_all.join(", "),
            );
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            if let Some(hp) = &edit.highlight_profile_id {
                q = q.bind(hp.map(|u| u.to_string()));
            }
            if let Some(icon) = &edit.icon {
                q = q.bind(icon);
            }
            if let Some(ls) = &edit.login_sequence_id {
                q = q.bind(ls.map(|u| u.to_string()));
            }
            for f in &folder_ids {
                q = q.bind(f);
            }
            let result = q
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed to bulk edit sessions: {e}"))?;
            total = result.rows_affected();
        }

        // Second pass: jump_host_id — SSH only.
        if let Some(jh) = &edit.jump_host_id {
            let sql = format!(
                "UPDATE sessions SET jump_host_id = ? \
                 WHERE folder_id IN ({placeholders}) AND protocol != 'telnet'",
            );
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            q = q.bind(jh.map(|u| u.to_string()));
            for f in &folder_ids {
                q = q.bind(f);
            }
            let result = q
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed to bulk set jump host: {e}"))?;
            // We report *distinct* sessions touched. When the first pass
            // ran, it already counted the SSH rows this pass is updating
            // (both passes overlap on the SSH subset), so we only adopt
            // this count when the first pass was skipped.
            if setters_all.is_empty() {
                total = result.rows_affected();
            }
        }

        tx.commit()
            .await
            .map_err(|e| format!("Failed to commit: {e}"))?;
        Ok(total as u32)
    }

    // ── Highlight Profiles ────────────────────────────────────────────────

    async fn create_highlight_profile(
        &self,
        profile: NewHighlightProfile,
    ) -> DbResult<HighlightProfile> {
        let id = Uuid::new_v4();
        let id_str = id.to_string();

        let sort_order: i32 =
            sqlx::query_scalar("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM highlight_profiles")
                .fetch_one(&self.pool)
                .await
                .map_err(|e| format!("Failed to compute sort_order: {e}"))?;

        sqlx::query(
            "INSERT INTO highlight_profiles (id, name, rules, sort_order) VALUES (?, ?, ?, ?)",
        )
        .bind(&id_str)
        .bind(&profile.name)
        .bind(&profile.rules)
        .bind(sort_order)
        .execute(&self.pool)
        .await
        .map_err(|e| format!("Failed to create highlight profile: {e}"))?;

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
        .map_err(|e| format!("Failed to list highlight profiles: {e}"))?;

        rows.iter().map(row_to_highlight_profile).collect()
    }

    async fn get_highlight_profile(&self, id: Uuid) -> DbResult<Option<HighlightProfile>> {
        let row =
            sqlx::query("SELECT id, name, rules, sort_order FROM highlight_profiles WHERE id = ?")
                .bind(id.to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(|e| format!("Failed to get highlight profile: {e}"))?;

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

        if let Some(ref name) = update.name {
            sets.push("name = ?");
            values.push(name.clone());
        }
        if let Some(ref rules) = update.rules {
            sets.push("rules = ?");
            values.push(rules.clone());
        }

        if sets.is_empty() {
            return Ok(());
        }

        let sql = format!(
            "UPDATE highlight_profiles SET {} WHERE id = ?",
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
            .map_err(|e| format!("Failed to update highlight profile: {e}"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Highlight profile {id} not found"));
        }
        Ok(())
    }

    async fn delete_highlight_profile(&self, id: Uuid) -> DbResult<()> {
        let result = sqlx::query("DELETE FROM highlight_profiles WHERE id = ?")
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(|e| format!("Failed to delete highlight profile: {e}"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Highlight profile {id} not found"));
        }
        Ok(())
    }

    // ── Login Sequences ──────────────────────────────────────────────────

    async fn create_login_sequence(&self, sequence: NewLoginSequence) -> DbResult<LoginSequence> {
        let id = Uuid::new_v4();
        let id_str = id.to_string();

        let sort_order: i32 =
            sqlx::query_scalar("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM login_sequences")
                .fetch_one(&self.pool)
                .await
                .map_err(|e| format!("Failed to compute sort_order: {e}"))?;

        let steps_json = serde_json::to_string(&sequence.steps)
            .map_err(|e| format!("Failed to serialize steps: {e}"))?;

        sqlx::query(
            "INSERT INTO login_sequences (id, name, send_initial_cr, steps, sort_order) \
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&id_str)
        .bind(&sequence.name)
        .bind(i64::from(sequence.send_initial_cr))
        .bind(&steps_json)
        .bind(sort_order)
        .execute(&self.pool)
        .await
        .map_err(|e| format!("Failed to create login sequence: {e}"))?;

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
        .map_err(|e| format!("Failed to list login sequences: {e}"))?;

        rows.iter().map(row_to_login_sequence).collect()
    }

    async fn get_login_sequence(&self, id: Uuid) -> DbResult<Option<LoginSequence>> {
        let row = sqlx::query(
            "SELECT id, name, send_initial_cr, steps, sort_order \
             FROM login_sequences WHERE id = ?",
        )
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| format!("Failed to get login sequence: {e}"))?;

        match row {
            Some(r) => Ok(Some(row_to_login_sequence(&r)?)),
            None => Ok(None),
        }
    }

    async fn update_login_sequence(&self, id: Uuid, update: UpdateLoginSequence) -> DbResult<()> {
        enum BindVal {
            Text(String),
            Int(i64),
        }
        let mut sets = Vec::new();
        let mut values: Vec<BindVal> = Vec::new();

        if let Some(ref name) = update.name {
            sets.push("name = ?");
            values.push(BindVal::Text(name.clone()));
        }
        if let Some(send_initial_cr) = update.send_initial_cr {
            sets.push("send_initial_cr = ?");
            values.push(BindVal::Int(i64::from(send_initial_cr)));
        }
        if let Some(ref steps) = update.steps {
            let json = serde_json::to_string(steps)
                .map_err(|e| format!("Failed to serialize steps: {e}"))?;
            sets.push("steps = ?");
            values.push(BindVal::Text(json));
        }

        if sets.is_empty() {
            return Ok(());
        }

        let sql = format!(
            "UPDATE login_sequences SET {} WHERE id = ?",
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
            .map_err(|e| format!("Failed to update login sequence: {e}"))?;

        if result.rows_affected() == 0 {
            return Err(format!("Login sequence {id} not found"));
        }
        Ok(())
    }

    async fn delete_login_sequence(&self, id: Uuid) -> DbResult<()> {
        let result = sqlx::query("DELETE FROM login_sequences WHERE id = ?")
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(|e| format!("Failed to delete login sequence: {e}"))?;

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
            .map_err(|e| format!("Failed to begin transaction: {e}"))?;

        let mut folder_ids: Vec<String> = vec![folder_id.to_string()];
        let mut frontier: Vec<String> = vec![folder_id.to_string()];
        while !frontier.is_empty() {
            let placeholders = vec!["?"; frontier.len()].join(",");
            let sql = format!("SELECT id FROM folders WHERE parent_id IN ({placeholders})");
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            for f in &frontier {
                q = q.bind(f);
            }
            let rows = q
                .fetch_all(&mut *tx)
                .await
                .map_err(|e| format!("Failed to walk folder tree: {e}"))?;
            frontier = rows.iter().map(|r| r.get::<String, _>("id")).collect();
            folder_ids.extend(frontier.clone());
        }

        let placeholders = vec!["?"; folder_ids.len()].join(",");
        let sql = format!(
            "UPDATE sessions SET login_sequence_id = ? \
             WHERE folder_id IN ({placeholders})"
        );
        let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
        q = q.bind(sequence_id.map(|u| u.to_string()));
        for f in &folder_ids {
            q = q.bind(f);
        }
        let result = q
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Failed to bulk set login sequence: {e}"))?;

        tx.commit()
            .await
            .map_err(|e| format!("Failed to commit: {e}"))?;
        Ok(result.rows_affected() as u32)
    }

    async fn data_fingerprint(&self) -> DbResult<DataFingerprint> {
        // Fetch only id + name from both tables — minimal data transfer.
        let folder_rows =
            sqlx::query("SELECT id, name, sort_order, visibility FROM folders ORDER BY id")
                .fetch_all(&self.pool)
                .await
                .map_err(|e| format!("Failed to fingerprint folders: {e}"))?;
        let session_rows = sqlx::query(
            "SELECT id, name, hostname, port, folder_id, sort_order, visibility \
             FROM sessions ORDER BY id",
        )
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
mod tests {
    use super::*;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

    async fn database_with(sessions: &[(&str, &str)]) -> SqliteProvider {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().filename(":memory:"))
            .await
            .unwrap();
        sqlx::migrate!().run(&pool).await.unwrap();
        let db = SqliteProvider::new(pool);
        let folder = db
            .create_folder(NewFolder {
                name: "lab".to_string(),
                parent_id: None,
            })
            .await
            .unwrap();
        for (name, username) in sessions {
            db.create_session(NewSession {
                folder_id: folder.id,
                name: (*name).to_string(),
                hostname: "host.example".to_string(),
                port: 22,
                protocol: "ssh".to_string(),
                username: (*username).to_string(),
                auth_method: "password".to_string(),
                jump_host_id: None,
                tags: "[]".to_string(),
                icon: "desktop".to_string(),
                highlight_profile_id: None,
                credential_profile_id: None,
                legacy_algorithms: false,
                login_sequence_id: None,
            })
            .await
            .unwrap();
        }
        db
    }

    async fn found(db: &SqliteProvider, query: &str) -> Vec<String> {
        let mut names: Vec<String> = db
            .search(query)
            .await
            .unwrap()
            .1
            .into_iter()
            .map(|s| s.name)
            .collect();
        names.sort();
        names
    }

    #[tokio::test]
    async fn a_search_takes_a_backslash_and_the_wildcards_as_written() {
        let db = database_with(&[
            ("domain", r"CORP\admin"),
            ("plain", "CORPadmin"),
            ("percent", "50%"),
            ("underscore", "a_b"),
            ("letters", "axb"),
        ])
        .await;

        // A backslash is a backslash. While the search was a `LIKE`
        // pattern it was once read as an escape of the character after it,
        // and this found the session without one and not the one with it.
        assert_eq!(found(&db, r"CORP\admin").await, ["domain"]);
        assert_eq!(found(&db, r"CORP\").await, ["domain"]);
        assert_eq!(found(&db, r"\").await, ["domain"]);
        assert_eq!(found(&db, "corp").await, ["domain", "plain"]);
        // Nor does it make anything of the character after it: as a
        // pattern, this found every session with a backslash in it.
        assert!(found(&db, r"\%").await.is_empty());
        assert!(found(&db, r"\_").await.is_empty());
        // What was a pattern's wildcard stands for itself.
        assert_eq!(found(&db, "%").await, ["percent"]);
        assert_eq!(found(&db, "a_b").await, ["underscore"]);
    }

    #[tokio::test]
    async fn a_search_with_a_nul_in_it_finds_nothing() {
        let db = database_with(&[("core", "admin")]).await;
        assert_eq!(found(&db, "core").await, ["core"]);
        // Nothing, and not what the part before the NUL finds: SQLite read
        // a pattern up to its first NUL, so this was once a search for
        // "core".
        assert!(found(&db, "core\0x").await.is_empty());
        assert!(found(&db, "\0").await.is_empty());
    }

    #[tokio::test]
    async fn a_search_ignores_the_case_of_letters_beyond_ascii() {
        // SQLite's LIKE ignores case for the letters of ASCII alone, so
        // neither of these found the other.
        let db = database_with(&[("ZÜRICH-gw", "admin"), ("zürich-db", "ÅSA")]).await;
        assert_eq!(found(&db, "zürich").await, ["ZÜRICH-gw", "zürich-db"]);
        assert_eq!(found(&db, "ZÜRICH").await, ["ZÜRICH-gw", "zürich-db"]);
        assert_eq!(found(&db, "åsa").await, ["zürich-db"]);
        assert_eq!(folders_found(&db, "LAB").await, ["lab"]);
        db.create_folder(NewFolder {
            name: "Ångström".to_string(),
            parent_id: None,
        })
        .await
        .unwrap();
        assert_eq!(folders_found(&db, "ångSTRÖM").await, ["Ångström"]);
    }

    #[tokio::test]
    async fn a_search_lists_the_sessions_it_finds_in_the_order_of_the_tree() {
        let db = database_with(&[]).await;
        let lab = db.list_folders().await.unwrap()[0].id;
        let one = add_session(&db, lab, "gw-one", "a.example").await;
        let two = add_session(&db, lab, "gw-two", "b.example").await;
        add_session(&db, lab, "other", "c.example").await;
        let three = add_session(&db, lab, "gw-three", "d.example").await;
        db.reorder_sessions(lab, vec![three, one, two])
            .await
            .unwrap();

        // By their place, as the tree lists them, and not by name or in
        // the order they were made in.
        let (_, sessions) = db.search("GW-").await.unwrap();
        let names: Vec<&str> = sessions.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["gw-three", "gw-one", "gw-two"]);
        // An empty query finds every folder and every session.
        let (folders, sessions) = db.search("").await.unwrap();
        assert_eq!((folders.len(), sessions.len()), (1, 4));
    }

    #[tokio::test]
    async fn a_search_looks_at_each_tag_by_itself() {
        let db = database_with(&[("tagged", "admin"), ("plain", "admin")]).await;
        let lab = db.list_folders().await.unwrap()[0].id;
        let tagged = db.list_all_sessions().await.unwrap();
        let tagged = tagged.iter().find(|s| s.name == "tagged").unwrap().id;
        db.update_session(
            tagged,
            UpdateSession {
                tags: Some(r#"["Core","lab \"A\""]"#.to_string()),
                ..UpdateSession::default()
            },
        )
        .await
        .unwrap();
        // As an import leaves them, and as a row written by other means may.
        for (name, tags) in [("empty", ""), ("text", "edge, dmz")] {
            let id = add_session(&db, lab, name, "host.example").await;
            sqlx::query("UPDATE sessions SET tags = ? WHERE id = ?")
                .bind(tags)
                .bind(id.to_string())
                .execute(&db.pool)
                .await
                .unwrap();
        }

        // By a tag, whatever the case, and by a part of one.
        assert_eq!(found(&db, "core").await, ["tagged"]);
        assert_eq!(found(&db, "AB").await, ["tagged"]);
        // A quotation mark that a tag has, and not the ones it is stored
        // between, which found every session with a tag, as the bracket
        // found every session the app has saved.
        assert_eq!(found(&db, "\"").await, ["tagged"]);
        assert_eq!(found(&db, "\"a\"").await, ["tagged"]);
        assert!(found(&db, "[").await.is_empty());
        assert!(found(&db, "]").await.is_empty());
        assert!(found(&db, "[]").await.is_empty());
        // Not across two tags, and not by the backslash the mark is
        // stored with.
        assert!(found(&db, "core\",\"lab").await.is_empty());
        assert!(found(&db, r"\").await.is_empty());
        // Text that is no list is looked at as it is.
        assert_eq!(found(&db, "edge, dmz").await, ["text"]);
        assert_eq!(found(&db, ",").await, ["text"]);
    }

    async fn folders_found(db: &SqliteProvider, query: &str) -> Vec<String> {
        db.search(query)
            .await
            .unwrap()
            .0
            .into_iter()
            .map(|f| f.name)
            .collect()
    }

    #[tokio::test]
    async fn a_folder_search_goes_by_the_name_as_a_session_search_does() {
        let db = database_with(&[("lab-router", "admin")]).await;
        let lab = db.list_folders().await.unwrap()[0].id;
        for (name, parent_id) in [
            ("Zebra", None),
            (r"CORP\net", None),
            ("50%", None),
            ("a_b", None),
            ("axb", None),
            ("Alpha lab", Some(lab)),
        ] {
            db.create_folder(NewFolder {
                name: name.to_string(),
                parent_id,
            })
            .await
            .unwrap();
        }

        // Anywhere in the name, whatever the case, at any depth, and in the
        // order the folders are listed in: by place among their siblings,
        // then by name.
        assert_eq!(folders_found(&db, "LAB").await, ["Alpha lab", "lab"]);
        assert_eq!(folders_found(&db, "zeb").await, ["Zebra"]);
        // Not by the name of a session in it.
        assert!(folders_found(&db, "router").await.is_empty());
        // The backslash and the wildcards as written.
        assert_eq!(folders_found(&db, r"CORP\").await, [r"CORP\net"]);
        assert_eq!(folders_found(&db, "%").await, ["50%"]);
        assert_eq!(folders_found(&db, "a_b").await, ["a_b"]);
        assert!(folders_found(&db, r"\%").await.is_empty());
        // A query with a NUL in it finds nothing.
        assert!(folders_found(&db, "lab\0").await.is_empty());
    }

    async fn add_session(db: &SqliteProvider, folder: Uuid, name: &str, host: &str) -> Uuid {
        db.create_session(NewSession {
            folder_id: folder,
            name: name.to_string(),
            hostname: host.to_string(),
            port: 22,
            protocol: "ssh".to_string(),
            username: String::new(),
            auth_method: "password".to_string(),
            jump_host_id: None,
            tags: "[]".to_string(),
            icon: "desktop".to_string(),
            highlight_profile_id: None,
            credential_profile_id: None,
            legacy_algorithms: false,
            login_sequence_id: None,
        })
        .await
        .unwrap()
        .id
    }

    /// The names and numbers of the sessions in `folder`, in their order.
    async fn sessions_in(db: &SqliteProvider, folder: Uuid) -> Vec<(String, i32)> {
        let mut sessions = db.list_all_sessions().await.unwrap();
        sessions.retain(|s| s.folder_id == folder);
        sessions
            .into_iter()
            .map(|s| (s.name, s.sort_order))
            .collect()
    }

    /// The names and numbers of the folders in `parent`, in their order.
    async fn folders_in(db: &SqliteProvider, parent: Option<Uuid>) -> Vec<(String, i32)> {
        let mut folders = db.list_folders().await.unwrap();
        folders.retain(|f| f.parent_id == parent);
        folders
            .into_iter()
            .map(|f| (f.name, f.sort_order))
            .collect()
    }

    fn named(listed: &[(String, i32)]) -> Vec<&str> {
        listed.iter().map(|(name, _)| name.as_str()).collect()
    }

    #[tokio::test]
    async fn a_reorder_numbers_the_sessions_of_its_folder_by_their_place() {
        let db = database_with(&[]).await;
        let lab = db.list_folders().await.unwrap()[0].id;
        let other = db
            .create_folder(NewFolder {
                name: "other".to_string(),
                parent_id: None,
            })
            .await
            .unwrap()
            .id;
        let one = add_session(&db, lab, "one", "a.example").await;
        let two = add_session(&db, lab, "two", "b.example").await;
        let three = add_session(&db, lab, "three", "c.example").await;
        let elsewhere = add_session(&db, other, "elsewhere", "d.example").await;

        db.reorder_sessions(lab, vec![three, one, two])
            .await
            .unwrap();
        assert_eq!(
            sessions_in(&db, lab).await,
            [
                ("three".to_string(), 0),
                ("one".to_string(), 1),
                ("two".to_string(), 2)
            ]
        );

        // An ID given twice takes its first place, an ID of another folder's
        // session or of none numbers nothing, and the places of the others
        // are their places in the list as it was given.
        db.reorder_sessions(lab, vec![Uuid::new_v4(), two, elsewhere, two, one, three])
            .await
            .unwrap();
        assert_eq!(
            sessions_in(&db, lab).await,
            [
                ("two".to_string(), 1),
                ("one".to_string(), 3),
                ("three".to_string(), 4)
            ]
        );
        assert_eq!(
            sessions_in(&db, other).await,
            [("elsewhere".to_string(), 0)]
        );

        // An empty list changes nothing.
        db.reorder_sessions(lab, Vec::new()).await.unwrap();
        assert_eq!(named(&sessions_in(&db, lab).await), ["two", "one", "three"]);
    }

    #[tokio::test]
    async fn a_reorder_numbers_the_folders_of_its_place_by_their_place() {
        let db = database_with(&[]).await;
        let lab = db.list_folders().await.unwrap()[0].id;
        let mut top = vec![lab];
        for name in ["beta", "alpha"] {
            top.push(
                db.create_folder(NewFolder {
                    name: name.to_string(),
                    parent_id: None,
                })
                .await
                .unwrap()
                .id,
            );
        }
        let mut inner = Vec::new();
        for name in ["x", "y"] {
            inner.push(
                db.create_folder(NewFolder {
                    name: name.to_string(),
                    parent_id: Some(lab),
                })
                .await
                .unwrap()
                .id,
            );
        }

        // At the top level, with a folder of another place in the list,
        // which keeps its number.
        db.reorder_folders(None, vec![top[2], inner[1], top[0], top[1]])
            .await
            .unwrap();
        assert_eq!(
            folders_in(&db, None).await,
            [
                ("alpha".to_string(), 0),
                ("lab".to_string(), 2),
                ("beta".to_string(), 3)
            ]
        );
        assert_eq!(named(&folders_in(&db, Some(lab)).await), ["x", "y"]);

        db.reorder_folders(Some(lab), vec![inner[1], inner[0]])
            .await
            .unwrap();
        assert_eq!(
            folders_in(&db, Some(lab)).await,
            [("y".to_string(), 0), ("x".to_string(), 1)]
        );
        assert_eq!(
            named(&folders_in(&db, None).await),
            ["alpha", "lab", "beta"]
        );
    }

    #[tokio::test]
    async fn a_sort_numbers_what_it_sorted() {
        let db = database_with(&[]).await;
        let lab = db.list_folders().await.unwrap()[0].id;
        let c = add_session(&db, lab, "c", "10.0.0.2").await;
        let a = add_session(&db, lab, "a", "10.0.0.10").await;
        let b = add_session(&db, lab, "b", "10.0.0.1").await;

        assert_eq!(
            db.sort_sessions_alphabetically(lab).await.unwrap(),
            [a, b, c]
        );
        assert_eq!(
            sessions_in(&db, lab).await,
            [
                ("a".to_string(), 0),
                ("b".to_string(), 1),
                ("c".to_string(), 2)
            ]
        );
        assert_eq!(db.sort_sessions_by_hostname(lab).await.unwrap(), [b, c, a]);
        assert_eq!(
            sessions_in(&db, lab).await,
            [
                ("b".to_string(), 0),
                ("c".to_string(), 1),
                ("a".to_string(), 2)
            ]
        );

        for name in ["zulu", "mike"] {
            db.create_folder(NewFolder {
                name: name.to_string(),
                parent_id: None,
            })
            .await
            .unwrap();
        }
        let sorted = db.sort_folders_alphabetically(None).await.unwrap();
        assert_eq!(sorted.len(), 3);
        assert_eq!(
            folders_in(&db, None).await,
            [
                ("lab".to_string(), 0),
                ("mike".to_string(), 1),
                ("zulu".to_string(), 2)
            ]
        );

        // Below a folder, and the other places keep their numbers.
        let mut inner = Vec::new();
        for name in ["y", "x"] {
            inner.push(
                db.create_folder(NewFolder {
                    name: name.to_string(),
                    parent_id: Some(lab),
                })
                .await
                .unwrap()
                .id,
            );
        }
        db.reorder_folders(None, vec![sorted[2], sorted[0], sorted[1]])
            .await
            .unwrap();
        assert_eq!(
            db.sort_folders_alphabetically(Some(lab)).await.unwrap(),
            [inner[1], inner[0]]
        );
        assert_eq!(
            folders_in(&db, Some(lab)).await,
            [("x".to_string(), 0), ("y".to_string(), 1)]
        );
        assert_eq!(named(&folders_in(&db, None).await), ["zulu", "lab", "mike"]);

        // A session sort leaves the sessions of another folder alone.
        let other = inner[0];
        add_session(&db, other, "q", "10.0.0.9").await;
        add_session(&db, other, "p", "10.0.0.8").await;
        db.sort_sessions_alphabetically(other).await.unwrap();
        db.reorder_sessions(lab, vec![c, a, b]).await.unwrap();
        db.sort_sessions_by_hostname(other).await.unwrap();
        assert_eq!(named(&sessions_in(&db, lab).await), ["c", "a", "b"]);
        db.sort_sessions_alphabetically(other).await.unwrap();
        assert_eq!(named(&sessions_in(&db, lab).await), ["c", "a", "b"]);
        assert_eq!(
            sessions_in(&db, other).await,
            [("p".to_string(), 0), ("q".to_string(), 1)]
        );
    }

    /// The parent of `folder`, as the table has it.
    async fn parent_of(db: &SqliteProvider, folder: Uuid) -> Option<Uuid> {
        db.list_folders()
            .await
            .unwrap()
            .into_iter()
            .find(|f| f.id == folder)
            .unwrap()
            .parent_id
    }

    async fn folder_in(db: &SqliteProvider, name: &str, parent_id: Option<Uuid>) -> Uuid {
        db.create_folder(NewFolder {
            name: name.to_string(),
            parent_id,
        })
        .await
        .unwrap()
        .id
    }

    #[tokio::test]
    async fn a_folder_is_not_moved_into_itself_or_below_itself() {
        let db = database_with(&[]).await;
        let lab = db.list_folders().await.unwrap()[0].id;
        let inner = folder_in(&db, "inner", Some(lab)).await;
        let deep = folder_in(&db, "deep", Some(inner)).await;
        let other = folder_in(&db, "other", None).await;

        for target in [lab, inner, deep] {
            assert_eq!(
                db.move_folder(lab, Some(target)).await.unwrap_err(),
                INTO_ITSELF
            );
        }
        assert_eq!(parent_of(&db, lab).await, None);

        // Anywhere else it goes, to the end there.
        folder_in(&db, "first in other", Some(other)).await;
        db.move_folder(inner, Some(other)).await.unwrap();
        assert_eq!(
            folders_in(&db, Some(other)).await,
            [("first in other".to_string(), 0), ("inner".to_string(), 1)]
        );
        db.move_folder(deep, None).await.unwrap();
        assert_eq!(parent_of(&db, deep).await, None);

        // A folder that is not there.
        let gone = Uuid::new_v4();
        assert_eq!(
            db.move_folder(gone, None).await.unwrap_err(),
            format!("Folder {gone} not found")
        );
    }

    #[tokio::test]
    async fn a_move_ends_on_a_ring_above_its_target() {
        let db = database_with(&[]).await;
        let lab = db.list_folders().await.unwrap()[0].id;
        let ring_a = folder_in(&db, "ring a", None).await;
        let ring_b = folder_in(&db, "ring b", Some(ring_a)).await;
        // Two folders that name each other, as only a statement past the
        // app leaves them.
        sqlx::query("UPDATE folders SET parent_id = ? WHERE id = ?")
            .bind(ring_b.to_string())
            .bind(ring_a.to_string())
            .execute(&db.pool)
            .await
            .unwrap();

        // A folder that is no part of the ring goes into it.
        db.move_folder(lab, Some(ring_b)).await.unwrap();
        assert_eq!(parent_of(&db, lab).await, Some(ring_b));
        // One of the ring is not put below itself again.
        assert_eq!(
            db.move_folder(ring_a, Some(lab)).await.unwrap_err(),
            INTO_ITSELF
        );
        // And out of it, which ends the ring.
        db.move_folder(ring_a, None).await.unwrap();
        assert_eq!(parent_of(&db, ring_a).await, None);
    }

    /// Two moves of the same moment, each of which would be no ring on the
    /// tree as it was before the other, on a database with two connections:
    /// one of them is refused, whichever comes first.
    #[tokio::test]
    async fn two_moves_at_once_make_no_ring() {
        /// Takes the test's directory away also where an assertion fails.
        struct TempDir(std::path::PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let dir = TempDir(std::env::temp_dir().join(format!("ss-moves-{}", Uuid::new_v4())));
        std::fs::create_dir(&dir.0).unwrap();
        let pool = SqlitePoolOptions::new()
            .max_connections(2)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(dir.0.join("sessions.db"))
                    .create_if_missing(true)
                    .pragma("foreign_keys", "ON")
                    .busy_timeout(std::time::Duration::from_secs(10)),
            )
            .await
            .unwrap();
        sqlx::migrate!().run(&pool).await.unwrap();
        let db = SqliteProvider::new(pool.clone());

        for _ in 0..20 {
            let a = folder_in(&db, "a", None).await;
            let a1 = folder_in(&db, "a1", Some(a)).await;
            let b = folder_in(&db, "b", None).await;
            let b1 = folder_in(&db, "b1", Some(b)).await;
            let (first, second) =
                tokio::join!(db.move_folder(a, Some(b1)), db.move_folder(b, Some(a1)));
            match (first, second) {
                (Ok(()), Err(e)) => {
                    assert_eq!(e, INTO_ITSELF);
                    assert_eq!(parent_of(&db, b).await, None);
                }
                (Err(e), Ok(())) => {
                    assert_eq!(e, INTO_ITSELF);
                    assert_eq!(parent_of(&db, a).await, None);
                }
                other => panic!("one move, and only one, is refused: {other:?}"),
            }
            sqlx::query("DELETE FROM folders")
                .execute(&pool)
                .await
                .unwrap();
        }
        pool.close().await;
    }

    /// How long a search takes on a database as large as one data import
    /// can make it, 10,000 folders and 50,000 sessions, with every text as
    /// long as the app's commands take it and a query that finds nothing,
    /// so that every row is compared to its end. Each search reads every
    /// row itself, as the tree's read does that is timed first, so what it
    /// adds to that read is the comparing. A measurement and not a check:
    /// run it with `--release --ignored --nocapture` and read the times it
    /// prints.
    #[tokio::test]
    #[ignore = "a measurement; prints its times"]
    async fn search_at_the_import_limits_is_timed() {
        use std::time::Instant;
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().filename(":memory:"))
            .await
            .unwrap();
        sqlx::migrate!().run(&pool).await.unwrap();
        let db = SqliteProvider::new(pool);
        // 255 bytes of a name, a host and a user name, with letters beyond
        // ASCII, whose case is folded the slow way, and 1024 of tags read as
        // a list of tags.
        let text = |seed: usize| {
            let mut t = format!("{seed:08}-");
            while t.len() + "Ärger".len() <= 255 {
                t.push_str("Ärger");
            }
            t
        };
        let tags = {
            let mut list = Vec::new();
            while serde_json::to_string(&list).unwrap().len() + 40 <= 1024 {
                list.push("Straße-Ölbaum-Ünterweg".to_string());
            }
            serde_json::to_string(&list).unwrap()
        };
        let mut folders = Vec::new();
        for i in 0..10_000 {
            let folder = db
                .create_folder(NewFolder {
                    name: text(i),
                    parent_id: folders.last().copied().filter(|_| i % 10 != 0),
                })
                .await
                .unwrap();
            folders.push(folder.id);
        }
        for i in 0..50_000 {
            db.create_session(NewSession {
                folder_id: folders[i % folders.len()],
                name: text(i),
                hostname: text(i + 1),
                port: 22,
                protocol: "ssh".to_string(),
                username: text(i + 2),
                auth_method: "password".to_string(),
                jump_host_id: None,
                tags: tags.clone(),
                icon: "desktop".to_string(),
                highlight_profile_id: None,
                credential_profile_id: None,
                legacy_algorithms: false,
                login_sequence_id: None,
            })
            .await
            .unwrap();
        }
        let start = Instant::now();
        let (f, s) = (
            db.list_folders().await.unwrap(),
            db.list_all_sessions().await.unwrap(),
        );
        println!(
            "reading {} folders and {} sessions, as the tree does: {:?}",
            f.len(),
            s.len(),
            start.elapsed()
        );
        for query in ["zzz", "ärger-nicht", r"Ölbaum\"] {
            let start = Instant::now();
            let (f, s) = db.search(query).await.unwrap();
            println!(
                "search {query:?}: {} folders, {} sessions, {:?}",
                f.len(),
                s.len(),
                start.elapsed()
            );
        }
    }
}
