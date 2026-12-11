use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;

use crate::config::ConfigState;
use crate::db::models::Session;
use crate::db::{DbState, PgPoolState};
use crate::login_pins::{
    name_for_message, unconfirmable, Assigned, JumpHostPin, LoginPinState, SessionPin, UsedAs,
};

use super::MAX_JUMP_HOPS;

// What a user has confirmed of another user's shared session, for the
// dialog in which they assign a credential profile and a login sequence of
// their own to it (**My Login**); see `login_pins.rs` for why. The dialog
// asks what was confirmed before, to show what has changed since, and
// confirms what it shows when the user saves. In both commands the first
// session is the one the dialog is for, and the others are its jump hosts,
// in the order a connection goes on from one to the next.

/// A session as the dialog showed it to the user, and which session it is.
/// The fields are named as the frontend's session has them, which is how the
/// backend sends a session. Of a jump host the dialog shows the host, the
/// port and, as the next entry, the jump host it goes on to; the rest is
/// taken as sent and not looked at.
///
/// With it is what the dialog showed as assigned to the session: the
/// credential profile the user picked for it, which the dialog shows for an
/// SSH session and its jump hosts, and the login sequence, for the session
/// the dialog is for. They are named apart from the session's own
/// `credential_profile_id` and `login_sequence_id`, which are what its row
/// names and count for its owner alone.
#[derive(Debug, Deserialize)]
pub struct ShownSession {
    id: String,
    protocol: String,
    hostname: String,
    port: i32,
    username: String,
    legacy_algorithms: bool,
    jump_host_id: Option<String>,
    #[serde(default)]
    assigned_profile_id: Option<String>,
    #[serde(default)]
    assigned_login_sequence_id: Option<String>,
}

/// What was confirmed of a session, for the dialog: of the session it is
/// for, all of it; of a jump host, what a jump host is held to, with the
/// rest left out.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct ConfirmedBefore {
    protocol: Option<String>,
    hostname: String,
    port: i32,
    username: Option<String>,
    legacy_algorithms: Option<bool>,
    jump_host_id: Option<Uuid>,
    /// What the user had assigned to it then.
    credential_profile_id: Option<Uuid>,
    login_sequence_id: Option<Uuid>,
}

impl From<SessionPin> for ConfirmedBefore {
    fn from(pin: SessionPin) -> Self {
        Self {
            protocol: Some(pin.protocol),
            hostname: pin.hostname,
            port: pin.port,
            username: Some(pin.username),
            legacy_algorithms: Some(pin.legacy_algorithms),
            jump_host_id: pin.jump_host_id,
            credential_profile_id: pin.credential_profile_id,
            login_sequence_id: pin.login_sequence_id,
        }
    }
}

impl From<JumpHostPin> for ConfirmedBefore {
    fn from(pin: JumpHostPin) -> Self {
        Self {
            protocol: None,
            hostname: pin.hostname,
            port: pin.port,
            username: None,
            legacy_algorithms: None,
            jump_host_id: pin.jump_host_id,
            credential_profile_id: pin.credential_profile_id,
            login_sequence_id: None,
        }
    }
}

fn parse_uuid(s: &str) -> Result<Uuid, String> {
    Uuid::parse_str(s).map_err(|e| format!("Invalid UUID '{s}': {e}"))
}

/// As many sessions as one dialog shows: the session and its jump hosts.
const MAX_SHOWN: usize = MAX_JUMP_HOPS + 1;

const CHANGED_SINCE_SHOWN: &str =
    "A session shown here has been changed since this dialog was opened, so \
     nothing was saved. Close the dialog, refresh the session list, and open \
     My Login again to see what the session connects to now.";

/// Check that `now`, a session as it is in the database at this moment,
/// names what the dialog showed of it, and can be confirmed at all.
///
/// The dialog shows the sessions as the window last loaded them, and the
/// user confirms what they see. A session that its owner has changed in the
/// meantime is therefore not confirmed: the pin would be for something the
/// user has not looked at. Nor is one that names what the dialog cannot
/// show for what it is; see [`unconfirmable`].
fn check_as_shown(shown: &ShownSession, now: &Session, used_as: UsedAs) -> Result<(), String> {
    let shown_jump_host = shown.jump_host_id.as_deref().map(parse_uuid).transpose()?;
    let as_jump_host = shown.hostname == now.hostname
        && shown.port == now.port
        && shown_jump_host == now.jump_host_id;
    let as_shown = match used_as {
        UsedAs::JumpHost => as_jump_host,
        UsedAs::Target => {
            as_jump_host
                && shown.protocol == now.protocol
                && shown.username == now.username
                && shown.legacy_algorithms == now.legacy_algorithms
        }
    };
    if !as_shown {
        return Err(CHANGED_SINCE_SHOWN.to_string());
    }
    if let Some(why) = unconfirmable(now, used_as) {
        return Err(format!(
            "\"{}\" cannot be confirmed: {why}. Nothing was saved. Its owner \
             can set it right.",
            name_for_message(&now.name)
        ));
    }
    Ok(())
}

const ASSIGNED_SINCE_SHOWN: &str =
    "What is assigned to a session shown here has been changed since this \
     dialog was opened, so nothing was confirmed. Close the dialog and open \
     My Login again to see what is assigned now.";

/// Check that what the user has assigned to a session now, `now`, is what
/// the dialog showed, and give that back to be confirmed.
///
/// The dialog writes what the user picked before it confirms, so the two
/// are the same unless something else assigned in between. A profile is
/// compared where the dialog shows one, which it does not for a Telnet
/// session (`telnet`), and a login sequence for the session the dialog is
/// for.
fn check_assigned_as_shown(
    shown: &ShownSession,
    now: Assigned,
    used_as: UsedAs,
    telnet: bool,
) -> Result<Assigned, String> {
    let id = |text: &Option<String>| {
        text.as_deref()
            .filter(|s| !s.is_empty())
            .map(parse_uuid)
            .transpose()
    };
    let profile = id(&shown.assigned_profile_id)?;
    let sequence = match used_as {
        UsedAs::Target => id(&shown.assigned_login_sequence_id)?,
        UsedAs::JumpHost => None,
    };
    if !telnet && profile != now.credential_profile_id {
        return Err(ASSIGNED_SINCE_SHOWN.to_string());
    }
    if used_as == UsedAs::Target && sequence != now.login_sequence_id {
        return Err(ASSIGNED_SINCE_SHOWN.to_string());
    }
    Ok(Assigned {
        credential_profile_id: profile,
        login_sequence_id: sequence,
    })
}

/// Confirm what the dialog showed of a session and its jump hosts, so that
/// what the user assigns to them is used for it.
///
/// Each session is read again here, and all of them are confirmed or none:
/// see [`check_as_shown`]. The sessions have to be the chain the dialog
/// shows: each but the last names the next as its jump host, so that a
/// session is confirmed as a jump host only where it is one. What is
/// assigned to them is confirmed with them, and has to be what the dialog
/// showed: see [`check_assigned_as_shown`].
#[tauri::command]
pub async fn session_login_confirm(
    db: State<'_, DbState>,
    pg: State<'_, PgPoolState>,
    config: State<'_, ConfigState>,
    pins: State<'_, LoginPinState>,
    sessions: Vec<ShownSession>,
) -> Result<(), String> {
    let Some(pool) = pg.0.as_ref() else {
        return Err("Sessions are confirmed only in PostgreSQL mode".to_string());
    };
    let ident = super::session_credentials::require_user_ident(&config)?;
    if sessions.is_empty() || sessions.len() > MAX_SHOWN {
        return Err(format!(
            "Between 1 and {MAX_SHOWN} sessions are confirmed at a time"
        ));
    }
    let mut rows = Vec::with_capacity(sessions.len());
    for (i, shown) in sessions.iter().enumerate() {
        let id = parse_uuid(&shown.id)?;
        // A session that is gone, or no longer shared, reads the same.
        let now = db.0.get_session(id).await?.ok_or_else(|| {
            "A session shown here is no longer there, or no longer shared with \
             you, so nothing was saved. Close the dialog and refresh the \
             session list."
                .to_string()
        })?;
        let used_as = if i == 0 {
            UsedAs::Target
        } else {
            UsedAs::JumpHost
        };
        check_as_shown(shown, &now, used_as)?;
        rows.push(now);
    }
    if !is_chain(&rows) {
        return Err(CHANGED_SINCE_SHOWN.to_string());
    }
    // As the backend connects: whatever is not Telnet is SSH, and only an
    // SSH session uses a profile and goes through jump hosts.
    let telnet = rows.first().is_some_and(|s| s.protocol == "telnet");
    let mut assigned = Vec::with_capacity(rows.len());
    for (i, (shown, row)) in sessions.iter().zip(&rows).enumerate() {
        let id = row.id.to_string();
        let now = Assigned {
            credential_profile_id: if telnet {
                None
            } else {
                super::session_credentials::query_user_credential(pool, &id, &ident).await?
            },
            login_sequence_id: if i == 0 {
                super::session_login_sequences::query_user_login_sequence(pool, &id, &ident).await?
            } else {
                None
            },
        };
        let used_as = if i == 0 {
            UsedAs::Target
        } else {
            UsedAs::JumpHost
        };
        assigned.push(check_assigned_as_shown(shown, now, used_as, telnet)?);
    }
    let mut rows = rows.into_iter().zip(assigned);
    // Not empty, as checked above.
    let Some((target, target_assigned)) = rows.next() else {
        return Err("No session to confirm".to_string());
    };
    pins.confirm(
        (target.id, SessionPin::of(&target, target_assigned)),
        rows.map(|(hop, a)| (hop.id, JumpHostPin::of(&hop, a.credential_profile_id)))
            .collect(),
    )
}

/// Forget what the user confirmed of a session as the one connected to, once
/// the dialog has cleared everything the user assigned to it; see
/// [`LoginPinState::forget`]. It reads nothing of the session, which can
/// have changed since or be gone: forgetting asks for no look at it.
#[tauri::command]
pub async fn session_login_forget(
    pins: State<'_, LoginPinState>,
    session_id: String,
) -> Result<(), String> {
    pins.forget(parse_uuid(&session_id)?)
}

/// Whether each session but the last names the next as its jump host.
fn is_chain(sessions: &[Session]) -> bool {
    sessions
        .windows(2)
        .all(|pair| pair[0].jump_host_id == Some(pair[1].id))
}

/// What the user confirmed before of the session the dialog is for, the
/// first, and of its jump hosts, the others; `null` for one that was never
/// confirmed. Of a jump host it is what was confirmed of it as one, or else
/// as a session connected to, as far as a jump host is held to that.
#[tauri::command]
pub async fn session_login_confirmed(
    pins: State<'_, LoginPinState>,
    session_ids: Vec<String>,
) -> Result<Vec<Option<ConfirmedBefore>>, String> {
    if session_ids.len() > MAX_SHOWN {
        return Err(format!(
            "At most {MAX_SHOWN} sessions are asked for at a time"
        ));
    }
    let mut before = Vec::with_capacity(session_ids.len());
    for (i, id) in session_ids.iter().enumerate() {
        let confirmed = pins.confirmed(parse_uuid(id)?)?;
        before.push(if i == 0 {
            confirmed.target.map(ConfirmedBefore::from)
        } else {
            confirmed.as_jump_host().map(ConfirmedBefore::from)
        });
    }
    Ok(before)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::login_pins::tests::session as a_session;

    fn session() -> Session {
        let mut session = a_session("core");
        session.jump_host_id = Some(Uuid::new_v4());
        session
    }

    fn shown(session: &Session) -> ShownSession {
        ShownSession {
            id: session.id.to_string(),
            protocol: session.protocol.clone(),
            hostname: session.hostname.clone(),
            port: session.port,
            username: session.username.clone(),
            legacy_algorithms: session.legacy_algorithms,
            jump_host_id: session.jump_host_id.map(|id| id.to_string()),
            assigned_profile_id: None,
            assigned_login_sequence_id: None,
        }
    }

    #[test]
    fn a_session_is_confirmed_as_the_dialog_showed_it() {
        let now = session();
        assert_eq!(check_as_shown(&shown(&now), &now, UsedAs::Target), Ok(()));
        assert_eq!(check_as_shown(&shown(&now), &now, UsedAs::JumpHost), Ok(()));
        // The jump host's ID is read in any form `Uuid` reads.
        let mut upper = shown(&now);
        upper.jump_host_id = upper.jump_host_id.map(|id| id.to_uppercase());
        assert_eq!(check_as_shown(&upper, &now, UsedAs::Target), Ok(()));
    }

    #[test]
    fn a_session_changed_since_it_was_shown_is_not_confirmed() {
        let now = session();
        let stale = |used_as, change: fn(&mut ShownSession)| {
            let mut shown = shown(&now);
            change(&mut shown);
            check_as_shown(&shown, &now, used_as)
        };
        for used_as in [UsedAs::Target, UsedAs::JumpHost] {
            for result in [
                stale(used_as, |s| s.hostname = "before.example".to_string()),
                stale(used_as, |s| s.port = 2222),
                stale(used_as, |s| s.jump_host_id = None),
                stale(used_as, |s| {
                    s.jump_host_id = Some(Uuid::new_v4().to_string());
                }),
            ] {
                let error = result.unwrap_err();
                assert!(
                    error.contains("changed since this dialog was opened"),
                    "{error}"
                );
                assert!(error.contains("nothing was saved"), "{error}");
            }
            assert!(
                stale(used_as, |s| s.jump_host_id = Some("no-uuid".to_string()))
                    .unwrap_err()
                    .starts_with("Invalid UUID")
            );
        }
        // What the dialog shows of the session it is for, and not of a jump
        // host.
        for change in [
            (|s| s.protocol = "telnet".to_string()) as fn(&mut ShownSession),
            |s| s.username = "root".to_string(),
            |s| s.legacy_algorithms = true,
        ] {
            assert!(stale(UsedAs::Target, change).is_err());
            assert_eq!(stale(UsedAs::JumpHost, change), Ok(()));
        }
    }

    #[test]
    fn what_is_assigned_is_confirmed_as_the_dialog_showed_it() {
        let now = session();
        let profile = Uuid::new_v4();
        let sequence = Uuid::new_v4();
        let mut sent = shown(&now);
        sent.assigned_profile_id = Some(profile.to_string());
        sent.assigned_login_sequence_id = Some(sequence.to_string());
        let both = Assigned {
            credential_profile_id: Some(profile),
            login_sequence_id: Some(sequence),
        };
        assert_eq!(
            check_assigned_as_shown(&sent, both, UsedAs::Target, false),
            Ok(both)
        );
        // Something else assigned in between: another profile, another
        // sequence, or none.
        for now in [
            Assigned {
                credential_profile_id: Some(Uuid::new_v4()),
                ..both
            },
            Assigned {
                login_sequence_id: Some(Uuid::new_v4()),
                ..both
            },
            Assigned {
                credential_profile_id: None,
                ..both
            },
            Assigned::NONE,
        ] {
            let error = check_assigned_as_shown(&sent, now, UsedAs::Target, false).unwrap_err();
            assert!(error.contains("nothing was confirmed"), "{error}");
        }
        // Of a jump host only the profile counts, and nothing is confirmed
        // of a sequence the dialog does not show for one.
        let only_profile = Assigned {
            credential_profile_id: Some(profile),
            login_sequence_id: None,
        };
        assert_eq!(
            check_assigned_as_shown(&sent, only_profile, UsedAs::JumpHost, false),
            Ok(only_profile)
        );
        // The dialog shows no profile for a Telnet session, so one that is
        // there is not held against it, and none is confirmed.
        let mut telnet = shown(&now);
        telnet.assigned_login_sequence_id = Some(sequence.to_string());
        let there = Assigned {
            credential_profile_id: Some(profile),
            login_sequence_id: Some(sequence),
        };
        assert_eq!(
            check_assigned_as_shown(&telnet, there, UsedAs::Target, true),
            Ok(Assigned {
                credential_profile_id: None,
                login_sequence_id: Some(sequence),
            })
        );
        // An empty pick is none.
        let mut empty = shown(&now);
        empty.assigned_profile_id = Some(String::new());
        assert_eq!(
            check_assigned_as_shown(&empty, Assigned::NONE, UsedAs::Target, false),
            Ok(Assigned::NONE)
        );
        let mut odd = shown(&now);
        odd.assigned_profile_id = Some("no-uuid".to_string());
        assert!(
            check_assigned_as_shown(&odd, Assigned::NONE, UsedAs::Target, false)
                .unwrap_err()
                .starts_with("Invalid UUID")
        );
    }

    #[test]
    fn what_the_dialog_cannot_show_for_what_it_is_is_not_confirmed() {
        let mut now = session();
        now.port = 65536 + 22;
        let error = check_as_shown(&shown(&now), &now, UsedAs::Target).unwrap_err();
        // It says which of the sessions shown it is.
        assert!(
            error.starts_with("\"core\" cannot be confirmed: its port is none"),
            "{error}"
        );
        assert!(error.contains("Nothing was saved"), "{error}");
        // A protocol that is neither counts for the session, not for a jump
        // host, whose own protocol is not used.
        let mut now = session();
        now.protocol = "ssh2".to_string();
        assert!(check_as_shown(&shown(&now), &now, UsedAs::Target).is_err());
        assert_eq!(check_as_shown(&shown(&now), &now, UsedAs::JumpHost), Ok(()));
    }

    #[test]
    fn the_sessions_confirmed_together_are_a_chain() {
        let far = a_session("far");
        let mut near = a_session("near");
        near.jump_host_id = Some(far.id);
        let mut target = a_session("target");
        target.jump_host_id = Some(near.id);

        assert!(is_chain(&[target.clone()]));
        assert!(is_chain(&[target.clone(), near.clone(), far.clone()]));
        // The last may go on to one the dialog could not show.
        assert!(is_chain(&[target.clone(), near.clone()]));
        // But none is confirmed as a jump host that is not one of these.
        assert!(!is_chain(&[target.clone(), far.clone()]));
        assert!(!is_chain(&[near.clone(), target.clone()]));
        assert!(!is_chain(&[target.clone(), target]));
        assert!(!is_chain(&[far, near]));
    }

    #[test]
    fn a_shown_session_is_read_as_the_dialog_sends_one() {
        // The dialog passes on these fields of a session as it got them from
        // the backend.
        let now = session();
        let sent = serde_json::json!({
            "id": now.id,
            "protocol": now.protocol,
            "hostname": now.hostname,
            "port": now.port,
            "username": now.username,
            "legacy_algorithms": now.legacy_algorithms,
            "jump_host_id": now.jump_host_id,
        });
        let shown: ShownSession = serde_json::from_value(sent).unwrap();
        assert_eq!(check_as_shown(&shown, &now, UsedAs::Target), Ok(()));
        // And a whole session, as the backend sends one, has all of them.
        let whole: ShownSession =
            serde_json::from_value(serde_json::to_value(&now).unwrap()).unwrap();
        assert_eq!(check_as_shown(&whole, &now, UsedAs::Target), Ok(()));
    }

    #[test]
    fn what_was_confirmed_is_sent_with_what_a_jump_host_is_not_held_to_left_out() {
        let now = session();
        let of_session =
            serde_json::to_value(ConfirmedBefore::from(SessionPin::of(&now, Assigned::NONE)))
                .unwrap();
        assert_eq!(
            of_session,
            serde_json::json!({
                "protocol": "ssh",
                "hostname": "switch.example",
                "port": 22,
                "username": "admin",
                "legacy_algorithms": false,
                "jump_host_id": now.jump_host_id,
                "credential_profile_id": null,
                "login_sequence_id": null,
            })
        );
        let of_jump_host =
            serde_json::to_value(ConfirmedBefore::from(JumpHostPin::of(&now, None))).unwrap();
        assert_eq!(
            of_jump_host,
            serde_json::json!({
                "protocol": null,
                "hostname": "switch.example",
                "port": 22,
                "username": null,
                "legacy_algorithms": null,
                "jump_host_id": now.jump_host_id,
                "credential_profile_id": null,
                "login_sequence_id": null,
            })
        );
    }
}
