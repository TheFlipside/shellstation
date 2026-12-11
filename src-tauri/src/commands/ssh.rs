use tauri::{AppHandle, State};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::config::ConfigState;
use crate::session_logger::SessionLogState;
use crate::ssh::{establish_ssh_connection, JumpHop, SshConnectParams, SshState};

use super::{
    connection, release_session, validate_dimensions, ConnectSetup, TerminalReadyState,
    MAX_JUMP_HOPS, MAX_WRITE_SIZE,
};

/// Refuse a user name typed into Quick Connect that a saved session could
/// not have (`validate_session_fields`): one longer than 255 bytes, or with
/// a control character in it, which the tab's title would show as it is,
/// or with whitespace at its start or end, which does not show there.
/// Quick Connect trims that whitespace before it sends one.
fn validate_quick_connect_username(user: &str) -> Result<(), String> {
    if user.len() > super::MAX_USERNAME_LEN {
        return Err(format!(
            "Username too long (max {} bytes)",
            super::MAX_USERNAME_LEN
        ));
    }
    if user.chars().any(char::is_control) {
        return Err("Username must not contain control characters".to_string());
    }
    if user.starts_with(char::is_whitespace) || user.ends_with(char::is_whitespace) {
        return Err("Username must not start or end with whitespace".to_string());
    }
    Ok(())
}

/// Connect to a remote host via SSH. Returns the session `ID`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ssh_connect(
    app_handle: AppHandle,
    state: State<'_, SshState>,
    ready_state: State<'_, TerminalReadyState>,
    logger_state: State<'_, SessionLogState>,
    config: State<'_, ConfigState>,
    page: String,
    host: String,
    port: u16,
    username: String,
    auth_method: String,
    auth_credential: String,
    cols: u16,
    rows: u16,
    jump_hops: Option<Vec<JumpHop>>,
) -> Result<String, String> {
    ready_state.check_page(&page)?;
    validate_dimensions(cols, rows)?;
    let settings = connection::current(&config)?;
    let hops = jump_hops.unwrap_or_default();
    if hops.len() > MAX_JUMP_HOPS {
        return Err(format!("Too many jump hops (max {MAX_JUMP_HOPS})"));
    }
    for user in hops
        .iter()
        .map(|hop| hop.username.as_str())
        .chain([username.as_str()])
    {
        validate_quick_connect_username(user)?;
    }
    let id = Uuid::new_v4().to_string();

    // Brief lock: check capacity only.
    {
        let manager = state.manager.lock().await;
        manager.check_capacity()?;
    }

    let logger = Some(std::sync::Arc::clone(&logger_state.0));
    let setup = ConnectSetup::begin(
        &id,
        &format!("{username}@{host}"),
        page,
        &ready_state,
        &logger_state,
    )?;

    // Create ready signal so the reader task waits for the frontend listener.
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
    setup.add_ready_signal(move || {
        let _ = ready_tx.send(());
    });

    // Establish connection WITHOUT holding the manager lock so other
    // sessions remain fully usable during the (potentially slow) handshake.
    let session = establish_ssh_connection(
        SshConnectParams {
            id: id.clone(),
            host,
            port,
            username,
            auth_method,
            auth_credential: Zeroizing::new(auth_credential),
            cols,
            rows,
            app_handle,
            jump_hops: hops,
            legacy_algorithms: false,
            restrict_private_ips: settings.restrict_private_ips,
            connect_timeout_secs: settings.connect_timeout_secs,
            keepalive_interval_secs: settings.keepalive_interval_secs,
            keepalive_max: settings.keepalive_max as usize,
            logger,
            kbd_interactive_senders: std::sync::Arc::clone(&state.kbd_interactive_senders),
            ready_rx,
            login_sequence: None,
        },
        &state.host_verify_senders,
    )
    .await?;

    // Brief lock: re-check capacity and register atomically.
    {
        let mut manager = state.manager.lock().await;
        setup.check_page_unchanged()?;
        manager.register_session(id.clone(), session)?;
    }

    setup.disarm();
    Ok(id)
}

/// Write data to an SSH session's channel.
#[tauri::command]
pub async fn ssh_write(state: State<'_, SshState>, id: String, data: String) -> Result<(), String> {
    if data.len() > MAX_WRITE_SIZE {
        return Err("Write data exceeds maximum size".to_string());
    }
    let (handle, channel_id, write_sem) = {
        let manager = state.manager.lock().await;
        let (h, cid) = manager.get_write_handle(&id)?;
        (h, cid, manager.get_write_semaphore(&id)?)
    };
    // Bound the number of in-flight write tasks. russh's `handle.data` posts
    // onto an internal bounded channel; if the SSH socket is stalled and that
    // channel back-pressures, a sustained IPC flood would otherwise spawn an
    // unbounded number of parked tasks each owning up to `MAX_WRITE_SIZE`
    // bytes — turning a worker-stall DoS into a heap-exhaustion DoS. Reject
    // when too many are already pending; the frontend should back off.
    let Ok(permit) = write_sem.try_acquire_owned() else {
        return Err("Too many pending writes for this session".to_string());
    };
    tokio::spawn(async move {
        let _permit = permit; // released when the task ends

        // The error hands back the unsent payload. Never log it, nor its
        // length: it is the user's raw input and can be a password typed at
        // a prompt.
        if handle.data(channel_id, data.into_bytes()).await.is_err() {
            tracing::warn!(session_id = %id, "ssh_write: connection closed, data not sent");
        }
    });
    Ok(())
}

/// Resize the PTY on an SSH session.
#[tauri::command]
pub async fn ssh_resize(
    state: State<'_, SshState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    validate_dimensions(cols, rows)?;
    let resize_tx = {
        let manager = state.manager.lock().await;
        manager.get_resize_sender(&id)?
    };
    // Watch channel: send_replace is infallible and overwrites any pending
    // un-consumed value. Under a resize burst the reader picks up the most
    // recent dimensions on its next iteration — intermediate values are
    // correctly discarded, including the newest one (which the previous
    // try_send approach could lose if the queue was already full).
    resize_tx.send_replace(Some(crate::ssh::ResizeRequest {
        cols: u32::from(cols),
        rows: u32::from(rows),
    }));
    Ok(())
}

/// Disconnect an SSH session.
#[tauri::command]
pub async fn ssh_disconnect(
    state: State<'_, SshState>,
    ready_state: State<'_, TerminalReadyState>,
    logger_state: State<'_, SessionLogState>,
    id: String,
) -> Result<(), String> {
    let session = state.manager.lock().await.remove(&id)?;
    // Released only for a session found here, so an id of another protocol
    // cannot close that session's log; one cleared by a page load was
    // released then. Released before the close below, which can take a few
    // seconds, so a command dropped meanwhile cannot skip it.
    release_session(&id, &ready_state, &logger_state);
    // Close outside the lock: waiting for the server must not stall the
    // other sessions. Waiting at all means a reconnect cannot reach the
    // device before it has seen this session end.
    session.close().await;
    tracing::info!(session_id = %id, "SSH session disconnected");
    Ok(())
}

/// The window shows the prompt of session `id` now, a host key's or a
/// login's: the time to answer it starts.
///
/// Until then it waits for its turn behind other prompts. Like the two
/// answers below this does not take the `SshManager` lock.
#[tauri::command]
pub async fn ssh_prompt_shown(state: State<'_, SshState>, id: String) -> Result<(), String> {
    state.unseen_prompts.shown(&id);
    Ok(())
}

/// Respond to a pending keyboard-interactive authentication prompt.
///
/// No `responses` is the user's Cancel, which ends the login. It is told
/// apart from an empty list, the answer to a request that only shows a text
/// and asks nothing, so that Cancel ends the login there as well.
///
/// Same deadlock-avoidance pattern as `ssh_host_verify_response`: uses
/// `std::sync::Mutex` instead of the manager's `tokio::Mutex`.
#[tauri::command]
pub async fn ssh_kbd_interactive_response(
    state: State<'_, SshState>,
    id: String,
    responses: Option<Vec<String>>,
) -> Result<(), String> {
    let mut senders = state
        .kbd_interactive_senders
        .lock()
        .map_err(|e| format!("Kbd-interactive sender lock poisoned: {e}"))?;
    let sender = senders
        .remove(&id)
        .ok_or_else(|| format!("No pending kbd-interactive prompt for session {id}"))?;
    let Some(responses) = responses else {
        // Dropping the sender tells the login, which waits for it.
        return Ok(());
    };
    sender
        .send(Zeroizing::new(responses))
        .map_err(|_| "Kbd-interactive channel closed".to_string())
}

/// Respond to a pending host key verification request.
///
/// This intentionally does `NOT` acquire the main `SshManager` `tokio::Mutex`.
/// The `connect()` call holds that lock while awaiting the verification
/// response — if we also locked it here we would deadlock.
#[tauri::command]
pub async fn ssh_host_verify_response(
    state: State<'_, SshState>,
    id: String,
    accept: bool,
) -> Result<(), String> {
    let mut senders = state
        .host_verify_senders
        .lock()
        .map_err(|e| format!("Verify sender lock poisoned: {e}"))?;
    let sender = senders
        .remove(&id)
        .ok_or_else(|| format!("No pending verification for session {id}"))?;
    sender
        .send(accept)
        .map_err(|_| "Verification channel closed".to_string())
}

#[cfg(test)]
mod tests {
    use super::validate_quick_connect_username;

    #[test]
    fn quick_connect_takes_a_user_name_a_session_could_have() {
        for fine in ["admin", "ad min", "Ärger", ""] {
            assert_eq!(validate_quick_connect_username(fine), Ok(()), "{fine:?}");
        }
        for control in ["ad\tmin", "admin\n", "\u{1b}[31m", "a\u{85}b", "a\u{7f}"] {
            assert!(
                validate_quick_connect_username(control)
                    .unwrap_err()
                    .contains("control"),
                "{control:?}"
            );
        }
        for spaced in [" admin", "admin ", "\u{a0}admin", "admin\u{3000}"] {
            assert!(
                validate_quick_connect_username(spaced)
                    .unwrap_err()
                    .contains("whitespace"),
                "{spaced:?}"
            );
        }
        let at = "u".repeat(crate::commands::MAX_USERNAME_LEN);
        assert_eq!(validate_quick_connect_username(&at), Ok(()));
        assert!(validate_quick_connect_username(&format!("{at}u"))
            .unwrap_err()
            .starts_with("Username too long"));
    }
}
