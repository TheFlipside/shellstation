use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::Arc;

use base64::Engine;
use russh::client::KeyboardInteractiveAuthResponse;
use russh::keys::{PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{client, ChannelMsg, Disconnect};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{oneshot, watch, Mutex, Semaphore};
use tokio::task::JoinHandle;
use tracing::{debug, error, info, trace, warn};
use zeroize::Zeroizing;

use crate::login_pins::ascii_for_message;

#[cfg(windows)]
mod windows_security;

/// The longest host that is connected to, in characters: as many as the
/// host-key prompt shows (`MAX_HOST_CHARS` in `src/displayText.ts`). No host
/// name is longer than 253.
const MAX_HOST_CHARS: usize = 255;

/// Pending TOFU verification senders, stored separately from `SshManager`
/// so that `ssh_host_verify_response` can resolve a pending verification
/// without acquiring the main `SshManager` lock (which is held by the
/// `connect()` call that is waiting for the verification).
type HostVerifySenders = Arc<std::sync::Mutex<HashMap<String, oneshot::Sender<bool>>>>;

/// Pending keyboard-interactive auth senders. Same pattern as host verify:
/// uses `std::sync::Mutex` to avoid deadlock with the manager's tokio Mutex.
pub type KbdInteractiveSenders =
    Arc<std::sync::Mutex<HashMap<String, oneshot::Sender<Zeroizing<Vec<String>>>>>>;

/// The prompts that the window has and has not shown yet, by the session that
/// asks. A session asks one thing at a time.
#[derive(Clone, Default)]
pub struct UnseenPrompts(Arc<std::sync::Mutex<HashMap<String, oneshot::Sender<()>>>>);

impl UnseenPrompts {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, oneshot::Sender<()>>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Note a prompt that is about to be sent to the window, for as long as
    /// what this gives is there.
    fn add(&self, session_id: &str) -> UnseenPrompt {
        let (tx, shown) = oneshot::channel();
        self.lock().insert(session_id.to_string(), tx);
        UnseenPrompt {
            prompts: self.clone(),
            session_id: session_id.to_string(),
            shown,
        }
    }

    /// The window shows the prompt of `session_id` now. Nothing where no such
    /// prompt waits for it: the window may say so twice, or too late.
    pub fn shown(&self, session_id: &str) {
        if let Some(tx) = self.lock().remove(session_id) {
            let _ = tx.send(());
        }
    }
}

/// A prompt in [`UnseenPrompts`], which it leaves when this is dropped.
struct UnseenPrompt {
    prompts: UnseenPrompts,
    session_id: String,
    /// Resolves once the window shows the prompt.
    shown: oneshot::Receiver<()>,
}

impl Drop for UnseenPrompt {
    fn drop(&mut self) {
        self.prompts.lock().remove(&self.session_id);
    }
}

/// Payload emitted to the frontend when the server key needs user verification.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostVerifyPayload {
    pub session_id: String,
    pub host: String,
    pub port: u16,
    pub fingerprint: String,
    pub key_type: String,
    /// What `known_hosts` has on record for the host.
    pub status: HostKeyStatus,
    /// The keys on record for the host: of the offered key's type when
    /// `Changed`, of other types when `OtherType`, for the address it was
    /// reached at when `AddressChanged`, none otherwise. The address itself
    /// is not sent, as the webview is not told what a name resolves to.
    pub known_keys: Vec<KnownKey>,
}

/// What `known_hosts` has on record for a host whose key the user is asked
/// to trust.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HostKeyStatus {
    /// Nothing: a first connection.
    New,
    /// A different key of the same type, as when a man in the middle answers.
    Changed,
    /// Only keys of other types. A man in the middle could offer another
    /// type to avoid `Changed`; OpenSSH warns about this as well.
    OtherType,
    /// Nothing for the host's name, but other keys for the address it was
    /// reached at: a man in the middle answering there, or an address that
    /// now belongs to another host.
    AddressChanged,
    /// Unknown: `known_hosts` could not be read, or an entry for the host
    /// could not be parsed, so the key was not compared with what is there.
    Unchecked,
}

/// A key on record for a host, as the prompt shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownKey {
    /// The key's algorithm, such as `ssh-ed25519`.
    pub key_type: String,
    /// The key's SHA-256 fingerprint, as OpenSSH prints it.
    pub fingerprint: String,
}

impl From<&russh::keys::PublicKey> for KnownKey {
    fn from(key: &russh::keys::PublicKey) -> Self {
        Self {
            key_type: key.algorithm().as_str().to_string(),
            fingerprint: key.fingerprint(russh::keys::HashAlg::Sha256).to_string(),
        }
    }
}

/// Payload emitted to the frontend for keyboard-interactive authentication.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KbdInteractivePayload {
    pub session_id: String,
    /// The host that asks, as it was connected to: the target or a jump
    /// host. Everything from `name` on is the host's own text, which says
    /// nothing reliable about who asks.
    pub host: String,
    pub port: u16,
    /// The user the login is for.
    pub username: String,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<KbdInteractivePrompt>,
}

/// How many questions one keyboard-interactive request may ask: as many as
/// OpenSSH's server takes answers to. A login asks one or two. A request is
/// the host's, and one packet has room for some 50,000 empty questions, each
/// of which would be a field of the prompt.
const MAX_KBD_INTERACTIVE_PROMPTS: usize = 100;

/// How many requests with nothing in them are answered for one login. A
/// server sends one or two; the user sees nothing of them, so no one but this
/// ends a login whose host sends them on and on.
const MAX_EMPTY_KBD_INTERACTIVE_ROUNDS: u8 = 10;

/// Refuse a request with more questions than
/// [`MAX_KBD_INTERACTIVE_PROMPTS`].
fn check_kbd_interactive_prompts(count: usize) -> Result<(), String> {
    if count > MAX_KBD_INTERACTIVE_PROMPTS {
        return Err(format!(
            "Keyboard-interactive auth failed: the server asked {count} questions at once \
             (at most {MAX_KBD_INTERACTIVE_PROMPTS} are answered)"
        ));
    }
    Ok(())
}

/// Whether a keyboard-interactive request has nothing for the user: no
/// question and no text. OpenSSH's server sends one once PAM has accepted the
/// answers, and waits for an empty answer to it (RFC 4256 §3.2).
fn is_empty_kbd_interactive(name: &str, instructions: &str, prompts: usize) -> bool {
    prompts == 0 && name.trim().is_empty() && instructions.trim().is_empty()
}

/// A single prompt within a keyboard-interactive authentication request.
#[derive(Clone, Serialize)]
pub struct KbdInteractivePrompt {
    pub prompt: String,
    pub echo: bool,
}

/// Resize request sent to the reader task which owns the channel.
#[derive(Clone, Copy)]
pub struct ResizeRequest {
    pub cols: u32,
    pub rows: u32,
}

/// How long closing a connection chain (the target, then every jump host)
/// waits, in all, for its connections to close. Once it has passed, the rest
/// are still sent `SSH_MSG_DISCONNECT` where it can go out at once, but not
/// waited for.
pub(crate) const DISCONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// The connection under a session: the target, and the jump hosts it runs
/// through, nearest the client first. Shared by the session and its reader
/// task, so whichever ends first — the user closing the tab, or the session
/// ending on its own — closes all of it.
struct SshConnection<H: client::Handler = SshHandler> {
    target: Arc<client::Handle<H>>,
    bastions: Vec<client::Handle<H>>,
}

impl<H: client::Handler> SshConnection<H> {
    fn is_closed(&self) -> bool {
        self.target.is_closed() && self.bastions.iter().all(client::Handle::is_closed)
    }

    /// Disconnect the target, then each jump host back toward the client,
    /// waiting (within [`DISCONNECT_TIMEOUT`]) for every one of them to
    /// close. A reconnect that follows cannot reach the device while it
    /// still counts the old session.
    async fn close(&self) {
        let deadline = tokio::time::Instant::now() + DISCONNECT_TIMEOUT;
        disconnect_handle(&self.target, deadline).await;
        for bastion in self.bastions.iter().rev() {
            disconnect_handle(bastion, deadline).await;
        }
    }
}

/// Send `SSH_MSG_DISCONNECT` and wait until the connection has closed, or
/// `deadline` has passed. russh writes the message out before it closes the
/// handle's channel, so a closed handle means the server has it.
async fn disconnect_handle<H: client::Handler>(
    handle: &client::Handle<H>,
    deadline: tokio::time::Instant,
) {
    if handle.is_closed() {
        return;
    }
    // `timeout_at` tries the send before it looks at the deadline, so it
    // still goes out once the deadline has passed if it can do so at once.
    // A failed send means the session has ended already, which the wait
    // below sees straight away.
    let _ = tokio::time::timeout_at(
        deadline,
        handle.disconnect(Disconnect::ByApplication, "", "en"),
    )
    .await;
    while !handle.is_closed() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

/// The connections of a chain still being set up: the jump hosts nearest the
/// client first, then the target once it is up. Until the session is open,
/// dropping this — setup failed, or its future was dropped part way —
/// disconnects every connection already up, the farthest first, instead of
/// leaving them to close once russh sees their handles go.
struct PendingChain<H: client::Handler + 'static = SshHandler>(Vec<client::Handle<H>>);

impl<H: client::Handler + 'static> Default for PendingChain<H> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<H: client::Handler + 'static> PendingChain<H> {
    /// Add the connection just made, and return it.
    fn push(&mut self, hop: client::Handle<H>) -> &mut client::Handle<H> {
        self.0.push(hop);
        self.last_mut()
    }

    /// The connection farthest from the client.
    fn last(&self) -> &client::Handle<H> {
        self.0.last().expect("only used once a connection is in")
    }

    fn last_mut(&mut self) -> &mut client::Handle<H> {
        self.0
            .last_mut()
            .expect("only used once a connection is in")
    }

    /// Close the connection farthest from the client at once, without the
    /// disconnect message that [`Self::close`] sends and waits for. For one
    /// whose login was given up while russh waits for an answer: it takes
    /// nothing from the handle then but that answer, and drops a disconnect,
    /// so waiting for one to close would take [`DISCONNECT_TIMEOUT`] for
    /// nothing. Dropping the handle ends russh's wait, and with it the
    /// connection, but only while it is the one sender russh's wait reads
    /// from: before any channel is opened on it, as during a login. A
    /// channel holds a sender of its own and would keep the wait alive.
    fn drop_last(&mut self) {
        self.0.pop();
    }

    /// Disconnect every connection now, the farthest first, waiting as
    /// [`SshConnection::close`] does. The connections stay in until then, so
    /// should this be dropped part way, `Drop` still closes them.
    async fn close(mut self) {
        disconnect_all(&self.0).await;
        self.0.clear();
    }

    /// The set-up chain as a connection, the last one in being its target.
    fn into_connection(mut self) -> SshConnection<H> {
        let mut bastions = std::mem::take(&mut self.0);
        let target = bastions.pop().expect("only used once the target is in");
        SshConnection {
            target: Arc::new(target),
            bastions,
        }
    }
}

impl<H: client::Handler + 'static> Drop for PendingChain<H> {
    fn drop(&mut self) {
        let hops = std::mem::take(&mut self.0);
        if !hops.is_empty() {
            tauri::async_runtime::spawn(async move { disconnect_all(&hops).await });
        }
    }
}

/// Disconnect a chain listed nearest the client first, the farthest first,
/// within one [`DISCONNECT_TIMEOUT`].
async fn disconnect_all<H: client::Handler>(hops: &[client::Handle<H>]) {
    let deadline = tokio::time::Instant::now() + DISCONNECT_TIMEOUT;
    for hop in hops.iter().rev() {
        disconnect_handle(hop, deadline).await;
    }
}

/// Per-connection SSH session state.
pub(crate) struct SshSession {
    connection: Arc<SshConnection>,
    channel_id: russh::ChannelId,
    reader_task: JoinHandle<()>,
    /// Watch channel carrying the latest pending resize. `None` is the
    /// initial sentinel — see `establish_ssh_connection` for the rationale.
    /// A watch (latest-wins) is the right primitive here: intermediate
    /// resize values during a burst are safe to discard, and the reader
    /// task only ever needs the most recent dimensions.
    resize_tx: watch::Sender<Option<ResizeRequest>>,
    /// Bounds the number of in-flight write tasks per session. Prevents a
    /// runaway frontend from spawning unbounded tasks (each holding up to
    /// `MAX_WRITE_SIZE` bytes) when the SSH socket is congested and russh's
    /// internal channel back-pressures into our spawned tasks.
    write_semaphore: Arc<Semaphore>,
}

impl SshSession {
    /// Close the session: stop the reader and disconnect the whole chain,
    /// waiting until it has closed (see [`SshConnection::close`]).
    pub(crate) async fn close(self) {
        self.reader_task.abort();
        self.connection.close().await;
    }
}

impl Drop for SshSession {
    /// A session dropped without [`SshSession::close`] — refused at
    /// registration, or cleared by a page load — must not stay connected
    /// where nobody can see it. Dropping a russh handle does not close the
    /// connection, and a running reader would keep the channel, so stop the
    /// reader and close the chain in the background.
    fn drop(&mut self) {
        self.reader_task.abort();
        close_in_background(&self.connection);
    }
}

/// Close a connection on a task of its own, unless it is closed already.
/// The close is counted in [`BACKGROUND_CLOSES`] until it is done, so that a
/// quit waits for it.
fn close_in_background<H: client::Handler + 'static>(connection: &Arc<SshConnection<H>>) {
    if !connection.is_closed() {
        let connection = Arc::clone(connection);
        let counted = BACKGROUND_CLOSES.begin();
        tauri::async_runtime::spawn(async move {
            let _counted = counted;
            connection.close().await;
        });
    }
}

/// Counts work under way that a quit waits for: closes, and connects that
/// may yet leave one behind.
#[derive(Default)]
pub struct InFlight(std::sync::atomic::AtomicUsize);

impl InFlight {
    /// A count of none.
    pub const fn new() -> Self {
        Self(std::sync::atomic::AtomicUsize::new(0))
    }

    /// Count one until the returned guard is dropped: when the work is done,
    /// or its task is dropped without having run.
    #[must_use = "the work counts as under way only while the guard lives"]
    pub fn begin(&self) -> InFlightGuard<'_> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        InFlightGuard(self)
    }

    /// How many are under way.
    pub fn count(&self) -> usize {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }
}

/// One counted in an [`InFlight`], until it is dropped.
pub struct InFlightGuard<'a>(&'a InFlight);

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        (self.0).0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// The connections [`close_in_background`] is closing: those of sessions
/// dropped without [`SshSession::close`], as a connect refused at
/// registration, a page load or a new page's announcement drops them. A
/// quit finds no session of theirs left to take, and waits for these
/// instead, so that each still gets its `SSH_MSG_DISCONNECT`.
pub static BACKGROUND_CLOSES: InFlight = InFlight::new();

/// The reader task's share of its connection. Should the task stop before
/// closing the connection itself, by panicking for one, dropping this closes
/// it.
struct ReaderConnection(Arc<SshConnection>);

impl Drop for ReaderConnection {
    fn drop(&mut self) {
        close_in_background(&self.0);
    }
}

/// A single hop in a jump host chain.
#[derive(Clone, serde::Deserialize)]
pub struct JumpHop {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: String,
    pub auth_credential: Zeroizing<String>,
}

/// Parameters for establishing an SSH connection.
pub struct SshConnectParams {
    pub id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: String,
    pub restrict_private_ips: bool,
    pub connect_timeout_secs: u64,
    pub keepalive_interval_secs: u64,
    pub keepalive_max: usize,
    pub auth_credential: Zeroizing<String>,
    pub cols: u16,
    pub rows: u16,
    pub app_handle: AppHandle,
    pub jump_hops: Vec<JumpHop>,
    /// When true, extend the preferred algorithm list with legacy SSH kex,
    /// ciphers and MACs (group14-sha1, aes*-cbc, hmac-sha1, …). Required to
    /// negotiate with old network gear that doesn't support modern algos.
    ///
    /// Note: since russh 0.60.2 (`Preferred::DEFAULT` no longer includes
    /// SHA-1 MACs), this toggle is the **only** path that re-enables
    /// `hmac-sha1` / `hmac-sha1-etm`. Targets that previously connected on
    /// default settings via SHA-1 MAC negotiation will now need this on.
    pub legacy_algorithms: bool,
    pub logger: Option<std::sync::Arc<std::sync::Mutex<crate::session_logger::SessionLogManager>>>,
    pub kbd_interactive_senders: KbdInteractiveSenders,
    /// Receiver for the "terminal ready" signal. The reader task waits on this
    /// before entering its read loop, preventing early output from being emitted
    /// before the frontend event listener is registered.
    pub ready_rx: oneshot::Receiver<()>,
    pub login_sequence: Option<crate::login_sequence::LoginSequenceConfig>,
}

/// Error returned by `ssh_write` and `telnet_write` once a session's channel
/// or connection has closed. The frontend matches this exact string
/// (`SESSION_CLOSED_ERROR` in `src/terminalRegistry.ts`) to mark the tab
/// exited when the exit event was missed, so the two must change together.
pub const SESSION_CLOSED_ERROR: &str = "Session closed";

/// Manages all active SSH sessions.
#[derive(Default)]
pub struct SshManager {
    sessions: HashMap<String, SshSession>,
}

impl SshManager {
    /// Maximum number of concurrent SSH sessions.
    const MAX_SESSIONS: usize = 100;

    /// Pre-flight check: verify we haven't hit the session limit.
    pub fn check_capacity(&self) -> Result<(), String> {
        if self.sessions.len() >= Self::MAX_SESSIONS {
            return Err(format!(
                "Session limit reached (max {})",
                Self::MAX_SESSIONS
            ));
        }
        Ok(())
    }

    /// Register an established SSH session. Re-checks capacity to prevent
    /// TOCTOU races when multiple connections are established concurrently.
    /// A refused session is dropped, which closes it.
    pub fn register_session(&mut self, id: String, session: SshSession) -> Result<(), String> {
        self.check_capacity()?;
        self.sessions.insert(id, session);
        Ok(())
    }

    /// Get the handle and channel `ID` for writing to a session.
    /// The caller should drop the manager lock before performing the async write.
    ///
    /// Fails with [`SESSION_CLOSED_ERROR`] once the session is dead but still
    /// registered — the reader task has stopped (channel EOF/close, end of the
    /// message stream, or no way left to emit output to the frontend), or the
    /// connection itself is gone. A session stays registered until the
    /// frontend calls `ssh_disconnect`, and the actual send happens on a
    /// detached task, so without this check writes to a dead session would
    /// report success and the frontend would never learn it is gone.
    pub fn get_write_handle(
        &self,
        id: &str,
    ) -> Result<(Arc<client::Handle<SshHandler>>, russh::ChannelId), String> {
        let session = self
            .sessions
            .get(id)
            .ok_or_else(|| format!("SSH session {id} not found"))?;
        if session.reader_task.is_finished() || session.connection.target.is_closed() {
            return Err(SESSION_CLOSED_ERROR.to_string());
        }
        Ok((Arc::clone(&session.connection.target), session.channel_id))
    }

    /// Get the resize sender for a session.
    /// The caller should drop the manager lock before sending.
    pub fn get_resize_sender(
        &self,
        id: &str,
    ) -> Result<watch::Sender<Option<ResizeRequest>>, String> {
        let session = self
            .sessions
            .get(id)
            .ok_or_else(|| format!("SSH session {id} not found"))?;
        Ok(session.resize_tx.clone())
    }

    /// Get the inflight-writes semaphore for a session.
    /// The caller should drop the manager lock before acquiring a permit.
    pub fn get_write_semaphore(&self, id: &str) -> Result<Arc<Semaphore>, String> {
        let session = self
            .sessions
            .get(id)
            .ok_or_else(|| format!("SSH session {id} not found"))?;
        Ok(Arc::clone(&session.write_semaphore))
    }

    /// Unregister a session so the caller can [`SshSession::close`] it after
    /// releasing the manager lock.
    pub fn remove(&mut self, id: &str) -> Result<SshSession, String> {
        self.sessions
            .remove(id)
            .ok_or_else(|| format!("SSH session {id} not found"))
    }

    /// Unregister every session, returning their `ID`s and sessions.
    pub fn take_all(&mut self) -> Vec<(String, SshSession)> {
        self.sessions.drain().collect()
    }
}

/// Establish an SSH connection, authenticate, open a PTY shell, and start
/// streaming output via Tauri events.
///
/// This is intentionally a free function (not a method on `SshManager`) so
/// that callers can perform the expensive TCP handshake and authentication
/// **without** holding the manager lock — preventing one slow or timed-out
/// connection from blocking all other sessions.
pub async fn establish_ssh_connection(
    params: SshConnectParams,
    verify_senders: &HostVerifySenders,
) -> Result<SshSession, String> {
    let SshConnectParams {
        id,
        host,
        port,
        username,
        auth_method,
        auth_credential,
        cols,
        rows,
        app_handle,
        jump_hops,
        legacy_algorithms,
        restrict_private_ips,
        connect_timeout_secs,
        keepalive_interval_secs,
        keepalive_max,
        logger,
        kbd_interactive_senders,
        ready_rx,
        login_sequence,
    } = params;

    info!(session_id = %id, host = %host, port = %port, hops = jump_hops.len(), legacy_algorithms, "Connecting via SSH");

    let mut chain = connect_with_hops(
        &id,
        &host,
        port,
        &jump_hops,
        restrict_private_ips,
        connect_timeout_secs,
        keepalive_interval_secs,
        keepalive_max,
        legacy_algorithms,
        &app_handle,
        verify_senders,
        &kbd_interactive_senders,
    )
    .await?;

    // Authenticate and open a shell. On failure, disconnect the chain that is
    // already up; should this future be dropped part way, the chain's `Drop`
    // does.
    let opened = async {
        let logged_in = authenticate_handle(
            chain.last_mut(),
            &username,
            &auth_method,
            &auth_credential,
            (&host, port),
            &id,
            &app_handle,
            &kbd_interactive_senders,
        )
        .await;
        after_login(&mut chain, logged_in)?;

        info!(session_id = %id, "SSH authenticated");

        // Open a session channel with PTY.
        debug!(session_id = %id, "Opening session channel");
        let channel = chain
            .last()
            .channel_open_session()
            .await
            .map_err(|e| format!("Failed to open channel: {e}"))?;

        debug!(session_id = %id, term = "xterm-256color", cols, rows, "Requesting PTY");
        channel
            .request_pty(
                false,
                "xterm-256color",
                u32::from(cols),
                u32::from(rows),
                0,
                0,
                &[],
            )
            .await
            .map_err(|e| format!("Failed to request PTY: {e}"))?;

        debug!(session_id = %id, "Requesting shell");
        channel
            .request_shell(false)
            .await
            .map_err(|e| format!("Failed to request shell: {e}"))?;

        Ok::<_, String>(channel)
    }
    .await;
    let channel = match opened {
        Ok(channel) => channel,
        Err(e) => {
            chain.close().await;
            return Err(e);
        }
    };

    let channel_id = channel.id();

    // Watch channel for resize requests. `None` initial state means the
    // reader task does not fire a redundant `window_change` at startup —
    // the PTY was already requested with the connect-time cols/rows above.
    // Latest-wins semantics: under a resize burst the reader picks up only
    // the most recent dimensions on its next iteration; intermediate values
    // are correctly discarded by the watch primitive itself.
    let (resize_tx, mut resize_rx) = watch::channel::<Option<ResizeRequest>>(None);

    // Spawn a reader task that owns the channel exclusively.
    // It streams output to the frontend and handles resize requests.
    let event_name = format!("terminal-output-{id}");
    let exit_event = format!("terminal-exit-{id}");
    let session_id = id.clone();
    let app = app_handle;

    // From here the session owns the chain: its `Drop` and the reader close it.
    let connection = Arc::new(chain.into_connection());
    let reader_connection = ReaderConnection(Arc::clone(&connection));

    let reader_task = tokio::spawn(async move {
        // Wait for the frontend to signal that its event listener is registered.
        // Timeout after 5 seconds as a safety net — better to possibly miss early
        // output than to hang the reader indefinitely if the frontend never signals.
        match tokio::time::timeout(std::time::Duration::from_secs(5), ready_rx).await {
            Ok(Ok(())) => {
                debug!(session_id = %session_id, "Frontend listener ready, starting SSH reader");
            }
            Ok(Err(_)) => {
                debug!(session_id = %session_id, "Ready signal sender dropped, starting SSH reader anyway");
            }
            Err(_) => {
                warn!(session_id = %session_id, "Frontend ready signal timed out after 5s, starting SSH reader anyway");
            }
        }
        let mut channel = channel;

        if let Some(config) = login_sequence {
            let io = crate::login_sequence::LoginSequenceIO {
                config,
                event_name: &event_name,
                app: &app,
                session_id: &session_id,
                logger: logger.as_ref(),
            };
            let mut transport = crate::login_sequence::SshChannelTransport {
                channel: &mut channel,
            };
            crate::login_sequence::run_login_sequence(io, &mut transport).await;
        }

        loop {
            tokio::select! {
                msg = channel.wait() => {
                    match msg {
                        Some(
                            ChannelMsg::Data { ref data }
                            | ChannelMsg::ExtendedData { ref data, ext: 1 },
                        ) => {
                            if let Some(ref lg) = logger {
                                crate::session_logger::log_output_async(
                                    lg,
                                    &session_id,
                                    data.as_ref(),
                                )
                                .await;
                            }
                            let payload = base64::prelude::BASE64_STANDARD.encode(data.as_ref());
                            if app.emit(&event_name, &payload).is_err() {
                                break;
                            }
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => {
                            info!(session_id = %session_id, exit_status, "SSH process exited");
                        }
                        Some(ChannelMsg::Eof | ChannelMsg::Close) => {
                            info!(session_id = %session_id, "SSH channel closed");
                            if let Some(ref lg) = logger {
                                if let Ok(mut mgr) = lg.lock() {
                                    mgr.close_log(&session_id);
                                }
                            }
                            let _ = app.emit(&exit_event, ());
                            break;
                        }
                        Some(_) => {}
                        None => {
                            if let Some(ref lg) = logger {
                                if let Ok(mut mgr) = lg.lock() {
                                    mgr.close_log(&session_id);
                                }
                            }
                            let _ = app.emit(&exit_event, ());
                            break;
                        }
                    }
                }
                Ok(()) = resize_rx.changed() => {
                    // borrow_and_update marks the change consumed; subsequent
                    // .changed() calls will only fire on the next overwrite.
                    let pending = *resize_rx.borrow_and_update();
                    if let Some(req) = pending {
                        if let Err(e) = channel.window_change(req.cols, req.rows, 0, 0).await {
                            warn!(session_id = %session_id, error = %e, "Failed to resize SSH PTY");
                        }
                    }
                }
            }
        }

        // The session is over: the remote closed the channel, the connection
        // dropped, or output can no longer reach the frontend. Close the
        // connection and its jump hosts now, not when the tab is closed —
        // until then their keepalives would tell the device, and every
        // bastion, that the session is still there. Should the tab be closed
        // meanwhile, ssh_disconnect stops this task part way and its own
        // close finishes the job.
        drop(channel);
        reader_connection.0.close().await;
        if let Some(ref lg) = logger {
            if let Ok(mut mgr) = lg.lock() {
                mgr.close_log(&session_id);
            }
        }
        info!(session_id = %session_id, "SSH connection closed after the session ended");
    });

    info!(session_id = %id, "SSH session established");

    Ok(SshSession {
        connection,
        channel_id,
        reader_task,
        resize_tx,
        write_semaphore: Arc::new(Semaphore::new(crate::limits::MAX_INFLIGHT_WRITES)),
    })
}

/// Thread-safe wrapper around `SshManager` for use as Tauri managed state.
pub struct SshState {
    pub manager: Arc<Mutex<SshManager>>,
    /// Exposed separately so `ssh_host_verify_response` can resolve a pending
    /// verification without acquiring the main manager `tokio::Mutex`, and so
    /// a page load can drop pending prompts for connects it has orphaned.
    pub host_verify_senders: HostVerifySenders,
    /// Same pattern for keyboard-interactive auth prompts.
    pub kbd_interactive_senders: KbdInteractiveSenders,
    /// The prompts of both kinds that wait for their turn in the window.
    pub unseen_prompts: UnseenPrompts,
}

impl Default for SshState {
    fn default() -> Self {
        Self {
            manager: Arc::new(Mutex::new(SshManager::default())),
            host_verify_senders: Arc::new(std::sync::Mutex::new(HashMap::new())),
            kbd_interactive_senders: Arc::new(std::sync::Mutex::new(HashMap::new())),
            unseen_prompts: UnseenPrompts::default(),
        }
    }
}

/// Remove a pending host-verify sender from the map. Called on connection error
/// paths to prevent leaked entries when `check_server_key` was never invoked or
/// timed out before the connection itself failed.
fn cleanup_verify_sender(senders: &HostVerifySenders, id: &str) {
    if let Ok(mut map) = senders.lock() {
        map.remove(id);
    }
}

/// Remove a pending keyboard-interactive sender from the map. Called where
/// its prompt ends without an answer, to prevent leaked entries.
fn cleanup_kbd_interactive_sender(senders: &KbdInteractiveSenders, id: &str) {
    if let Ok(mut map) = senders.lock() {
        map.remove(id);
    }
}

/// How long a prompt waits for an answer.
#[derive(Clone, Copy)]
struct PromptLimits {
    /// For its turn in the window, which shows one prompt at a time.
    turn: std::time::Duration,
    /// For the answer, from when it is shown.
    answer: std::time::Duration,
}

/// A prompt is not kept for its turn for longer than OpenSSH's server and
/// Cisco's give a login as a rule: the host has hung up by then, which is not
/// noticed while the prompt is open.
const PROMPT_LIMITS: PromptLimits = PromptLimits {
    turn: std::time::Duration::from_mins(2),
    answer: std::time::Duration::from_mins(1),
};

/// Why a prompt got no answer.
#[derive(Debug, PartialEq, Eq)]
enum NoAnswer {
    /// Its turn did not come: the window had other prompts to show.
    NotShown,
    /// It was shown, and its time ran out.
    TimedOut,
    /// Its sender was dropped: by the user's Cancel, with the page the prompt
    /// was in, or before an update is installed.
    Dropped,
}

/// Wait for the answer to a prompt that is in the window, within `limits`.
/// `shown` resolves once the window shows it.
///
/// `ended` runs where the wait is over without one. It is to take the prompt
/// back: an answer given from then on goes nowhere. That includes the user's
/// Cancel, whose prompt the window has closed already and so finds gone.
async fn await_answer<T>(
    mut answer: oneshot::Receiver<T>,
    shown: &mut oneshot::Receiver<()>,
    limits: PromptLimits,
    ended: impl FnOnce(),
) -> Result<T, NoAnswer> {
    let answer = async {
        tokio::select! {
            biased;
            given = &mut answer => return given.map_err(|_| NoAnswer::Dropped),
            turn = tokio::time::timeout(limits.turn, shown) => {
                turn.map_err(|_| NoAnswer::NotShown)?.ok();
            }
        }
        tokio::time::timeout(limits.answer, answer)
            .await
            .map_err(|_| NoAnswer::TimedOut)?
            .map_err(|_| NoAnswer::Dropped)
    }
    .await;
    if answer.is_err() {
        ended();
    }
    answer
}

/// Send a prompt to the window, as `event` with `payload`, and wait for what
/// comes over `answer`. Where nothing does, the window is told that the
/// prompt has ended (`ssh-prompt-ended`). The outer error is that of the
/// sending.
async fn ask_user<T>(
    app_handle: &AppHandle,
    event: &str,
    session_id: &str,
    payload: impl Serialize + Clone,
    answer: oneshot::Receiver<T>,
) -> Result<Result<T, NoAnswer>, tauri::Error> {
    // Before the prompt is out, so that the window cannot say too early that
    // it shows it.
    let mut unseen = app_handle
        .state::<SshState>()
        .unseen_prompts
        .add(session_id);
    app_handle.emit(event, payload)?;
    Ok(await_answer(answer, &mut unseen.shown, PROMPT_LIMITS, || {
        tell_prompt_ended(app_handle, session_id);
    })
    .await)
}

/// Tell the window that nothing waits for the prompts of `session_id` any
/// more.
fn tell_prompt_ended(app_handle: &AppHandle, session_id: &str) {
    if let Err(e) = app_handle.emit("ssh-prompt-ended", session_id) {
        warn!(session_id, error = %e, "Failed to emit prompt ended event");
    }
}

/// What `connecting` comes to, or an error once `deadline` has passed.
///
/// The deadline is for the network. A connect also asks the user about a host
/// key, and the time they take to compare a fingerprint does not count:
/// while `asking` is true the clock stands still. Such a prompt has limits of
/// its own, [`PROMPT_LIMITS`].
async fn timeout_beside_prompt<T>(
    mut deadline: tokio::time::Instant,
    mut asking: watch::Receiver<bool>,
    connecting: impl std::future::Future<Output = T>,
) -> Result<T, tokio::time::error::Elapsed> {
    /// Waits until `asking` is `value`; false where its sender is gone.
    async fn becomes(asking: &mut watch::Receiver<bool>, value: bool) -> bool {
        asking.wait_for(|now| *now == value).await.is_ok()
    }

    tokio::pin!(connecting);
    loop {
        tokio::select! {
            biased;
            done = &mut connecting => return Ok(done),
            true = becomes(&mut asking, true) => {}
            // Looked at last, so a prompt that has just come up is not cut
            // off.
            Err(elapsed) = tokio::time::timeout_at(deadline, std::future::pending::<()>()) => {
                return Err(elapsed);
            }
        }
        let asked_at = tokio::time::Instant::now();
        tokio::select! {
            biased;
            done = &mut connecting => return Ok(done),
            answered = becomes(&mut asking, false) => {
                deadline += asked_at.elapsed();
                if !answered {
                    // The check is gone with its prompt open, so no other
                    // prompt comes.
                    return tokio::time::timeout_at(deadline, connecting).await;
                }
            }
        }
    }
}

/// The error with which a host key check ends where the user did not answer
/// in time, for [`sanitize_ssh_error`] to tell it from a key that was
/// refused.
const HOST_KEY_UNANSWERED: &str = "host key prompt not answered";

/// The same where the prompt did not get its turn in the window.
const HOST_KEY_UNSEEN: &str = "host key prompt not shown";

/// Sanitize SSH error messages to avoid leaking internal network topology.
/// The raw error is already logged server-side; user-facing messages are generic.
fn sanitize_ssh_error(raw: &str) -> String {
    debug!(raw_error = %raw, "Sanitizing SSH error for user display");
    let lower = raw.to_lowercase();
    if lower.contains(HOST_KEY_UNANSWERED) {
        format!(
            "SSH connection failed: the host key was not accepted within {} seconds",
            PROMPT_LIMITS.answer.as_secs()
        )
    } else if lower.contains(HOST_KEY_UNSEEN) {
        format!(
            "SSH connection failed: the host key prompt could not be shown within {} seconds, \
             as other prompts were open",
            PROMPT_LIMITS.turn.as_secs()
        )
    } else if lower.contains("connection refused") {
        "SSH connection failed: connection refused".to_string()
    } else if lower.contains("timed out") || lower.contains("timeout") {
        "SSH connection failed: connection timed out".to_string()
    } else if lower.contains("no route") || lower.contains("network is unreachable") {
        "SSH connection failed: host unreachable".to_string()
    } else if lower.contains("name or service not known") || lower.contains("resolve") {
        "SSH connection failed: hostname could not be resolved".to_string()
    } else if lower.contains("no common ")
        || lower.contains("key exchange init failed")
        || lower.contains("key exchange failed")
    {
        // russh raises `Error::NoCommonAlgo { kind, ours, theirs }` (displayed
        // as "No common Kex/Cipher/Mac/Key algorithm …") when the negotiated
        // lists don't overlap, and `Error::KexInit` / `Error::Kex` when the
        // resulting exchange can't proceed. All of these are the symptom of
        // old gear that only speaks legacy algorithms.
        "SSH connection failed: no shared algorithm with the server. \
         The remote device likely only supports legacy SSH algorithms \
         (e.g. diffie-hellman-group14-sha1, ssh-rsa, aes-cbc). Enable \
         \"Legacy algorithms\" on this session and reconnect."
            .to_string()
    } else if lower.contains("authentication") {
        "SSH connection failed: authentication error".to_string()
    } else {
        "SSH connection failed".to_string()
    }
}

/// Parse a public key credential string. Format: "`key_path`" or "`key_path`\npassphrase".
/// Expands `~` to the user's home directory and validates the path is within it.
fn parse_key_credential(credential: &str) -> Result<(String, Option<Zeroizing<String>>), String> {
    let (raw_path, passphrase) = match credential.find('\n') {
        Some(idx) => {
            let path = &credential[..idx];
            let pass = &credential[idx + 1..];
            (
                path.to_string(),
                if pass.is_empty() {
                    None
                } else {
                    Some(Zeroizing::new(pass.to_string()))
                },
            )
        }
        None => (credential.to_string(), None),
    };

    let expanded = expand_tilde(&raw_path);
    let key_path = validate_key_path(&expanded)?;
    Ok((key_path, passphrase))
}

/// Expand a leading `~` or `~/` to the user's home directory.
fn expand_tilde(path: &str) -> String {
    if path == "~" || path.starts_with("~/") {
        if let Some(home) = dirs::home_dir() {
            return home
                .join(path[1..].trim_start_matches('/'))
                .to_string_lossy()
                .to_string();
        }
    }
    path.to_string()
}

/// Validate that a key file path resolves to a location within the user's home
/// directory and is not a known sensitive file. Prevents path traversal attacks.
fn validate_key_path(path: &str) -> Result<String, String> {
    let home = dirs::home_dir().ok_or("Cannot determine home directory")?;

    // Reject symlinks before canonicalization to prevent symlink-based
    // attacks that could redirect reads to arbitrary files.
    let metadata =
        std::fs::symlink_metadata(path).map_err(|e| format!("Key file not accessible: {e}"))?;
    if metadata.file_type().is_symlink() {
        return Err("Symbolic links are not allowed for key files".to_string());
    }

    let canonical =
        std::fs::canonicalize(path).map_err(|e| format!("Key file not accessible: {e}"))?;
    // Canonicalize the home directory too so both paths use the same prefix.
    // On Windows, `canonicalize` returns UNC paths (`\\?\C:\...`) while
    // `dirs::home_dir` returns regular paths (`C:\Users\...`), which makes
    // `starts_with` fail even for paths that are genuinely under $HOME.
    let canonical_home =
        std::fs::canonicalize(&home).map_err(|e| format!("Cannot resolve home directory: {e}"))?;
    if !canonical.starts_with(&canonical_home) {
        return Err("Key path must be within your home directory".to_string());
    }

    // Block known sensitive files that are not SSH keys.
    let rel = canonical
        .strip_prefix(&canonical_home)
        .unwrap_or(&canonical)
        .to_string_lossy();
    let blocked = [
        ".bash_history",
        ".zsh_history",
        ".bashrc",
        ".profile",
        ".zshrc",
        ".netrc",
        ".gnupg/",
        ".config/shellstation/config.json",
    ];
    for pattern in &blocked {
        if rel.starts_with(pattern) {
            return Err(format!("Path '{path}' is not an SSH key file"));
        }
    }

    Ok(canonical.to_string_lossy().to_string())
}

/// Return the path to the user's `known_hosts` file.
fn known_hosts_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir()
        .ok_or_else(|| "Could not determine home directory for known_hosts".to_string())?;
    Ok(home.join(".ssh").join("known_hosts"))
}

/// A `known_hosts` file the host key check reads.
struct HostsFile {
    path: PathBuf,
    kind: HostsFileKind,
    /// For a system-wide file, where the revocations last read from it are
    /// remembered (see [`remember_revocations`]); `None` to remember none.
    remembered: Option<PathBuf>,
}

/// Whose a `known_hosts` file is, which decides what one that cannot be
/// read costs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HostsFileKind {
    /// The user's `known_hosts`, where a trusted key is saved.
    User,
    /// The user's `known_hosts2`, which nothing writes any more.
    Legacy,
    /// System-wide: kept by an administrator, never written to, and read
    /// only while no one else can change it (see [`system_file_trusted`]).
    System,
}

/// The files OpenSSH reads by default: the user's `known_hosts` at `user`,
/// and `known_hosts2` beside it, then the system-wide `ssh_known_hosts` and
/// `ssh_known_hosts2`, whose revocations are remembered in `remembered_in`
/// as `ssh_known_hosts.revoked` and `ssh_known_hosts2.revoked`.
fn known_hosts_files(
    user: Option<&std::path::Path>,
    remembered_in: Option<&std::path::Path>,
) -> Vec<HostsFile> {
    let user_files = user.into_iter().flat_map(|user| {
        [
            (user.to_path_buf(), HostsFileKind::User, None),
            (
                user.with_file_name("known_hosts2"),
                HostsFileKind::Legacy,
                None,
            ),
        ]
    });
    let dir = system_known_hosts_dir();
    let system_files = ["ssh_known_hosts", "ssh_known_hosts2"].map(|name| {
        let remembered = remembered_in.map(|dir| dir.join(format!("{name}.revoked")));
        (dir.join(name), HostsFileKind::System, remembered)
    });
    user_files
        .chain(system_files)
        .map(|(path, kind, remembered)| HostsFile {
            path,
            kind,
            remembered,
        })
        .collect()
}

/// Where OpenSSH keeps its system-wide files: `/etc/ssh`, or on Windows
/// `ssh` in the `ProgramData` folder. That folder is asked of Windows rather
/// than read from `%ProgramData%`, which whoever starts the app could point
/// at a share that reports any owner.
fn system_known_hosts_dir() -> PathBuf {
    #[cfg(windows)]
    {
        windows_security::program_data()
            .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"))
            .join("ssh")
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("/etc/ssh")
    }
}

/// Refuse a system-wide file, or its directory, at `path` unless only an
/// administrator can change it: owned by `root` and writable by no one
/// else, or on Windows owned by SYSTEM, the Administrators group or
/// `TrustedInstaller`, with no one else allowed to change it, its times
/// included (see
/// [`administrators_only`]). Any user can create a folder in
/// `%ProgramData%`, and one an administrator creates there by hand lets
/// every user add files, so another user of the machine could otherwise put
/// a file there that trusts their own key for any host. A file is checked
/// through `opened`, the handle it is then read from, so that it cannot be
/// swapped for another in between. On Windows a directory must not be a
/// link, since a junction, which any user can make, could be pointed
/// elsewhere once checked: it is opened without following one, refused if
/// it is one, and otherwise checked through that one handle.
fn system_file_trusted(
    path: &std::path::Path,
    opened: Option<&std::fs::File>,
) -> Result<(), String> {
    #[cfg(unix)]
    let trusted = {
        use std::os::unix::fs::MetadataExt;
        let meta = opened
            .map_or_else(|| std::fs::metadata(path), std::fs::File::metadata)
            .map_err(|e| e.to_string())?;
        root_only(meta.uid(), meta.mode())
    };
    #[cfg(windows)]
    let trusted = {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        let directory;
        let checked = if let Some(file) = opened {
            file
        } else {
            directory = windows_security::open_directory(path).map_err(|e| e.to_string())?;
            let attributes = directory
                .metadata()
                .map_err(|e| e.to_string())?
                .file_attributes();
            if attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(format!("{} is a link", path.display()));
            }
            &directory
        };
        let (owner, dacl) =
            windows_security::security(checked).map_err(|e| format!("{}: {e}", path.display()))?;
        administrators_only(&owner, dacl.as_deref())
    };
    if trusted {
        Ok(())
    } else {
        Err(format!(
            "{} can be changed by others than an administrator",
            path.display()
        ))
    }
}

/// Whether a file owned by `uid`, with permission bits `mode`, can be
/// changed by `root` alone.
#[cfg(any(unix, test))]
fn root_only(uid: u32, mode: u32) -> bool {
    uid == 0 && mode & 0o022 == 0
}

/// Whether `sid` is SYSTEM, the Administrators group or `TrustedInstaller`,
/// the owners of what an administrator or Windows itself installed.
#[cfg(any(windows, test))]
fn is_administrator_sid(sid: &str) -> bool {
    matches!(
        sid,
        "S-1-5-18"
            | "S-1-5-32-544"
            | "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
    )
}

/// An entry of a Windows access list, as far as [`administrators_only`]
/// reads it.
#[cfg(any(windows, test))]
enum Ace {
    /// Allows `sid` the rights in `mask`.
    Allow { sid: String, mask: u32 },
    /// Denies rights, or applies only to what is created inside.
    Ignored,
    /// Of a kind not read here.
    Other,
}

/// Whether only an administrator can change a file or directory that
/// `owner` owns, with the access list `dacl` (`None`: it has none, which
/// lets everyone do anything). Its owner is an administrator, and no one
/// else is allowed to write or append to it, add to or delete from it as a
/// directory, delete or rename it, change its times or other attributes,
/// or change its permissions or owner. The times count because a file held
/// by another process is checked for changes by them (see [`file_stamp`]).
/// An entry of a kind not read here fails it.
#[cfg(any(windows, test))]
fn administrators_only(owner: &str, dacl: Option<&[Ace]>) -> bool {
    // FILE_WRITE_DATA (FILE_ADD_FILE), FILE_APPEND_DATA
    // (FILE_ADD_SUBDIRECTORY), FILE_DELETE_CHILD, FILE_WRITE_ATTRIBUTES,
    // DELETE, WRITE_DAC, WRITE_OWNER, GENERIC_ALL and GENERIC_WRITE.
    const CHANGE: u32 =
        0x2 | 0x4 | 0x40 | 0x100 | 0x1_0000 | 0x4_0000 | 0x8_0000 | 0x1000_0000 | 0x4000_0000;
    // OWNER RIGHTS: whoever owns it, an administrator here.
    const OWNER_RIGHTS: &str = "S-1-3-4";
    is_administrator_sid(owner)
        && dacl.is_some_and(|aces| {
            aces.iter().all(|ace| match ace {
                Ace::Allow { sid, mask } => {
                    mask & CHANGE == 0 || is_administrator_sid(sid) || sid == OWNER_RIGHTS
                }
                Ace::Ignored => true,
                Ace::Other => false,
            })
        })
}

/// Serializes changes to `known_hosts` within the app. Two connections whose
/// keys are accepted at the same moment would otherwise both read the file
/// before either has written it, and the second write would drop the first
/// key.
static KNOWN_HOSTS_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Record `key` as the one key trusted for `host`:`port` in the `known_hosts`
/// file at `path`, replacing every entry for that host (see
/// [`replace_known_host_entries`]). The `.ssh` directory is created (0700)
/// if missing. The file is replaced atomically and owner-only, so an
/// interrupted write leaves the old one whole. A symlink at `path`, say into
/// a dotfiles repository, is followed: the file it points to is replaced and
/// the link kept. A link that points nowhere, or anything but a regular file
/// (`/dev/null`, which switches `known_hosts` off, a FIFO, a directory), is
/// an error, and the key is not saved. Blocking: file I/O and, on Windows,
/// `icacls`.
fn save_known_host(
    path: &std::path::Path,
    host: &str,
    port: u16,
    key: &russh::keys::PublicKey,
) -> Result<(), String> {
    let name = known_hosts_name(host, port)?;
    let key = key
        .to_openssh()
        .map_err(|e| format!("Cannot encode the host key: {e}"))?;
    if let Some(dir) = path.parent() {
        crate::private_fs::create_private_dir(dir)
            .map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
        // Always enforce correct permissions on the .ssh directory.
        set_restricted_dir_permissions(dir);
    }
    let path = match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => std::fs::canonicalize(path)
            .map_err(|e| format!("Cannot resolve {}: {e}", path.display()))?,
        _ => path.to_path_buf(),
    };
    match std::fs::metadata(&path) {
        Ok(meta) if !meta.is_file() => {
            return Err(format!("{} is not a regular file", path.display()));
        }
        _ => {}
    }
    let _guard = KNOWN_HOSTS_WRITE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let old = match read_known_hosts(&path) {
        Ok(Some(old)) => old,
        Ok(None) => return Err(format!("{} is larger than the limit", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(format!("Cannot read {}: {e}", path.display())),
    };
    let new = replace_known_host_entries(&old, &name, &key);
    crate::private_fs::write_private_file(&path, &new)
        .map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
    set_restricted_file_permissions(&path);
    Ok(())
}

/// The name `host`:`port` goes by in `known_hosts`, as OpenSSH writes and
/// looks it up: in lower case, an IPv6 address without the brackets it may
/// have been given in, bare for port 22 and `[host]:port` for any other.
fn known_hosts_name(host: &str, port: u16) -> Result<String, String> {
    validate_host_name(host)?;
    // validate_host_name allows brackets only around an IPv6 address.
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host)
        .to_ascii_lowercase();
    Ok(if port == 22 {
        host
    } else {
        format!("[{host}]:{port}")
    })
}

/// The contents of the `known_hosts` file at `path`, or `None` when it is
/// larger than [`MAX_KNOWN_HOSTS_SIZE`].
fn read_known_hosts(path: &std::path::Path) -> std::io::Result<Option<Vec<u8>>> {
    read_bounded(&std::fs::File::open(path)?)
}

/// The contents of `file`, or `None` when it is larger than
/// [`MAX_KNOWN_HOSTS_SIZE`]. Read with a bound, so that a file growing after
/// a size check is not read whole.
fn read_bounded(file: &std::fs::File) -> std::io::Result<Option<Vec<u8>>> {
    read_limited(file, MAX_KNOWN_HOSTS_SIZE)
}

/// The contents of `file`, or `None` when it is larger than `limit`.
fn read_limited(file: &std::fs::File, limit: u64) -> std::io::Result<Option<Vec<u8>>> {
    use std::io::Read;
    let mut contents = Vec::new();
    file.take(limit + 1).read_to_end(&mut contents)?;
    let within = u64::try_from(contents.len()).is_ok_and(|len| len <= limit);
    Ok(within.then_some(contents))
}

/// What [`remember_revocations`] stored at `path`, or `None` when it is
/// larger than it can be: a stamp line of well under a kilobyte, then the
/// revocations of a file within [`MAX_KNOWN_HOSTS_SIZE`], which take no
/// more room than in the file but for a newline after the last.
fn read_remembered(path: &std::path::Path) -> std::io::Result<Option<Vec<u8>>> {
    const MAX_REMEMBERED_SIZE: u64 = MAX_KNOWN_HOSTS_SIZE + 1024;
    read_limited(&std::fs::File::open(path)?, MAX_REMEMBERED_SIZE)
}

/// Refuse a host name holding a character that no host name or address
/// has, but that `known_hosts`, where a trusted host's name is written as
/// is, gives a meaning to: whitespace and control characters (which end a
/// field or a line), `,` (between names), `*`, `?` and `!` (OpenSSH
/// patterns), `[` and `]` (a name with its port), and `#`, `@` and `|` (a
/// comment, a marker, a hashed name). Trusting a key for `x,example.com`
/// would otherwise trust it for `example.com` too.
///
/// Also refused, since the host-key prompt shows the name: the characters
/// OpenSSH's own host name check refuses (quotes, `` ` ``, `$`, `\`, `;`,
/// `&`, `<`, `>` and brackets), and invisible ones (bidi controls,
/// zero-width and filler characters, soft hyphens, variation selectors,
/// tags), with which a name could pass for another. And one that is longer
/// than any host name is, which the prompt would not show to its end.
pub(crate) fn validate_host_name(host: &str) -> Result<(), String> {
    // Windows resolves an IPv6 address in brackets, and in known_hosts
    // `[::1]` (or `[[::1]]:2222`) names no other host.
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .filter(|inner| {
            let addr = inner.split_once('%').map_or(*inner, |(addr, _zone)| addr);
            addr.parse::<Ipv6Addr>().is_ok()
        })
        .unwrap_or(host);
    let invalid = unbracketed.is_empty()
        || host.chars().count() > MAX_HOST_CHARS
        || unbracketed.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, ',' | '*' | '?' | '!' | '[' | ']' | '#' | '@' | '|')
                || matches!(
                    c,
                    '\'' | '"' | '`' | '$' | '\\' | ';' | '&' | '<' | '>' | '(' | ')' | '{' | '}'
                )
                || is_invisible_in_host(c)
        });
    if invalid {
        return Err(format!("Invalid host name \"{}\"", ascii_for_message(host)));
    }
    Ok(())
}

/// Whether `c` is one of the invisible characters that [`validate_host_name`]
/// refuses in a host: bidi controls and marks, zero-width and filler
/// characters, soft hyphens, variation selectors and tags. No host name has
/// one, so the imports drop them from a host, where they keep the marks and
/// joiners that a name in some scripts needs.
pub(crate) fn is_invisible_in_host(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{034F}'
            | '\u{061C}'
            | '\u{115F}'..='\u{1160}'
            | '\u{17B4}'..='\u{17B5}'
            | '\u{180B}'..='\u{180F}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206F}'
            | '\u{2800}'
            | '\u{3164}'
            | '\u{FE00}'..='\u{FE0F}'
            | '\u{FEFF}'
            | '\u{FFA0}'
            | '\u{FFF9}'..='\u{FFFB}'
            | '\u{E0000}'..='\u{E007F}'
            | '\u{E0100}'..='\u{E01EF}'
    )
}

/// The `known_hosts` contents `old` with `name` taken out of every entry (see
/// [`without_name`]) and `name key` added at the end. Plain and hashed names
/// (`|1|…`, as OpenSSH writes them with `HashKnownHosts`) are both found,
/// which covers every entry [`check_known_hosts`] compares a key with: one
/// left behind would report the newly trusted key as changed on every
/// connection. Other names on a line keep their key, so a host's address
/// that shared it is still reported as changed, not as new. Everything else
/// stays byte for byte, including comments, `@cert-authority` and
/// `@revoked` lines, line endings and lines that are not UTF-8.
fn replace_known_host_entries(old: &[u8], name: &str, key: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(old.len() + name.len() + key.len() + 2);
    for line in old.split_inclusive(|&b| b == b'\n') {
        if let Some(kept) = without_name(line, name) {
            out.extend_from_slice(&kept);
        }
    }
    if !out.is_empty() && !out.ends_with(b"\n") {
        out.push(b'\n');
    }
    out.extend_from_slice(name.as_bytes());
    out.push(b' ');
    out.extend_from_slice(key.as_bytes());
    out.push(b'\n');
    out
}

/// What OpenSSH reads of a `known_hosts` line: up to a NUL, as a C string
/// ends there, and without the line break (`\n` or `\r\n`); a `\r` anywhere
/// else is part of the text. [`check_known_hosts`] and [`without_name`] both
/// read lines through this, so that they see the same names.
fn line_content(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    let line = line.split(|&b| b == 0).next().unwrap_or_default();
    line.strip_suffix(b"\r").unwrap_or(line)
}

/// A `known_hosts` line without `name` among its names, read as OpenSSH and
/// [`check_known_hosts`] read them (see [`line_content`]): the line as it is
/// when `name` is not there, and `None` when the line goes. Leading blanks
/// are skipped, a comment or a marker line (`@revoked`, ...) is kept as it
/// is, the names end at a space or a tab, a plain name matches in either
/// case, and a hashed name is one name, commas and all. The line goes when
/// no names are left, or when the new first name would make it read as a
/// hashed entry, a comment or a marker line.
fn without_name<'a>(line: &'a [u8], name: &str) -> Option<std::borrow::Cow<'a, [u8]>> {
    let is_name =
        |entry: &[u8]| entry.eq_ignore_ascii_case(name.as_bytes()) || is_hashed_name(entry, name);
    let content = line_content(line);
    let start = content
        .iter()
        .position(|&b| b != b' ' && b != b'\t')
        .unwrap_or(content.len());
    let lead = &line[..start];
    let body = &content[start..];
    if body.starts_with(b"#") || body.starts_with(b"@") {
        return Some(line.into());
    }
    let end = body
        .iter()
        .position(|&b| b == b' ' || b == b'\t')
        .unwrap_or(body.len());
    let names = &body[..end];
    // The rest of the line, its ending included.
    let rest = &line[start + end..];
    if names.starts_with(b"|1|") {
        return (!is_name(names)).then(|| line.into());
    }
    if !names.split(|&b| b == b',').any(is_name) {
        return Some(line.into());
    }
    // Built in one pass rather than collected entry by entry, so that a
    // line of commas costs no more memory than its own length.
    let (mut kept, mut first, mut all_empty) = (Vec::with_capacity(line.len()), None, true);
    kept.extend_from_slice(lead);
    for entry in names.split(|&b| b == b',').filter(|entry| !is_name(entry)) {
        if first.is_some() {
            kept.push(b',');
        }
        kept.extend_from_slice(entry);
        first.get_or_insert(entry);
        all_empty &= entry.is_empty();
    }
    let read_otherwise = |first: &[u8]| {
        first.starts_with(b"|1|") || first.starts_with(b"#") || first.starts_with(b"@")
    };
    if all_empty || first.is_some_and(read_otherwise) {
        return None;
    }
    kept.extend_from_slice(rest);
    Some(kept.into())
}

/// Base64 for hashed names in entries being replaced, with padding optional
/// and unused bits ignored, so that an entry for the host is not missed
/// over how it was encoded.
const LENIENT_BASE64: base64::engine::GeneralPurpose = base64::engine::GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    base64::engine::GeneralPurposeConfig::new()
        .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

/// Whether `entry` is `name` hashed the way OpenSSH hashes `known_hosts`
/// names: `|1|`, a base64 salt, `|`, and the base64 HMAC-SHA1 of the name
/// keyed with that salt. Lenient, for entries being replaced: anything after
/// a further `|` is ignored, and so are line breaks within the base64, so
/// that no entry for the host is left behind however it was written.
fn is_hashed_name(entry: &[u8], name: &str) -> bool {
    let Some(rest) = entry.strip_prefix(b"|1|") else {
        return false;
    };
    let mut parts = rest.split(|&b| b == b'|');
    let decode = |part: Option<&[u8]>| {
        let part: Vec<u8> = part?
            .iter()
            .copied()
            .filter(|b| !matches!(b, b'\r' | b'\n'))
            .collect();
        LENIENT_BASE64.decode(part).ok()
    };
    match (decode(parts.next()), decode(parts.next())) {
        (Some(salt), Some(hash)) => hashes_to(&salt, &hash, name),
        _ => false,
    }
}

/// [`is_hashed_name`] for only the form OpenSSH writes and reads: exactly
/// two parts after `|1|`, in padded base64.
fn is_hashed_name_strict(entry: &[u8], name: &str) -> bool {
    let Some(rest) = entry.strip_prefix(b"|1|") else {
        return false;
    };
    let mut parts = rest.split(|&b| b == b'|');
    let decode = |part: Option<&[u8]>| base64::prelude::BASE64_STANDARD.decode(part?).ok();
    match (decode(parts.next()), decode(parts.next()), parts.next()) {
        (Some(salt), Some(hash), None) => hashes_to(&salt, &hash, name),
        _ => false,
    }
}

/// Whether `hash` is the HMAC-SHA1 of `name` keyed with `salt`.
fn hashes_to(salt: &[u8], hash: &[u8], name: &str) -> bool {
    use hmac::{KeyInit, Mac};
    let Ok(mac) = hmac::Hmac::<sha1::Sha1>::new_from_slice(salt) else {
        return false;
    };
    mac.chain_update(name.as_bytes()).verify_slice(hash).is_ok()
}

/// What [`check_known_hosts`] found for a host's key.
#[derive(Debug, PartialEq)]
enum KnownHost {
    /// The key is on record for the host.
    Trusted,
    /// The key is listed under `@revoked` for the host or its address.
    Revoked,
    /// The user is to decide, told `status`; `known` are the keys on record
    /// that the prompt shows.
    Ask {
        status: HostKeyStatus,
        known: Vec<russh::keys::PublicKey>,
    },
}

impl KnownHost {
    fn ask(status: HostKeyStatus) -> Self {
        Self::Ask {
            status,
            known: Vec::new(),
        }
    }
}

/// The largest `known_hosts` file read or rewritten, far beyond any real
/// one: a bigger file is not loaded into memory, and counts as one that
/// cannot be read.
const MAX_KNOWN_HOSTS_SIZE: u64 = 64 << 20;

/// The most keys on record the host-key prompt shows, of the offered key's
/// type and of other types each. Any more still count for the status.
const MAX_KNOWN_KEYS_SHOWN: usize = 8;

/// Check `key`, offered by `host`:`port`, against the `known_hosts` `files`,
/// reading them as OpenSSH does. A line that cannot be read costs only that
/// line (russh gives up on the whole file), and is logged. What the files
/// hold counts together, as in OpenSSH: a key trusted by one is not changed
/// by another, and a key revoked in any is refused. A file that cannot be
/// read leaves the key unchecked, since it might revoke it, where OpenSSH
/// skips it. Only `known_hosts2`, which nothing writes any more, is skipped
/// then, and a system-wide file in all but the cases only an administrator
/// can cause (see [`Unread`]). Of a system-wide file that another process
/// keeps from being read, the revocations last read from it count.
///
/// A key is trusted only by an entry naming the host exactly (a plain name
/// in either case, as OpenSSH compares them, or a hashed one; see
/// [`known_hosts_name`]), with a key type that matches the key;
/// patterns (`*`, `?`) never trust one, but a matching negated pattern (`!`)
/// takes a line out, as in OpenSSH. `@revoked` lines count with their
/// patterns, so a pattern can revoke a key, and one for the host that
/// cannot be read leaves the key unchecked rather than trusted.
/// `@cert-authority` lines are skipped: no host certificate is ever
/// accepted.
///
/// `address` is the one connected to, when known, and its entries are
/// looked up too, as OpenSSH's `CheckHostIP` does (see [`address_name`]).
/// They never trust a key and never add a prompt for a host trusted by
/// name, since addresses change hands; but a revocation under the address
/// refuses the key, and other keys under it make a new host's prompt a
/// warning ([`HostKeyStatus::AddressChanged`]). Blocking: file I/O.
fn check_known_hosts(
    files: &[HostsFile],
    host: &str,
    port: u16,
    address: Option<IpAddr>,
    key: &russh::keys::PublicKey,
) -> KnownHost {
    let read = files.iter().map(|file| (file, known_hosts_contents(file)));
    check_contents(read, host, port, address, key)
}

/// [`check_known_hosts`], given what was read from each file.
fn check_contents<'a>(
    read: impl Iterator<Item = (&'a HostsFile, Result<Vec<u8>, Unread>)>,
    host: &str,
    port: u16,
    address: Option<IpAddr>,
    key: &russh::keys::PublicKey,
) -> KnownHost {
    let name = match known_hosts_name(host, port) {
        Ok(name) => name,
        Err(e) => {
            warn!(error = %e, "Host name cannot be looked up in known_hosts");
            return KnownHost::ask(HostKeyStatus::Unchecked);
        }
    };
    let address = address.and_then(|ip| address_name(&name, ip, port));
    let (mut by_name, mut by_address) = (Findings::default(), Findings::default());
    for (file, contents) in read {
        let contents = match contents {
            Ok(contents) => contents,
            Err(Unread::Unreadable(error)) if file.kind != HostsFileKind::Legacy => {
                warn!(known_hosts = %file.path.display(), %error, "Cannot read known_hosts");
                // It might revoke the key, as a revocation that cannot be
                // read might.
                by_name.unreadable_revocation = true;
                continue;
            }
            Err(Unread::Unreadable(error) | Unread::Skipped(error)) => {
                warn!(known_hosts = %file.path.display(), %error, "known_hosts skipped");
                continue;
            }
            Err(Unread::Held {
                error,
                remembered: Remembered::Nothing,
            }) => {
                warn!(
                    known_hosts = %file.path.display(),
                    %error,
                    "known_hosts held by another process, and nothing is remembered from it — skipped"
                );
                continue;
            }
            Err(Unread::Held {
                error,
                remembered: Remembered::Unreadable,
            }) => {
                warn!(
                    known_hosts = %file.path.display(),
                    %error,
                    "known_hosts held by another process, and the revocations last read from it cannot be read"
                );
                // They might revoke the key.
                by_name.unreadable_revocation = true;
                continue;
            }
            Err(Unread::Held {
                error,
                remembered: Remembered::Revocations { lines, changed },
            }) => {
                // Only revocations, so that what is remembered can refuse a
                // key but never trust one.
                let remembered = revocation_lines(&lines);
                let count = remembered
                    .split(|&b| b == b'\n')
                    .filter(|line| !line.is_empty())
                    .count();
                warn!(
                    known_hosts = %file.path.display(),
                    %error,
                    remembered = count,
                    changed,
                    "known_hosts held by another process — only the revocations last read from it count"
                );
                let from = file.remembered.as_deref().unwrap_or(&file.path);
                scan_known_hosts(&remembered, from, &name, key, &mut by_name);
                if let Some(address) = &address {
                    scan_known_hosts(&remembered, from, address, key, &mut by_address);
                }
                // Changed since, it might now revoke the key.
                by_name.unreadable_revocation |= changed;
                continue;
            }
        };
        scan_known_hosts(&contents, &file.path, &name, key, &mut by_name);
        if let Some(address) = &address {
            scan_known_hosts(&contents, &file.path, address, key, &mut by_address);
        }
    }
    if by_name.trusted && by_address.mismatch() {
        warn!(
            host = %name,
            address = address.as_deref().unwrap_or_default(),
            "Host key on record for the host, but its address is on record with another key"
        );
    }
    by_name.verdict(by_address)
}

/// Why a `known_hosts` file was not read.
#[derive(Debug, PartialEq, Eq)]
enum Unread {
    /// It cannot be read, and might revoke the key.
    Unreadable(String),
    /// A system-wide file that someone other than an administrator could
    /// have changed, or that an administrator keeps from this user, which
    /// OpenSSH skips too. Nothing in it counts, not even a revocation, so
    /// that no user of the machine can refuse another's connections or turn
    /// their prompts into warnings.
    Skipped(String),
    /// A system-wide file that another process holds open without sharing
    /// it for reading, or has locked part of so that even a mapping cannot
    /// read it: which on Windows any user who can read it can do. Only what
    /// is `remembered` from it counts (see [`Remembered`]), so that holding
    /// it cannot take away the revocations an administrator put in it.
    /// Nothing else counts, as for `Skipped`: a key on record in it neither
    /// trusts the key nor turns the prompt into a warning. Only on Windows:
    /// elsewhere nothing makes a file held (see [`held_by_another_process`]).
    Held {
        error: String,
        remembered: Remembered,
    },
}

/// What is remembered from a system-wide file that another process holds
/// (see [`remember_revocations`]).
#[derive(Debug, PartialEq, Eq)]
enum Remembered {
    /// Nothing: it has never been read whole, or nothing is remembered.
    /// Skipped, as OpenSSH skips it, so that a hold alone cannot put a
    /// warning on another user's connections.
    Nothing,
    /// What was stored cannot be read. The key is left unchecked, since it
    /// might be revoked.
    Unreadable,
    /// The revocations last read from it, which count, even any that an
    /// administrator has removed since, which can only refuse more.
    /// `changed`: the file is not as it was then (its size, or when it was
    /// created or last written), so it might hold new ones, and the key is
    /// left unchecked. A hold after an administrator's edit thus puts a
    /// warning on connections until it ends: the price of not trusting a
    /// key that the edit might revoke.
    Revocations { lines: Vec<u8>, changed: bool },
}

/// The contents of the `known_hosts` `file` for the host key check, or why
/// they are not read. Missing, or linked to `/dev/null`, which switches it
/// off, it holds nothing; a FIFO is not read, which would block. A
/// system-wide file is read only while [`system_file_trusted`], it and its
/// directory, and is then read through the handle it was checked by (see
/// [`read_system_file`]). Its revocations are then remembered.
fn known_hosts_contents(file: &HostsFile) -> Result<Vec<u8>, Unread> {
    read_hosts_file(file, system_file_trusted)
}

/// [`known_hosts_contents`], with `trusted` in place of
/// [`system_file_trusted`].
fn read_hosts_file(
    file: &HostsFile,
    trusted: impl Fn(&std::path::Path, Option<&std::fs::File>) -> Result<(), String>,
) -> Result<Vec<u8>, Unread> {
    let (path, system) = (&file.path, file.kind == HostsFileKind::System);
    // Once its directory has been checked. `meta`: the file as it is now,
    // which a hold does not keep from being read, to tell whether it has
    // changed since it was last read whole. `checked`: whether the file
    // itself has been, which it has once it could be opened; otherwise it
    // is checked now, and counts only if it passes.
    let failed = |e: std::io::Error, meta: &std::fs::Metadata, checked: bool| {
        if !system {
            Unread::Unreadable(e.to_string())
        } else if held_by_another_process(&e) {
            let trusted = if checked {
                Ok(())
            } else {
                held_file_trusted(path, &trusted)
            };
            match trusted {
                Ok(()) => Unread::Held {
                    error: e.to_string(),
                    remembered: remembered_revocations(file, Some(meta)),
                },
                Err(reason) => Unread::Skipped(reason),
            }
        } else {
            Unread::Skipped(e.to_string())
        }
    };
    let meta = match std::fs::metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        // Before its directory has been checked, a system-wide file counts
        // for nothing, held or not.
        Err(e) if system => return Err(Unread::Skipped(e.to_string())),
        Err(e) => return Err(Unread::Unreadable(e.to_string())),
    };
    if system {
        trusted(path.parent().unwrap_or(path), None).map_err(Unread::Skipped)?;
    }
    // From here on, a system-wide file can only be as it is because an
    // administrator made it so. The directories above are taken to be the
    // system's own: `/etc`, or `ProgramData`, in which users can make
    // folders but not rename or remove those of others.
    if meta.is_dir() {
        return Err(Unread::Unreadable("a directory".to_string()));
    }
    if !meta.is_file() {
        return Ok(Vec::new());
    }
    let opened = std::fs::File::open(path).map_err(|e| failed(e, &meta, false))?;
    let (read, stamp) = if system {
        trusted(path, Some(&opened)).map_err(Unread::Skipped)?;
        // Taken before the read, so that a change during it shows as one.
        let opened_meta = opened.metadata();
        let stamp = file_stamp(opened_meta.as_ref().unwrap_or(&meta));
        (read_system_file(&opened, path), Some(stamp))
    } else {
        (read_bounded(&opened), None)
    };
    match read {
        Ok(Some(contents)) => {
            if let Some(stamp) = stamp {
                remember_revocations(file, &stamp, &contents);
            }
            Ok(contents)
        }
        Ok(None) => Err(Unread::Unreadable("larger than the limit".to_string())),
        Err(e) => {
            // The file as it is now, through the handle it was opened and
            // checked by.
            let now = opened.metadata().ok();
            Err(failed(e, now.as_ref().unwrap_or(&meta), true))
        }
    }
}

/// Check the system-wide file at `path`, which another process holds, with
/// `trusted`, through a handle that a hold does not stop: one that reads no
/// more than its attributes, owner and access list (see
/// `windows_security::open_for_security`).
fn held_file_trusted(
    path: &std::path::Path,
    trusted: &impl Fn(&std::path::Path, Option<&std::fs::File>) -> Result<(), String>,
) -> Result<(), String> {
    #[cfg(windows)]
    let opened = windows_security::open_for_security(path);
    #[cfg(not(windows))]
    let opened = std::fs::File::open(path);
    trusted(path, Some(&opened.map_err(|e| e.to_string())?))
}

/// What tells whether a file has changed since: its size, and when it was
/// created and last written, which a hold does not keep from being read.
/// Only someone allowed to write to it can change any of them (see
/// [`administrators_only`], which counts the right to change its times), so
/// an edit shows, unless two fall within one tick of the clock. A time that
/// cannot be read is `-`.
fn file_stamp(meta: &std::fs::Metadata) -> String {
    let nanos = |time: std::io::Result<std::time::SystemTime>| {
        time.ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or_else(|| "-".to_string(), |since| since.as_nanos().to_string())
    };
    format!(
        "{} {} {}",
        meta.len(),
        nanos(meta.created()),
        nanos(meta.modified())
    )
}

/// Whether `error` says that another process holds the file open without
/// sharing it for reading, or has locked the part being read: which on
/// Windows any user who can read a file can do to it.
fn held_by_another_process(
    #[cfg_attr(not(windows), allow(unused_variables))] error: &std::io::Error,
) -> bool {
    #[cfg(windows)]
    {
        use windows_security::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION};
        matches!(
            error.raw_os_error(),
            Some(ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
        )
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// [`read_bounded`] for the system-wide file `opened`, at `path`. When
/// another process has locked part of it, which on Windows any user who can
/// read it can do, it is read through a mapping instead, which such a lock
/// does not stop (see [`windows_security::read_mapped`]). Should that fail
/// too, the lock's error is returned.
fn read_system_file(
    opened: &std::fs::File,
    #[cfg_attr(not(windows), allow(unused_variables))] path: &std::path::Path,
) -> std::io::Result<Option<Vec<u8>>> {
    let read = read_bounded(opened);
    #[cfg(windows)]
    if read
        .as_ref()
        .is_err_and(|e| e.raw_os_error() == Some(windows_security::ERROR_LOCK_VIOLATION))
    {
        // Its length now, which only an administrator can have changed
        // since the read; a mapping longer than the file fails rather than
        // read past its end.
        let mapped = match opened.metadata() {
            Ok(meta) if meta.len() > MAX_KNOWN_HOSTS_SIZE => return Ok(None),
            Ok(meta) => windows_security::read_mapped(opened, meta.len()),
            Err(e) => Err(e),
        };
        match mapped {
            Ok(contents) => {
                warn!(
                    known_hosts = %path.display(),
                    "Part of known_hosts is locked by another process — read through a mapping"
                );
                return Ok(Some(contents));
            }
            Err(e) => warn!(
                known_hosts = %path.display(),
                error = %e,
                "Part of known_hosts is locked by another process, and a mapping cannot read it"
            ),
        }
    }
    read
}

/// Serializes changes to the revocations remembered from the system-wide
/// files, so that two checks at once do not both replace them.
static REMEMBERED_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Whether it has been logged that there is no local data directory to
/// remember the revocations in, so that it is logged once.
static NO_LOCAL_DIR_LOGGED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// The `@revoked` lines of the `known_hosts` `contents`, each as
/// [`line_content`] reads it and ended with a newline, and nothing else:
/// lines that can refuse a key but never trust one.
fn revocation_lines(contents: &[u8]) -> Vec<u8> {
    let mut lines = Vec::new();
    for line in contents.split(|&b| b == b'\n') {
        let line = line_content(line);
        let first = line
            .split(|&b| b == b' ' || b == b'\t')
            .find(|field| !field.is_empty());
        if first == Some(b"@revoked".as_slice()) {
            lines.extend_from_slice(line);
            lines.push(b'\n');
        }
    }
    lines
}

/// The first line of what [`remember_revocations`] stores, before the
/// [`file_stamp`] of the file it read. A comment, which
/// [`revocation_lines`] leaves out.
const REMEMBERED_STAMP: &str = "# known_hosts last read by ShellStation as: ";

/// Remember the revocations in `contents`, just read from the system-wide
/// `file` whose [`file_stamp`] was `stamp` before the read, for when
/// another process keeps it from being read (see [`Unread::Held`]). They
/// are kept, after a line with the stamp, in the app's own directory, which
/// only the user can change, and are replaced only when either changes. They
/// are kept when there are none, too, so that a file read without any can
/// be told from one never read. Only a file read whole counts, and only
/// once it and its directory have passed [`system_file_trusted`], so all
/// that is kept was written by an administrator. A file that is missing,
/// or not to be trusted, leaves them as they are, which can only refuse
/// more. A failure is logged, and costs only what a later held read would
/// have had.
fn remember_revocations(file: &HostsFile, stamp: &str, contents: &[u8]) {
    let Some(path) = &file.remembered else {
        return;
    };
    let mut remembered = format!("{REMEMBERED_STAMP}{stamp}\n").into_bytes();
    remembered.extend(revocation_lines(contents));
    let _guard = REMEMBERED_WRITE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if read_remembered(path).is_ok_and(|stored| stored.as_ref() == Some(&remembered)) {
        return;
    }
    let changed = path
        .parent()
        .map_or(Ok(()), crate::private_fs::create_private_dir)
        .and_then(|()| crate::private_fs::write_private_file(path, &remembered));
    match changed {
        Ok(()) => debug!(
            known_hosts = %file.path.display(),
            remembered = %path.display(),
            "Remembered the revocations in known_hosts"
        ),
        Err(e) => warn!(
            known_hosts = %file.path.display(),
            remembered = %path.display(),
            error = %e,
            "Cannot remember the revocations in known_hosts"
        ),
    }
}

/// What [`remember_revocations`] kept from the system-wide `file`, and
/// whether the file, as `meta` says it is now, has changed since: when
/// there is no `meta`, or no stamp was kept, it counts as changed. What
/// cannot be read is logged. Read under the same lock as it is written, so
/// that a read in this process does not meet it being replaced; between
/// two processes, the replace is a rename, which a read sees whole or not
/// at all.
fn remembered_revocations(file: &HostsFile, meta: Option<&std::fs::Metadata>) -> Remembered {
    let Some(path) = &file.remembered else {
        return Remembered::Nothing;
    };
    let _guard = REMEMBERED_WRITE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    match read_remembered(path) {
        Ok(Some(lines)) => {
            let first = lines.split(|&b| b == b'\n').next().unwrap_or_default();
            let stamp = first.strip_prefix(REMEMBERED_STAMP.as_bytes());
            let now = meta.map(file_stamp);
            let changed = stamp.is_none() || stamp != now.as_ref().map(String::as_bytes);
            Remembered::Revocations { lines, changed }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Remembered::Nothing,
        read => {
            let error = read
                .err()
                .map_or("larger than the limit".to_string(), |e| e.to_string());
            warn!(
                remembered = %path.display(),
                %error,
                "Cannot read the revocations remembered from known_hosts"
            );
            Remembered::Unreadable
        }
    }
}

/// The name the address `ip`:`port` goes by in `known_hosts`, looked up
/// beside the host's name `name`: `None` when that is the same name (the
/// host was given as an address), and for a loopback, link-local or
/// unspecified address, which is no one host. OpenSSH skips a local
/// address too.
fn address_name(name: &str, ip: IpAddr, port: u16) -> Option<String> {
    let ip = ip.to_canonical();
    let local = match ip {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_link_local() || ip.is_unspecified(),
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unicast_link_local() || ip.is_unspecified(),
    };
    if local {
        return None;
    }
    known_hosts_name(&ip.to_string(), port)
        .ok()
        .filter(|address| address != name)
}

/// What the `known_hosts` files have on record under one name for a key,
/// gathered line by line. Only the keys the prompt shows are kept, so that
/// a file full of keys for the host costs no more than reading it.
// Four facts about the lines read, each independent of the others.
#[allow(clippy::struct_excessive_bools)]
#[derive(Default)]
struct Findings {
    /// The key is on record.
    trusted: bool,
    /// The key is listed under `@revoked`.
    revoked: bool,
    /// Other keys on record, of the key's type and of other types.
    same_type: Vec<russh::keys::PublicKey>,
    other_types: Vec<russh::keys::PublicKey>,
    /// An entry, or a revocation, that cannot be read.
    unreadable: bool,
    unreadable_revocation: bool,
}

impl Findings {
    /// Whether other keys are on record, but not the key.
    fn mismatch(&self) -> bool {
        let others = !self.same_type.is_empty() || !self.other_types.is_empty();
        others && !self.trusted
    }

    /// What these findings under the host's name, and `address` under the
    /// address it was reached at, make of the key.
    fn verdict(self, address: Self) -> KnownHost {
        if self.revoked || address.revoked {
            return KnownHost::Revoked;
        }
        // A revocation that cannot be read might be of this very key.
        let unreadable_revocation = self.unreadable_revocation || address.unreadable_revocation;
        if self.trusted {
            return if unreadable_revocation {
                KnownHost::ask(HostKeyStatus::Unchecked)
            } else {
                KnownHost::Trusted
            };
        }
        if !self.same_type.is_empty() {
            KnownHost::Ask {
                status: HostKeyStatus::Changed,
                known: self.same_type,
            }
        } else if !self.other_types.is_empty() {
            KnownHost::Ask {
                status: HostKeyStatus::OtherType,
                known: self.other_types,
            }
        } else if self.unreadable || self.unreadable_revocation {
            // An entry for the host that cannot be read might be of the
            // key, so the prompt does not say the host is not on record.
            KnownHost::ask(HostKeyStatus::Unchecked)
        } else if address.mismatch() {
            KnownHost::Ask {
                status: HostKeyStatus::AddressChanged,
                known: if address.same_type.is_empty() {
                    address.other_types
                } else {
                    address.same_type
                },
            }
        } else if address.unreadable || unreadable_revocation {
            KnownHost::ask(HostKeyStatus::Unchecked)
        } else {
            KnownHost::ask(HostKeyStatus::New)
        }
    }
}

/// Note in `found` what the `known_hosts` `contents`, read from `path`, have
/// on record under `name` for `key`.
fn scan_known_hosts(
    contents: &[u8],
    path: &std::path::Path,
    name: &str,
    key: &russh::keys::PublicKey,
    found: &mut Findings,
) {
    for (index, line) in contents.split(|&b| b == b'\n').enumerate() {
        let mut fields = line_content(line)
            .split(|&b| b == b' ' || b == b'\t')
            .filter(|field| !field.is_empty());
        let Some(first) = fields.next() else {
            continue;
        };
        let (names, is_revocation) = match first {
            _ if first.starts_with(b"#") => continue,
            b"@revoked" => match fields.next() {
                Some(names) => (names, true),
                None => continue,
            },
            // `@cert-authority`, or a marker OpenSSH does not know.
            _ if first.starts_with(b"@") => continue,
            _ => (first, false),
        };
        let applies = if is_revocation {
            pattern_list_matches(names, name)
        } else {
            names_entry_for(names, name)
        };
        if !applies {
            continue;
        }
        // A key type, then the key. As in OpenSSH, the two must agree.
        let (key_type, blob) = (fields.next(), fields.next());
        let parsed = blob
            .and_then(|blob| std::str::from_utf8(blob).ok())
            .and_then(|blob| russh::keys::parse_public_key_base64(blob).ok())
            .filter(|recorded| key_type == Some(recorded.algorithm().as_str().as_bytes()));
        match parsed {
            Some(recorded) if is_revocation => {
                found.revoked |= recorded.key_data() == key.key_data();
            }
            Some(recorded) if recorded.key_data() == key.key_data() => found.trusted = true,
            Some(recorded) => {
                let shown = if recorded.algorithm() == key.algorithm() {
                    &mut found.same_type
                } else {
                    &mut found.other_types
                };
                // The same key on two lines, say hashed and plain, is shown once.
                let again = shown
                    .iter()
                    .any(|k: &russh::keys::PublicKey| k.key_data() == recorded.key_data());
                if !again && shown.len() < MAX_KNOWN_KEYS_SHOWN {
                    shown.push(recorded);
                }
            }
            None => {
                warn!(
                    known_hosts = %path.display(),
                    line = index + 1,
                    host = %name,
                    "known_hosts entry for the host cannot be read — skipped"
                );
                if is_revocation {
                    found.unreadable_revocation = true;
                } else {
                    found.unreadable = true;
                }
            }
        }
    }
}

/// Whether a `known_hosts` entry's names (its first field) name `name`, to
/// trust its key: exactly, or hashed in the form OpenSSH writes, and with
/// no negated pattern on the line matching it. A hashed name is one name,
/// commas and all.
fn names_entry_for(names: &[u8], name: &str) -> bool {
    if names.starts_with(b"|1|") {
        return is_hashed_name_strict(names, name);
    }
    let excluded = names.split(|&b| b == b',').any(|entry| {
        entry
            .strip_prefix(b"!")
            .is_some_and(|pattern| pattern_matches(pattern, name.as_bytes()))
    });
    !excluded
        && names
            .split(|&b| b == b',')
            .any(|entry| entry.eq_ignore_ascii_case(name.as_bytes()))
}

/// Whether OpenSSH would apply a line with these names to `name`, patterns
/// included: a negated pattern that matches rules the line out, otherwise
/// any matching pattern or hashed name applies it. Used for `@revoked`
/// lines, where matching more only refuses more.
fn pattern_list_matches(names: &[u8], name: &str) -> bool {
    if names.starts_with(b"|1|") {
        return is_hashed_name(names, name);
    }
    let mut applies = false;
    for entry in names.split(|&b| b == b',') {
        if let Some(pattern) = entry.strip_prefix(b"!") {
            if pattern_matches(pattern, name.as_bytes()) {
                return false;
            }
        } else if pattern_matches(entry, name.as_bytes()) || is_hashed_name(entry, name) {
            applies = true;
        }
    }
    applies
}

/// Whether `text` matches an OpenSSH pattern: `*` stands for any run of
/// characters, `?` for one, and letters match in either case. Matched with
/// one step back to the last `*`, so a pattern full of `*` cannot take
/// exponential time. Each byte but `*` takes one of `text`, so a pattern
/// with more of them cannot match; refusing it first keeps a long line's
/// pattern from being matched over and over against the name.
fn pattern_matches(pattern: &[u8], text: &[u8]) -> bool {
    if pattern.iter().filter(|&&c| c != b'*').count() > text.len() {
        return false;
    }
    let (mut p, mut t) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while t < text.len() {
        match pattern.get(p) {
            Some(b'*') => {
                star = Some((p, t));
                p += 1;
            }
            Some(&c) if c == b'?' || c.eq_ignore_ascii_case(&text[t]) => {
                p += 1;
                t += 1;
            }
            _ => match star {
                Some((star_p, star_t)) => {
                    p = star_p + 1;
                    t = star_t + 1;
                    star = Some((star_p, star_t + 1));
                }
                None => return false,
            },
        }
    }
    pattern[p..].iter().all(|&c| c == b'*')
}

/// Set directory permissions to 0700 (Unix) or restricted ACL (Windows).
fn set_restricted_dir_permissions(path: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)) {
            warn!(path = %path.display(), error = %e, "Failed to restrict directory permissions");
        }
    }
    #[cfg(windows)]
    {
        restrict_windows_acl(path, true);
    }
}

/// Set file permissions to 0600 (Unix) or restricted ACL (Windows).
fn set_restricted_file_permissions(path: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)) {
            warn!(path = %path.display(), error = %e, "Failed to restrict file permissions");
        }
    }
    #[cfg(windows)]
    {
        restrict_windows_acl(path, false);
    }
}

/// On Windows, use icacls to remove inherited permissions and grant full
/// control only to the current user, as OpenSSH expects; SYSTEM and the
/// administrators lose their inherited access too. The user is named by SID:
/// a bare user name can resolve to another account of the same name (a local
/// one on a domain-joined machine), and with inheritance removed the user
/// would then be locked out of their own `.ssh` directory.
#[cfg(windows)]
fn restrict_windows_acl(path: &std::path::Path, is_dir: bool) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let Some(sid) = current_user_sid() else {
        warn!(path = %path.display(), "Could not determine the current user's SID; permissions left as they are");
        return;
    };
    let grant = if is_dir {
        format!("*{sid}:(OI)(CI)F")
    } else {
        format!("*{sid}:F")
    };
    match std::process::Command::new(windows_tool("icacls.exe"))
        .arg(path)
        .args(["/inheritance:r", "/grant:r", grant.as_str()])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        Ok(out) if out.status.success() => {}
        Ok(out) => {
            warn!(path = %path.display(), status = %out.status, "icacls could not restrict permissions");
        }
        Err(e) => warn!(path = %path.display(), error = %e, "Failed to run icacls"),
    }
}

/// The current user's SID, read once from `whoami /user`.
#[cfg(windows)]
fn current_user_sid() -> Option<&'static str> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    static SID: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    SID.get_or_init(|| {
        let out = std::process::Command::new(windows_tool("whoami.exe"))
            .args(["/user", "/fo", "csv", "/nh"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()
            .filter(|out| out.status.success())?;
        parse_whoami_sid(&String::from_utf8_lossy(&out.stdout)).map(str::to_string)
    })
    .as_deref()
}

/// The SID in `whoami /user /fo csv /nh` output, `"domain\user","S-1-…"`.
/// Only the last field is read, so a comma or quote in the user name cannot
/// shift it, and only a well-formed SID is accepted.
#[cfg(any(windows, test))]
fn parse_whoami_sid(output: &str) -> Option<&str> {
    let sid = output
        .trim()
        .rsplit(',')
        .next()?
        .strip_prefix('"')?
        .strip_suffix('"')?;
    let parts = sid.strip_prefix("S-1-")?;
    parts
        .split('-')
        .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        .then_some(sid)
}

/// A program in the Windows system directory, by full path so that `PATH`
/// cannot put another program of the same name first.
#[cfg(windows)]
fn windows_tool(name: &str) -> std::path::PathBuf {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    std::path::Path::new(&root).join("System32").join(name)
}

/// Build an SSH client config with the given keepalive parameters.
///
/// `TCP_NODELAY` is enabled unconditionally: interactive terminal sessions
/// send small keystroke-sized packets where Nagle's algorithm adds 40+ms
/// of latency for no real bandwidth savings. OpenSSH sets this by default.
///
/// A `keepalive_interval_secs` of 0 disables SSH-level keepalives entirely.
fn ssh_config(
    keepalive_interval_secs: u64,
    keepalive_max: usize,
    legacy_algorithms: bool,
) -> Arc<client::Config> {
    let keepalive_interval = if keepalive_interval_secs == 0 {
        None
    } else {
        Some(std::time::Duration::from_secs(keepalive_interval_secs))
    };
    let mut config = client::Config {
        keepalive_interval,
        keepalive_max,
        nodelay: true,
        ..Default::default()
    };
    config.preferred = if legacy_algorithms {
        legacy_preferred()
    } else {
        base_preferred()
    };
    log_algorithm_proposal(&config.preferred, legacy_algorithms);
    Arc::new(config)
}

/// Log the full algorithm proposal at debug level so SSH negotiation failures
/// can be diagnosed by comparing the client's offer against the server's.
fn log_algorithm_proposal(pref: &russh::Preferred, legacy: bool) {
    fn join_names<'a>(items: impl Iterator<Item = &'a str>) -> String {
        items.collect::<Vec<_>>().join(", ")
    }
    debug!(
        legacy,
        kex = %join_names(pref.kex.iter().map(AsRef::as_ref)),
        key = %join_names(pref.key.iter().map(russh::keys::Algorithm::as_str)),
        cipher = %join_names(pref.cipher.iter().map(AsRef::as_ref)),
        mac = %join_names(pref.mac.iter().map(AsRef::as_ref)),
        compression = %join_names(pref.compression.iter().map(AsRef::as_ref)),
        "SSH algorithm proposal"
    );
}

/// Extend the defaults with secure algorithms that russh implements but
/// excludes from `Preferred::DEFAULT`. Devices like Cisco IOS XE may only
/// offer ecdh-sha2-nistp384 for kex or aes128-gcm for cipher.
///
/// No host certificates are asked for: they are trusted through a certificate
/// authority, and the app has no list of those, so a server is always asked
/// for a plain host key that `known_hosts` or the user can vouch for.
fn base_preferred() -> russh::Preferred {
    use std::borrow::Cow;
    let base = russh::Preferred::DEFAULT;

    let mut kex: Vec<russh::kex::Name> = base.kex.iter().copied().collect();
    for extra in [
        russh::kex::ECDH_SHA2_NISTP256,
        russh::kex::ECDH_SHA2_NISTP384,
        russh::kex::ECDH_SHA2_NISTP521,
    ] {
        if !kex.contains(&extra) {
            kex.push(extra);
        }
    }

    let mut cipher: Vec<russh::cipher::Name> = base.cipher.iter().copied().collect();
    if !cipher.contains(&russh::cipher::AES_128_GCM) {
        cipher.push(russh::cipher::AES_128_GCM);
    }

    russh::Preferred {
        kex: Cow::Owned(kex),
        cipher: Cow::Owned(cipher),
        host_key_certificates: Cow::Borrowed(&[]),
        ..base
    }
}

/// Build a `Preferred` algorithm set that appends legacy kex, ciphers and
/// MACs to the modern defaults. Secure algorithms remain first in the list so
/// a legacy-capable switch won't downgrade a modern server, but old gear that
/// only speaks group14-sha1 / aes-cbc / hmac-sha1 can now be reached.
///
/// SHA-1 MACs (`hmac-sha1`, `hmac-sha1-etm`) are added only on this path —
/// since russh 0.60.2 they are no longer part of `Preferred::DEFAULT.mac`.
fn legacy_preferred() -> russh::Preferred {
    use std::borrow::Cow;
    let base = base_preferred();

    let mut kex: Vec<russh::kex::Name> = base.kex.iter().copied().collect();
    // Remove DH group-exchange algorithms: devices with missing/empty moduli
    // files (e.g. Cisco Small Business) negotiate GEX then hang. DH_GEX_SHA1
    // also fails because old Cisco SSH-1.99 sends RFC 2409 old-format messages
    // while russh uses RFC 4419, causing "early eof".
    kex.retain(|k| *k != russh::kex::DH_GEX_SHA256 && *k != russh::kex::DH_GEX_SHA1);
    for extra in [russh::kex::DH_G14_SHA1, russh::kex::DH_G1_SHA1] {
        if !kex.contains(&extra) {
            kex.push(extra);
        }
    }

    let mut cipher: Vec<russh::cipher::Name> = base.cipher.iter().copied().collect();
    for extra in [
        russh::cipher::AES_256_CBC,
        russh::cipher::AES_192_CBC,
        russh::cipher::AES_128_CBC,
        russh::cipher::TRIPLE_DES_CBC,
    ] {
        if !cipher.contains(&extra) {
            cipher.push(extra);
        }
    }

    let mut mac: Vec<russh::mac::Name> = base.mac.iter().copied().collect();
    for extra in [russh::mac::HMAC_SHA1_ETM, russh::mac::HMAC_SHA1] {
        if !mac.contains(&extra) {
            mac.push(extra);
        }
    }

    russh::Preferred {
        kex: Cow::Owned(kex),
        key: base.key.clone(),
        cipher: Cow::Owned(cipher),
        mac: Cow::Owned(mac),
        compression: base.compression.clone(),
        host_key_certificates: base.host_key_certificates.clone(),
    }
}

/// Check whether an IP address belongs to a restricted (non-routable) range:
/// one that reaches this machine or its local network rather than the
/// internet, or that is no single host on the internet at all (multicast,
/// reserved and special-purpose ranges).
fn is_restricted_ip(addr: &IpAddr) -> bool {
    match addr {
        IpAddr::V4(ip) => is_restricted_ipv4(*ip),
        IpAddr::V6(ip) => is_restricted_ipv6(*ip),
    }
}

/// Besides the local ranges, 198.18.0.0/15 is where a local proxy in
/// "fake-IP" mode answers names it then forwards itself, so a name resolving
/// there can reach a service on this machine.
fn is_restricted_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    ip.is_loopback() // 127.0.0.0/8
        || ip.is_private() // 10/8, 172.16/12, 192.168/16
        || ip.is_link_local() // 169.254.0.0/16
        || ip.is_multicast() // 224.0.0.0/4
        || a >= 240 // 240.0.0.0/4, reserved, with 255.255.255.255 broadcast
        || a == 0 // 0.0.0.0/8, "this network"
        || (a == 100 && (64..=127).contains(&b)) // 100.64.0.0/10 (CGNAT)
        || (a == 192 && b == 0 && c == 0) // 192.0.0.0/24, IETF protocol assignments
        || (a == 198 && (b == 18 || b == 19)) // 198.18.0.0/15, benchmarking
}

/// Besides its own ranges, an IPv6 address is restricted when it stands for
/// a restricted IPv4 address, or for one that only the local network can
/// tell (the local-use NAT64 prefix). A NAT64 network-specific prefix looks
/// like any other address and cannot be recognised here.
fn is_restricted_ipv6(ip: Ipv6Addr) -> bool {
    let first = ip.segments()[0];
    ip.is_loopback() // ::1
        || ip.is_unspecified() // ::
        || ip.is_multicast() // ff00::/8
        || first & 0xffc0 == 0xfe80 // fe80::/10, link-local
        || first & 0xffc0 == 0xfec0 // fec0::/10, site-local (deprecated)
        || first & 0xfe00 == 0xfc00 // fc00::/7, unique local
        || matches!(ip.segments(), [0x64, 0xff9b, 1, ..]) // 64:ff9b:1::/48, local-use NAT64
        || embedded_ipv4(ip).into_iter().flatten().any(is_restricted_ipv4)
}

/// The IPv4 addresses an IPv6 address carries, and which a connection to it
/// may reach: the system connects to an IPv4-mapped, IPv4-translated or
/// IPv4-compatible address over IPv4, a NAT64 gateway forwards to the
/// address under its well-known prefix, and 6to4 and Teredo send IPv6
/// inside IPv4 packets to the address they carry. Teredo carries two: its
/// server's, and its client's with every bit inverted.
fn embedded_ipv4(ip: Ipv6Addr) -> [Option<Ipv4Addr>; 2] {
    let v4 = |hi: u16, lo: u16| Some(Ipv4Addr::from((u32::from(hi) << 16) | u32::from(lo)));
    match ip.segments() {
        [0, 0, 0, 0, 0, 0xffff | 0, hi, lo] // ::ffff:0:0/96 mapped, ::/96 compatible
        | [0, 0, 0, 0, 0xffff, 0, hi, lo] // ::ffff:0:0:0/96 translated
        | [0x64, 0xff9b, 0, 0, 0, 0, hi, lo] // 64:ff9b::/96, NAT64
        | [0x2002, hi, lo, ..] => [v4(hi, lo), None], // 2002::/16, 6to4
        // 2001::/32, Teredo
        [0x2001, 0, server_hi, server_lo, _, _, client_hi, client_lo] => {
            [v4(server_hi, server_lo), v4(!client_hi, !client_lo)]
        }
        _ => [None, None],
    }
}

/// Resolve a hostname and refuse it when any address it resolves to is in a
/// restricted range. This prevents SSRF attacks through tunnels targeting
/// internal services.
///
/// The caller must connect to the addresses returned, not to the name: a
/// second lookup could get a different answer (DNS rebinding) and reach an
/// address that was never checked. Also used by Telnet.
pub async fn resolve_unrestricted(host: &str, port: u16) -> Result<Vec<SocketAddr>, String> {
    // A literal IP needs no lookup.
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_restricted_ip(&ip) {
            return Err(format!(
                "Connection to restricted address {host} is not allowed"
            ));
        }
        return Ok(vec![SocketAddr::new(ip, port)]);
    }

    // Resolve hostname and check all resulting addresses. The resolver's
    // error and the restricted address go to the log only: in the message,
    // they would let a compromised webview read DNS answers.
    let addrs = lookup(host, port).await.map_err(|e| {
        warn!(host, error = %e, "Cannot resolve host");
        format!("Cannot resolve host '{}'", ascii_for_message(host))
    })?;

    if addrs.is_empty() {
        return Err(format!(
            "Host '{}' did not resolve to any address",
            ascii_for_message(host)
        ));
    }

    if let Some(addr) = addrs.iter().find(|addr| is_restricted_ip(&addr.ip())) {
        warn!(host, address = %addr.ip(), "Host resolves to a restricted address");
        return Err(format!(
            "Host '{}' resolves to a restricted address — connection not allowed",
            ascii_for_message(host)
        ));
    }

    Ok(addrs)
}

/// The most lookups [`lookup`] runs at once.
const MAX_CONCURRENT_LOOKUPS: usize = 16;
static LOOKUPS: Semaphore = Semaphore::const_new(MAX_CONCURRENT_LOOKUPS);

/// Resolve `host` on Tokio's blocking thread pool. A lookup keeps its
/// thread until the resolver answers, even once the connection it was for
/// has timed out, so lookups hold a [`LOOKUPS`] permit until then: names
/// that never answer cannot tie up the threads the rest of the app shares.
async fn lookup(host: &str, port: u16) -> std::io::Result<Vec<SocketAddr>> {
    let host = host.to_string();
    run_lookup(&LOOKUPS, move || {
        (host.as_str(), port)
            .to_socket_addrs()
            .map(Iterator::collect)
    })
    .await
}

/// Run `resolve` on Tokio's blocking thread pool with a permit from
/// `permits`, held until `resolve` returns.
async fn run_lookup(
    permits: &'static Semaphore,
    resolve: impl FnOnce() -> std::io::Result<Vec<SocketAddr>> + Send + 'static,
) -> std::io::Result<Vec<SocketAddr>> {
    let permit = permits.acquire().await.map_err(std::io::Error::other)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        resolve()
    })
    .await
    .unwrap_or_else(|e| Err(std::io::Error::other(e)))
}

/// The addresses the next host in a chain was checked at, or `None` to
/// connect by name when nothing is checked. While checking, running out is
/// an error, never a fallback to the name.
fn next_checked(
    checked: &mut Option<VecDeque<Vec<SocketAddr>>>,
) -> Result<Option<Vec<SocketAddr>>, String> {
    match checked {
        None => Ok(None),
        Some(queue) => queue.pop_front().map(Some).ok_or_else(|| {
            "A host in the chain was not checked against restricted addresses".to_string()
        }),
    }
}

/// Connect to `host`: to the addresses it was checked at when given, so
/// nothing resolves it again, and by name otherwise. The handler is made by
/// `handler` once the TCP connection is up, from the address it reached,
/// so that its host key check can look that address up as well.
async fn connect_checked<H: client::Handler + Send + 'static>(
    config: Arc<client::Config>,
    host: &str,
    port: u16,
    checked: Option<Vec<SocketAddr>>,
    handler: impl FnOnce(Option<IpAddr>) -> H,
) -> Result<client::Handle<H>, H::Error> {
    // What russh's `client::connect` does, with the peer's address in hand.
    let socket = match checked {
        Some(addrs) => tokio::net::TcpStream::connect(&addrs[..]).await,
        None => tokio::net::TcpStream::connect((host, port)).await,
    }
    .map_err(russh::Error::from)?;
    if let Err(e) = socket.set_nodelay(config.nodelay) {
        warn!(host, error = %e, "set_nodelay() failed");
    }
    let address = match socket.peer_addr() {
        Ok(addr) => Some(addr.ip()),
        Err(e) => {
            debug!(host, error = %e, "peer_addr() failed: known_hosts is looked up by name only");
            None
        }
    };
    client::connect_stream(config, socket, handler(address)).await
}

/// The most addresses a bastion is asked to open one tunnel to, so a name
/// with a long list of addresses cannot make it try them all.
const MAX_TUNNEL_ATTEMPTS: usize = 8;

/// Open a direct-tcpip channel from `via` to `host`. Given the addresses
/// `host` was checked at, the channel goes to the first of them the bastion
/// can reach, so the bastion has no name left to resolve. Without, the
/// bastion resolves `host` itself, which also reaches names only it knows.
///
/// All attempts share `timeout`. As when the bastion tries a name's
/// addresses itself, one it cannot get an answer from can use it all up
/// before the next is tried.
async fn open_tunnel(
    via: &client::Handle<impl client::Handler>,
    host: &str,
    port: u16,
    checked: Option<Vec<SocketAddr>>,
    timeout: std::time::Duration,
) -> Result<russh::Channel<client::Msg>, String> {
    let destinations = match checked {
        Some(addrs) => addrs
            .iter()
            .take(MAX_TUNNEL_ATTEMPTS)
            .map(|addr| addr.ip().to_string())
            .collect(),
        None => vec![host.to_string()],
    };
    let deadline = tokio::time::Instant::now() + timeout;
    let mut failure = None;
    for destination in destinations {
        match tokio::time::timeout_at(
            deadline,
            via.channel_open_direct_tcpip(destination.as_str(), port.into(), "127.0.0.1", 0),
        )
        .await
        {
            Ok(Ok(channel)) => return Ok(channel),
            Ok(Err(e)) => {
                // Debug, so text from the bastion cannot break the log line.
                warn!(host, destination, error = ?e, "Tunnel not opened");
                failure = Some(e);
            }
            Err(_) => {
                return Err(format!(
                    "Tunnel to {}:{port} timed out",
                    ascii_for_message(host)
                ))
            }
        }
    }
    let reason = failure.map_or_else(|| "no address to try".to_string(), |e| tunnel_failure(&e));
    Err(format!(
        "Failed to open tunnel to {}:{port}: {reason}",
        ascii_for_message(host)
    ))
}

/// Why a tunnel was not opened, in words of our own: a refusal can carry a
/// reason text from the bastion, which goes to the log only.
fn tunnel_failure(error: &russh::Error) -> String {
    use russh::ChannelOpenFailure as Refused;
    match error {
        russh::Error::ChannelOpenFailure(reason) => match reason {
            Refused::AdministrativelyProhibited => "the jump host does not allow it",
            Refused::ConnectFailed => "the jump host could not connect",
            Refused::UnknownChannelType => "the jump host does not support tunnels",
            Refused::ResourceShortage => "the jump host is out of resources",
            Refused::Other { .. } => "the jump host refused it",
        }
        .to_string(),
        other => sanitize_ssh_error(&other.to_string()),
    }
}

/// Establish an SSH connection, optionally through a chain of jump hosts.
///
/// Returns the chain with the target last; the jump hosts before it must be
/// kept alive for the tunnel to remain open.
#[allow(clippy::too_many_arguments)]
async fn connect_with_hops(
    session_id: &str,
    target_host: &str,
    target_port: u16,
    jump_hops: &[JumpHop],
    restrict_private_ips: bool,
    connect_timeout_secs: u64,
    keepalive_interval_secs: u64,
    keepalive_max: usize,
    legacy_algorithms: bool,
    app_handle: &AppHandle,
    verify_senders: &HostVerifySenders,
    kbd_interactive_senders: &KbdInteractiveSenders,
) -> Result<PendingChain, String> {
    // A trusted host's name is written into known_hosts as is, so a name
    // that file would read differently is refused before connecting.
    for host in jump_hops
        .iter()
        .map(|hop| hop.host.as_str())
        .chain([target_host])
    {
        validate_host_name(host)?;
    }

    let connect_timeout = std::time::Duration::from_secs(connect_timeout_secs);
    // The lookups of every host in the chain and the first connection share
    // one timeout, as the lookup and the connection do when a name is
    // connected to. Later hops get a timeout of their own.
    let first_deadline = tokio::time::Instant::now() + connect_timeout;

    // Check every host against restricted IP ranges (SSRF prevention) before
    // connecting to any. Each connection then goes to the addresses checked,
    // in chain order: the jump hosts first, the target last.
    let mut checked = None;
    if restrict_private_ips {
        let mut queue = VecDeque::new();
        let hosts = jump_hops.iter().map(|hop| (hop.host.as_str(), hop.port));
        for (host, port) in hosts.chain([(target_host, target_port)]) {
            let addrs = tokio::time::timeout_at(first_deadline, resolve_unrestricted(host, port))
                .await
                .map_err(|_| {
                    format!(
                        "Cannot resolve host '{}': timed out",
                        ascii_for_message(host)
                    )
                })??;
            queue.push_back(addrs);
        }
        checked = Some(queue);
    }

    if jump_hops.is_empty() {
        // Direct connection — no jump hosts.
        debug!(
            session_id,
            host = target_host,
            port = target_port,
            "Direct connection (no jump hosts)"
        );
        let target_checked = next_checked(&mut checked)?;
        let config = ssh_config(keepalive_interval_secs, keepalive_max, legacy_algorithms);
        let (verify_tx, verify_rx) = oneshot::channel::<bool>();
        let (asking, is_asking) = watch::channel(false);
        verify_senders
            .lock()
            .map_err(|e| format!("Verify sender lock poisoned: {e}"))?
            .insert(session_id.to_string(), verify_tx);

        let handler = |address| SshHandler {
            session_id: session_id.to_string(),
            host: target_host.to_string(),
            port: target_port,
            address,
            app_handle: app_handle.clone(),
            verify_rx: Arc::new(Mutex::new(Some(verify_rx))),
            asking,
        };

        trace!(
            session_id,
            host = target_host,
            port = target_port,
            timeout_secs = connect_timeout_secs,
            "TCP connect attempt"
        );
        let handle = timeout_beside_prompt(
            first_deadline,
            is_asking,
            connect_checked(config, target_host, target_port, target_checked, handler),
        )
        .await
        .map_err(|_| {
            cleanup_verify_sender(verify_senders, session_id);
            format!(
                "SSH connection failed: connection to {}:{target_port} timed out",
                ascii_for_message(target_host)
            )
        })?
        .map_err(|e| {
            cleanup_verify_sender(verify_senders, session_id);
            error!(
                host = %target_host,
                port = %target_port,
                error = %e,
                error_debug = ?e,
                "SSH connection/handshake failed"
            );
            sanitize_ssh_error(&e.to_string())
        })?;

        debug!(
            session_id,
            host = target_host,
            port = target_port,
            "TCP connected, handshake complete"
        );
        let mut chain = PendingChain::default();
        chain.push(handle);
        return Ok(chain);
    }

    // Jump host chain: connect to each hop in order, then tunnel to target.
    debug!(
        session_id,
        hops = jump_hops.len(),
        "Starting jump host chain"
    );
    // Every hop is added as soon as it connects, so a failure further along
    // disconnects the hops already up.
    let mut chain = PendingChain::default();

    // Connect to the first hop directly.
    let first_hop = &jump_hops[0];
    let first_checked = next_checked(&mut checked)?;
    let config = ssh_config(keepalive_interval_secs, keepalive_max, legacy_algorithms);
    let hop_id = format!("{session_id}-hop0");
    let (verify_tx, verify_rx) = oneshot::channel::<bool>();
    let (asking, is_asking) = watch::channel(false);
    verify_senders
        .lock()
        .map_err(|e| format!("Verify sender lock poisoned: {e}"))?
        .insert(hop_id.clone(), verify_tx);

    let handler = |address| SshHandler {
        session_id: hop_id.clone(),
        host: first_hop.host.clone(),
        port: first_hop.port,
        address,
        app_handle: app_handle.clone(),
        verify_rx: Arc::new(Mutex::new(Some(verify_rx))),
        asking,
    };

    trace!(session_id, hop = 0, host = %first_hop.host, port = first_hop.port, timeout_secs = connect_timeout_secs, "TCP connect attempt to first hop");
    let first_handle = timeout_beside_prompt(
        first_deadline,
        is_asking,
        connect_checked(
            config,
            &first_hop.host,
            first_hop.port,
            first_checked,
            handler,
        ),
    )
    .await
    .map_err(|_| {
        cleanup_verify_sender(verify_senders, &hop_id);
        format!(
            "SSH jump host connection failed: connection to {}:{} timed out",
            ascii_for_message(&first_hop.host),
            first_hop.port
        )
    })?
    .map_err(|e| {
        cleanup_verify_sender(verify_senders, &hop_id);
        error!(host = %first_hop.host, port = %first_hop.port, error = %e, error_debug = ?e, "SSH first hop handshake failed");
        format!(
            "SSH jump host connection failed: {}",
            sanitize_ssh_error(&e.to_string())
        )
    })?;
    debug!(session_id, hop = 0, host = %first_hop.host, "First hop connected");

    // Authenticate the first hop.
    {
        let hop_id = format!("{session_id}-hop0");
        let logged_in = authenticate_handle(
            chain.push(first_handle),
            &first_hop.username,
            &first_hop.auth_method,
            &first_hop.auth_credential,
            (&first_hop.host, first_hop.port),
            &hop_id,
            app_handle,
            kbd_interactive_senders,
        )
        .await;
        after_login(&mut chain, logged_in)?;
    }

    info!(hop = 0, host = %first_hop.host, "Jump host authenticated");

    // Chain through remaining hops (if any).
    for (i, hop) in jump_hops.iter().enumerate().skip(1) {
        debug!(session_id, hop = i, host = %hop.host, port = hop.port, "Opening tunnel to next hop");
        let tunnel = open_tunnel(
            chain.last(),
            &hop.host,
            hop.port,
            next_checked(&mut checked)?,
            connect_timeout,
        )
        .await?;

        let stream = tunnel.into_stream();
        let config = ssh_config(keepalive_interval_secs, keepalive_max, legacy_algorithms);
        let hop_id = format!("{session_id}-hop{i}");
        let (verify_tx, verify_rx) = oneshot::channel::<bool>();
        let (asking, is_asking) = watch::channel(false);
        verify_senders
            .lock()
            .map_err(|e| format!("Verify sender lock poisoned: {e}"))?
            .insert(hop_id.clone(), verify_tx);

        let handler = SshHandler {
            session_id: hop_id.clone(),
            host: hop.host.clone(),
            port: hop.port,
            address: None,
            app_handle: app_handle.clone(),
            verify_rx: Arc::new(Mutex::new(Some(verify_rx))),
            asking,
        };

        let hop_handle = timeout_beside_prompt(
            tokio::time::Instant::now() + connect_timeout,
            is_asking,
            client::connect_stream(config, stream, handler),
        )
        .await
        .map_err(|_| {
            cleanup_verify_sender(verify_senders, &hop_id);
            format!(
                "SSH handshake with {}:{} through tunnel timed out",
                ascii_for_message(&hop.host),
                hop.port
            )
        })?
        .map_err(|e| {
            cleanup_verify_sender(verify_senders, &hop_id);
            error!(host = %hop.host, port = %hop.port, hop = i, error = %e, error_debug = ?e, "SSH hop handshake failed");
            format!(
                "SSH jump host connection failed: {}",
                sanitize_ssh_error(&e.to_string())
            )
        })?;

        let logged_in = authenticate_handle(
            chain.push(hop_handle),
            &hop.username,
            &hop.auth_method,
            &hop.auth_credential,
            (&hop.host, hop.port),
            &hop_id,
            app_handle,
            kbd_interactive_senders,
        )
        .await;
        after_login(&mut chain, logged_in)?;

        info!(hop = i, host = %hop.host, "Jump host authenticated");
    }

    // Finally, tunnel from the last hop to the target.
    debug!(
        session_id,
        host = target_host,
        port = target_port,
        "Opening tunnel to final target"
    );

    let tunnel = open_tunnel(
        chain.last(),
        target_host,
        target_port,
        next_checked(&mut checked)?,
        connect_timeout,
    )
    .await?;

    let stream = tunnel.into_stream();
    let config = ssh_config(keepalive_interval_secs, keepalive_max, legacy_algorithms);
    let (verify_tx, verify_rx) = oneshot::channel::<bool>();
    let (asking, is_asking) = watch::channel(false);
    verify_senders
        .lock()
        .map_err(|e| format!("Verify sender lock poisoned: {e}"))?
        .insert(session_id.to_string(), verify_tx);

    let handler = SshHandler {
        session_id: session_id.to_string(),
        host: target_host.to_string(),
        port: target_port,
        address: None,
        app_handle: app_handle.clone(),
        verify_rx: Arc::new(Mutex::new(Some(verify_rx))),
        asking,
    };

    let target_handle = timeout_beside_prompt(
        tokio::time::Instant::now() + connect_timeout,
        is_asking,
        client::connect_stream(config, stream, handler),
    )
    .await
    .map_err(|_| {
        cleanup_verify_sender(verify_senders, session_id);
        format!(
            "SSH handshake with {}:{target_port} through tunnel timed out",
            ascii_for_message(target_host)
        )
    })?
    .map_err(|e| {
        cleanup_verify_sender(verify_senders, session_id);
        error!(host = %target_host, port = %target_port, error = %e, error_debug = ?e, "SSH target handshake through tunnel failed");
        sanitize_ssh_error(&e.to_string())
    })?;

    debug!(
        session_id,
        host = target_host,
        port = target_port,
        "Target connected through tunnel"
    );
    chain.push(target_handle);
    Ok(chain)
}

/// Why a login failed, and whether it was given up while the host waits for
/// the answer to a keyboard-interactive request: then russh waits for it as
/// well, and the connection is closed at once ([`PendingChain::drop_last`]).
#[derive(Debug, PartialEq, Eq)]
struct LoginFailed {
    message: String,
    unanswered: bool,
}

impl From<String> for LoginFailed {
    fn from(message: String) -> Self {
        Self {
            message,
            unanswered: false,
        }
    }
}

impl LoginFailed {
    /// A login given up with a request of the host's unanswered.
    fn unanswered(message: String) -> Self {
        Self {
            message,
            unanswered: true,
        }
    }
}

/// The message of a login that `logged_in` says failed, after closing at
/// once the connection it was for, the last of `chain`, where it was given up
/// with a request unanswered.
fn after_login<H: client::Handler + 'static>(
    chain: &mut PendingChain<H>,
    logged_in: Result<(), LoginFailed>,
) -> Result<(), String> {
    logged_in.map_err(|failed| {
        if failed.unanswered {
            chain.drop_last();
        }
        failed.message
    })
}

/// Authenticate an SSH handle using the specified method.
///
/// `server` is the host and port of the server the handle is connected to,
/// which a keyboard-interactive prompt names.
#[allow(clippy::too_many_arguments)]
async fn authenticate_handle(
    handle: &mut client::Handle<SshHandler>,
    username: &str,
    auth_method: &str,
    auth_credential: &str,
    server: (&str, u16),
    session_id: &str,
    app_handle: &AppHandle,
    kbd_interactive_senders: &KbdInteractiveSenders,
) -> Result<(), LoginFailed> {
    debug!(session_id = %session_id, auth_method = %auth_method, "Authenticating SSH session");

    // RFC 4252 §5.2: try "none" first. Some devices (e.g. Cisco SG350, Catalyst 1300)
    // grant access via "none" and reject all other methods.
    match handle.authenticate_none(username).await {
        Ok(res) if res.success() => {
            warn!(session_id = %session_id, "Authenticated via 'none' method — server did not require credentials");
            return Ok(());
        }
        Ok(_) => {
            debug!(session_id = %session_id, auth_method = %auth_method, "Server rejected 'none' auth, proceeding with configured method");
        }
        Err(e) => {
            debug!(session_id = %session_id, auth_method = %auth_method, error = %e, "Error during 'none' auth probe, proceeding with configured method");
        }
    }

    let auth_ok = match auth_method {
        "password" => {
            debug!(session_id = %session_id, user = %username, "Attempting password authentication");
            let pw_ok = handle
                .authenticate_password(username, auth_credential)
                .await
                .map(|res| {
                    debug!(session_id = %session_id, success = res.success(), "Password auth result");
                    res.success()
                })
                .map_err(|e| {
                    debug!(session_id = %session_id, error = %e, error_debug = ?e, "Password auth error");
                    format!("Auth failed: {e}")
                })?;
            if !pw_ok {
                debug!(session_id = %session_id, "Password auth rejected, falling back to keyboard-interactive");
                return authenticate_keyboard_interactive_with_password(
                    handle,
                    username,
                    auth_credential,
                    session_id,
                )
                .await;
            }
            true
        }
        "publickey" => {
            let (key_path, passphrase) = parse_key_credential(auth_credential)?;
            debug!(session_id = %session_id, user = %username, key = %key_path, has_passphrase = passphrase.is_some(), "Attempting public key authentication");
            let key_pair =
                russh::keys::load_secret_key(&key_path, passphrase.as_ref().map(|s| s.as_str()))
                    .map_err(|e| format!("Failed to load SSH key: {e}"))?;
            let hash_alg = handle
                .best_supported_rsa_hash()
                .await
                .ok()
                .flatten()
                .flatten();
            debug!(session_id = %session_id, rsa_hash_alg = ?hash_alg, "RSA hash algorithm negotiated for public key auth");
            let key_with_hash = PrivateKeyWithHashAlg::new(Arc::new(key_pair), hash_alg);
            handle
                .authenticate_publickey(username, key_with_hash)
                .await
                .map(|res| {
                    debug!(session_id = %session_id, success = res.success(), "Public key auth result");
                    res.success()
                })
                .map_err(|e| {
                    debug!(session_id = %session_id, error = %e, error_debug = ?e, "Public key auth error");
                    format!("Auth failed: {e}")
                })?
        }
        "keyboard-interactive" => {
            return authenticate_keyboard_interactive(
                handle,
                username,
                server,
                session_id,
                |payload| ask_in_window(payload, app_handle, kbd_interactive_senders),
            )
            .await;
        }
        other => return Err(format!("Unsupported auth method: {other}").into()),
    };

    if !auth_ok {
        return Err("Authentication rejected by server".to_string().into());
    }

    Ok(())
}

/// The user's answers to a keyboard-interactive request.
///
/// Emits an `ssh-kbd-interactive` event with the request to the frontend and
/// awaits the answers via a oneshot channel. Fails where the user cancels or
/// does not answer within [`PROMPT_LIMITS`].
async fn ask_in_window(
    payload: KbdInteractivePayload,
    app_handle: &AppHandle,
    kbd_interactive_senders: &KbdInteractiveSenders,
) -> Result<Zeroizing<Vec<String>>, String> {
    let session_id = payload.session_id.as_str();
    let (tx, rx) = oneshot::channel::<Zeroizing<Vec<String>>>();
    kbd_interactive_senders
        .lock()
        .map_err(|e| format!("Kbd-interactive sender lock poisoned: {e}"))?
        .insert(session_id.to_string(), tx);

    let answer = ask_user(app_handle, "ssh-kbd-interactive", session_id, &payload, rx).await;
    if !matches!(answer, Ok(Ok(_))) {
        cleanup_kbd_interactive_sender(kbd_interactive_senders, session_id);
    }
    answer
        .map_err(|e| format!("Failed to emit kbd-interactive event: {e}"))?
        .map_err(|e| match e {
            NoAnswer::NotShown => format!(
                "Keyboard-interactive authentication timed out: the prompt could not be shown \
                 within {} seconds, as other prompts were open",
                PROMPT_LIMITS.turn.as_secs()
            ),
            NoAnswer::TimedOut => format!(
                "Keyboard-interactive authentication timed out: no answer within {} seconds",
                PROMPT_LIMITS.answer.as_secs()
            ),
            NoAnswer::Dropped => "Keyboard-interactive authentication cancelled".to_string(),
        })
}

/// What to tell the user about an error of russh's in a keyboard-interactive
/// login. Where the connection is gone, russh only says that its own channel
/// is, "Unable to receive more messages from the channel". A host that has
/// hung up while the user was asked is found out that way.
fn login_error(what: &str, error: &russh::Error) -> String {
    match error {
        russh::Error::RecvError | russh::Error::SendError => format!(
            "{what}: the connection was closed before the login was complete. \
             The host may have stopped waiting for it."
        ),
        other => format!("{what}: {other}"),
    }
}

/// Keyboard-interactive authentication loop.
///
/// Hands each request of the server to `ask` and sends the answers it
/// returns. Supports multiple prompt rounds. A round with nothing in it is
/// answered without `ask`. `server` is the host and port that ask. While
/// `ask` runs, russh reads nothing from the server, so one that hangs up
/// meanwhile shows only at the answer; a login given up then fails as
/// `unanswered` ([`LoginFailed`]).
async fn authenticate_keyboard_interactive<H, Asked>(
    handle: &mut client::Handle<H>,
    username: &str,
    server: (&str, u16),
    session_id: &str,
    ask: impl Fn(KbdInteractivePayload) -> Asked,
) -> Result<(), LoginFailed>
where
    H: client::Handler,
    Asked: std::future::Future<Output = Result<Zeroizing<Vec<String>>, String>>,
{
    debug!(session_id = %session_id, "Starting keyboard-interactive authentication");

    let mut response = handle
        .authenticate_keyboard_interactive_start(username, None::<String>)
        .await
        .map_err(|e| {
            debug!(session_id = %session_id, error = %e, "keyboard-interactive start failed");
            login_error("Keyboard-interactive auth failed", &e)
        })?;

    debug!(session_id = %session_id, response = ?std::mem::discriminant(&response), "keyboard-interactive initial response");

    let mut empty_rounds = 0u8;
    loop {
        match response {
            KeyboardInteractiveAuthResponse::Success => {
                debug!(session_id = %session_id, "Keyboard-interactive authentication succeeded");
                return Ok(());
            }
            KeyboardInteractiveAuthResponse::Failure { .. } => {
                debug!(session_id = %session_id, "Server rejected keyboard-interactive auth (Failure response)");
                return Err("Server rejected keyboard-interactive authentication. \
                     The server may not support this method — assign a \
                     credential profile with password or key authentication instead."
                    .to_string()
                    .into());
            }
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                debug!(
                    session_id = %session_id,
                    prompt_count = prompts.len(),
                    "Keyboard-interactive prompt round received"
                );
                // From here until the answers are sent, russh waits for
                // them, so a login given up meanwhile is `unanswered`.
                check_kbd_interactive_prompts(prompts.len()).map_err(LoginFailed::unanswered)?;

                let mut responses = if is_empty_kbd_interactive(&name, &instructions, prompts.len())
                {
                    empty_rounds += 1;
                    if empty_rounds > MAX_EMPTY_KBD_INTERACTIVE_ROUNDS {
                        return Err(LoginFailed::unanswered(
                            "Keyboard-interactive auth failed: \
                             the server kept sending requests with nothing in them"
                                .to_string(),
                        ));
                    }
                    Zeroizing::default()
                } else {
                    ask(KbdInteractivePayload {
                        session_id: session_id.to_string(),
                        host: server.0.to_string(),
                        port: server.1,
                        username: username.to_string(),
                        name,
                        instructions,
                        prompts: prompts
                            .into_iter()
                            .map(|p| KbdInteractivePrompt {
                                prompt: p.prompt,
                                echo: p.echo,
                            })
                            .collect(),
                    })
                    .await
                    .map_err(LoginFailed::unanswered)?
                };

                debug!(
                    session_id = %session_id,
                    response_count = responses.len(),
                    "Sending keyboard-interactive responses"
                );
                response = handle
                    .authenticate_keyboard_interactive_respond(std::mem::take(&mut *responses))
                    .await
                    .map_err(|e| login_error("Keyboard-interactive auth failed", &e))?;
            }
        }
    }
}

/// Keyboard-interactive fallback that auto-responds with a stored password.
///
/// Some devices (e.g. Cisco Small Business) reject `userauth_password` and only
/// accept `keyboard-interactive`. When password auth fails, this function
/// retries via keyboard-interactive and answers every prompt with the password.
async fn authenticate_keyboard_interactive_with_password<H: client::Handler>(
    handle: &mut client::Handle<H>,
    username: &str,
    password: &str,
    session_id: &str,
) -> Result<(), LoginFailed> {
    const MAX_ROUNDS: u8 = 3;
    debug!(session_id = %session_id, "Attempting keyboard-interactive fallback with stored password");

    let mut response = handle
        .authenticate_keyboard_interactive_start(username, None::<String>)
        .await
        .map_err(|e| login_error("Keyboard-interactive fallback failed", &e))?;

    let mut round = 0u8;
    loop {
        match response {
            KeyboardInteractiveAuthResponse::Success => {
                debug!(session_id = %session_id, "Keyboard-interactive fallback succeeded");
                return Ok(());
            }
            KeyboardInteractiveAuthResponse::Failure { .. } => {
                return Err(
                    "Authentication rejected by server (password and keyboard-interactive fallback both failed)"
                        .to_string()
                        .into(),
                );
            }
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                // Until the answers are sent, russh waits for them.
                check_kbd_interactive_prompts(prompts.len()).map_err(LoginFailed::unanswered)?;
                round += 1;
                if round > MAX_ROUNDS {
                    return Err(LoginFailed::unanswered(
                        "Keyboard-interactive fallback exceeded maximum prompt rounds".to_string(),
                    ));
                }
                let answers: Vec<String> = prompts.iter().map(|_| password.to_string()).collect();
                debug!(
                    session_id = %session_id,
                    round,
                    prompt_count = prompts.len(),
                    "Auto-responding to keyboard-interactive prompts"
                );
                response = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await
                    .map_err(|e| login_error("Keyboard-interactive fallback failed", &e))?;
            }
        }
    }
}

/// SSH client handler implementing TOFU host key verification.
pub(crate) struct SshHandler {
    session_id: String,
    host: String,
    port: u16,
    /// The address connected to, whose `known_hosts` entries are checked
    /// too. `None` through a tunnel: the jump host resolves the name, and an
    /// address behind one jump host can be another host behind the next.
    address: Option<IpAddr>,
    app_handle: AppHandle,
    /// Shared receiver for the TOFU verification response from the frontend.
    verify_rx: Arc<Mutex<Option<oneshot::Receiver<bool>>>>,
    /// Whether the user is being asked about the key, for the connect's own
    /// timeout ([`timeout_beside_prompt`]).
    asking: watch::Sender<bool>,
}

impl client::Handler for SshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // `base_preferred` asks for no host certificates, so russh never
        // negotiates one; should one arrive anyway, it is refused rather than
        // trusted for the plain key inside it.
        let PublicKeyOrCertificate::PublicKey {
            key: server_public_key,
            ..
        } = server_key
        else {
            warn!(
                session_id = %self.session_id,
                host = %self.host,
                port = self.port,
                "Server sent a host certificate that was not asked for — refused"
            );
            return Ok(false);
        };

        let kh_path = match known_hosts_path() {
            Ok(p) => Some(p),
            Err(e) => {
                warn!(session_id = %self.session_id, error = %e, "Cannot resolve known_hosts path");
                None
            }
        };

        // Check if we already know this host.
        debug!(
            session_id = %self.session_id,
            host = %self.host,
            port = self.port,
            key_type = server_public_key.algorithm().as_str(),
            fingerprint = %server_public_key.fingerprint(russh::keys::HashAlg::Sha256),
            "Server offered host key"
        );
        let checked = match kh_path.clone() {
            Some(kh) => {
                trace!(
                    session_id = %self.session_id,
                    known_hosts = %kh.display(),
                    host = %self.host,
                    port = self.port,
                    key_type = server_public_key.algorithm().as_str(),
                    "Checking known_hosts"
                );
                // Only on Windows can another user keep a system-wide file
                // from being read, so only there are its revocations
                // remembered. They are of this machine's files, so they go
                // where a roaming profile does not carry them to another.
                let remembered_in = if cfg!(windows) {
                    crate::config::local_app_dir()
                } else {
                    None
                };
                if cfg!(windows)
                    && remembered_in.is_none()
                    && !NO_LOCAL_DIR_LOGGED.swap(true, std::sync::atomic::Ordering::Relaxed)
                {
                    warn!(
                        "No local data directory — revocations in the system-wide known_hosts are not remembered"
                    );
                }
                let files = known_hosts_files(Some(&kh), remembered_in.as_deref());
                let (host, port, address) = (self.host.clone(), self.port, self.address);
                let key = server_public_key.clone();
                tokio::task::spawn_blocking(move || {
                    check_known_hosts(&files, &host, port, address, &key)
                })
                .await
                .unwrap_or_else(|e| {
                    warn!(session_id = %self.session_id, error = %e, "known_hosts check failed");
                    KnownHost::ask(HostKeyStatus::Unchecked)
                })
            }
            None => KnownHost::ask(HostKeyStatus::Unchecked),
        };
        let (status, known) = match checked {
            KnownHost::Trusted => {
                trace!(session_id = %self.session_id, "Host key found in known_hosts — trusted");
                return Ok(true);
            }
            KnownHost::Revoked => {
                warn!(
                    session_id = %self.session_id,
                    host = %self.host,
                    port = self.port,
                    "Server key is REVOKED in known_hosts — refused"
                );
                return Ok(false);
            }
            KnownHost::Ask { status, known } => (status, known),
        };
        match status {
            HostKeyStatus::New => {}
            // Possibly a man in the middle. If accepted, the old entries are
            // replaced below.
            HostKeyStatus::Changed | HostKeyStatus::OtherType | HostKeyStatus::AddressChanged => {
                warn!(
                    session_id = %self.session_id,
                    host = %self.host,
                    port = self.port,
                    ?status,
                    "Server key does not match known_hosts — asking the user"
                );
            }
            HostKeyStatus::Unchecked => warn!(
                session_id = %self.session_id,
                host = %self.host,
                port = self.port,
                "Server key could not be checked against known_hosts — asking the user"
            ),
        }

        // The user's response comes via the oneshot channel.
        let rx = {
            let mut guard = self.verify_rx.lock().await;
            guard.take()
        };
        let Some(mut rx) = rx else {
            error!(session_id = %self.session_id, "No verification receiver available");
            return Ok(false);
        };
        // The connect may have timed out during the check above. Its prompt
        // would have ended before it is shown. Nor is there an answer to a
        // question that has not been asked.
        if !matches!(rx.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
            debug!(session_id = %self.session_id, "Connect is over, not asking about the host key");
            return Ok(false);
        }

        // Emit verification request to the frontend.
        let payload = HostVerifyPayload {
            session_id: self.session_id.clone(),
            host: self.host.clone(),
            port: self.port,
            fingerprint: server_public_key
                .fingerprint(russh::keys::HashAlg::Sha256)
                .to_string(),
            key_type: server_public_key.algorithm().as_str().to_string(),
            status,
            known_keys: known.iter().map(KnownKey::from).collect(),
        };

        // Before the prompt is out, so that the connect's timeout cannot run
        // out on a prompt that is just coming up.
        self.asking.send_replace(true);
        let answer = ask_user(
            &self.app_handle,
            "ssh-host-verify",
            &self.session_id,
            payload,
            rx,
        )
        .await
        .map_err(|e| {
            error!(session_id = %self.session_id, error = %e, "Failed to emit host verify event");
            russh::Error::Disconnect
        })?;
        self.asking.send_replace(false);

        let accepted = match answer {
            Ok(answer) => answer,
            Err(NoAnswer::Dropped) => {
                warn!(session_id = %self.session_id, "Host verification channel dropped");
                false
            }
            Err(NoAnswer::TimedOut) => {
                warn!(session_id = %self.session_id, "Host verification timed out");
                return Err(std::io::Error::other(HOST_KEY_UNANSWERED).into());
            }
            Err(NoAnswer::NotShown) => {
                warn!(session_id = %self.session_id, "Host verification was not shown in time");
                return Err(std::io::Error::other(HOST_KEY_UNSEEN).into());
            }
        };

        if accepted {
            if let Some(kh) = kh_path {
                let (host, port, key) = (self.host.clone(), self.port, server_public_key.clone());
                let saved =
                    tokio::task::spawn_blocking(move || save_known_host(&kh, &host, port, &key))
                        .await
                        .unwrap_or_else(|e| Err(e.to_string()));
                if let Err(e) = saved {
                    warn!(session_id = %self.session_id, error = %e, "Failed to save known host");
                }
            } else {
                warn!(session_id = %self.session_id, "Skipping known_hosts save — home directory unknown");
            }
        }

        Ok(accepted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    fn v4(a: u8, b: u8, c: u8, d: u8) -> IpAddr {
        IpAddr::V4(Ipv4Addr::new(a, b, c, d))
    }

    fn v6(s: &str) -> IpAddr {
        IpAddr::V6(s.parse::<Ipv6Addr>().unwrap())
    }

    // ── parse_whoami_sid ─────────────────────────────────────────────────
    // The SID names the user the .ssh ACL is granted to, so a misread one
    // would lock the user out; anything not shaped like a SID is refused.

    #[test]
    fn parse_whoami_sid_reads_the_last_field() {
        let sid = "S-1-5-21-2123663517-4207914079-1984504764-1001";
        assert_eq!(
            parse_whoami_sid(&format!("\"dev02\\max\",\"{sid}\"\r\n")),
            Some(sid)
        );
        // A comma or quote in the name does not move the SID.
        assert_eq!(
            parse_whoami_sid(&format!("\"corp\\a,\"\"b\",\"{sid}\"")),
            Some(sid)
        );
    }

    #[test]
    fn parse_whoami_sid_refuses_anything_else() {
        for bad in [
            "",
            "\"dev02\\max\"",
            "\"dev02\\max\",S-1-5-21-1",
            "\"dev02\\max\",\"S-1-\"",
            "\"dev02\\max\",\"S-1-5--1\"",
            "\"dev02\\max\",\"S-1-5-21-1 /grant:r Everyone:F\"",
            "\"dev02\\max\",\"S-2-5-21-1\"",
        ] {
            assert_eq!(parse_whoami_sid(bad), None, "{bad:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn current_user_sid_is_found() {
        // S-1-5-21-… for local and domain accounts, S-1-12-1-… for Entra ID.
        let sid = current_user_sid().expect("whoami should report a SID");
        assert!(
            parse_whoami_sid(&format!("\"x\",\"{sid}\"")).is_some(),
            "{sid}"
        );
    }

    /// The real icacls grant: once inherited access is gone, the user must
    /// still be able to use the directory and the file, or a wrong grant
    /// would lock them out of their own `.ssh`.
    #[cfg(windows)]
    #[test]
    fn restricted_acl_leaves_the_user_access() {
        let dir = std::env::temp_dir().join(format!("ss-acl-{}", uuid::Uuid::new_v4()));
        crate::private_fs::create_private_dir(&dir).unwrap();
        restrict_windows_acl(&dir, true);
        let file = dir.join("known_hosts");
        crate::private_fs::create_private_file(&file).unwrap();
        restrict_windows_acl(&file, false);
        std::fs::write(&file, b"example.com ssh-ed25519 AAAA\n").unwrap();
        assert_eq!(
            std::fs::read(&file).unwrap(),
            b"example.com ssh-ed25519 AAAA\n"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // ── known_hosts ──────────────────────────────────────────────────────
    // Two Ed25519 host keys, and hashed names written by OpenSSH's
    // `ssh-keygen -H` (its salts are random, so these are fixed copies).

    const KEY_A: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFCV6PCBXf1zkdTnyO+RdSE7kXEJZEYMbP/cwwg2gCVE";
    const KEY_B: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeZzUm6CXIeRbTFZRJ2neOWvtw+zp58HRv8gEjYYJRT";
    /// `example.com`, hashed.
    const HASHED_22: &str = "|1|e8vrqZzf2k7cmqsRrXJyLpxbkP0=|KqlbjLXsSrr9DPv7M3NleZEq20s=";
    /// `[example.com]:2222`, hashed.
    const HASHED_2222: &str = "|1|nLAFhVAn6D4V6+5ysjLLGE4p1Hg=|iXaEwOI28TrRgrPcPdwqIFTrCfg=";

    fn public_key(entry: &str) -> russh::keys::PublicKey {
        russh::keys::parse_public_key_base64(entry.split(' ').nth(1).unwrap()).unwrap()
    }

    fn scratch_known_hosts() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("ss-kh-{}", uuid::Uuid::new_v4()));
        let file = dir.join(".ssh").join("known_hosts");
        (dir, file)
    }

    /// The user's file at `path`, to check.
    fn user_file(path: &std::path::Path) -> HostsFile {
        hosts_file(path, HostsFileKind::User)
    }

    fn hosts_file(path: &std::path::Path, kind: HostsFileKind) -> HostsFile {
        HostsFile {
            path: path.to_path_buf(),
            kind,
            remembered: None,
        }
    }

    /// [`check_known_hosts`] against the user's file at `path` alone.
    fn check_known_host(
        path: &std::path::Path,
        host: &str,
        port: u16,
        key: &russh::keys::PublicKey,
    ) -> KnownHost {
        check_known_hosts(&[user_file(path)], host, port, None, key)
    }

    #[test]
    fn hashed_names_match_what_openssh_wrote() {
        assert!(is_hashed_name(HASHED_22.as_bytes(), "example.com"));
        assert!(is_hashed_name(HASHED_2222.as_bytes(), "[example.com]:2222"));
        assert!(!is_hashed_name(HASHED_22.as_bytes(), "example.org"));
        assert!(!is_hashed_name(HASHED_22.as_bytes(), "[example.com]:2222"));
        assert!(!is_hashed_name(HASHED_2222.as_bytes(), "example.com"));
        assert!(is_hashed_name_strict(HASHED_22.as_bytes(), "example.com"));
        // Matched when replacing entries, but not as OpenSSH writes them,
        // so they trust no key.
        let with_junk = format!("{HASHED_22}|junk");
        let with_break = HASHED_22.replacen("e8vr", "e8\r\nvr", 1);
        let unpadded = HASHED_22.replace('=', "");
        for lenient in [&with_junk, &with_break, &unpadded] {
            assert!(
                is_hashed_name(lenient.as_bytes(), "example.com"),
                "{lenient:?}"
            );
            assert!(
                !is_hashed_name_strict(lenient.as_bytes(), "example.com"),
                "{lenient:?}"
            );
        }
        for bad in [
            "",
            "example.com",
            "|1|",
            "|1|e8vrqZzf2k7cmqsRrXJyLpxbkP0=",
            "|1|e8vrqZzf2k7cmqsRrXJyLpxbkP0=|",
            "|1|not base64!|KqlbjLXsSrr9DPv7M3NleZEq20s=",
            "|2|e8vrqZzf2k7cmqsRrXJyLpxbkP0=|KqlbjLXsSrr9DPv7M3NleZEq20s=",
        ] {
            assert!(!is_hashed_name(bad.as_bytes(), "example.com"), "{bad:?}");
        }
    }

    #[test]
    fn replacing_takes_the_host_out_of_every_entry_and_nothing_else() {
        let unpadded = HASHED_22.trim_end_matches('=');
        // Each line before, and after; empty when it goes.
        let lines: Vec<(Vec<u8>, Vec<u8>)> = [
            ("# example.com ssh-ed25519 AAAA\n", None),
            (&format!("example.com {KEY_A}\n"), Some("")),
            (&format!("[example.com]:2222 {KEY_A}\n"), None),
            (
                &format!("other.org,example.com {KEY_A}\n"),
                Some(&format!("other.org {KEY_A}\n")),
            ),
            (&format!("{HASHED_2222} {KEY_A}\n"), None),
            (&format!("{HASHED_22} {KEY_A}\n"), Some("")),
            (&format!("{unpadded} {KEY_A}\n"), Some("")),
            (&format!("example.com.evil {KEY_A}\n"), None),
            (
                &format!("other.org,{HASHED_22},example.com,10.0.0.1 {KEY_A}\n"),
                Some(&format!("other.org,10.0.0.1 {KEY_A}\n")),
            ),
            (&format!("@revoked example.com {KEY_A}\n"), None),
            (&format!("@cert-authority example.com {KEY_A}\n"), None),
            (&format!("  example.com\t{KEY_A}\n"), Some("")),
            // A key that cannot be parsed, or none, is still this host's.
            ("example.com ssh-ed25519 not-a-key\n", Some("")),
            ("example.com\r\n", Some("")),
            // A `\r` other than before the line break is part of a name.
            (
                &format!("x\r,example.com {KEY_A}\n"),
                Some(&format!("x\r {KEY_A}\n")),
            ),
            // A line ends at a NUL, and a `\r` before it goes with the end.
            ("example.com\r\0junk\n", Some("")),
            ("x,example.com\r\0\n", Some("x\r\0\n")),
            (&format!("other.org {KEY_A}\r\n"), None),
            (
                &format!("  other.org,example.com {KEY_A}\r\n"),
                Some(&format!("  other.org {KEY_A}\r\n")),
            ),
            // The names end at a tab: these are `a` and `a\x0c,example.com`.
            (&format!("a\t,example.com {KEY_A}\n"), None),
            (
                &format!("a\x0c,example.com {KEY_A}\n"),
                Some(&format!("a\x0c {KEY_A}\n")),
            ),
            // Comments and marker lines, after blanks too, and with any marker.
            (&format!("  # example.com {KEY_A}\n"), None),
            (&format!("\t#x,example.com {KEY_A}\n"), None),
            (&format!("@revoked\tx,example.com {KEY_A}\n"), None),
            (&format!("@x,example.com {KEY_A}\n"), None),
            // Taking out the first name would make the next read as a
            // hashed entry, a marker or a comment.
            (&format!("example.com,{HASHED_2222} {KEY_A}\n"), Some("")),
            (
                &format!("example.com,@cert-authority *.corp {KEY_A}\n"),
                Some(""),
            ),
            (&format!("example.com,#x {KEY_A}\n"), Some("")),
            // A hashed name is one name, commas and all.
            (&format!("{HASHED_2222},example.com {KEY_A}\n"), None),
            (&format!("{HASHED_22}|junk {KEY_A}\n"), Some("")),
            ("\n", None),
        ]
        .into_iter()
        .map(|(before, after)| {
            let before = before.as_bytes().to_vec();
            let after = after.map_or_else(|| before.clone(), |a| a.as_bytes().to_vec());
            (before, after)
        })
        .chain([(
            [b"caf\xe9.org ".as_slice(), KEY_A.as_bytes(), b"\n"].concat(),
            [b"caf\xe9.org ".as_slice(), KEY_A.as_bytes(), b"\n"].concat(),
        )])
        .collect();
        let old: Vec<u8> = lines
            .iter()
            .flat_map(|(before, _)| before.clone())
            .collect();

        let new = replace_known_host_entries(&old, "example.com", KEY_B);

        let expected: Vec<u8> = lines
            .iter()
            .flat_map(|(_, after)| after.clone())
            .chain(format!("example.com {KEY_B}\n").into_bytes())
            .collect();
        assert_eq!(
            String::from_utf8_lossy(&new),
            String::from_utf8_lossy(&expected)
        );
        assert_eq!(new, expected);
    }

    /// `without_name` slices the original line at offsets into what
    /// `line_content` returns, which is safe only while that is a prefix.
    #[test]
    fn line_content_is_a_prefix_of_the_line() {
        for line in [
            b"".as_slice(),
            b"\n",
            b"\r\n",
            b"\r",
            b"\0",
            b"\r\0x\r\n",
            b"  example.com\r\0junk\n",
            b"example.com ssh-ed25519 AAAA\r\n",
            b"a\r\r\n",
        ] {
            assert!(line.starts_with(line_content(line)), "{line:?}");
        }
        assert_eq!(line_content(b"example.com\r\0junk\n"), b"example.com");
        assert_eq!(line_content(b"x\r,y z\r\n"), b"x\r,y z");
    }

    #[test]
    fn replacing_ends_the_last_line_before_adding_the_entry() {
        assert_eq!(
            replace_known_host_entries(b"", "example.com", KEY_B),
            format!("example.com {KEY_B}\n").into_bytes()
        );
        assert_eq!(
            replace_known_host_entries(
                format!("other.org {KEY_A}").as_bytes(),
                "example.com",
                KEY_B
            ),
            format!("other.org {KEY_A}\nexample.com {KEY_B}\n").into_bytes()
        );
    }

    #[test]
    fn saved_key_replaces_a_hashed_entry() {
        let (dir, file) = scratch_known_hosts();
        crate::private_fs::create_private_dir(file.parent().unwrap()).unwrap();
        let revocation = format!("@revoked\tx,example.com {KEY_A}\n");
        std::fs::write(
            &file,
            format!(
                "{HASHED_22} {KEY_A}\nother.org {KEY_A}\n10.0.0.1,example.com {KEY_A}\n\
                 {revocation}"
            ),
        )
        .unwrap();
        let (a, b) = (public_key(KEY_A), public_key(KEY_B));
        assert_eq!(
            check_known_host(&file, "example.com", 22, &b),
            ask(HostKeyStatus::Changed, &[KEY_A])
        );

        save_known_host(&file, "example.com", 22, &b).unwrap();

        assert_eq!(
            check_known_host(&file, "example.com", 22, &b),
            KnownHost::Trusted
        );
        assert_eq!(
            check_known_host(&file, "example.com", 22, &a),
            KnownHost::Revoked
        );
        assert_eq!(
            check_known_host(&file, "other.org", 22, &a),
            KnownHost::Trusted
        );
        // The address that shared the old key keeps it.
        assert_eq!(
            check_known_host(&file, "10.0.0.1", 22, &a),
            KnownHost::Trusted
        );
        // The revocation stays as it was.
        assert!(std::fs::read_to_string(&file)
            .unwrap()
            .contains(&format!("\n{revocation}")));
        // The temporary file was renamed into place, not left beside it.
        assert_eq!(
            std::fs::read_dir(file.parent().unwrap()).unwrap().count(),
            1
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn saving_creates_the_directory_and_the_file() {
        let (dir, file) = scratch_known_hosts();
        save_known_host(&file, "example.com", 2222, &public_key(KEY_B)).unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            format!("[example.com]:2222 {KEY_B}\n")
        );
        #[cfg(unix)]
        for (path, label) in [
            (file.parent().unwrap(), "directory"),
            (file.as_path(), "file"),
        ] {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(path).unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "{label}: group/other bits set: {mode:o}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn saving_follows_a_symlink() {
        let (dir, file) = scratch_known_hosts();
        let target = dir.join("dotfiles").join("known_hosts");
        crate::private_fs::create_private_dir(target.parent().unwrap()).unwrap();
        crate::private_fs::create_private_dir(file.parent().unwrap()).unwrap();
        std::fs::write(&target, format!("other.org {KEY_A}\n")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &file).unwrap();
        #[cfg(windows)]
        if std::os::windows::fs::symlink_file(&target, &file).is_err() {
            // Creating a symlink takes Developer Mode or an elevated process.
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        save_known_host(&file, "example.com", 22, &public_key(KEY_B)).unwrap();

        let link = std::fs::symlink_metadata(&file).unwrap();
        assert!(link.file_type().is_symlink());
        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            format!("other.org {KEY_A}\nexample.com {KEY_B}\n")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn saving_refuses_anything_but_a_regular_file() {
        let (dir, file) = scratch_known_hosts();
        crate::private_fs::create_private_dir(&file).unwrap();
        assert!(save_known_host(&file, "example.com", 22, &public_key(KEY_B)).is_err());
        assert!(file.is_dir());
        #[cfg(unix)]
        {
            // `/dev/null` there switches known_hosts off.
            let link = file.with_file_name("known_hosts2");
            std::os::unix::fs::symlink("/dev/null", &link).unwrap();
            assert!(save_known_host(&link, "example.com", 22, &public_key(KEY_B)).is_err());
            let meta = std::fs::symlink_metadata(&link).unwrap();
            assert!(meta.file_type().is_symlink());
            // A link that points nowhere.
            let dangling = file.with_file_name("known_hosts3");
            std::os::unix::fs::symlink(dir.join("missing"), &dangling).unwrap();
            assert!(save_known_host(&dangling, "example.com", 22, &public_key(KEY_B)).is_err());
            assert!(!dir.join("missing").exists());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn saving_refuses_a_name_known_hosts_would_misread() {
        let (dir, file) = scratch_known_hosts();
        assert!(save_known_host(&file, "x,example.com", 22, &public_key(KEY_B)).is_err());
        assert!(!file.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_saves_keep_every_key() {
        let (dir, file) = scratch_known_hosts();
        let key = public_key(KEY_B);
        let hosts: Vec<String> = (0..8).map(|i| format!("host{i}.example.com")).collect();
        std::thread::scope(|scope| {
            for host in &hosts {
                let (file, key) = (&file, &key);
                scope.spawn(move || save_known_host(file, host, 22, key).unwrap());
            }
        });
        for host in &hosts {
            assert_eq!(
                check_known_host(&file, host, 22, &key),
                KnownHost::Trusted,
                "{host} was dropped"
            );
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// An ECDSA host key, of another type than `KEY_A` and `KEY_B`.
    const KEY_C: &str = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBIuGk2LkL9Zhk/SYkH7TJb74L5w4QlkaMucdUOlqsuERs42bHnnQF6FW78EUHwrKSskQsVkyhbguJ50oqLvh6ko=";

    /// `check_known_host` for `key` offered by `host`:`port`, against a
    /// `known_hosts` file holding `contents`.
    fn check(contents: &[u8], host: &str, port: u16, key: &str) -> KnownHost {
        let (dir, file) = scratch_known_hosts();
        crate::private_fs::create_private_dir(file.parent().unwrap()).unwrap();
        std::fs::write(&file, contents).unwrap();
        let found = check_known_host(&file, host, port, &public_key(key));
        std::fs::remove_dir_all(&dir).unwrap();
        found
    }

    fn ask(status: HostKeyStatus, known: &[&str]) -> KnownHost {
        KnownHost::Ask {
            status,
            known: known.iter().map(|key| public_key(key)).collect(),
        }
    }

    #[test]
    fn a_key_on_record_is_trusted() {
        for (contents, port) in [
            (format!("example.com {KEY_A}\n"), 22),
            (format!("{HASHED_22} {KEY_A}\n"), 22),
            (format!("{HASHED_2222} {KEY_A}\n"), 2222),
            (format!("[example.com]:2222 {KEY_A}\n"), 2222),
            (format!("other.org,example.com\t{KEY_A} a comment\r\n"), 22),
            // Leading blanks, and no line break at the end.
            (format!("  example.com {KEY_A}"), 22),
        ] {
            assert_eq!(
                check(contents.as_bytes(), "example.com", port, KEY_A),
                KnownHost::Trusted,
                "{contents:?}"
            );
        }
    }

    #[test]
    fn one_bad_line_costs_only_that_line() {
        // russh gave up on the whole file over either of the first two.
        let contents = [
            b"caf\xe9.org ssh-ed25519 AAAA\n".as_slice(),
            b"example.com ssh-ed25519 not-a-key\n",
            format!("example.com {KEY_A}\n").as_bytes(),
        ]
        .concat();
        assert_eq!(
            check(&contents, "example.com", 22, KEY_A),
            KnownHost::Trusted
        );
        // With nothing else on record for the host, the key is unchecked.
        assert_eq!(
            check(
                b"example.com ssh-ed25519 not-a-key\n",
                "example.com",
                22,
                KEY_A
            ),
            ask(HostKeyStatus::Unchecked, &[])
        );
        // A bad line for another host does not count.
        assert_eq!(
            check(
                b"other.org ssh-ed25519 not-a-key\n",
                "example.com",
                22,
                KEY_A
            ),
            ask(HostKeyStatus::New, &[])
        );
    }

    #[test]
    fn another_key_is_changed_or_of_another_type() {
        let contents = format!("example.com {KEY_A}\n");
        assert_eq!(
            check(contents.as_bytes(), "example.com", 22, KEY_B),
            ask(HostKeyStatus::Changed, &[KEY_A])
        );
        assert_eq!(
            check(contents.as_bytes(), "example.com", 22, KEY_C),
            ask(HostKeyStatus::OtherType, &[KEY_A])
        );
        // A key of the same type on record as well makes it changed.
        let both = format!("example.com {KEY_C}\nexample.com {KEY_A}\n");
        assert_eq!(
            check(both.as_bytes(), "example.com", 22, KEY_B),
            ask(HostKeyStatus::Changed, &[KEY_A])
        );
        // Another port is another host.
        assert_eq!(
            check(contents.as_bytes(), "example.com", 2222, KEY_B),
            ask(HostKeyStatus::New, &[])
        );
    }

    #[test]
    fn only_an_exact_name_trusts_a_key() {
        for contents in [
            format!("*.com {KEY_A}\n"),
            format!("example.co? {KEY_A}\n"),
            format!("example.com,!example.com {KEY_A}\n"),
            format!("example.com,!*.com {KEY_A}\n"),
            format!("# example.com {KEY_A}\n"),
            format!("@cert-authority example.com {KEY_A}\n"),
            format!("@x example.com {KEY_A}\n"),
            format!("{HASHED_22}|junk {KEY_A}\n"),
        ] {
            assert_eq!(
                check(contents.as_bytes(), "example.com", 22, KEY_A),
                ask(HostKeyStatus::New, &[]),
                "{contents:?}"
            );
        }
    }

    #[test]
    fn a_revoked_key_is_refused() {
        for contents in [
            format!("example.com {KEY_A}\n@revoked example.com {KEY_A}\n"),
            format!("@revoked * {KEY_A}\nexample.com {KEY_A}\n"),
            format!("@revoked\t*.COM\t{KEY_A}\n"),
            format!("@revoked {HASHED_22} {KEY_A}\n"),
        ] {
            assert_eq!(
                check(contents.as_bytes(), "example.com", 22, KEY_A),
                KnownHost::Revoked,
                "{contents:?}"
            );
        }
        // Not for a host the pattern rules out, nor for another key.
        let contents =
            format!("example.com {KEY_A}\n@revoked *,!example.com {KEY_A}\n@revoked * {KEY_B}\n");
        assert_eq!(
            check(contents.as_bytes(), "example.com", 22, KEY_A),
            KnownHost::Trusted
        );
    }

    #[test]
    fn names_are_looked_up_as_openssh_writes_them() {
        assert_eq!(known_hosts_name("Example.COM", 22).unwrap(), "example.com");
        assert_eq!(known_hosts_name("[::1]", 22).unwrap(), "::1");
        assert_eq!(known_hosts_name("[::1]", 2222).unwrap(), "[::1]:2222");
        assert_eq!(known_hosts_name("::1", 2222).unwrap(), "[::1]:2222");
        assert_eq!(
            known_hosts_name("[FE80::1%ETH0]", 22).unwrap(),
            "fe80::1%eth0"
        );
        // A plain name matches in either case; a hashed one is of the
        // lower-case name, as OpenSSH hashes it.
        for (contents, host) in [
            (format!("example.com {KEY_A}\n"), "Example.COM"),
            (format!("EXAMPLE.com {KEY_A}\n"), "example.com"),
            (format!("{HASHED_22} {KEY_A}\n"), "Example.COM"),
            (format!("::1 {KEY_A}\n"), "[::1]"),
        ] {
            assert_eq!(
                check(contents.as_bytes(), host, 22, KEY_A),
                KnownHost::Trusted,
                "{contents:?} for {host}"
            );
        }
        for (contents, host) in [
            (format!("@revoked {HASHED_22} {KEY_A}\n"), "Example.COM"),
            (format!("@revoked ::1 {KEY_A}\n"), "[::1]"),
        ] {
            assert_eq!(
                check(contents.as_bytes(), host, 22, KEY_A),
                KnownHost::Revoked,
                "{contents:?} for {host}"
            );
        }
        // Saving writes the name so, and replaces an entry in another case.
        let (dir, file) = scratch_known_hosts();
        crate::private_fs::create_private_dir(file.parent().unwrap()).unwrap();
        std::fs::write(&file, format!("EXAMPLE.com {KEY_A}\n")).unwrap();
        save_known_host(&file, "Example.COM", 22, &public_key(KEY_B)).unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            format!("example.com {KEY_B}\n")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_prompt_shows_a_few_keys_on_record() {
        use russh::keys::ssh_key::public::{Ed25519PublicKey, KeyData};
        let contents = (0u8..20)
            .map(|i| {
                let key =
                    russh::keys::PublicKey::new(KeyData::Ed25519(Ed25519PublicKey([i; 32])), "");
                format!("example.com {}\n", key.to_openssh().unwrap())
            })
            .collect::<Vec<_>>()
            .concat();
        let KnownHost::Ask { status, known } = check(contents.as_bytes(), "example.com", 22, KEY_B)
        else {
            panic!("not asked");
        };
        assert_eq!(status, HostKeyStatus::Changed);
        assert_eq!(known.len(), MAX_KNOWN_KEYS_SHOWN);
    }

    #[test]
    fn no_file_is_nothing_on_record_and_a_directory_is_unchecked() {
        let (dir, file) = scratch_known_hosts();
        let key = public_key(KEY_A);
        assert_eq!(
            check_known_host(&file, "example.com", 22, &key),
            ask(HostKeyStatus::New, &[])
        );
        crate::private_fs::create_private_dir(&file).unwrap();
        assert_eq!(
            check_known_host(&file, "example.com", 22, &key),
            ask(HostKeyStatus::Unchecked, &[])
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_over_the_limit_is_neither_read_nor_rewritten() {
        let (dir, file) = scratch_known_hosts();
        crate::private_fs::create_private_dir(file.parent().unwrap()).unwrap();
        std::fs::File::create(&file)
            .unwrap()
            .set_len(MAX_KNOWN_HOSTS_SIZE + 1)
            .unwrap();
        let key = public_key(KEY_A);
        assert_eq!(
            check_known_host(&file, "example.com", 22, &key),
            ask(HostKeyStatus::Unchecked, &[])
        );
        assert!(save_known_host(&file, "example.com", 22, &key).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_line_is_read_as_openssh_reads_it() {
        let blob = KEY_A.split(' ').nth(1).unwrap();
        // The key type must match the key.
        assert_eq!(
            check(
                format!("example.com ssh-rsa {blob}\n").as_bytes(),
                "example.com",
                22,
                KEY_A
            ),
            ask(HostKeyStatus::Unchecked, &[])
        );
        // A line ends at a NUL, so this one names only `x`.
        assert_eq!(
            check(
                format!("x\0,example.com {KEY_A}\n").as_bytes(),
                "example.com",
                22,
                KEY_A
            ),
            ask(HostKeyStatus::New, &[])
        );
        // A bad line beside a readable one still shows the change.
        let contents = format!("example.com ssh-ed25519 not-a-key\nexample.com {KEY_A}\n");
        assert_eq!(
            check(contents.as_bytes(), "example.com", 22, KEY_B),
            ask(HostKeyStatus::Changed, &[KEY_A])
        );
        // The same key on two lines is shown once.
        let contents = format!("example.com {KEY_A}\n{HASHED_22} {KEY_A}\n");
        assert_eq!(
            check(contents.as_bytes(), "example.com", 22, KEY_B),
            ask(HostKeyStatus::Changed, &[KEY_A])
        );
    }

    #[test]
    fn an_unreadable_revocation_leaves_the_key_unchecked() {
        let revocation = "@revoked example.com ssh-ed25519 not-a-key\n";
        let contents = format!("example.com {KEY_A}\n{revocation}");
        assert_eq!(
            check(contents.as_bytes(), "example.com", 22, KEY_A),
            ask(HostKeyStatus::Unchecked, &[])
        );
        assert_eq!(
            check(contents.as_bytes(), "example.com", 22, KEY_B),
            ask(HostKeyStatus::Changed, &[KEY_A])
        );
        assert_eq!(
            check(revocation.as_bytes(), "example.com", 22, KEY_A),
            ask(HostKeyStatus::Unchecked, &[])
        );
        // One for another host does not count.
        let contents = format!("example.com {KEY_A}\n@revoked other.org ssh-ed25519 x\n");
        assert_eq!(
            check(contents.as_bytes(), "example.com", 22, KEY_A),
            KnownHost::Trusted
        );
    }

    /// Whatever `check_known_host` counts for a host, saving a new key for
    /// it replaces: otherwise the new key would show as changed for good.
    #[test]
    fn saving_replaces_every_entry_the_check_counts() {
        for line in [
            format!("example.com {KEY_A}\n"),
            format!("other.org,example.com {KEY_A}\r\n"),
            format!("x\r,example.com {KEY_A}\n"),
            "example.com\r\0junk\n".to_string(),
            format!("\t example.com\t{KEY_A} comment\n"),
            format!("{HASHED_22} {KEY_A}\n"),
            format!("example.com,!other.org {KEY_A}\n"),
            format!("example.com {KEY_C}\n"),
            "example.com ssh-ed25519 not-a-key\n".to_string(),
            format!("example.com {KEY_A}"),
        ] {
            let (dir, file) = scratch_known_hosts();
            crate::private_fs::create_private_dir(file.parent().unwrap()).unwrap();
            std::fs::write(&file, &line).unwrap();
            let key = public_key(KEY_B);
            assert_ne!(
                check_known_host(&file, "example.com", 22, &key),
                ask(HostKeyStatus::New, &[]),
                "{line:?} is not counted"
            );
            save_known_host(&file, "example.com", 22, &key).unwrap();
            assert_eq!(
                check_known_host(&file, "example.com", 22, &key),
                KnownHost::Trusted,
                "{line:?} was left behind"
            );
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    // ── Several files, and the address ───────────────────────────────────

    /// A scratch directory with a file holding each of `contents`.
    fn scratch_files(contents: &[&str]) -> (PathBuf, Vec<PathBuf>) {
        let (dir, file) = scratch_known_hosts();
        let ssh = file.parent().unwrap();
        crate::private_fs::create_private_dir(ssh).unwrap();
        let paths = contents
            .iter()
            .enumerate()
            .map(|(i, contents)| {
                let path = ssh.join(format!("known_hosts{i}"));
                std::fs::write(&path, contents).unwrap();
                path
            })
            .collect();
        (dir, paths)
    }

    /// [`check_known_hosts`] for `key` offered by `host`:22, reached at
    /// `address`, against the user's files holding each of `contents`.
    fn check_files(contents: &[&str], host: &str, address: Option<IpAddr>, key: &str) -> KnownHost {
        let (dir, paths) = scratch_files(contents);
        let files: Vec<HostsFile> = paths.iter().map(|path| user_file(path)).collect();
        let found = check_known_hosts(&files, host, 22, address, &public_key(key));
        std::fs::remove_dir_all(&dir).unwrap();
        found
    }

    #[test]
    fn the_files_read_are_those_openssh_reads() {
        let user = std::path::Path::new("home")
            .join(".ssh")
            .join("known_hosts");
        let dir = system_known_hosts_dir();
        let app = std::path::Path::new("app");
        let listed: Vec<(PathBuf, HostsFileKind, Option<PathBuf>)> =
            known_hosts_files(Some(&user), Some(app))
                .into_iter()
                .map(|file| (file.path, file.kind, file.remembered))
                .collect();
        assert_eq!(
            listed,
            [
                (user.clone(), HostsFileKind::User, None),
                (
                    user.with_file_name("known_hosts2"),
                    HostsFileKind::Legacy,
                    None
                ),
                (
                    dir.join("ssh_known_hosts"),
                    HostsFileKind::System,
                    Some(app.join("ssh_known_hosts.revoked"))
                ),
                (
                    dir.join("ssh_known_hosts2"),
                    HostsFileKind::System,
                    Some(app.join("ssh_known_hosts2.revoked"))
                ),
            ]
        );
        let system = known_hosts_files(None, None);
        assert_eq!(system.len(), 2);
        assert!(system.iter().all(|file| file.remembered.is_none()));
        #[cfg(not(windows))]
        assert_eq!(dir, std::path::Path::new("/etc/ssh"));
        #[cfg(windows)]
        {
            // Where Windows says ProgramData is, which is where the
            // environment says too, unless something changed it.
            let data = windows_security::program_data().unwrap();
            assert!(data.is_absolute(), "{data:?}");
            assert_eq!(dir, data.join("ssh"));
            if let Some(env) = std::env::var_os("ProgramData") {
                assert!(
                    data.as_os_str().eq_ignore_ascii_case(&env),
                    "{data:?} {env:?}"
                );
            }
        }
    }

    #[test]
    fn what_the_files_hold_counts_together() {
        let (a, b, c) = (
            format!("example.com {KEY_A}\n"),
            format!("example.com {KEY_B}\n"),
            format!("example.com {KEY_C}\n"),
        );
        // A key trusted by one file is not changed by another.
        for files in [[&a, &b], [&b, &a]] {
            assert_eq!(
                check_files(&files.map(String::as_str), "example.com", None, KEY_A),
                KnownHost::Trusted
            );
        }
        // A key revoked in any is refused.
        let revocation = format!("@revoked * {KEY_A}\n");
        assert_eq!(
            check_files(&[&a, &revocation], "example.com", None, KEY_A),
            KnownHost::Revoked
        );
        // The keys on record in any are shown.
        assert_eq!(
            check_files(&["", &b], "example.com", None, KEY_A),
            ask(HostKeyStatus::Changed, &[KEY_B])
        );
        assert_eq!(
            check_files(&[&c, &b], "example.com", None, KEY_A),
            ask(HostKeyStatus::Changed, &[KEY_B])
        );
    }

    /// [`check_contents`] for `KEY_A` offered by example.com:22, given what
    /// was read from a file of each kind.
    fn check_read(read: Vec<(HostsFileKind, Result<&str, Unread>)>) -> KnownHost {
        let files: Vec<HostsFile> = read
            .iter()
            .map(|(kind, _)| hosts_file(std::path::Path::new("known_hosts"), *kind))
            .collect();
        let read = files
            .iter()
            .zip(read)
            .map(|(file, (_, contents))| (file, contents.map(|c| c.as_bytes().to_vec())));
        check_contents(read, "example.com", 22, None, &public_key(KEY_A))
    }

    #[test]
    fn what_a_file_that_cannot_be_read_costs_depends_on_whose_it_is() {
        use HostsFileKind::{Legacy, System, User};
        let (trusted, revocation) = (
            format!("example.com {KEY_A}\n"),
            format!("@revoked example.com {KEY_A}\n"),
        );
        let (trusted, revocation) = (trusted.as_str(), revocation.as_str());
        let unreadable = || Err(Unread::Unreadable("a directory".to_string()));
        let skipped = || Err(Unread::Skipped("can be changed by others".to_string()));
        // The user's own might revoke the key, and so might a system-wide
        // one in a way only an administrator can cause.
        for kind in [User, System] {
            assert_eq!(
                check_read(vec![(User, Ok(trusted)), (kind, unreadable())]),
                ask(HostKeyStatus::Unchecked, &[]),
                "{kind:?}"
            );
        }
        // known_hosts2 is skipped then, as in OpenSSH, and a system-wide one
        // whenever another user could be the reason.
        assert_eq!(
            check_read(vec![
                (User, Ok(trusted)),
                (Legacy, unreadable()),
                (System, skipped())
            ]),
            KnownHost::Trusted
        );
        // A revocation elsewhere still refuses the key.
        assert_eq!(
            check_read(vec![(User, unreadable()), (System, Ok(revocation))]),
            KnownHost::Revoked
        );
        // What a system-wide file holds counts as the user's own does.
        assert_eq!(
            check_read(vec![(User, Ok("")), (System, Ok(trusted))]),
            KnownHost::Trusted
        );
        assert_eq!(
            check_read(vec![(User, Ok(trusted)), (System, Ok(revocation))]),
            KnownHost::Revoked
        );
    }

    #[test]
    fn files_that_are_missing_or_cannot_be_read_or_trusted() {
        let (dir, paths) = scratch_files(&[&format!("example.com {KEY_A}\n")]);
        let directory = dir.join("known_hosts");
        crate::private_fs::create_private_dir(&directory).unwrap();
        // Missing, with or without its directory, a file holds nothing.
        for missing in [dir.join("missing"), dir.join("missing").join("known_hosts")] {
            for kind in [HostsFileKind::User, HostsFileKind::System] {
                assert_eq!(
                    known_hosts_contents(&hosts_file(&missing, kind)),
                    Ok(Vec::new())
                );
            }
        }
        assert_eq!(
            known_hosts_contents(&user_file(&directory)),
            Err(Unread::Unreadable("a directory".to_string()))
        );
        // A system-wide file others can change is skipped: the test's own,
        // which on Windows its owner may change, and on Unix others too
        // once it is open to them, even when the test runs as root.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&paths[0], std::fs::Permissions::from_mode(0o666)).unwrap();
        }
        assert!(matches!(
            known_hosts_contents(&hosts_file(&paths[0], HostsFileKind::System)),
            Err(Unread::Skipped(_))
        ));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // ── A system-wide file another process holds ─────────────────────────

    #[test]
    fn revocation_lines_keep_only_revocations() {
        let contents = format!(
            "example.com {KEY_A}\n\
             # @revoked example.com {KEY_B}\n\
             @cert-authority * {KEY_B}\n\
             \x20 @revoked example.com {KEY_B}\r\n\
             @revoked\t* {KEY_A}\0 junk\n\
             @revokedx * {KEY_A}\n\
             @revoked [example.com]:2222 {KEY_A}"
        );
        assert_eq!(
            String::from_utf8(revocation_lines(contents.as_bytes())).unwrap(),
            format!(
                "\x20 @revoked example.com {KEY_B}\n\
                 @revoked\t* {KEY_A}\n\
                 @revoked [example.com]:2222 {KEY_A}\n"
            )
        );
        assert_eq!(revocation_lines(b""), b"");
    }

    #[test]
    fn a_held_system_file_counts_with_its_remembered_revocations() {
        use HostsFileKind::{System, User};
        let trusted = format!("example.com {KEY_A}\n");
        let trusted = trusted.as_str();
        let held_with = |remembered| {
            Err(Unread::Held {
                error: "held".to_string(),
                remembered,
            })
        };
        let unread = |remembered: &str| Unread::Held {
            error: "held".to_string(),
            remembered: Remembered::Revocations {
                lines: remembered.as_bytes().to_vec(),
                changed: false,
            },
        };
        let held = |remembered: &str| Err(unread(remembered));
        // A revocation remembered from it still refuses the key that the
        // user's own file trusts.
        let revocation = format!("@revoked example.com {KEY_A}\n");
        assert_eq!(
            check_read(vec![(User, Ok(trusted)), (System, held(&revocation))]),
            KnownHost::Revoked
        );
        // Read before without revocations, or never, it is skipped, as
        // OpenSSH skips it.
        assert_eq!(
            check_read(vec![(User, Ok(trusted)), (System, held(""))]),
            KnownHost::Trusted
        );
        assert_eq!(
            check_read(vec![
                (User, Ok(trusted)),
                (System, held_with(Remembered::Nothing))
            ]),
            KnownHost::Trusted
        );
        // Changed since, it might now revoke the key, but what it revoked
        // then still counts.
        let changed = |remembered: &str| {
            held_with(Remembered::Revocations {
                lines: remembered.as_bytes().to_vec(),
                changed: true,
            })
        };
        assert_eq!(
            check_read(vec![(User, Ok(trusted)), (System, changed(""))]),
            ask(HostKeyStatus::Unchecked, &[])
        );
        assert_eq!(
            check_read(vec![(User, Ok(trusted)), (System, changed(&revocation))]),
            KnownHost::Revoked
        );
        // Only revocations count, whatever else was put where they are
        // remembered: a key on record there neither trusts the key nor
        // makes the prompt a warning.
        for remembered in [
            format!("example.com {KEY_A}\n"),
            format!("example.com {KEY_B}\n"),
        ] {
            assert_eq!(
                check_read(vec![(User, Ok("")), (System, held(&remembered))]),
                ask(HostKeyStatus::New, &[]),
                "{remembered}"
            );
        }
        // A remembered revocation that cannot be read might be of the key,
        // and so might those remembered when they cannot be read at all.
        assert_eq!(
            check_read(vec![
                (User, Ok(trusted)),
                (System, held("@revoked example.com ssh-ed25519 AAAA\n"))
            ]),
            ask(HostKeyStatus::Unchecked, &[])
        );
        assert_eq!(
            check_read(vec![
                (User, Ok(trusted)),
                (System, held_with(Remembered::Unreadable))
            ]),
            ask(HostKeyStatus::Unchecked, &[])
        );
        // A revocation remembered under the address refuses the key too.
        let files = [
            hosts_file(std::path::Path::new("known_hosts"), User),
            hosts_file(std::path::Path::new("ssh_known_hosts"), System),
        ];
        let read = files.iter().zip([
            Ok(trusted.as_bytes().to_vec()),
            Err(unread(&format!("@revoked 203.0.113.7 {KEY_A}\n"))),
        ]);
        assert_eq!(
            check_contents(
                read,
                "example.com",
                22,
                Some(v4(203, 0, 113, 7)),
                &public_key(KEY_A)
            ),
            KnownHost::Revoked
        );
    }

    /// A system-wide file at `path`, remembered in `remembered`.
    fn system_file(path: &std::path::Path, remembered: &std::path::Path) -> HostsFile {
        HostsFile {
            path: path.to_path_buf(),
            kind: HostsFileKind::System,
            remembered: Some(remembered.to_path_buf()),
        }
    }

    /// [`read_hosts_file`] taking every system-wide file as one only an
    /// administrator can change, as the test's own are not.
    fn read_as_trusted(file: &HostsFile) -> Result<Vec<u8>, Unread> {
        read_hosts_file(file, |_, _| Ok(()))
    }

    /// What is remembered from the system-wide `file`, against the file as
    /// it is now: its revocations, and whether it has changed since.
    fn remembered_now(file: &HostsFile) -> Option<(Vec<u8>, bool)> {
        let meta = std::fs::metadata(&file.path).ok();
        match remembered_revocations(file, meta.as_ref()) {
            Remembered::Revocations { lines, changed } => Some((revocation_lines(&lines), changed)),
            _ => None,
        }
    }

    #[test]
    fn revocations_are_remembered_from_a_trusted_read() {
        let revocation = format!("@revoked example.com {KEY_B}\n");
        let contents = format!("example.com {KEY_A}\n{revocation}");
        let (dir, paths) = scratch_files(&[&contents]);
        let remembered = dir.join("app").join("ssh_known_hosts.revoked");
        let file = system_file(&paths[0], &remembered);
        let now = || std::fs::metadata(&paths[0]).unwrap();
        let set_written = |path: &std::path::Path, time| {
            std::fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(time)
                .unwrap();
        };
        assert_eq!(
            remembered_revocations(&file, Some(&now())),
            Remembered::Nothing
        );
        // With remembering off, nothing is remembered or stored.
        let off = HostsFile {
            remembered: None,
            ..system_file(&paths[0], &remembered)
        };
        assert_eq!(read_as_trusted(&off), Ok(contents.clone().into_bytes()));
        assert_eq!(
            remembered_revocations(&off, Some(&now())),
            Remembered::Nothing
        );
        assert!(!dir.join("app").exists());

        // Read whole and trusted, its revocations are remembered after its
        // stamp, in a directory created for them if need be.
        let stamped = format!("{REMEMBERED_STAMP}{}\n", file_stamp(&now()));
        assert_eq!(read_as_trusted(&file), Ok(contents.clone().into_bytes()));
        let stored = format!("{stamped}{revocation}").into_bytes();
        assert_eq!(std::fs::read(&remembered).unwrap(), stored);
        let unchanged = Remembered::Revocations {
            lines: stored.clone(),
            changed: false,
        };
        assert_eq!(remembered_revocations(&file, Some(&now())), unchanged);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&remembered).unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "{mode:o}");
        }
        // Read again unchanged, what is stored is not written again.
        let long_ago = std::time::UNIX_EPOCH + std::time::Duration::from_hours(24);
        set_written(&remembered, long_ago);
        assert!(read_as_trusted(&file).is_ok());
        let kept = std::fs::metadata(&remembered).unwrap().modified().unwrap();
        assert_eq!(kept, long_ago);

        // Without the file as it is now, or once it has changed, it counts
        // as changed.
        let changed = Remembered::Revocations {
            lines: stored.clone(),
            changed: true,
        };
        assert_eq!(remembered_revocations(&file, None), changed);
        // An edit that keeps the size shows by its time: the same
        // revocation of another key of the same length.
        let written = now().modified().unwrap();
        let swapped = format!("example.com {KEY_A}\n@revoked example.com {KEY_A}\n");
        assert_eq!(swapped.len(), contents.len());
        std::fs::write(&paths[0], &swapped).unwrap();
        set_written(&paths[0], written + std::time::Duration::from_secs(1));
        assert_eq!(remembered_revocations(&file, Some(&now())), changed);
        // Set back, it would not show, which is why only an administrator
        // may change the times (see `administrators_only`).
        set_written(&paths[0], written);
        assert_eq!(remembered_revocations(&file, Some(&now())), unchanged);
        // One that changes the size shows even with the time set back.
        std::fs::write(&paths[0], format!("{contents}{revocation}")).unwrap();
        set_written(&paths[0], written);
        assert_eq!(now().modified().unwrap(), written);
        assert_eq!(remembered_revocations(&file, Some(&now())), changed);
        std::fs::write(&paths[0], format!("example.com {KEY_A}\n")).unwrap();
        assert_eq!(remembered_revocations(&file, Some(&now())), changed);

        // Neither a file that is not trusted, nor a user's own, nor one
        // that is missing changes what is remembered.
        assert!(matches!(
            read_hosts_file(&file, |_, _| Err("not trusted".to_string())),
            Err(Unread::Skipped(_))
        ));
        let mut user = system_file(&paths[0], &remembered);
        user.kind = HostsFileKind::User;
        assert!(known_hosts_contents(&user).is_ok());
        let missing = system_file(&dir.join("missing"), &remembered);
        assert_eq!(read_as_trusted(&missing), Ok(Vec::new()));
        assert_eq!(std::fs::read(&remembered).unwrap(), stored);

        // A trusted read with no revocations keeps its stamp alone, so
        // that it is not taken for a file never read.
        assert!(read_as_trusted(&file).is_ok());
        let stamped = format!("{REMEMBERED_STAMP}{}\n", file_stamp(&now()));
        assert_eq!(std::fs::read(&remembered).unwrap(), stamped.as_bytes());
        assert_eq!(remembered_now(&file), Some((Vec::new(), false)));

        // Kept without a stamp, or with one not as it was written, it
        // counts as changed.
        std::fs::write(&remembered, &revocation).unwrap();
        assert_eq!(
            remembered_now(&file),
            Some((revocation.clone().into_bytes(), true))
        );
        let malformed = format!("{} x\n{revocation}", stamped.trim_end());
        std::fs::write(&remembered, malformed).unwrap();
        assert_eq!(remembered_now(&file), Some((revocation.into_bytes(), true)));

        // What cannot be read is not taken for nothing.
        std::fs::remove_file(&remembered).unwrap();
        crate::private_fs::create_private_dir(&remembered).unwrap();
        assert_eq!(
            remembered_revocations(&file, Some(&now())),
            Remembered::Unreadable
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Lock `bytes` bytes of a file from `offset` on through `handle`, as
    /// another process could.
    #[cfg(windows)]
    fn lock_file(handle: &std::fs::File, offset: u32, bytes: u32) {
        use std::os::windows::io::AsRawHandle;
        extern "system" {
            fn LockFile(
                file: *mut std::ffi::c_void,
                offset_low: u32,
                offset_high: u32,
                bytes_low: u32,
                bytes_high: u32,
            ) -> i32;
        }
        // SAFETY: the handle stays open while `handle` is borrowed; the
        // lock is released when it is closed.
        let locked = unsafe { LockFile(handle.as_raw_handle(), offset, 0, bytes, 0) };
        assert_ne!(locked, 0, "{}", std::io::Error::last_os_error());
    }

    /// Lock all of a file through `handle`, as another process could.
    #[cfg(windows)]
    fn lock_whole_file(handle: &std::fs::File) {
        lock_file(handle, 0, u32::MAX);
    }

    #[cfg(windows)]
    #[test]
    fn a_locked_system_file_is_read_through_a_mapping() {
        let contents = format!("example.com {KEY_A}\n@revoked example.com {KEY_B}\n");
        let (dir, paths) = scratch_files(&[&contents, ""]);
        let remembered = dir.join("ssh_known_hosts.revoked");
        let file = system_file(&paths[0], &remembered);
        // Only part of it, say the revocation's key.
        let locker = std::fs::File::open(&paths[0]).unwrap();
        let revoked_at = u32::try_from(contents.rfind("AAAA").unwrap()).unwrap();
        lock_file(&locker, revoked_at, 8);

        // A plain read is refused, as held by another process.
        let refused = read_bounded(&std::fs::File::open(&paths[0]).unwrap()).unwrap_err();
        assert_eq!(
            refused.raw_os_error(),
            Some(windows_security::ERROR_LOCK_VIOLATION)
        );
        assert!(held_by_another_process(&refused));
        // A mapping reads it, and its revocations are remembered.
        assert_eq!(read_as_trusted(&file), Ok(contents.clone().into_bytes()));
        assert_eq!(
            remembered_now(&file),
            Some((
                format!("@revoked example.com {KEY_B}\n").into_bytes(),
                false
            ))
        );
        // A mapping of nothing is nothing, and one longer than the file an
        // error rather than a read past its end.
        let opened = std::fs::File::open(&paths[1]).unwrap();
        assert_eq!(windows_security::read_mapped(&opened, 0).unwrap(), b"");
        assert!(windows_security::read_mapped(&opened, 1).is_err());
        // A locked file larger than the limit is not mapped, but too large.
        let large = std::fs::OpenOptions::new()
            .write(true)
            .open(&paths[1])
            .unwrap();
        large.set_len(MAX_KNOWN_HOSTS_SIZE + 1).unwrap();
        lock_whole_file(&large);
        assert_eq!(read_system_file(&opened, &paths[1]).unwrap(), None);
        drop((locker, opened, large));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// [`check_contents`] for `key` offered by example.com:22, given the
    /// user's file `user` and what reading the system-wide `system` gave.
    #[cfg(windows)]
    fn check_with_held(
        user: &str,
        system: &HostsFile,
        read: Result<Vec<u8>, Unread>,
        key: &str,
    ) -> KnownHost {
        let user_file = user_file(std::path::Path::new("known_hosts"));
        let files = [&user_file, system];
        let read = files.into_iter().zip([Ok(user.as_bytes().to_vec()), read]);
        check_contents(read, "example.com", 22, None, &public_key(key))
    }

    #[cfg(windows)]
    #[test]
    fn a_system_file_held_without_sharing_gives_its_remembered_revocations() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_WRITE: u32 = 0x2;
        const FILE_SHARE_DELETE: u32 = 0x4;
        let revocation = format!("@revoked example.com {KEY_A}\n");
        let (dir, paths) = scratch_files(&[&revocation]);
        let remembered = dir.join("ssh_known_hosts.revoked");
        let file = system_file(&paths[0], &remembered);
        assert!(read_as_trusted(&file).is_ok());
        let hold = |share| {
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(share)
                .open(&paths[0])
                .unwrap()
        };

        // Opened by someone else with no sharing at all. The file itself is
        // still checked, through a handle that reads its access list, and
        // counts for nothing when it fails.
        let holder = hold(0);
        let file_checked = read_hosts_file(&file, |_, opened| match opened {
            None => Ok(()),
            Some(opened) => windows_security::security(opened)
                .map_err(|e| format!("cannot read: {e}"))
                .and(Err("checked, not trusted".to_string())),
        });
        assert_eq!(
            file_checked,
            Err(Unread::Skipped("checked, not trusted".to_string()))
        );
        // Trusted, the key the revocation names is still refused.
        let read = read_as_trusted(&file);
        let Err(Unread::Held {
            error,
            remembered: held_back,
        }) = &read
        else {
            panic!("{read:?}");
        };
        assert_ne!(error, "");
        assert!(
            matches!(held_back, Remembered::Revocations { changed: false, .. }),
            "{held_back:?}"
        );
        let user = format!("example.com {KEY_A}\n");
        assert_eq!(
            check_with_held(&user, &file, read, KEY_A),
            KnownHost::Revoked
        );
        // A user's own file held so is unreadable, as before.
        let mut user_held = system_file(&paths[0], &remembered);
        user_held.kind = HostsFileKind::User;
        assert!(matches!(
            read_as_trusted(&user_held),
            Err(Unread::Unreadable(_))
        ));
        drop(holder);

        // Held so that only reading is not shared, an administrator can
        // still write to it. The revocation added then cannot be read, but
        // the file has changed, so a key trusted by the user's own is
        // unchecked rather than trusted.
        let holder = hold(FILE_SHARE_WRITE | FILE_SHARE_DELETE);
        std::fs::write(
            &paths[0],
            format!("{revocation}@revoked example.com {KEY_B}\n"),
        )
        .unwrap();
        let read = read_as_trusted(&file);
        assert!(
            matches!(
                read,
                Err(Unread::Held {
                    remembered: Remembered::Revocations { changed: true, .. },
                    ..
                })
            ),
            "{read:?}"
        );
        let user = format!("example.com {KEY_B}\n");
        assert_eq!(
            check_with_held(&user, &file, read, KEY_B),
            ask(HostKeyStatus::Unchecked, &[])
        );
        drop(holder);
        // Once it can be read again, the new revocation is.
        let read = read_as_trusted(&file);
        assert!(read.is_ok(), "{read:?}");
        assert_eq!(
            check_with_held(&user, &file, read, KEY_B),
            KnownHost::Revoked
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_an_administrator_may_change_a_system_file() {
        for sid in [
            "S-1-5-18",
            "S-1-5-32-544",
            "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
        ] {
            assert!(is_administrator_sid(sid), "{sid}");
        }
        for sid in [
            "S-1-5-32-545", // Users
            "S-1-5-11",     // Authenticated Users
            "S-1-1-0",      // Everyone
            "S-1-5-21-2123663517-4207914079-1984504764-1001",
            "S-1-5-18-1",
            "",
        ] {
            assert!(!is_administrator_sid(sid), "{sid}");
        }

        // As Windows' OpenSSH sets up %ProgramData%\ssh, and a file in it
        // inherits.
        let full: u32 = 0x1F_01FF;
        let read_execute: u32 = 0x12_00A9;
        let allow = |sid: &str, mask| Ace::Allow {
            sid: sid.to_string(),
            mask,
        };
        let installed = || {
            vec![
                allow("S-1-5-18", full),
                allow("S-1-5-32-544", full),
                allow("S-1-5-11", read_execute),
            ]
        };
        assert!(administrators_only("S-1-5-32-544", Some(&installed())));
        // Denials, entries only for what is created inside, and rights that
        // change neither it nor what is in it, are of no matter.
        let mut harmless = installed();
        harmless.extend([
            Ace::Ignored,
            // FILE_WRITE_EA.
            allow("S-1-5-32-545", 0x10),
            allow("S-1-3-4", full),
        ]);
        assert!(administrators_only("S-1-5-18", Some(&harmless)));
        // Owned by someone else, or without a list, which lets everyone in.
        let user = "S-1-5-21-2123663517-4207914079-1984504764-1001";
        assert!(!administrators_only(user, Some(&installed())));
        assert!(!administrators_only("S-1-5-32-544", None));
        // Any right for someone else to change it as a file or directory:
        // such as to add files, which a folder made in ProgramData by hand
        // gives Users, or to set its times back after it was changed.
        for mask in [
            0x2,
            0x4,
            0x40,
            0x100,
            0x1_0000,
            0x4_0000,
            0x8_0000,
            0x1000_0000,
            0x4000_0000,
            full,
        ] {
            let mut aces = installed();
            aces.push(allow("S-1-5-32-545", mask));
            assert!(
                !administrators_only("S-1-5-32-544", Some(&aces)),
                "{mask:#x}"
            );
        }
        // An entry of a kind not read.
        let mut aces = installed();
        aces.push(Ace::Other);
        assert!(!administrators_only("S-1-5-32-544", Some(&aces)));

        for mode in [0o100_644, 0o100_400, 0o040_755, 0o040_700] {
            assert!(root_only(0, mode), "{mode:o}");
        }
        for (uid, mode) in [
            (1000, 0o100_644),
            (0, 0o100_664),
            (0, 0o100_646),
            (0, 0o041_777),
        ] {
            assert!(!root_only(uid, mode), "{uid} {mode:o}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_file_only_root_can_change_is_read() {
        let passwd = std::path::Path::new("/etc/passwd");
        assert_eq!(
            system_file_trusted(std::path::Path::new("/etc"), None),
            Ok(())
        );
        let opened = std::fs::File::open(passwd).unwrap();
        assert_eq!(system_file_trusted(passwd, Some(&opened)), Ok(()));
        let read = known_hosts_contents(&hosts_file(passwd, HostsFileKind::System));
        assert!(read.is_ok_and(|contents| !contents.is_empty()));
    }

    /// Run the Windows tool `name` with `args`, without a console window,
    /// and say whether it succeeded.
    #[cfg(windows)]
    fn run_windows_tool(name: &str, args: &[&std::ffi::OsStr]) -> bool {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new(windows_tool(name))
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }

    #[cfg(windows)]
    #[test]
    fn access_lists_are_read_from_windows() {
        // Windows' own hosts file, which only administrators can change: so
        // unless the user running the tests can, it is read.
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        let hosts = std::path::Path::new(&root).join(r"System32\drivers\etc\hosts");
        let read = known_hosts_contents(&hosts_file(&hosts, HostsFileKind::System));
        if std::fs::OpenOptions::new()
            .append(true)
            .open(&hosts)
            .is_ok()
        {
            eprintln!(
                "This user may change {}, so its read is not checked",
                hosts.display()
            );
        } else {
            assert!(read.is_ok(), "{read:?}");
        }

        // A file of the test's own, owned by the user or, when it runs as an
        // administrator, the group; either way the user may change it.
        let (dir, file) = scratch_known_hosts();
        let ssh = file.parent().unwrap();
        crate::private_fs::create_private_dir(ssh).unwrap();
        std::fs::write(&file, b"").unwrap();
        let opened = std::fs::File::open(&file).unwrap();
        let (owner, dacl) = windows_security::security(&opened).unwrap();
        let user = current_user_sid().unwrap();
        assert!(owner == user || is_administrator_sid(&owner), "{owner}");
        assert!(dacl.unwrap().iter().any(|ace| matches!(
            ace,
            Ace::Allow { sid, mask } if sid == user && mask & 0x2 != 0
        )));
        // Its directory, opened as the check opens one, has the same owner.
        let directory = windows_security::open_directory(ssh).unwrap();
        assert_eq!(windows_security::security(&directory).unwrap().0, owner);
        // Unless the tests run as an administrator account, such as SYSTEM.
        if !is_administrator_sid(user) {
            assert!(system_file_trusted(&file, Some(&opened)).is_err());
            assert!(system_file_trusted(ssh, None).is_err());
        }
        assert!(system_file_trusted(&dir.join("missing"), None).is_err());
        drop((opened, directory));
        std::fs::remove_dir_all(&dir).unwrap();

        // ProgramData is taken only from a fixed drive of this machine.
        assert!(windows_security::on_fixed_drive(std::path::Path::new(
            &root
        )));
        for elsewhere in [
            r"\\server\share\ProgramData",
            r"\\?\UNC\server\share\ProgramData",
            r"ProgramData",
            r"\ProgramData",
        ] {
            assert!(
                !windows_security::on_fixed_drive(std::path::Path::new(elsewhere)),
                "{elsewhere}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_in_place_of_a_directory_is_refused() {
        let (dir, _) = scratch_known_hosts();
        let (link, target) = (dir.join("link"), dir.join("target"));
        crate::private_fs::create_private_dir(&target).unwrap();
        // Any user can make one, on NTFS.
        let args = [
            "/C".as_ref(),
            "mklink".as_ref(),
            "/J".as_ref(),
            link.as_os_str(),
            target.as_os_str(),
        ];
        assert!(
            run_windows_tool("cmd.exe", &args),
            "No junction could be made in {}",
            dir.display()
        );
        let refused = system_file_trusted(&link, None).unwrap_err();
        assert!(refused.ends_with("is a link"), "{refused}");
        std::fs::remove_dir(&link).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn access_list_entries_are_read_by_kind() {
        const USERS: &str = "S-1-5-32-545";
        const EVERYONE: &str = "S-1-1-0";
        let (dir, _) = scratch_known_hosts();
        crate::private_fs::create_private_dir(&dir).unwrap();
        // Only the user may do anything with it, whatever the temporary
        // directory lets others do.
        restrict_windows_acl(&dir, true);
        let icacls = |change: &[&str]| {
            let mut args = vec![dir.as_os_str()];
            args.extend(change.iter().map(std::ffi::OsStr::new));
            assert!(run_windows_tool("icacls.exe", &args), "icacls {change:?}");
        };
        let aces = || {
            let directory = windows_security::open_directory(&dir).unwrap();
            windows_security::security(&directory).unwrap().1.unwrap()
        };
        let may_add = |aces: &[Ace], who: &str| {
            aces.iter()
                .any(|ace| matches!(ace, Ace::Allow { sid, mask } if sid == who && mask & 0x2 != 0))
        };
        let before = aces();
        assert!(!may_add(&before, EVERYONE) && !may_add(&before, USERS));
        // A denial, and a grant only for what is made inside, allow nothing;
        // misread, either would let them add files.
        icacls(&["/deny", "*S-1-1-0:(WD)"]);
        icacls(&["/grant", "*S-1-5-32-545:(OI)(IO)(M)"]);
        let read = aces();
        assert!(read.iter().any(|ace| matches!(ace, Ace::Ignored)));
        assert!(!may_add(&read, EVERYONE) && !may_add(&read, USERS));
        // A grant for the directory itself is read with its rights.
        icacls(&["/grant", "*S-1-5-32-545:(AD,WD)"]);
        assert!(may_add(&aces(), USERS));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The address the host is reached at in the address tests.
    const ADDRESS: IpAddr = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 5));

    #[test]
    fn address_entries_make_only_a_new_hosts_prompt_a_warning() {
        let name = |key: &str| format!("example.com {key}\n");
        let address = |key: &str| format!("203.0.113.5 {key}\n");
        let at = Some(ADDRESS);
        // Other keys for the address.
        for (contents, shown) in [
            (address(KEY_A), KEY_A),
            (address(KEY_C), KEY_C),
            (format!("{}{}", address(KEY_C), address(KEY_A)), KEY_A),
            (format!("other.org,203.0.113.5 {KEY_A}\n"), KEY_A),
            (format!("{} {KEY_A}\n", hashed("203.0.113.5")), KEY_A),
        ] {
            assert_eq!(
                check_files(&[&contents], "example.com", at, KEY_B),
                ask(HostKeyStatus::AddressChanged, &[shown]),
                "{contents:?}"
            );
        }
        // The key on record for the address does not trust it, nor warn.
        for contents in [
            address(KEY_A),
            format!("{}{}", address(KEY_C), address(KEY_A)),
        ] {
            assert_eq!(
                check_files(&[&contents], "example.com", at, KEY_A),
                ask(HostKeyStatus::New, &[]),
                "{contents:?}"
            );
        }
        // A host trusted by name is not asked about, whatever its address
        // has, and one whose key changed is reported as changed.
        assert_eq!(
            check_files(&[&name(KEY_A), &address(KEY_B)], "example.com", at, KEY_A),
            KnownHost::Trusted
        );
        assert_eq!(
            check_files(&[&name(KEY_B), &address(KEY_C)], "example.com", at, KEY_A),
            ask(HostKeyStatus::Changed, &[KEY_B])
        );
        // Not without the address, nor under another port, nor a pattern.
        for (contents, at) in [
            (address(KEY_A), None),
            (format!("[203.0.113.5]:2222 {KEY_A}\n"), at),
            (format!("203.0.113.* {KEY_A}\n"), at),
        ] {
            assert_eq!(
                check_files(&[&contents], "example.com", at, KEY_B),
                ask(HostKeyStatus::New, &[]),
                "{contents:?}"
            );
        }
        // An address entry that cannot be read leaves a new host unchecked.
        let damaged = "203.0.113.5 ssh-ed25519 not-a-key\n";
        assert_eq!(
            check_files(&[damaged], "example.com", at, KEY_A),
            ask(HostKeyStatus::Unchecked, &[])
        );
        assert_eq!(
            check_files(&[&name(KEY_A), damaged], "example.com", at, KEY_A),
            KnownHost::Trusted
        );
        // Nor is a host said to be new beside another key for its address
        // when an entry for it cannot be read, which might be of the key.
        let damaged = "example.com ssh-ed25519 not-a-key\n";
        assert_eq!(
            check_files(&[damaged, &address(KEY_C)], "example.com", at, KEY_A),
            ask(HostKeyStatus::Unchecked, &[])
        );
    }

    /// `name` hashed as OpenSSH hashes it in `known_hosts`.
    fn hashed(name: &str) -> String {
        use hmac::{KeyInit, Mac};
        let salt = [0x5a; 20];
        let hash = hmac::Hmac::<sha1::Sha1>::new_from_slice(&salt)
            .unwrap()
            .chain_update(name.as_bytes())
            .finalize()
            .into_bytes();
        let base64 = base64::prelude::BASE64_STANDARD;
        let entry = format!("|1|{}|{}", base64.encode(salt), base64.encode(hash));
        assert!(is_hashed_name_strict(entry.as_bytes(), name));
        entry
    }

    #[test]
    fn a_revocation_under_the_address_refuses_the_key() {
        for revocation in [
            format!("@revoked 203.0.113.5 {KEY_A}\n"),
            format!("@revoked 203.0.113.* {KEY_A}\n"),
            format!("@revoked {} {KEY_A}\n", hashed("203.0.113.5")),
        ] {
            let contents = format!("example.com {KEY_A}\n{revocation}");
            assert_eq!(
                check_files(&[&contents], "example.com", Some(ADDRESS), KEY_A),
                KnownHost::Revoked,
                "{revocation:?}"
            );
            assert_eq!(
                check_files(&[&contents], "example.com", None, KEY_A),
                KnownHost::Trusted,
                "{revocation:?}"
            );
        }
        // One that cannot be read might be of the key.
        let contents = format!("example.com {KEY_A}\n@revoked 203.0.113.5 ssh-ed25519 x\n");
        assert_eq!(
            check_files(&[&contents], "example.com", Some(ADDRESS), KEY_A),
            ask(HostKeyStatus::Unchecked, &[])
        );
    }

    #[test]
    fn addresses_are_looked_up_as_openssh_writes_them() {
        for (ip, port, expected) in [
            (ADDRESS, 22, "203.0.113.5"),
            (ADDRESS, 2222, "[203.0.113.5]:2222"),
            (v4(10, 0, 0, 1), 22, "10.0.0.1"),
            (v6("2001:DB8::1"), 2222, "[2001:db8::1]:2222"),
            // Mapped into IPv6, an IPv4 address is looked up as itself.
            (v6("::ffff:203.0.113.5"), 22, "203.0.113.5"),
        ] {
            assert_eq!(
                address_name("example.com", ip, port).as_deref(),
                Some(expected)
            );
        }
        // Not when the host was given as the address, nor a local one.
        for (name, ip) in [
            ("203.0.113.5", ADDRESS),
            ("2001:db8::1", v6("2001:db8::1")),
            ("example.com", v4(127, 0, 0, 1)),
            ("example.com", v4(169, 254, 1, 1)),
            ("example.com", v4(0, 0, 0, 0)),
            ("example.com", v6("::1")),
            ("example.com", v6("fe80::1")),
            ("example.com", v6("::")),
            ("example.com", v6("::ffff:127.0.0.1")),
        ] {
            assert_eq!(address_name(name, ip, 22), None, "{name} {ip}");
        }
    }

    #[test]
    fn patterns_match_as_in_openssh() {
        for (pattern, text) in [
            ("*", "example.com"),
            ("*", ""),
            ("*.example.com", "a.example.com"),
            ("host?.com", "host1.com"),
            ("EXAMPLE.com", "example.COM"),
            ("a*b*c", "aXbYc"),
            ("*a*", "banana"),
        ] {
            assert!(
                pattern_matches(pattern.as_bytes(), text.as_bytes()),
                "{pattern} {text}"
            );
        }
        for (pattern, text) in [
            ("*.example.com", "example.com"),
            ("host?.com", "host.com"),
            ("a*b", "ac"),
            ("", "a"),
        ] {
            assert!(
                !pattern_matches(pattern.as_bytes(), text.as_bytes()),
                "{pattern} {text}"
            );
        }
        // Many stars against a long name that does not match end at once.
        let pattern = "*a".repeat(60);
        let text = format!("{}b", "a".repeat(400));
        assert!(!pattern_matches(pattern.as_bytes(), text.as_bytes()));
        // So does a line-long pattern: it has more letters than the name.
        let pattern = "*a".repeat(1_000_000);
        assert!(!pattern_matches(pattern.as_bytes(), text.as_bytes()));
        let pattern = format!("{}b", "*".repeat(1_000_000));
        assert!(pattern_matches(pattern.as_bytes(), text.as_bytes()));
    }

    #[test]
    fn host_names_and_addresses_are_valid() {
        for host in [
            "example.com",
            "my-host_1.local",
            "10.0.0.1",
            "::1",
            "fe80::1%eth0",
            "bücher.example",
            // Windows resolves these.
            "[::1]",
            "[2001:db8::1]",
            "[fe80::1%eth0]",
        ] {
            assert_eq!(validate_host_name(host), Ok(()), "{host:?}");
        }
    }

    #[test]
    fn host_names_known_hosts_would_misread_are_refused() {
        for host in [
            "",
            "x,example.com",
            "example.com ssh-ed25519",
            "x\nexample.com",
            "x\texample.com",
            "*",
            "*.example.com",
            "host?",
            "!example.com",
            "[example.com]:2222",
            "[example.com]",
            "[10.0.0.1]",
            "[::1]:2222",
            "[[::1]]",
            "[::1",
            "::1]",
            "[]",
            "[%eth0]",
            "[::1%a,example.com]",
            // OpenSSH's own refusals, which could also shape the prompt.
            "x<br>y",
            "x'y",
            "x\"y",
            "x`y",
            "x$y",
            "x\\y",
            "x;y",
            "x&y",
            "x(y)",
            "x{y}",
            // Invisible characters with which a name could pass for another.
            "moc.elpmaxe\u{202E}",
            "exa\u{200B}mple.com",
            "\u{FEFF}example.com",
            "x\u{2066}y\u{2069}",
            "exam\u{00AD}ple.com",
            "e\u{034F}xample.com",
            "example\u{FE0F}.com",
            "example.com\u{E0041}",
            "exa\u{206A}mple.com",
            "\u{2800}example.com",
            "example\u{FFF9}.com",
            "\u{3164}example.com",
            "#example.com",
            "@revoked",
            "|1|abc|def",
            "x\u{0}y",
            "x\u{85}y",
            "x\u{2028}y",
        ] {
            let err = validate_host_name(host).unwrap_err();
            assert!(
                !err.contains([
                    '\n', '\t', '\u{0}', '\u{85}', '\u{2028}', '\u{202E}', '\u{200B}', '\u{FEFF}',
                    '\u{2066}', '\u{2069}'
                ]),
                "{err:?}"
            );
        }
    }

    // ── Algorithm preferences ────────────────────────────────────────────
    // Offering a host certificate algorithm would let the server answer
    // with a certificate, which `check_server_key` refuses: the connection
    // would fail where a plain host key would have worked.

    #[test]
    fn no_host_certificates_are_asked_for() {
        assert!(base_preferred().host_key_certificates.is_empty());
        assert!(legacy_preferred().host_key_certificates.is_empty());
    }

    // ── is_restricted_ip ─────────────────────────────────────────────────
    // Security-critical SSRF guard. Every branch corresponds to a CIDR
    // range that must not be reachable via SSH tunnel; adding a branch
    // without a matching test is how the guard silently regresses.

    #[test]
    fn restricted_ipv4_loopback() {
        assert!(is_restricted_ip(&v4(127, 0, 0, 1)));
        assert!(is_restricted_ip(&v4(127, 255, 255, 254)));
    }

    #[test]
    fn restricted_ipv4_private_ranges() {
        assert!(is_restricted_ip(&v4(10, 0, 0, 1)));
        assert!(is_restricted_ip(&v4(10, 255, 255, 254)));
        assert!(is_restricted_ip(&v4(172, 16, 0, 1)));
        assert!(is_restricted_ip(&v4(172, 31, 255, 254)));
        assert!(is_restricted_ip(&v4(192, 168, 0, 1)));
        assert!(is_restricted_ip(&v4(192, 168, 255, 254)));
    }

    #[test]
    fn restricted_ipv4_link_local_and_specials() {
        assert!(is_restricted_ip(&v4(169, 254, 0, 1)));
        assert!(is_restricted_ip(&v4(0, 0, 0, 0)));
        assert!(is_restricted_ip(&v4(0, 255, 255, 255))); // all of 0.0.0.0/8
        assert!(is_restricted_ip(&v4(255, 255, 255, 255)));
    }

    #[test]
    fn restricted_ipv4_cgnat() {
        assert!(is_restricted_ip(&v4(100, 64, 0, 1)));
        assert!(is_restricted_ip(&v4(100, 127, 255, 254)));
    }

    #[test]
    fn restricted_ipv4_multicast_reserved_and_special_purpose() {
        assert!(is_restricted_ip(&v4(224, 0, 0, 1))); // 224.0.0.0/4
        assert!(is_restricted_ip(&v4(239, 255, 255, 255)));
        assert!(is_restricted_ip(&v4(240, 0, 0, 1))); // 240.0.0.0/4
        assert!(is_restricted_ip(&v4(254, 255, 255, 255)));
        assert!(is_restricted_ip(&v4(192, 0, 0, 1))); // 192.0.0.0/24
        assert!(is_restricted_ip(&v4(192, 0, 0, 255)));
        assert!(is_restricted_ip(&v4(198, 18, 0, 1))); // 198.18.0.0/15
        assert!(is_restricted_ip(&v4(198, 19, 255, 254)));
        // Carried inside an IPv6 address too.
        assert!(is_restricted_ip(&v6("::ffff:198.18.0.1")));
    }

    #[test]
    fn allowed_ipv4_public() {
        // Anything outside the restricted CIDRs must pass — including
        // edge addresses just outside private blocks.
        assert!(!is_restricted_ip(&v4(8, 8, 8, 8)));
        assert!(!is_restricted_ip(&v4(1, 1, 1, 1)));
        assert!(!is_restricted_ip(&v4(1, 0, 0, 0))); // just outside 0/8
        assert!(!is_restricted_ip(&v4(172, 15, 255, 254))); // just outside 172.16/12
        assert!(!is_restricted_ip(&v4(172, 32, 0, 1))); // just outside 172.16/12
        assert!(!is_restricted_ip(&v4(192, 167, 255, 254))); // just outside 192.168/16
        assert!(!is_restricted_ip(&v4(11, 0, 0, 1))); // just outside 10/8
        assert!(!is_restricted_ip(&v4(100, 63, 255, 254))); // just outside CGNAT
        assert!(!is_restricted_ip(&v4(100, 128, 0, 1))); // just outside CGNAT
        assert!(!is_restricted_ip(&v4(223, 255, 255, 255))); // just below multicast
        assert!(!is_restricted_ip(&v4(192, 0, 1, 1))); // just outside 192.0.0.0/24
        assert!(!is_restricted_ip(&v4(191, 255, 255, 255))); // just below 192.0.0.0/24
        assert!(!is_restricted_ip(&v4(198, 17, 255, 254))); // just below 198.18/15
        assert!(!is_restricted_ip(&v4(198, 20, 0, 1))); // just past 198.18/15
    }

    #[test]
    fn restricted_ipv6_loopback_and_unspecified() {
        assert!(is_restricted_ip(&v6("::1")));
        assert!(is_restricted_ip(&v6("::")));
    }

    #[test]
    fn restricted_ipv6_multicast() {
        assert!(is_restricted_ip(&v6("ff02::1"))); // ff00::/8
        assert!(is_restricted_ip(&v6("ff05::1:3")));
        assert!(is_restricted_ip(&v6("ffff:ffff::1")));
        // Below ff00::/8 lies site-local space, restricted in its own right,
        // so there is no allowed edge there; a public address stands in.
        assert!(!is_restricted_ip(&v6("2001:4860:4860::8888")));
    }

    #[test]
    fn restricted_ipv6_link_local_and_ula() {
        assert!(is_restricted_ip(&v6("fe80::1")));
        assert!(is_restricted_ip(&v6("fc00::1")));
        assert!(is_restricted_ip(&v6("fd00::1")));
    }

    #[test]
    fn restricted_ipv6_ranges_are_matched_by_prefix() {
        // The whole of each range, not just its first address.
        assert!(is_restricted_ip(&v6("fe80:1234::1"))); // fe80::/10
        assert!(is_restricted_ip(&v6("febf:ffff::1"))); // end of fe80::/10
        assert!(is_restricted_ip(&v6("fec0::1"))); // fec0::/10
        assert!(is_restricted_ip(&v6("feff:ffff::1"))); // end of fec0::/10
        assert!(is_restricted_ip(&v6("fc12:3456::1"))); // fc00::/7
        assert!(is_restricted_ip(&v6("fd12:3456::1"))); // fc00::/7
        assert!(is_restricted_ip(&v6("fdff:ffff::1"))); // end of fc00::/7
        assert!(is_restricted_ip(&v6("64:ff9b:1::808:808"))); // local-use NAT64

        assert!(!is_restricted_ip(&v6("fbff:ffff::1"))); // just below fc00::/7
        assert!(!is_restricted_ip(&v6("fe7f:ffff::1"))); // just below fe80::/10
        assert!(!is_restricted_ip(&v6("64:ff9b:2::1"))); // just past 64:ff9b:1::/48
    }

    #[test]
    fn restricted_ipv6_carrying_a_restricted_ipv4() {
        assert!(is_restricted_ip(&v6("::ffff:10.0.0.1"))); // IPv4-mapped
        assert!(is_restricted_ip(&v6("::ffff:127.0.0.1")));
        assert!(is_restricted_ip(&v6("::ffff:192.168.1.1")));
        assert!(is_restricted_ip(&v6("::ffff:0:172.16.0.1"))); // IPv4-translated
        assert!(is_restricted_ip(&v6("::10.0.0.1"))); // IPv4-compatible
        assert!(is_restricted_ip(&v6("::0.0.0.2"))); // IPv4-compatible, 0.0.0.0/8
        assert!(is_restricted_ip(&v6("64:ff9b::10.0.0.1"))); // NAT64
        assert!(is_restricted_ip(&v6("64:ff9b::100.64.0.1")));
        assert!(is_restricted_ip(&v6("2002:a00:1::1"))); // 6to4 of 10.0.0.1
        assert!(is_restricted_ip(&v6("2002:7f00:1::1"))); // 6to4 of 127.0.0.1
                                                          // Teredo, client 10.0.0.1 (inverted: f5ff:fffe) behind a public server.
        assert!(is_restricted_ip(&v6(
            "2001:0:4136:e378:8000:63bf:f5ff:fffe"
        )));
        // Teredo, server 10.0.0.1 for a public client.
        assert!(is_restricted_ip(&v6("2001:0:a00:1:8000:63bf:3fff:fdd2")));
    }

    #[test]
    fn allowed_ipv6_carrying_a_public_ipv4() {
        assert!(!is_restricted_ip(&v6("::ffff:8.8.8.8")));
        assert!(!is_restricted_ip(&v6("::ffff:0:8.8.8.8")));
        assert!(!is_restricted_ip(&v6("::8.8.8.8")));
        assert!(!is_restricted_ip(&v6("64:ff9b::8.8.8.8")));
        assert!(!is_restricted_ip(&v6("2002:808:808::1")));
        // RFC 4380's example: server 65.54.227.120, client 192.0.2.45.
        assert!(!is_restricted_ip(&v6(
            "2001:0:4136:e378:8000:63bf:3fff:fdd2"
        )));
    }

    #[test]
    fn allowed_ipv6_public() {
        // GUA addresses (2000::/3) must be allowed.
        assert!(!is_restricted_ip(&v6("2001:db8::1"))); // documentation range, but in GUA
        assert!(!is_restricted_ip(&v6("2606:4700:4700::1111"))); // 1.1.1.1 v6
    }

    // ── resolve_unrestricted ─────────────────────────────────────────────
    // The connection goes to exactly the addresses returned, so they must be
    // the addresses checked.

    #[tokio::test]
    async fn resolve_unrestricted_returns_a_public_literal_as_given() {
        assert_eq!(
            resolve_unrestricted("203.0.113.7", 2222).await.unwrap(),
            ["203.0.113.7:2222".parse::<SocketAddr>().unwrap()]
        );
        assert_eq!(
            resolve_unrestricted("2606:4700:4700::1111", 22)
                .await
                .unwrap(),
            ["[2606:4700:4700::1111]:22".parse::<SocketAddr>().unwrap()]
        );
    }

    #[tokio::test]
    async fn resolve_unrestricted_refuses_restricted_addresses() {
        for host in ["10.0.0.1", "::1", "::ffff:192.168.1.1"] {
            assert!(resolve_unrestricted(host, 22).await.is_err(), "{host}");
        }
        // A name is refused by the addresses it resolves to, without the
        // message naming them. Every system the app runs on resolves
        // `localhost` to loopback without asking a DNS server.
        let error = resolve_unrestricted("localhost", 22).await.unwrap_err();
        assert!(error.contains("restricted address"), "{error}");
        assert!(
            !error.contains("127.0.0.1") && !error.contains("::1"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn resolve_unrestricted_keeps_the_resolver_error_out_of_the_message() {
        // `.invalid` never resolves (RFC 6761).
        assert_eq!(
            resolve_unrestricted("server.invalid", 22)
                .await
                .unwrap_err(),
            "Cannot resolve host 'server.invalid'"
        );
    }

    #[tokio::test]
    async fn a_connect_error_shows_a_host_in_printable_ascii() {
        // A Cyrillic letter for a Latin one: a host name may have it, and
        // another user's session may name it.
        assert_eq!(
            resolve_unrestricted("b\u{430}stion.invalid", 22)
                .await
                .unwrap_err(),
            "Cannot resolve host 'b\\u{0430}stion.invalid'"
        );
        // One that the prompt would cut is refused.
        assert_eq!(validate_host_name(&"h".repeat(255)), Ok(()));
        assert_eq!(
            validate_host_name(&"h".repeat(256)).unwrap_err(),
            format!("Invalid host name \"{}…\"", "h".repeat(255))
        );
        // What no host name has is written out as well.
        assert_eq!(
            validate_host_name("\u{202E}moc.\"live").unwrap_err(),
            "Invalid host name \"\\u{202E}moc.\\u{0022}live\""
        );
    }

    #[tokio::test]
    async fn lookup_keeps_its_permit_until_the_resolver_answers() {
        static PERMITS: Semaphore = Semaphore::const_new(1);
        let (answer, answered) = std::sync::mpsc::channel::<()>();
        let slow = run_lookup(&PERMITS, move || {
            let _ = answered.recv();
            Ok(Vec::new())
        });

        // The caller gives up while the resolver is still busy ...
        let gave_up = tokio::time::timeout(std::time::Duration::from_millis(100), slow).await;
        assert!(gave_up.is_err());
        // ... and the resolver keeps the permit, so the next lookup waits.
        assert_eq!(PERMITS.available_permits(), 0);

        // Once the resolver answers, the permit comes back.
        answer.send(()).unwrap();
        let back = tokio::time::timeout(std::time::Duration::from_secs(5), PERMITS.acquire()).await;
        assert!(back.is_ok(), "the permit did not come back");
    }

    #[test]
    fn next_checked_never_falls_back_to_the_name() {
        let addr: SocketAddr = "203.0.113.7:22".parse().unwrap();
        let mut checked = Some(VecDeque::from([vec![addr]]));
        assert_eq!(next_checked(&mut checked), Ok(Some(vec![addr])));
        // Running out while checking is an error, not `None` (by name).
        assert!(next_checked(&mut checked).is_err());
        // Nothing checked: by name.
        assert_eq!(next_checked(&mut None), Ok(None));
    }

    #[test]
    fn tunnel_failure_leaves_the_bastion_text_out() {
        let refused = russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::Other {
            code: 42,
            reason: "\u{202e}internal-db.corp: connection refused".to_string(),
        });
        assert_eq!(tunnel_failure(&refused), "the jump host refused it");
        let failed = russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::ConnectFailed);
        assert_eq!(tunnel_failure(&failed), "the jump host could not connect");
    }

    // ── sanitize_ssh_error ──────────────────────────────────────────────
    // Maps raw russh / std::io errors to user-facing messages; the goal is
    // that nothing leaking internal paths, file descriptors, or stack
    // traces reaches the UI, and that the legacy-algorithm hint fires on
    // every variant of "no common algo" russh produces.

    #[test]
    fn ssh_error_connection_refused() {
        assert!(
            sanitize_ssh_error("Connection refused (os error 111)").contains("connection refused")
        );
    }

    #[test]
    fn ssh_error_host_key_unanswered() {
        // As russh hands the handler's error on.
        let e = russh::Error::from(std::io::Error::other(HOST_KEY_UNANSWERED));
        assert_eq!(
            sanitize_ssh_error(&e.to_string()),
            "SSH connection failed: the host key was not accepted within 60 seconds"
        );
        let e = russh::Error::from(std::io::Error::other(HOST_KEY_UNSEEN));
        assert_eq!(
            sanitize_ssh_error(&e.to_string()),
            "SSH connection failed: the host key prompt could not be shown within 120 seconds, \
             as other prompts were open"
        );
    }

    #[test]
    fn ssh_error_timeout() {
        assert!(sanitize_ssh_error("connection timed out").contains("timed out"));
        assert!(sanitize_ssh_error("read timeout after 30s").contains("timed out"));
    }

    #[test]
    fn ssh_error_unreachable() {
        assert!(sanitize_ssh_error("No route to host").contains("unreachable"));
        assert!(sanitize_ssh_error("Network is unreachable").contains("unreachable"));
    }

    #[test]
    fn ssh_error_dns() {
        assert!(sanitize_ssh_error("Name or service not known").contains("resolved"));
        assert!(sanitize_ssh_error("failed to resolve hostname foo").contains("resolved"));
    }

    #[test]
    fn ssh_error_no_common_algo_variants() {
        // All three russh variants must produce the legacy-algorithm hint.
        assert!(sanitize_ssh_error("No common Kex algorithm").contains("Legacy algorithms"));
        assert!(sanitize_ssh_error("key exchange init failed").contains("Legacy algorithms"));
        assert!(sanitize_ssh_error("key exchange failed").contains("Legacy algorithms"));
    }

    #[test]
    fn ssh_error_authentication() {
        assert!(
            sanitize_ssh_error("authentication failed for user root").contains("authentication")
        );
    }

    #[test]
    fn ssh_error_fallback() {
        // Anything we don't recognize collapses to a generic message —
        // critical so internal paths / FDs / OS error codes never reach
        // the toast.
        let s = sanitize_ssh_error("/home/user/.ssh/id_rsa: permission denied (oserror 13)");
        assert_eq!(s, "SSH connection failed");
    }

    // ── Closing connections ──────────────────────────────────────────────
    // An in-process russh server stands in for the remote device. Its
    // session future finishing is the device seeing the connection end; until
    // then the device counts the session as in use.

    struct TestServer;

    impl russh::server::Handler for TestServer {
        type Error = russh::Error;

        fn auth_none(
            &mut self,
            _: &str,
        ) -> impl std::future::Future<Output = Result<russh::server::Auth, Self::Error>> + Send
        {
            std::future::ready(Ok(russh::server::Auth::Accept))
        }

        async fn channel_open_session(
            &mut self,
            _: russh::Channel<russh::server::Msg>,
            reply: russh::server::ChannelOpenHandle,
            _: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }
    }

    struct TestClient;

    impl client::Handler for TestClient {
        type Error = russh::Error;

        fn check_server_key(
            &mut self,
            _: &PublicKeyOrCertificate,
        ) -> impl std::future::Future<Output = Result<bool, Self::Error>> + Send {
            std::future::ready(Ok(true))
        }
    }

    /// An authenticated client connected to a new in-process server, and a
    /// receiver that resolves once the server's side of the connection ends.
    async fn test_connection() -> (client::Handle<TestClient>, oneshot::Receiver<()>) {
        test_connection_to(TestServer).await
    }

    /// [`test_connection`], to a server run by `server`.
    async fn test_connection_to(
        server: impl russh::server::Handler<Error = russh::Error> + Send + 'static,
    ) -> (client::Handle<TestClient>, oneshot::Receiver<()>) {
        let (addr, ended_rx) = spawn_test_server(server).await;
        let mut handle = client::connect(Arc::new(client::Config::default()), addr, TestClient)
            .await
            .unwrap();
        assert!(handle.authenticate_none("test").await.unwrap().success());
        (handle, ended_rx)
    }

    /// The address of a new in-process server run by `server`, which takes
    /// one connection, and a receiver that resolves once that connection
    /// ends on the server's side.
    async fn spawn_test_server(
        server: impl russh::server::Handler<Error = russh::Error> + Send + 'static,
    ) -> (SocketAddr, oneshot::Receiver<()>) {
        use russh::keys::ssh_key::private::Ed25519Keypair;

        let mut config = russh::server::Config {
            inactivity_timeout: None,
            auth_rejection_time: std::time::Duration::ZERO,
            ..Default::default()
        };
        config
            .keys
            .push(russh::keys::PrivateKey::from(Ed25519Keypair::from_seed(
                &[7; 32],
            )));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (ended_tx, ended_rx) = oneshot::channel();
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let running = russh::server::run_stream(Arc::new(config), socket, server)
                .await
                .unwrap();
            let _ = running.await;
            let _ = ended_tx.send(());
        });
        (addr, ended_rx)
    }

    /// What [`await_answer`] gives for a prompt that is answered, whose
    /// sender is dropped, or neither, and how often it took the prompt back.
    /// The prompt is shown at once, or not at all.
    async fn answer_to_prompt(
        shown: bool,
        act: impl FnOnce(oneshot::Sender<u8>),
    ) -> (Result<u8, NoAnswer>, u8) {
        let (tx, rx) = oneshot::channel();
        act(tx);
        let prompts = UnseenPrompts::default();
        let mut unseen = prompts.add("s1");
        if shown {
            prompts.shown("s1");
        }
        let mut ended = 0;
        let limits = PromptLimits {
            turn: std::time::Duration::from_millis(50),
            answer: std::time::Duration::from_millis(50),
        };
        let answer = await_answer(rx, &mut unseen.shown, limits, || ended += 1).await;
        (answer, ended)
    }

    #[tokio::test]
    async fn a_prompt_is_taken_back_unless_it_is_answered() {
        for (shown, too_late) in [(true, NoAnswer::TimedOut), (false, NoAnswer::NotShown)] {
            assert_eq!(
                answer_to_prompt(shown, |tx| tx.send(7).unwrap()).await,
                (Ok(7), 0)
            );
            assert_eq!(
                answer_to_prompt(shown, drop).await,
                (Err(NoAnswer::Dropped), 1),
                "cancelled"
            );
            let mut kept = None;
            assert_eq!(
                answer_to_prompt(shown, |tx| kept = Some(tx)).await,
                (Err(too_late), 1)
            );
        }
    }

    #[tokio::test]
    async fn the_time_to_answer_starts_when_the_prompt_is_shown() {
        let ms = std::time::Duration::from_millis;
        let limits = PromptLimits {
            turn: std::time::Duration::from_secs(30),
            answer: ms(300),
        };
        let prompts = UnseenPrompts::default();
        let mut unseen = prompts.add("s1");
        let (tx, rx) = oneshot::channel();
        let window = async {
            // Longer than there is to answer.
            tokio::time::sleep(ms(600)).await;
            prompts.shown("another");
            prompts.shown("s1");
            tokio::time::sleep(ms(20)).await;
            // Said again, it changes nothing.
            prompts.shown("s1");
            tx.send(7).unwrap();
        };
        let (answer, ()) = tokio::join!(await_answer(rx, &mut unseen.shown, limits, || ()), window);
        assert_eq!(answer, Ok(7));

        // And it runs out from then on.
        let mut unseen = prompts.add("s1");
        let (_tx, rx) = oneshot::channel::<u8>();
        let started = tokio::time::Instant::now();
        prompts.shown("s1");
        let answer = await_answer(rx, &mut unseen.shown, limits, || ()).await;
        assert_eq!(answer, Err(NoAnswer::TimedOut));
        assert!(started.elapsed() < limits.turn);
    }

    #[test]
    fn a_prompt_that_is_over_waits_for_no_turn() {
        let prompts = UnseenPrompts::default();
        let unseen = prompts.add("s1");
        let other = prompts.add("s2");
        drop(unseen);
        assert_eq!(prompts.lock().keys().collect::<Vec<_>>(), ["s2"]);
        prompts.shown("s2");
        assert!(prompts.lock().is_empty());
        drop(other);
    }

    #[tokio::test]
    async fn the_connect_timeout_stands_still_while_the_user_is_asked() {
        let ms = std::time::Duration::from_millis;
        let deadline = || tokio::time::Instant::now() + ms(200);

        // No prompt: the deadline holds.
        let (_asking, is_asking) = watch::channel(false);
        assert!(
            timeout_beside_prompt(deadline(), is_asking, std::future::pending::<()>())
                .await
                .is_err()
        );

        // A prompt of twice the timeout, and a connect that then goes on.
        let (asking, is_asking) = watch::channel(false);
        let connecting = async {
            asking.send_replace(true);
            tokio::time::sleep(ms(400)).await;
            asking.send_replace(false);
            tokio::time::sleep(ms(20)).await;
            7
        };
        let result = timeout_beside_prompt(deadline(), is_asking, connecting).await;
        assert_eq!(result.ok(), Some(7));

        // After the prompt what was left of the timeout runs on.
        let (asking, is_asking) = watch::channel(false);
        let answered = std::cell::Cell::new(None);
        let connecting = async {
            asking.send_replace(true);
            tokio::time::sleep(ms(400)).await;
            asking.send_replace(false);
            answered.set(Some(tokio::time::Instant::now()));
            std::future::pending::<()>().await;
        };
        assert!(timeout_beside_prompt(deadline(), is_asking, connecting)
            .await
            .is_err());
        let left = answered.get().unwrap().elapsed();
        assert!(left >= ms(20), "{left:?}");

        // A check that is gone with its prompt open stops no clock.
        let (asking, is_asking) = watch::channel(true);
        drop(asking);
        assert!(
            timeout_beside_prompt(deadline(), is_asking, std::future::pending::<()>())
                .await
                .is_err()
        );
    }

    /// Asks the user about the host key, as [`SshHandler`] does, who answers
    /// after a while or not at all.
    struct AskingClient {
        asking: watch::Sender<bool>,
        answer: Option<std::time::Duration>,
    }

    impl client::Handler for AskingClient {
        type Error = russh::Error;

        async fn check_server_key(
            &mut self,
            _: &PublicKeyOrCertificate,
        ) -> Result<bool, Self::Error> {
            let Some(after) = self.answer else {
                return Err(std::io::Error::other(HOST_KEY_UNANSWERED).into());
            };
            self.asking.send_replace(true);
            tokio::time::sleep(after).await;
            self.asking.send_replace(false);
            Ok(true)
        }
    }

    #[tokio::test]
    async fn a_host_key_prompt_may_take_longer_than_the_connect_timeout() {
        let connect = async |answer| {
            let (addr, _ended) = spawn_test_server(TestServer).await;
            let (asking, is_asking) = watch::channel(false);
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
            timeout_beside_prompt(
                deadline,
                is_asking,
                connect_checked(
                    Arc::new(client::Config::default()),
                    "127.0.0.1",
                    addr.port(),
                    Some(vec![addr]),
                    |_| AskingClient { asking, answer },
                ),
            )
            .await
            .expect("the connect timed out")
        };
        assert!(connect(Some(std::time::Duration::from_secs(3)))
            .await
            .is_ok());

        // One that is not answered says so, also through russh.
        let Err(e) = connect(None).await else {
            panic!("connected without an answer");
        };
        assert!(sanitize_ssh_error(&e.to_string()).contains("not accepted within"));
    }

    /// A server that sends each of `rounds` as a keyboard-interactive
    /// request, the name, the instructions and the questions, and accepts
    /// the login after the last. It records the answers it gets.
    struct AskingServer {
        rounds: VecDeque<(&'static str, &'static str, Vec<&'static str>)>,
        asked: bool,
        answers: Arc<std::sync::Mutex<Vec<Vec<String>>>>,
    }

    impl russh::server::Handler for AskingServer {
        type Error = russh::Error;

        fn auth_keyboard_interactive<'a>(
            &'a mut self,
            _: &str,
            _: &str,
            response: Option<russh::server::Response<'a>>,
        ) -> impl std::future::Future<Output = Result<russh::server::Auth, Self::Error>> + Send
        {
            if self.asked {
                let got = response
                    .into_iter()
                    .flatten()
                    .map(|answer| String::from_utf8(answer.to_vec()).unwrap())
                    .collect();
                self.answers.lock().unwrap().push(got);
            }
            self.asked = true;
            let next = match self.rounds.pop_front() {
                None => russh::server::Auth::Accept,
                Some((name, instructions, prompts)) => russh::server::Auth::Partial {
                    name: name.into(),
                    instructions: instructions.into(),
                    prompts: prompts.into_iter().map(|p| (p.into(), false)).collect(),
                },
            };
            std::future::ready(Ok(next))
        }
    }

    /// What a login at a server with `rounds` ended with, the requests the
    /// user was shown, and the answers the server got. The user answers each
    /// question with `answer`, or cancels where it is none.
    async fn login_with_rounds(
        rounds: Vec<(&'static str, &'static str, Vec<&'static str>)>,
        answer: Option<&str>,
    ) -> (
        Result<(), String>,
        Vec<KbdInteractivePayload>,
        Vec<Vec<String>>,
    ) {
        let answers = Arc::default();
        let server = AskingServer {
            rounds: rounds.into(),
            asked: false,
            answers: Arc::clone(&answers),
        };
        let (addr, _ended) = spawn_test_server(server).await;
        let mut handle = client::connect(Arc::new(client::Config::default()), addr, TestClient)
            .await
            .unwrap();
        let shown = std::sync::Mutex::new(Vec::new());
        let result = authenticate_keyboard_interactive(
            &mut handle,
            "jdoe",
            ("device.example", 2222),
            "s1",
            |payload| {
                let reply = answer
                    .map(|a| Zeroizing::new(vec![a.to_string(); payload.prompts.len()]))
                    .ok_or_else(|| "cancelled".to_string());
                shown.lock().unwrap().push(payload);
                std::future::ready(reply)
            },
        )
        .await;
        let answers = answers.lock().unwrap().clone();
        let result = result.map_err(|failed| failed.message);
        (result, shown.into_inner().unwrap(), answers)
    }

    #[tokio::test]
    async fn a_login_prompt_names_the_host_that_asks() {
        let (result, shown, answers) = login_with_rounds(
            vec![("Bank", "Welcome", vec!["Password: ", "Code: "])],
            Some("x"),
        )
        .await;
        assert_eq!(result, Ok(()));
        assert_eq!(answers, [["x", "x"]]);
        let [prompt] = &shown[..] else {
            panic!("{} prompts", shown.len());
        };
        assert_eq!(prompt.session_id, "s1");
        assert_eq!(
            (prompt.host.as_str(), prompt.port),
            ("device.example", 2222)
        );
        assert_eq!(prompt.username, "jdoe");
        assert_eq!(prompt.name, "Bank");
        assert_eq!(prompt.instructions, "Welcome");
        let questions: Vec<_> = prompt.prompts.iter().map(|p| p.prompt.as_str()).collect();
        assert_eq!(questions, ["Password: ", "Code: "]);
    }

    #[tokio::test]
    async fn an_answer_to_a_host_that_has_hung_up_says_so() {
        // A host that closes the connection while the user is asked.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = AskingServer {
            rounds: vec![("", "", vec!["Password: "])].into(),
            asked: false,
            answers: Arc::default(),
        };
        let (server_addr, _ended) = spawn_test_server(server).await;
        let (hang_up, hung_up) = oneshot::channel::<()>();
        let (closed_tx, closed) = oneshot::channel::<()>();
        tokio::spawn(async move {
            let (mut near, _) = listener.accept().await.unwrap();
            let mut far = tokio::net::TcpStream::connect(server_addr).await.unwrap();
            tokio::select! {
                _ = tokio::io::copy_bidirectional(&mut near, &mut far) => {}
                _ = hung_up => {}
            }
            drop(near);
            let _ = closed_tx.send(());
        });
        let mut handle = client::connect(Arc::new(client::Config::default()), addr, TestClient)
            .await
            .unwrap();
        let events = std::sync::Mutex::new(Some((hang_up, closed)));
        let result = authenticate_keyboard_interactive(
            &mut handle,
            "jdoe",
            ("device.example", 22),
            "s1",
            |_| {
                let (hang_up, closed) = events.lock().unwrap().take().unwrap();
                async move {
                    hang_up.send(()).unwrap();
                    closed.await.unwrap();
                    Ok(Zeroizing::new(vec!["x".to_string()]))
                }
            },
        )
        .await;
        // The answers were sent, so nothing is left unanswered.
        assert_eq!(
            result,
            Err(LoginFailed::from(
                "Keyboard-interactive auth failed: the connection was closed before the login \
                 was complete. The host may have stopped waiting for it."
                    .to_string()
            ))
        );
    }

    /// A login at a server that asks one question, given up in `ask`, and
    /// how long the connection then took to close once its chain was, and
    /// whether the server saw it close within a second.
    async fn give_up_login(
        ask: Result<Zeroizing<Vec<String>>, String>,
    ) -> (Result<(), String>, std::time::Duration, bool) {
        let server = AskingServer {
            rounds: vec![("", "", vec!["Code: "])].into(),
            asked: false,
            answers: Arc::default(),
        };
        let (addr, ended) = spawn_test_server(server).await;
        let handle = client::connect(Arc::new(client::Config::default()), addr, TestClient)
            .await
            .unwrap();
        let mut chain = PendingChain::default();
        chain.push(handle);
        let logged_in = authenticate_keyboard_interactive(
            chain.last_mut(),
            "jdoe",
            ("device.example", 22),
            "s1",
            |_| std::future::ready(ask.clone()),
        )
        .await;
        let result = after_login(&mut chain, logged_in);
        let started = std::time::Instant::now();
        chain.close().await;
        let took = started.elapsed();
        let seen = tokio::time::timeout(std::time::Duration::from_secs(1), ended)
            .await
            .is_ok();
        (result, took, seen)
    }

    #[tokio::test]
    async fn a_login_given_up_at_a_request_closes_the_connection_at_once() {
        // russh drops the disconnect message while it waits for the answer,
        // and the chain's close waited for the connection to end for
        // nothing, for `DISCONNECT_TIMEOUT`.
        let (result, took, seen) =
            give_up_login(Err("Keyboard-interactive authentication cancelled".into())).await;
        assert_eq!(
            result,
            Err("Keyboard-interactive authentication cancelled".to_string())
        );
        assert!(took < std::time::Duration::from_secs(1), "took {took:?}");
        assert!(seen, "the server did not see the connection close");
    }

    /// How a keyboard-interactive login at a server with `rounds` fails,
    /// answering each question with `answer`, or the password fallback with
    /// `password` where `password` is set.
    async fn login_failure(
        rounds: Vec<(&'static str, &'static str, Vec<&'static str>)>,
        answer: Option<&'static str>,
        password: Option<&'static str>,
    ) -> LoginFailed {
        let server = AskingServer {
            rounds: rounds.into(),
            asked: false,
            answers: Arc::default(),
        };
        let (addr, _ended) = spawn_test_server(server).await;
        let mut handle = client::connect(Arc::new(client::Config::default()), addr, TestClient)
            .await
            .unwrap();
        let result = match password {
            Some(password) => {
                authenticate_keyboard_interactive_with_password(&mut handle, "jdoe", password, "s1")
                    .await
            }
            None => {
                authenticate_keyboard_interactive(
                    &mut handle,
                    "jdoe",
                    ("device.example", 22),
                    "s1",
                    |payload| {
                        std::future::ready(
                            answer
                                .map(|a| Zeroizing::new(vec![a.to_string(); payload.prompts.len()]))
                                .ok_or_else(|| "cancelled".to_string()),
                        )
                    },
                )
                .await
            }
        };
        result.expect_err("the login went through")
    }

    #[tokio::test]
    async fn a_login_given_up_with_a_request_waiting_is_unanswered() {
        // Cancelled by the user.
        assert!(
            login_failure(vec![("", "", vec!["Code: "])], None, None)
                .await
                .unanswered
        );
        // More questions than are taken.
        let many = vec!["Q: "; MAX_KBD_INTERACTIVE_PROMPTS + 1];
        assert!(
            login_failure(vec![("", "", many.clone())], Some("x"), None)
                .await
                .unanswered
        );
        assert!(
            login_failure(vec![("", "", many)], None, Some("pw"))
                .await
                .unanswered
        );
        // Too many requests with nothing in them.
        let empty = vec![("", "", vec![]); usize::from(MAX_EMPTY_KBD_INTERACTIVE_ROUNDS) + 1];
        assert!(login_failure(empty, Some("x"), None).await.unanswered);
        // The password fallback asked more rounds than it answers.
        let rounds = vec![("", "", vec!["Password: "]); 4];
        assert!(login_failure(rounds, None, Some("pw")).await.unanswered);
    }

    #[tokio::test]
    async fn a_request_with_nothing_in_it_is_answered_unseen() {
        // As OpenSSH's server sends one after the password, with PAM.
        let (result, shown, answers) = login_with_rounds(
            vec![("", "", vec!["Password: "]), ("", " ", vec![])],
            Some("x"),
        )
        .await;
        assert_eq!(result, Ok(()));
        assert_eq!(shown.len(), 1);
        assert_eq!(answers, [vec!["x".to_string()], vec![]]);
    }

    #[tokio::test]
    async fn a_request_that_only_shows_a_text_is_shown_and_can_be_cancelled() {
        let text = || vec![("", "Maintenance at noon", vec![])];
        let (result, shown, answers) = login_with_rounds(text(), Some("x")).await;
        assert_eq!(result, Ok(()));
        assert_eq!(shown.len(), 1);
        assert_eq!(answers, [Vec::<String>::new()]);

        let (result, _, answers) = login_with_rounds(text(), None).await;
        assert_eq!(result, Err("cancelled".to_string()));
        assert!(answers.is_empty());
    }

    #[tokio::test]
    async fn a_login_of_empty_requests_without_end_is_given_up() {
        let max = usize::from(MAX_EMPTY_KBD_INTERACTIVE_ROUNDS);
        let (result, _, _) = login_with_rounds(vec![("", "", vec![]); max], None).await;
        assert_eq!(result, Ok(()));

        let (result, shown, answers) =
            login_with_rounds(vec![("", "", vec![]); max + 1], None).await;
        assert!(result.unwrap_err().contains("nothing in them"));
        assert!(shown.is_empty());
        assert_eq!(answers.len(), max);
    }

    #[tokio::test]
    async fn a_request_with_too_many_questions_is_refused() {
        let ask = |count| vec![("", "", vec![""; count])];
        let (result, shown, _) =
            login_with_rounds(ask(MAX_KBD_INTERACTIVE_PROMPTS), Some("x")).await;
        assert_eq!(result, Ok(()));
        assert_eq!(shown.len(), 1);

        let (result, shown, answers) =
            login_with_rounds(ask(MAX_KBD_INTERACTIVE_PROMPTS + 1), Some("x")).await;
        assert!(result.unwrap_err().contains("101 questions"));
        assert!(shown.is_empty());
        assert!(answers.is_empty());
    }

    const ENDED_WITHIN: std::time::Duration = std::time::Duration::from_secs(5);

    #[tokio::test]
    async fn held_channel_keeps_connection_open_after_handle_drop() {
        // The leak `Drop for SshSession` guards against: dropping the handle
        // alone does not close the connection while a reader task still
        // holds the channel.
        let (handle, mut ended) = test_connection().await;
        let channel = handle.channel_open_session().await.unwrap();
        let reader = tokio::spawn(async move {
            let _channel = channel;
            std::future::pending::<()>().await;
        });
        drop(handle);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(500), &mut ended)
                .await
                .is_err(),
            "the connection closed although the channel is still held"
        );

        // Stopping the reader, as the `Drop` impl does, closes it.
        reader.abort();
        tokio::time::timeout(ENDED_WITHIN, ended)
            .await
            .expect("the connection is still open")
            .unwrap();
    }

    #[tokio::test]
    async fn close_disconnects_target_and_bastions() {
        let (target, target_ended) = test_connection().await;
        let (bastion, bastion_ended) = test_connection().await;
        let target = Arc::new(target);
        // Held, as the reader task would hold it.
        let _channel = target.channel_open_session().await.unwrap();
        let connection = SshConnection {
            target: Arc::clone(&target),
            bastions: vec![bastion],
        };

        connection.close().await;

        // close() returns only once every connection in the chain is closed.
        assert!(connection.is_closed());
        tokio::time::timeout(ENDED_WITHIN, target_ended)
            .await
            .expect("the target connection is still open")
            .unwrap();
        tokio::time::timeout(ENDED_WITHIN, bastion_ended)
            .await
            .expect("the bastion connection is still open")
            .unwrap();
    }

    #[tokio::test]
    async fn close_of_closed_connection_returns_at_once() {
        let (handle, _ended) = test_connection().await;
        let connection = SshConnection {
            target: Arc::new(handle),
            bastions: Vec::new(),
        };
        connection.close().await;

        let started = std::time::Instant::now();
        connection.close().await;
        assert!(started.elapsed() < std::time::Duration::from_millis(500));
    }

    #[tokio::test]
    async fn failed_chain_disconnects_the_hops_already_up() {
        let (first, first_ended) = test_connection().await;
        let (second, second_ended) = test_connection().await;
        let mut chain = PendingChain::default();
        chain.push(first);
        chain.push(second);

        // As a `?` part way through `connect_with_hops` would. The close runs
        // on Tauri's own global runtime, which works inside a test as well.
        drop(chain);

        tokio::time::timeout(ENDED_WITHIN, first_ended)
            .await
            .expect("the first hop is still connected")
            .unwrap();
        tokio::time::timeout(ENDED_WITHIN, second_ended)
            .await
            .expect("the second hop is still connected")
            .unwrap();
    }

    #[tokio::test]
    async fn chain_handed_to_the_session_stays_connected() {
        let (bastion, mut bastion_ended) = test_connection().await;
        let (target, mut target_ended) = test_connection().await;
        let mut chain = PendingChain::default();
        chain.push(bastion);
        chain.push(target);

        let connection = chain.into_connection();
        assert_eq!(connection.bastions.len(), 1);
        let settle = std::time::Duration::from_millis(300);
        assert!(
            tokio::time::timeout(settle, &mut bastion_ended)
                .await
                .is_err(),
            "handing over the chain closed the bastion"
        );
        assert!(
            tokio::time::timeout(settle, &mut target_ended)
                .await
                .is_err(),
            "handing over the chain closed the target"
        );
        drop(connection);
    }

    #[tokio::test]
    async fn closing_a_chain_returns_once_all_are_closed() {
        let (bastion, bastion_ended) = test_connection().await;
        let (target, target_ended) = test_connection().await;
        let mut chain = PendingChain::default();
        chain.push(bastion);
        chain.push(target);

        chain.close().await;

        tokio::time::timeout(ENDED_WITHIN, target_ended)
            .await
            .expect("the target is still connected")
            .unwrap();
        tokio::time::timeout(ENDED_WITHIN, bastion_ended)
            .await
            .expect("the bastion is still connected")
            .unwrap();
    }

    // ── Connecting to checked addresses ──────────────────────────────────
    // With Restrict private IPs on, the connection must go to the addresses
    // checked; a second lookup of the name could get a different answer.

    #[tokio::test]
    async fn checked_connection_goes_to_the_checked_addresses_not_the_name() {
        let (addr, _ended) = spawn_test_server(TestServer).await;

        // `.invalid` never resolves (RFC 6761), so this only connects if
        // the name is left alone.
        let config = Arc::new(client::Config::default());
        let mut learned = None;
        let mut handle =
            connect_checked(config, "server.invalid", 22, Some(vec![addr]), |address| {
                learned = address;
                TestClient
            })
            .await
            .expect("the checked address should connect");

        assert!(handle.authenticate_none("test").await.unwrap().success());
        // The handler is told the address, for its host key check.
        assert_eq!(learned, Some(addr.ip()));
    }

    #[tokio::test]
    async fn unchecked_connection_goes_by_name() {
        let (addr, _ended) = spawn_test_server(TestServer).await;

        // `localhost` may resolve to `::1` first, where nothing listens; as
        // with any name, each address is tried in turn.
        let config = Arc::new(client::Config::default());
        let mut learned = None;
        let mut handle = connect_checked(config, "localhost", addr.port(), None, |address| {
            learned = address;
            TestClient
        })
        .await
        .expect("the name should connect");

        assert!(handle.authenticate_none("test").await.unwrap().success());
        // The address reached, not the first the name resolved to.
        assert_eq!(learned, Some(addr.ip()));
    }

    // ── Tunnels through a jump host ──────────────────────────────────────
    // With Restrict private IPs on, the bastion must be sent the addresses
    // checked, never the name: it would resolve the name itself.

    /// What a test bastion does with a tunnel request.
    #[derive(Clone, Copy)]
    enum TunnelAnswer {
        /// Opens tunnels to this host and refuses the rest.
        OpensOnly(&'static str),
        RefusesAll,
        /// Refuses every tunnel, each after this long.
        RefusesAfter(std::time::Duration),
        NeverAnswers,
    }

    /// A bastion that records the host each tunnel asks for, and answers as
    /// `answer` says.
    struct TunnelServer {
        asked: Arc<std::sync::Mutex<Vec<String>>>,
        answer: TunnelAnswer,
        /// Requests left unanswered, since dropping one refuses it.
        unanswered: Vec<russh::server::ChannelOpenHandle>,
    }

    impl russh::server::Handler for TunnelServer {
        type Error = russh::Error;

        fn auth_none(
            &mut self,
            _: &str,
        ) -> impl std::future::Future<Output = Result<russh::server::Auth, Self::Error>> + Send
        {
            std::future::ready(Ok(russh::server::Auth::Accept))
        }

        async fn channel_open_direct_tcpip(
            &mut self,
            _: russh::Channel<russh::server::Msg>,
            host_to_connect: &str,
            _: u32,
            _: &str,
            _: u32,
            reply: russh::server::ChannelOpenHandle,
            _: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            self.asked.lock().unwrap().push(host_to_connect.to_string());
            match self.answer {
                TunnelAnswer::OpensOnly(host) if host == host_to_connect => {
                    reply.accept().await;
                }
                TunnelAnswer::NeverAnswers => self.unanswered.push(reply),
                // Dropping `reply` refuses the tunnel.
                TunnelAnswer::RefusesAfter(delay) => tokio::time::sleep(delay).await,
                TunnelAnswer::OpensOnly(_) | TunnelAnswer::RefusesAll => {}
            }
            Ok(())
        }
    }

    const OPENED_WITHIN: std::time::Duration = std::time::Duration::from_secs(5);

    async fn tunnel_test_bastion(
        answer: TunnelAnswer,
    ) -> (
        client::Handle<TestClient>,
        Arc<std::sync::Mutex<Vec<String>>>,
    ) {
        let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
        let server = TunnelServer {
            asked: Arc::clone(&asked),
            answer,
            unanswered: Vec::new(),
        };
        let (bastion, _ended) = test_connection_to(server).await;
        (bastion, asked)
    }

    #[tokio::test]
    async fn tunnel_goes_to_the_checked_addresses_not_the_name() {
        let (bastion, asked) = tunnel_test_bastion(TunnelAnswer::OpensOnly("203.0.113.8")).await;
        let checked = vec![
            "203.0.113.7:22".parse().unwrap(),
            "203.0.113.8:22".parse().unwrap(),
        ];

        open_tunnel(&bastion, "target.example", 22, Some(checked), OPENED_WITHIN)
            .await
            .expect("the second address should open");

        assert_eq!(*asked.lock().unwrap(), ["203.0.113.7", "203.0.113.8"]);
    }

    #[tokio::test]
    async fn tunnel_fails_once_every_checked_address_is_refused() {
        let (bastion, asked) = tunnel_test_bastion(TunnelAnswer::RefusesAll).await;
        let checked = vec!["[2001:db8::7]:22".parse().unwrap()];

        let error = open_tunnel(&bastion, "target.example", 22, Some(checked), OPENED_WITHIN)
            .await
            .unwrap_err();

        // A dropped request is refused as administratively prohibited.
        assert_eq!(
            error,
            "Failed to open tunnel to target.example:22: the jump host does not allow it"
        );
        assert_eq!(*asked.lock().unwrap(), ["2001:db8::7"]);
    }

    #[tokio::test]
    async fn unchecked_tunnel_leaves_the_name_to_the_bastion() {
        let (bastion, asked) = tunnel_test_bastion(TunnelAnswer::OpensOnly("target.example")).await;

        open_tunnel(&bastion, "target.example", 22, None, OPENED_WITHIN)
            .await
            .expect("the name should open");

        assert_eq!(*asked.lock().unwrap(), ["target.example"]);
    }

    #[tokio::test]
    async fn tunnel_attempts_stop_at_the_timeout() {
        let (bastion, asked) = tunnel_test_bastion(TunnelAnswer::NeverAnswers).await;
        let checked = vec![
            "203.0.113.7:22".parse().unwrap(),
            "203.0.113.8:22".parse().unwrap(),
        ];
        let timeout = std::time::Duration::from_millis(300);

        let error = open_tunnel(&bastion, "target.example", 22, Some(checked), timeout)
            .await
            .unwrap_err();

        assert_eq!(error, "Tunnel to target.example:22 timed out");
        // The first attempt used up the time, so the second was never sent.
        assert_eq!(*asked.lock().unwrap(), ["203.0.113.7"]);
    }

    #[tokio::test]
    async fn tunnel_attempts_share_one_timeout() {
        // Each refusal takes 400 ms: the second would end within a 700 ms
        // timeout of its own, but not within the 700 ms the two share.
        let refusal = std::time::Duration::from_millis(400);
        let (bastion, asked) = tunnel_test_bastion(TunnelAnswer::RefusesAfter(refusal)).await;
        let checked = vec![
            "203.0.113.7:22".parse().unwrap(),
            "203.0.113.8:22".parse().unwrap(),
        ];
        let timeout = std::time::Duration::from_millis(700);

        let error = open_tunnel(&bastion, "target.example", 22, Some(checked), timeout)
            .await
            .unwrap_err();

        assert_eq!(error, "Tunnel to target.example:22 timed out");
        assert_eq!(*asked.lock().unwrap(), ["203.0.113.7", "203.0.113.8"]);
    }

    #[tokio::test]
    async fn tunnel_tries_a_limited_number_of_addresses() {
        let (bastion, asked) = tunnel_test_bastion(TunnelAnswer::RefusesAll).await;
        let checked = (1..=20)
            .map(|i| SocketAddr::from(([203, 0, 113, i], 22)))
            .collect();

        open_tunnel(&bastion, "target.example", 22, Some(checked), OPENED_WITHIN)
            .await
            .unwrap_err();

        assert_eq!(asked.lock().unwrap().len(), MAX_TUNNEL_ATTEMPTS);
    }
}
