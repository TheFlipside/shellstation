//! The user's own sessions that go through another user's jump host, in
//! `PostgreSQL` mode.
//!
//! A jump host has to be a session of the same owner (docs/DESIGN.md §4.5.1),
//! but a session can still name another user's from before the database
//! refused that. Such a session is not connected to (`resolve_jump_chain`),
//! and nothing keeps the jump host from being deleted. The foreign key then
//! takes it from the session that named it, which would connect directly
//! from then on, without anyone being told: refusing the deletion would let
//! one user's session keep another user from deleting their own.
//!
//! So each read of the tree notes here, in the local database, which of the
//! user's own SSH sessions name a jump host that is not the user's own. One
//! that is noted and names none any more has lost it, and is not connected
//! to directly, nor through as a jump host, until its owner saves a jump host
//! for it, or none, in the session dialog or with Bulk Edit. Nothing else
//! tells a deletion from the owner's own change on another machine: that the
//! jump host's ID is still in the tree does not, as any role can make a
//! session under the ID of one that was deleted. So a change on another
//! machine takes a save on this one as well.
//!
//! This is the local database's, and so holds on a machine and account that
//! read the tree while the session named the jump host: one that reads it
//! first after the deletion knows nothing of it. The table is made here and
//! not by a migration, as the tree orders' are (`tree_order`). In `SQLite`
//! mode every session is the user's own, and none of this is used.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use sqlx::{Row, SqlitePool};
use tokio::sync::Mutex;
use uuid::Uuid;

use super::models::Session;
use super::DbResult;

/// Tauri managed state: the notes in `PostgreSQL` mode, `None` in `SQLite`
/// mode.
pub struct JumpHostWatchState(pub Option<JumpHostWatch>);

/// The local database's table of the user's own sessions that name, or
/// named, another user's jump host.
#[derive(Clone)]
pub struct JumpHostWatch {
    pool: SqlitePool,
    /// How many saves have been forgotten, which a read of the tree takes
    /// before it reads the sessions (`mark`).
    saves: Arc<AtomicU64>,
    /// The sessions forgotten, each with the number of its last save. A note
    /// and a save are made one at a time, under this lock, so that a read of
    /// the tree from before a save does not note again what the save forgot.
    forgotten: Arc<Mutex<HashMap<Uuid, u64>>>,
}

/// Where the saves stood when a read of the tree began (`JumpHostWatch::mark`).
#[derive(Debug, Clone, Copy)]
pub struct Mark(u64);

/// A session of the user's own, by its ID and name.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct NotedSession {
    pub id: Uuid,
    pub name: String,
}

/// What a read of the tree found.
#[derive(Debug, Default, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpHostNotes {
    /// The user's own sessions that name another user's jump host.
    pub through_other: Vec<NotedSession>,
    /// The user's own sessions whose jump host of another user is gone.
    pub lost: Vec<NotedSession>,
}

/// Whether the jump host matters to a connect of `session`: only SSH goes
/// through one.
fn goes_through_jump_hosts(session: &Session) -> bool {
    session.protocol != "telnet"
}

impl JumpHostWatch {
    /// Use `pool`, the local database, and make the table if it is not there
    /// yet.
    pub async fn open(pool: SqlitePool) -> DbResult<Self> {
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS local_other_jump_hosts ( \
                 session_id TEXT PRIMARY KEY NOT NULL, \
                 jump_host_id TEXT NOT NULL \
             )",
        )
        .execute(&pool)
        .await
        .map_err(|e| format!("Failed to create the table of other users' jump hosts: {e}"))?;
        Ok(Self {
            pool,
            saves: Arc::new(AtomicU64::new(0)),
            forgotten: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Where the saves stand, to be taken before the sessions are read that
    /// are then handed to `note`.
    pub fn mark(&self) -> Mark {
        Mark(self.saves.load(Ordering::SeqCst))
    }

    /// The sessions noted, with the jump host each was noted with. A row
    /// that does not read as two IDs is left out.
    async fn noted(&self) -> DbResult<HashMap<Uuid, Uuid>> {
        let rows = sqlx::query("SELECT session_id, jump_host_id FROM local_other_jump_hosts")
            .fetch_all(&self.pool)
            .await
            .map_err(|e| {
                format!("Failed to read the sessions with another user's jump host: {e}")
            })?;
        Ok(rows
            .iter()
            .filter_map(|row| {
                let session: String = row.get("session_id");
                let jump_host: String = row.get("jump_host_id");
                Some((
                    Uuid::parse_str(&session).ok()?,
                    Uuid::parse_str(&jump_host).ok()?,
                ))
            })
            .collect())
    }

    /// Note what `sessions`, all that the tree holds, say of the user's own,
    /// and return it. `role` is the role the app connected as, and `mark`
    /// was taken before `sessions` were read: a session saved since is not
    /// noted again by them. The user's own sessions are always read whole,
    /// so one of them that is not listed is gone or no longer the user's,
    /// and a jump host that is not one of them is another user's.
    pub async fn note(
        &self,
        sessions: &[Session],
        role: &str,
        mark: Mark,
    ) -> DbResult<JumpHostNotes> {
        let own: HashMap<Uuid, &Session> = sessions
            .iter()
            .filter(|s| s.owner == role)
            .map(|s| (s.id, s))
            .collect();
        let forgotten = self.forgotten.lock().await;
        let saved_since = |session: &Uuid| forgotten.get(session).is_some_and(|&at| at > mark.0);
        let through_other: HashMap<Uuid, Uuid> = own
            .values()
            .filter(|s| goes_through_jump_hosts(s))
            .filter_map(|s| {
                let jump_host = s.jump_host_id?;
                (!own.contains_key(&jump_host)).then_some((s.id, jump_host))
            })
            .collect();
        let noted = self.noted().await?;

        let mut forget = Vec::new();
        let mut lost = Vec::new();
        for session in noted.keys() {
            let Some(row) = own.get(session).filter(|s| goes_through_jump_hosts(s)) else {
                forget.push(*session);
                continue;
            };
            match row.jump_host_id {
                // One of the user's own now, or another of another user's,
                // which is noted below.
                Some(_) => {
                    if !through_other.contains_key(session) {
                        forget.push(*session);
                    }
                }
                None => lost.push(*session),
            }
        }
        let write: Vec<(Uuid, Uuid)> = through_other
            .iter()
            .filter(|(session, _)| !saved_since(session))
            .filter(|(session, jump_host)| noted.get(session) != Some(jump_host))
            .map(|(session, jump_host)| (*session, *jump_host))
            .collect();
        if !forget.is_empty() || !write.is_empty() {
            let mut tx = self
                .pool
                .begin()
                .await
                .map_err(|e| format!("Failed to begin transaction: {e}"))?;
            for session in &forget {
                sqlx::query("DELETE FROM local_other_jump_hosts WHERE session_id = ?")
                    .bind(session.to_string())
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| format!("Failed to forget another user's jump host: {e}"))?;
            }
            for (session, jump_host) in &write {
                sqlx::query(
                    "INSERT INTO local_other_jump_hosts (session_id, jump_host_id) VALUES (?, ?) \
                     ON CONFLICT (session_id) DO UPDATE SET jump_host_id = excluded.jump_host_id",
                )
                .bind(session.to_string())
                .bind(jump_host.to_string())
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed to note another user's jump host: {e}"))?;
            }
            tx.commit()
                .await
                .map_err(|e| format!("Failed to commit: {e}"))?;
        }
        drop(forgotten);

        let named = |ids: Vec<Uuid>| {
            let mut found: Vec<NotedSession> = ids
                .into_iter()
                .filter_map(|id| {
                    own.get(&id).map(|s| NotedSession {
                        id,
                        name: s.name.clone(),
                    })
                })
                .collect();
            found.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
            found
        };
        Ok(JumpHostNotes {
            through_other: named(through_other.into_keys().collect()),
            lost: named(lost),
        })
    }

    /// Whether `session`, as read now, has lost the jump host of another
    /// user that it was noted with.
    pub async fn lost(&self, session: &Session) -> DbResult<bool> {
        if session.jump_host_id.is_some() || !goes_through_jump_hosts(session) {
            return Ok(false);
        }
        let row = sqlx::query("SELECT 1 FROM local_other_jump_hosts WHERE session_id = ?")
            .bind(session.id.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(|e| {
                format!("Failed to read the sessions with another user's jump host: {e}")
            })?;
        Ok(row.is_some())
    }

    /// Forget `sessions`, for which their owner has saved a jump host, or
    /// none. One that still names another user's is noted again at the next
    /// read of the tree.
    pub async fn forget(&self, sessions: &[Uuid]) -> DbResult<()> {
        if sessions.is_empty() {
            return Ok(());
        }
        // Recorded before the rows are deleted. Where the deletion fails,
        // the notes stay and the sessions stay refused until the next save.
        let mut forgotten = self.forgotten.lock().await;
        let save = self.saves.fetch_add(1, Ordering::SeqCst) + 1;
        for session in sessions {
            forgotten.insert(*session, save);
        }
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| format!("Failed to begin transaction: {e}"))?;
        for session in sessions {
            sqlx::query("DELETE FROM local_other_jump_hosts WHERE session_id = ?")
                .bind(session.to_string())
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed to forget another user's jump host: {e}"))?;
        }
        tx.commit()
            .await
            .map_err(|e| format!("Failed to commit: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

    use super::*;

    async fn local() -> JumpHostWatch {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().filename(":memory:"))
            .await
            .unwrap();
        JumpHostWatch::open(pool).await.unwrap()
    }

    fn session(name: &str, owner: &str, jump_host_id: Option<Uuid>) -> Session {
        Session {
            id: Uuid::new_v4(),
            folder_id: Uuid::new_v4(),
            name: name.to_string(),
            hostname: "host.example".to_string(),
            port: 22,
            protocol: "ssh".to_string(),
            username: String::new(),
            auth_method: "profile".to_string(),
            jump_host_id,
            tags: String::new(),
            icon: String::new(),
            sort_order: 0,
            highlight_profile_id: None,
            credential_profile_id: None,
            legacy_algorithms: false,
            login_sequence_id: None,
            owner: owner.to_string(),
            visibility: "shared".to_string(),
        }
    }

    fn names(found: &[NotedSession]) -> Vec<&str> {
        found.iter().map(|s| s.name.as_str()).collect()
    }

    #[tokio::test]
    async fn a_session_whose_jump_host_of_another_user_is_deleted_has_lost_it() {
        let watch = local().await;
        let theirs = session("bastion", "them", None);
        let own_bastion = session("own bastion", "me", None);
        let mut through = session("through", "me", Some(theirs.id));
        let mine = session("mine", "me", Some(own_bastion.id));
        let other_users = session("theirs", "them", Some(theirs.id));
        let mut telnet = session("telnet", "me", Some(theirs.id));
        telnet.protocol = "telnet".to_string();

        let all = [
            theirs.clone(),
            own_bastion.clone(),
            through.clone(),
            mine.clone(),
            other_users.clone(),
            telnet.clone(),
        ];
        let notes = watch.note(&all, "me", watch.mark()).await.unwrap();
        assert_eq!(names(&notes.through_other), ["through"]);
        assert!(notes.lost.is_empty());
        assert!(!watch.lost(&through).await.unwrap());

        // Deleted by its owner: the foreign key takes it from the session,
        // and the user does not see it any more.
        through.jump_host_id = None;
        let all = [own_bastion.clone(), through.clone(), mine.clone()];
        // Before the tree is read again as well as after.
        assert!(watch.lost(&through).await.unwrap());
        let notes = watch.note(&all, "me", watch.mark()).await.unwrap();
        assert!(notes.through_other.is_empty());
        assert_eq!(names(&notes.lost), ["through"]);
        assert!(watch.lost(&through).await.unwrap());
        // And so it stays, read after read.
        assert_eq!(
            names(&watch.note(&all, "me", watch.mark()).await.unwrap().lost),
            ["through"]
        );

        // A save of its jump host, or of none, ends it.
        watch.forget(&[through.id]).await.unwrap();
        assert!(!watch.lost(&through).await.unwrap());
        assert_eq!(
            watch.note(&all, "me", watch.mark()).await.unwrap(),
            JumpHostNotes::default()
        );
    }

    #[tokio::test]
    async fn a_jump_host_whose_id_is_still_in_the_tree_is_lost_all_the_same() {
        // Any role can make a session under the ID of one that was deleted,
        // so that the ID is listed tells nothing: only a save here ends it.
        let watch = local().await;
        let theirs = session("bastion", "them", None);
        let mut through = session("through", "me", Some(theirs.id));
        watch
            .note(&[theirs.clone(), through.clone()], "me", watch.mark())
            .await
            .unwrap();
        through.jump_host_id = None;
        let notes = watch
            .note(&[theirs.clone(), through.clone()], "me", watch.mark())
            .await
            .unwrap();
        assert_eq!(names(&notes.lost), ["through"]);
        assert!(watch.lost(&through).await.unwrap());
    }

    #[tokio::test]
    async fn a_read_of_the_tree_from_before_a_save_does_not_note_again() {
        let watch = local().await;
        let theirs = session("bastion", "them", None);
        let mut through = session("through", "me", Some(theirs.id));
        watch
            .note(&[through.clone()], "me", watch.mark())
            .await
            .unwrap();

        // A read that began before the save, which saved none, and whose
        // sessions still name the jump host.
        let before = watch.mark();
        let stale = [through.clone()];
        watch.forget(&[through.id]).await.unwrap();
        let notes = watch.note(&stale, "me", before).await.unwrap();
        assert!(notes.lost.is_empty());
        through.jump_host_id = None;
        assert!(!watch.lost(&through).await.unwrap());

        // A read that began after it notes as before.
        through.jump_host_id = Some(theirs.id);
        let notes = watch
            .note(&[through.clone()], "me", watch.mark())
            .await
            .unwrap();
        assert_eq!(names(&notes.through_other), ["through"]);
    }

    #[tokio::test]
    async fn a_session_that_goes_elsewhere_is_forgotten_or_noted_anew() {
        let watch = local().await;
        let theirs = session("bastion", "them", None);
        let others = session("other bastion", "someone", None);
        let own_bastion = session("own bastion", "me", None);
        let mut through = session("through", "me", Some(theirs.id));
        watch
            .note(&[through.clone()], "me", watch.mark())
            .await
            .unwrap();

        // Another user's jump host once more: noted with that one.
        through.jump_host_id = Some(others.id);
        watch
            .note(&[through.clone()], "me", watch.mark())
            .await
            .unwrap();
        assert_eq!(watch.noted().await.unwrap()[&through.id], others.id);

        // One of the user's own: forgotten, and losing it later is no loss.
        through.jump_host_id = Some(own_bastion.id);
        watch
            .note(&[through.clone(), own_bastion.clone()], "me", watch.mark())
            .await
            .unwrap();
        through.jump_host_id = None;
        assert!(!watch.lost(&through).await.unwrap());

        // A session that is gone, or no longer the user's, is forgotten.
        let mut gone = session("gone", "me", Some(theirs.id));
        watch
            .note(&[gone.clone()], "me", watch.mark())
            .await
            .unwrap();
        watch.note(&[], "me", watch.mark()).await.unwrap();
        gone.jump_host_id = None;
        assert!(!watch.lost(&gone).await.unwrap());

        // So is one that is Telnet now, which goes through no jump host.
        let mut telnet = session("telnet", "me", Some(theirs.id));
        watch
            .note(&[telnet.clone()], "me", watch.mark())
            .await
            .unwrap();
        telnet.protocol = "telnet".to_string();
        telnet.jump_host_id = None;
        watch
            .note(&[telnet.clone()], "me", watch.mark())
            .await
            .unwrap();
        assert!(watch.noted().await.unwrap().is_empty());
        assert!(!watch.lost(&telnet).await.unwrap());
    }

    #[tokio::test]
    async fn what_does_not_read_as_an_id_is_left_out() {
        let watch = local().await;
        sqlx::query(
            "INSERT INTO local_other_jump_hosts (session_id, jump_host_id) VALUES ('x', 'y')",
        )
        .execute(&watch.pool)
        .await
        .unwrap();
        assert!(watch.noted().await.unwrap().is_empty());
        assert_eq!(
            watch.note(&[], "me", watch.mark()).await.unwrap(),
            JumpHostNotes::default()
        );
    }
}
