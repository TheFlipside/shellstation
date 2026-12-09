mod connection;
mod connection_prompt;
mod credential_profile;
mod data_transfer;
mod database;
mod entry_lock;
mod highlight;
mod logging;
mod login_sequence;
mod path_dialog;
mod path_dialog_text;
mod pty;
mod session;
mod session_credentials;
mod session_login;
mod session_login_sequences;
mod ssh;
mod system_language;
mod telnet;

pub use connection::*;
pub use credential_profile::*;
pub use data_transfer::*;
pub use database::*;
pub use highlight::*;
pub use logging::*;
pub use login_sequence::*;
pub use pty::*;
pub use session::*;
pub use session_credentials::*;
pub use session_login::*;
pub use session_login_sequences::*;
pub use ssh::*;
pub use telnet::*;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU8, Ordering};

use tauri::{Emitter, Manager};

use crate::pty::{PtyHandle, PtyState};
use crate::session_logger::SessionLogState;
use crate::ssh::{InFlight, InFlightGuard, SshSession, SshState, DISCONNECT_TIMEOUT};
use crate::telnet::{TelnetSession, TelnetState};

/// Senders for the "terminal ready" signal. Each protocol's reader task/thread
/// waits on the corresponding receiver before entering its read loop. This
/// prevents early terminal output (banner, MOTD, prompt) from being emitted
/// before the frontend listener is registered.
///
/// Uses `Box<dyn FnOnce() + Send>` so both tokio oneshot (SSH/Telnet) and
/// std mpsc (PTY) senders can be stored uniformly.
pub type ReadySenders = std::sync::Mutex<HashMap<String, Box<dyn FnOnce() + Send>>>;

/// Tauri-managed state for terminals the frontend has yet to attach to.
#[derive(Default)]
pub struct TerminalReadyState {
    /// Pending terminal-ready signals, by session `ID`.
    senders: ReadySenders,
    /// Which page of the main webview the sessions belong to.
    page: std::sync::Mutex<PageState>,
    /// Held while the announced page changes and the sessions it leaves
    /// behind are taken out of their managers: see [`change_page`].
    page_change: tokio::sync::Mutex<()>,
    /// How the app ends, once it has begun to: an [`AppEnd`],
    /// [`RESTART_SETTLED`], or [`RUNNING`]. Never back to that; see
    /// [`quit_app`].
    ending: AtomicU8,
    /// Connects under way, and closes of sessions that a quit does not take
    /// itself: those of an update, and of another quit. A quit waits for
    /// them (see [`wait_for_work_elsewhere`]).
    in_flight: InFlight,
    /// When the app began to quit. A quit that comes after it, at the end
    /// of the process, has what is left of its [`QUIT_TIMEOUT`] and no more
    /// (see [`close_sessions_at_exit`]).
    quit_began: std::sync::OnceLock<std::time::Instant>,
}

/// [`TerminalReadyState::ending`] while the app has not begun to quit.
const RUNNING: u8 = 0;

/// [`TerminalReadyState::ending`] once a restart is being handed to Tauri,
/// which no quit takes back: see [`settle_end`].
const RESTART_SETTLED: u8 = 3;

/// How the app ends once its sessions are closed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
enum AppEnd {
    /// It exits: [`quit_app`].
    Exit = 1,
    /// It starts again: [`restart_app`].
    Restart = 2,
}

/// The page of the main webview that terminal sessions may belong to.
///
/// A page load discards the frontend's tabs, so a session of the page before
/// it can never be shown or closed. Each page therefore makes up a token when
/// it starts, announces it ([`page_announce`]) and passes it with every
/// connect, and a session is registered only for the page announced last.
/// The token arrives with the request, so a connect of an earlier page is
/// told apart whenever it arrives, however late.
///
/// Take this lock last and briefly: it is taken under the session managers'
/// locks, and nothing else is locked while it is held.
#[derive(Default)]
struct PageState {
    /// How many times the main webview has started loading a page.
    loads: u64,
    /// The page announced last, unless a page load has started since.
    current: Option<AnnouncedPage>,
}

/// A page that has announced itself.
struct AnnouncedPage {
    /// The token the page made up for itself.
    token: String,
    /// [`PageState::loads`] when the page announced itself.
    load: u64,
    /// The page is installing an update: its sessions are closed, and it
    /// opens no more until the install has failed. See
    /// [`update_install_begin`].
    installing_update: bool,
}

/// Longest page token accepted. The frontend sends a `UUID`, 36 characters.
const MAX_PAGE_TOKEN_LEN: usize = 64;

/// Whether `token` can be a page token: letters, digits and hyphens, so that
/// what is kept for the page stays small.
fn is_page_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= MAX_PAGE_TOKEN_LEN
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

impl TerminalReadyState {
    /// Count a page load that has started in the main webview, returning its
    /// number.
    fn count_page_load(&self) -> u64 {
        let mut page = lock_or_recover(&self.page);
        page.loads += 1;
        page.loads
    }

    /// Forget the announced page, for page load number `load`, returning
    /// whether it is forgotten. A page announced during that load or a later
    /// one is the page the load brought, or a newer one, and is kept.
    fn leave_page(&self, load: u64) -> bool {
        let mut page = lock_or_recover(&self.page);
        if page
            .current
            .as_ref()
            .is_some_and(|current| current.load >= load)
        {
            return false;
        }
        page.current = None;
        true
    }

    /// Make the page with `token` the announced one, returning whether that
    /// changed anything.
    fn enter_page(&self, token: &str) -> bool {
        let mut page = lock_or_recover(&self.page);
        if page
            .current
            .as_ref()
            .is_some_and(|current| current.token == token)
        {
            return false;
        }
        page.current = Some(AnnouncedPage {
            token: token.to_string(),
            load: page.loads,
            installing_update: false,
        });
        true
    }

    /// Note that the page with `token` is installing an update, or with
    /// `installing` false that its install has failed, returning whether
    /// that changed anything. It changes nothing for a page that is not the
    /// announced one: the note is that page's, and goes with it.
    fn set_installing_update(&self, token: &str, installing: bool) -> bool {
        let mut page = lock_or_recover(&self.page);
        match page.current.as_mut() {
            Some(current) if current.token == token && current.installing_update != installing => {
                current.installing_update = installing;
                true
            }
            _ => false,
        }
    }

    /// Whether the page with `token` is the one announced last.
    #[cfg(test)]
    fn is_current_page(&self, token: &str) -> bool {
        lock_or_recover(&self.page)
            .current
            .as_ref()
            .is_some_and(|current| current.token == token)
    }

    /// Whether the app has begun to quit, to exit or to start again.
    fn is_quitting(&self) -> bool {
        self.ending.load(Ordering::SeqCst) != RUNNING
    }

    /// How the app is to end, once it has begun to quit.
    #[cfg(test)]
    fn app_end(&self) -> Option<AppEnd> {
        match self.ending.load(Ordering::SeqCst) {
            RUNNING => None,
            RESTART_SETTLED => Some(AppEnd::Restart),
            end if end == AppEnd::Restart as u8 => Some(AppEnd::Restart),
            _ => Some(AppEnd::Exit),
        }
    }

    /// Fail unless the page with `token` may open a session: it must be the
    /// page announced last, as otherwise its tabs are gone and nothing would
    /// ever show or close the session.
    ///
    /// Fail as well while that page installs an update, and once the app is
    /// quitting: [`update_install_begin`] or [`quit_app`] has taken, or is
    /// about to take, the sessions it closes, and one registered after that
    /// would be left to the operating system.
    ///
    /// A connect command calls this first, so that a connect of an earlier
    /// page never reaches the remote host, and [`ConnectSetup`] calls it
    /// again right before registering.
    fn check_page(&self, token: &str) -> Result<(), String> {
        {
            let page = lock_or_recover(&self.page);
            let Some(current) = page.current.as_ref().filter(|page| page.token == token) else {
                return Err("The window was reloaded while the session was connecting".to_string());
            };
            if current.installing_update {
                return Err("An update is being installed".to_string());
            }
        }
        if self.is_quitting() {
            return Err("The app is quitting".to_string());
        }
        Ok(())
    }
}

/// A change that the sessions there do not outlast. A change of the
/// announced page leaves the sessions of the page before it with nothing to
/// show or close them, and a page that installs an update ends with the app.
enum PageChange {
    /// The main webview started page load number `.0`.
    Load(u64),
    /// The page with this token announced itself.
    Announce(String),
    /// The page with this token is about to install an update.
    InstallUpdate(String),
}

impl PageChange {
    /// Make the change, returning whether there was anything to change.
    fn apply(&self, ready: &TerminalReadyState) -> bool {
        match self {
            Self::Load(load) => ready.leave_page(*load),
            Self::Announce(token) => ready.enter_page(token),
            Self::InstallUpdate(token) => ready.set_installing_update(token, true),
        }
    }
}

/// Tell the backend which page the main webview now shows. The frontend
/// calls this when it starts, and again before every connect, with a token it
/// made up for its page and passes to the connect commands as `page`.
///
/// A token other than the announced one is a new page: every session is
/// closed, since they all belong to pages that are gone, and from then on
/// only that page may open one. Announcing the same token again changes
/// nothing, but returns only once a change of page still under way is
/// complete, so that a session opened after it is not taken by that change.
#[tauri::command]
pub async fn page_announce(
    ready: tauri::State<'_, TerminalReadyState>,
    logger: tauri::State<'_, SessionLogState>,
    ssh: tauri::State<'_, SshState>,
    telnet: tauri::State<'_, TelnetState>,
    pty: tauri::State<'_, PtyState>,
    page: String,
) -> Result<(), String> {
    if !is_page_token(&page) {
        return Err("Invalid page token".to_string());
    }
    let change = PageChange::Announce(page);
    let count = close_sessions_left_behind(&ready, &logger, &ssh, &telnet, &pty, change).await;
    if count > 0 {
        tracing::info!(count, "Closed the sessions left behind by an earlier page");
    }
    Ok(())
}

/// Signal that the frontend event listener for a terminal session is ready.
/// The backend reader task/thread will start streaming output after this call.
#[tauri::command]
pub fn terminal_ready(
    state: tauri::State<'_, TerminalReadyState>,
    id: String,
) -> Result<(), String> {
    let sender = {
        let mut senders = state
            .senders
            .lock()
            .map_err(|e| format!("Ready sender lock poisoned: {e}"))?;
        senders.remove(&id)
    };
    if let Some(signal) = sender {
        signal();
    }
    Ok(())
}

/// What a connect command sets up before its session exists — the session
/// log and the terminal-ready signal — undone on every early return. Disarm
/// it once the session is registered, when the tab owns the session.
#[must_use = "dropping the guard undoes the setup at once"]
struct ConnectSetup<'a> {
    id: String,
    ready: &'a TerminalReadyState,
    logger: &'a SessionLogState,
    /// The token of the page that asked for the session.
    page: String,
    armed: bool,
    /// Counts the connect as under way until the setup is dropped, after
    /// the session it refused, should it refuse one: see
    /// [`TerminalReadyState::in_flight`].
    _in_flight: InFlightGuard<'a>,
}

impl<'a> ConnectSetup<'a> {
    /// Open the session log, so output from the start is captured. `page`
    /// is the token the frontend passed with the connect.
    ///
    /// Fails, as [`TerminalReadyState::check_page`] does, where the page is
    /// no longer the announced one or the app is quitting. The connect is
    /// counted as under way first and checked after: a quit marks itself
    /// before it looks at the count, so either the quit sees this connect
    /// and waits for it, or this connect sees the quit and goes no further.
    fn begin(
        id: &str,
        log_name: &str,
        page: String,
        ready: &'a TerminalReadyState,
        logger: &'a SessionLogState,
    ) -> Result<Self, String> {
        let in_flight = ready.in_flight.begin();
        ready.check_page(&page)?;
        if let Err(e) = lock_or_recover(&logger.0).open_log(id, log_name) {
            tracing::warn!("Failed to open session log: {e}");
        }
        Ok(Self {
            id: id.to_string(),
            ready,
            logger,
            page,
            armed: true,
            _in_flight: in_flight,
        })
    }

    /// Store the signal `terminal_ready` fires once the tab is listening.
    fn add_ready_signal(&self, signal: impl FnOnce() + Send + 'static) {
        lock_or_recover(&self.ready.senders).insert(self.id.clone(), Box::new(signal));
    }

    /// Fail if the page that asked for the session is no longer the
    /// announced one, or the app is quitting: see
    /// [`TerminalReadyState::check_page`]. Call it under the manager lock,
    /// right before registering, so that a change of page either takes the
    /// session with the others or finds it refused.
    fn check_page_unchanged(&self) -> Result<(), String> {
        self.ready.check_page(&self.page)
    }

    /// Keep the setup: the registered session owns it from here on.
    fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for ConnectSetup<'_> {
    fn drop(&mut self) {
        if self.armed {
            release_session(&self.id, self.ready, self.logger);
        }
    }
}

/// Lock a mutex that a panic elsewhere may have poisoned. The maps behind
/// these locks stay usable, and skipping the cleanup would leave sessions,
/// signals or logs behind.
fn lock_or_recover<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| {
        tracing::warn!("Recovering a poisoned lock");
        e.into_inner()
    })
}

/// Forget what is kept for a session outside its manager: the terminal-ready
/// signal, if the tab never fired it, and the session log.
fn release_session(id: &str, ready: &TerminalReadyState, logger: &SessionLogState) {
    lock_or_recover(&ready.senders).remove(id);
    lock_or_recover(&logger.0).close_log(id);
}

/// Close every terminal session of the page before. Run when the main webview
/// starts loading a page: a reload throws away the frontend's tabs, so the
/// sessions from before it have nothing left to show or close them. Left
/// alone, they would stay connected for as long as the app runs, their
/// keepalives telling each remote device that the session is still in use.
///
/// The load is counted here, before the handler returns and so before the new
/// page can announce itself; the closing runs on a task. Should the new page
/// have announced itself by the time the task gets its turn, the task does
/// nothing: that announcement has closed the old sessions already, and the
/// ones there now are the new page's.
///
/// By the time the webview reports the load, the old page can send nothing
/// more. A connect it sent before is refused wherever it arrives, since no
/// page, and later another page, is the announced one. That leaves one case:
/// an announcement of the old page still on its way makes it the announced
/// page again, and a connect it sent in that same moment is then registered.
/// The new page's own announcement, sent as it starts, closes that session.
/// Should the old page's announcement arrive later still, after the new
/// page's, it closes the new page's sessions, and the new page's next
/// connect, which announces it again, closes what the old page opened.
pub fn page_load_started(app: &tauri::AppHandle) {
    let Some(ready) = app.try_state::<TerminalReadyState>() else {
        tracing::warn!("Terminal state not set up yet; no sessions to close");
        return;
    };
    let change = PageChange::Load(ready.count_page_load());
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (Some(ready), Some(logger), Some(ssh), Some(telnet), Some(pty)) = (
            app.try_state::<TerminalReadyState>(),
            app.try_state::<SessionLogState>(),
            app.try_state::<SshState>(),
            app.try_state::<TelnetState>(),
            app.try_state::<PtyState>(),
        ) else {
            tracing::warn!("Terminal state not set up yet; no sessions to close");
            return;
        };
        let count = close_sessions_left_behind(&ready, &logger, &ssh, &telnet, &pty, change).await;
        if count > 0 {
            tracing::info!(count, "Closed the sessions left behind by a page load");
        }
    });
}

/// Make a change of page and close every session it leaves behind, returning
/// how many there were. Does nothing if the change changes nothing.
async fn close_sessions_left_behind(
    ready: &TerminalReadyState,
    logger: &SessionLogState,
    ssh: &SshState,
    telnet: &TelnetState,
    pty: &PtyState,
    change: PageChange,
) -> usize {
    let Some(((ssh_sessions, telnet_sessions), shells)) =
        change_page(ready, ssh, telnet, pty, &change).await
    else {
        return 0;
    };
    let count = ssh_sessions.len() + telnet_sessions.len();
    // Dropping a session closes it (see the `Drop` impls); then forget
    // what the session kept outside its manager.
    for (id, session) in ssh_sessions {
        drop(session);
        release_session(&id, ready, logger);
    }
    for (id, session) in telnet_sessions {
        drop(session);
        release_session(&id, ready, logger);
    }
    count + shut_down_shells(ready, logger, shells).await
}

/// The SSH and Telnet sessions [`take_remote_sessions`] takes, with their `ID`s.
type RemoteSessions = (Vec<(String, SshSession)>, Vec<(String, TelnetSession)>);

/// The local shells [`take_local_shells`] takes, with their `ID`s.
type LocalShells = Vec<(String, PtyHandle)>;

/// Make a change of page and take every session it leaves behind out of its
/// manager, or return `None` if the change changes nothing.
///
/// One change at a time. The local shells are taken after the page has
/// changed, under a lock of their own, and a second change in between could
/// bring a page whose shells the first would then take. For the same reason
/// an announcement that changes nothing still waits its turn here: the page
/// it announces opens sessions once it returns, and a change of that page
/// still taking shells would take those too.
///
/// The sessions are closed by the caller, after its turn: a shell slow to
/// exit must not keep the next page waiting. A held lock on the shells
/// keeps it waiting for [`SHELL_LOCK_TIMEOUT`] at most, after which
/// [`take_local_shells`] gives up.
async fn change_page(
    ready: &TerminalReadyState,
    ssh: &SshState,
    telnet: &TelnetState,
    pty: &PtyState,
    change: &PageChange,
) -> Option<(RemoteSessions, LocalShells)> {
    let _turn = ready.page_change.lock().await;
    let remote = take_remote_sessions(ready, ssh, telnet, Some(change)).await?;
    Some((
        remote,
        take_local_shells(pty, Some(SHELL_LOCK_TIMEOUT)).await,
    ))
}

/// Take every SSH and Telnet session out of its manager, and end the connects
/// still in flight. With a change of page, make the change first, and take
/// nothing (`None`) if it changes nothing, or if the app is quitting, when
/// [`quit_app`] closes the sessions and no page will connect again.
///
/// The page changes while both manager locks are held. A connect checks its
/// page under its manager's lock right before registering, so one of the
/// page before is either taken here or refused, and one of the page after is
/// neither. A page that is about to install an update is noted the same way,
/// and its connects from then on are refused. Pending prompts belong to
/// connects from before this too; dropping them ends those connects now
/// rather than at their timeout.
async fn take_remote_sessions(
    ready: &TerminalReadyState,
    ssh: &SshState,
    telnet: &TelnetState,
    change: Option<&PageChange>,
) -> Option<RemoteSessions> {
    let mut ssh_manager = ssh.manager.lock().await;
    let mut telnet_manager = telnet.0.lock().await;
    if let Some(change) = change {
        if ready.is_quitting() || !change.apply(ready) {
            return None;
        }
    }
    lock_or_recover(&ssh.host_verify_senders).clear();
    lock_or_recover(&ssh.kbd_interactive_senders).clear();
    Some((ssh_manager.take_all(), telnet_manager.take_all()))
}

/// How long a change of page waits for the local shells' lock: see
/// [`take_local_shells`]. Shorter under test, which waits it out.
const SHELL_LOCK_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(if cfg!(test) { 1 } else { 2 });

/// Who takes the local shells in [`take_local_shells`]: the thread, once it
/// has their lock, or nobody, once the wait for it is over. Settled once,
/// by whichever comes first; the other finds it settled.
struct ShellTake(AtomicU8);

impl ShellTake {
    const WAITING: u8 = 0;
    const TAKING: u8 = 1;
    const GIVEN_UP: u8 = 2;

    /// Settle it as `outcome`, returning whether it was still open.
    fn settle(&self, outcome: u8) -> bool {
        self.0
            .compare_exchange(Self::WAITING, outcome, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }
}

/// Gives up a [`ShellTake`] when the wait for it ends without the shells,
/// whether it timed out or its future was dropped. Left to itself, the
/// thread would take the shells once the lock comes free, with nobody left
/// to shut them down.
struct GiveUpOnDrop(std::sync::Arc<ShellTake>);

impl Drop for GiveUpOnDrop {
    fn drop(&mut self) {
        self.0.settle(ShellTake::GIVEN_UP);
    }
}

/// Take every local shell out of its manager.
///
/// This runs on a blocking thread: the shells' lock is a blocking one, which
/// a stuck write to a shell can hold, and the SSH and Telnet locks must not
/// wait on it. So the shells are taken after the page has changed, under
/// their own lock, where `pty_spawn` checks its page as well: a shell of the
/// page before is either taken here or refused.
///
/// With a `limit`, as a change of page gives, no shell is taken should the
/// lock not come free within it, then or later: every connect waits for the
/// change of page, and by the time the lock comes free the shells there may
/// be the next page's. The shells of the page before then stay, without a
/// tab, until the next change of page takes them or the app quits. The quit
/// gives no limit: it has its own, and nothing comes after it.
async fn take_local_shells(pty: &PtyState, limit: Option<std::time::Duration>) -> LocalShells {
    let manager = std::sync::Arc::clone(&pty.0);
    let take = std::sync::Arc::new(ShellTake(AtomicU8::new(ShellTake::WAITING)));
    let thread_take = std::sync::Arc::clone(&take);
    let mut taking = tauri::async_runtime::spawn_blocking(move || {
        let mut manager = lock_or_recover(&manager);
        if thread_take.settle(ShellTake::TAKING) {
            manager.take_all()
        } else {
            Vec::new()
        }
    });
    let abandon = GiveUpOnDrop(take);

    let waited = match limit {
        Some(limit) => tokio::time::timeout(limit, &mut taking).await.ok(),
        None => Some((&mut taking).await),
    };
    let taken = if let Some(taken) = waited {
        taken
    } else if abandon.0.settle(ShellTake::GIVEN_UP) {
        // Settled here, not left to the end of the function: from now on
        // the thread takes nothing.
        tracing::warn!(
            ?limit,
            "The local shells' lock is held; leaving the shells to the next change of page"
        );
        return Vec::new();
    } else {
        // The thread got the lock at the last moment: it has the shells, or
        // will in a moment.
        taking.await
    };
    taken.unwrap_or_else(|e| {
        tracing::warn!(error = %e, "Taking the local shells failed");
        Vec::new()
    })
}

/// Kill the local shells taken out of their manager and forget what they
/// kept outside it, returning how many there were. Killing waits for the
/// shell to exit, so it runs on a blocking thread. The kill comes before the
/// release, so the shell's reader cannot start reading on the way out.
async fn shut_down_shells(
    ready: &TerminalReadyState,
    logger: &SessionLogState,
    shells: LocalShells,
) -> usize {
    if shells.is_empty() {
        return 0;
    }
    let ids: Vec<String> = shells.iter().map(|(id, _)| id.clone()).collect();
    let killed = tauri::async_runtime::spawn_blocking(move || {
        for (id, shell) in shells {
            shell.shut_down(&id);
        }
    })
    .await;
    if let Err(e) = killed {
        tracing::warn!(error = %e, "Closing the local shells failed");
    }
    // Released even if a kill panicked: the shells are out of their manager.
    for id in &ids {
        release_session(id, ready, logger);
    }
    ids.len()
}

/// Event telling the frontend that the app is closing its SSH and Telnet
/// sessions before it quits, so that it can say so while that takes.
const QUITTING_EVENT: &str = "app:quitting";

/// How long quitting waits, in all, for the sessions to close and their
/// logs to be written before it exits anyway. The SSH chains close side by
/// side, each giving up after [`DISCONNECT_TIMEOUT`]; the extra second is
/// for a local shell slow to exit, a manager lock held by a stuck write, or
/// a session log that is still being written.
const QUIT_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(DISCONNECT_TIMEOUT.as_secs() + 1);

/// Quit the app, once its sessions are closed: see [`quit_app`]. The frontend
/// calls this for Ctrl+Q / Cmd+Q and the window's close button, after asking
/// to confirm where the settings say so.
#[tauri::command]
pub fn app_quit(app: tauri::AppHandle) {
    quit_app(&app);
}

/// Quit the app once its sessions are closed. Each SSH connection, the jump
/// hosts included, is sent `SSH_MSG_DISCONNECT` and waited for, as when its
/// tab is closed, so a device sees the session end and does not go on
/// counting it; each Telnet socket is closed, each local shell killed, and
/// each session log closed and waited for until it is written. Called by
/// [`app_quit`], and by the menu's quit item directly, so that the item
/// works even when the webview does not.
///
/// Returns at once; the closing runs on a task of its own, and the app exits
/// within [`QUIT_TIMEOUT`], whatever is still closing then. It waits as
/// well for connects and closes under way elsewhere (see
/// [`close_sessions_for_quit`]). A session still closing at that point gets
/// only what its `Drop` can send before the process ends. A second call
/// while this runs does nothing, unless the app was closing its sessions for
/// a restart: it then exits instead (see [`restart_app`]).
pub fn quit_app(app: &tauri::AppHandle) {
    end_app(app, AppEnd::Exit);
}

/// Start the app again once its sessions are closed, as [`quit_app`] closes
/// them before it exits: a restart ends the process with every session in
/// it, and a device must see those end as well. Called by `app_restart`,
/// which Settings uses after a change of database.
///
/// Returns at once, and the app starts again within [`QUIT_TIMEOUT`]. It is
/// a quit like any other until then: every connect is refused, and the
/// frontend is told while SSH or Telnet sessions close. A quit asked for
/// while the sessions close is kept to, and the app exits instead; a restart
/// asked for while the app quits changes nothing. While the frontend shows
/// that the sessions are closing, it passes no quit on, so by then only the
/// menu's quit item gets here.
pub fn restart_app(app: &tauri::AppHandle) {
    end_app(app, AppEnd::Restart);
}

/// End the app, for [`quit_app`] and [`restart_app`].
fn end_app(app: &tauri::AppHandle, end: AppEnd) {
    let Some(ready) = app.try_state::<TerminalReadyState>() else {
        finish_app(app, end);
        return;
    };
    if !begin_quit(&ready, end) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let started = std::time::Instant::now();
        // On a task of its own, so that a panic there still ends in the exit
        // below rather than leaving an app that refuses every connect and
        // every further quit.
        let closing_app = app.clone();
        let closing =
            tauri::async_runtime::spawn(async move { close_sessions_for_quit(&closing_app).await });
        match tokio::time::timeout(QUIT_TIMEOUT, closing).await {
            Ok(Ok(0)) => {}
            Ok(Ok(count)) => {
                tracing::info!(count, elapsed = ?started.elapsed(), "Closed the sessions before quitting");
            }
            Ok(Err(e)) => {
                tracing::warn!(error = %e, "Closing the sessions at quit failed; quitting anyway");
            }
            Err(_) => {
                tracing::warn!(timeout = ?QUIT_TIMEOUT, "Sessions still closing at quit; quitting anyway");
            }
        }
        // Settled now, not when the quit began: a quit asked for since then
        // has taken a restart back.
        let end = app
            .try_state::<TerminalReadyState>()
            .map_or(end, |ready| settle_end(&ready));
        finish_app(&app, end);
        if end == AppEnd::Exit {
            // `exit` asks the event loop to end the process. Should that loop
            // be hung, nothing else would: not this quit, and not a signal,
            // which is a quit as well.
            tokio::time::sleep(EXIT_BACKSTOP).await;
            tracing::warn!(backstop = ?EXIT_BACKSTOP, "The app did not exit when asked to; ending the process");
            std::process::exit(0);
        }
    });
}

/// How long after asking the event loop to exit a quit ends the process
/// itself: see [`end_app`]. The end of the process waits for nothing more
/// than what is left of the quit's [`QUIT_TIMEOUT`] by then (see
/// [`close_sessions_at_exit`]), so this is reached only by a loop that does
/// not act on the request.
const EXIT_BACKSTOP: std::time::Duration = std::time::Duration::from_secs(2);

/// Settle how the app ends, now that its sessions are closed, and return
/// it. A restart is final from here on: a quit asked for later finds it
/// settled and changes nothing, where it would otherwise be noted and then
/// not read by anyone.
fn settle_end(ready: &TerminalReadyState) -> AppEnd {
    let settled = ready.ending.compare_exchange(
        AppEnd::Restart as u8,
        RESTART_SETTLED,
        Ordering::SeqCst,
        Ordering::SeqCst,
    );
    match settled {
        Ok(_) | Err(RESTART_SETTLED) => AppEnd::Restart,
        Err(_) => AppEnd::Exit,
    }
}

/// Exit, or start again, now.
fn finish_app(app: &tauri::AppHandle, end: AppEnd) {
    match end {
        AppEnd::Exit => app.exit(0),
        // Not `restart`, which off the main thread never returns, and would
        // keep the thread it is called on.
        AppEnd::Restart => app.request_restart(),
    }
}

/// Mark the app as quitting, to end as `end` says, returning whether this
/// call did so. The mark is never taken back, since the app ends after it:
/// from then on every connect is refused (see
/// [`TerminalReadyState::check_page`]).
///
/// Once the app is quitting, only how it ends can still change, and only
/// one way: a quit is kept to over a restart that was asked for before it,
/// since whoever quits wants the app gone. That holds until the restart is
/// settled ([`settle_end`]), when the sessions are closed.
fn begin_quit(ready: &TerminalReadyState, end: AppEnd) -> bool {
    // Noted before the app is marked as quitting, so that whoever sees the
    // mark finds the time as well. Only the first quit's time is kept, and
    // the first to note one is the first to try the mark.
    let _ = ready.quit_began.set(std::time::Instant::now());
    let began = ready
        .ending
        .compare_exchange(RUNNING, end as u8, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok();
    if !began && end == AppEnd::Exit {
        // Only a restart that is not settled yet: nothing else changes.
        let _ = ready.ending.compare_exchange(
            AppEnd::Restart as u8,
            AppEnd::Exit as u8,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }
    began
}

/// Close every session for [`quit_app`], all at the same time, so quitting
/// takes as long as the slowest close rather than all of them in turn.
/// Returns how many there were. When some are SSH or Telnet sessions, the
/// frontend is told first.
///
/// Then wait for what is under way elsewhere ([`wait_for_work_elsewhere`]):
/// connects, which are refused at registration from now on and close what
/// they set up, the closes of sessions dropped without being waited for,
/// and the closes of an update or of another quit, which took their
/// sessions before this one could. Last, wait for the session logs.
async fn close_sessions_for_quit(app: &tauri::AppHandle) -> usize {
    let (Some(ready), Some(logger), Some(ssh), Some(telnet), Some(pty)) = (
        app.try_state::<TerminalReadyState>(),
        app.try_state::<SessionLogState>(),
        app.try_state::<SshState>(),
        app.try_state::<TelnetState>(),
        app.try_state::<PtyState>(),
    ) else {
        tracing::warn!("Terminal state not set up yet; no sessions to close");
        return 0;
    };

    // Counted, so that another quit, at the end of the process, waits for
    // this one's closes.
    let in_flight = ready.in_flight.begin();
    // Without a change of page, the sessions are always taken.
    let (ssh_sessions, telnet_sessions) = take_remote_sessions(&ready, &ssh, &telnet, None)
        .await
        .unwrap_or_default();
    let remote = ssh_sessions.len() + telnet_sessions.len();
    if remote > 0 {
        // On a thread of its own: at the end of the process this runs while
        // the main thread waits for it, and an emit that waited for the main
        // thread, as it does with some of Tauri's features, would hold up
        // every close until the time is up.
        let app = app.clone();
        std::thread::spawn(move || {
            if let Err(e) = app.emit(QUITTING_EVENT, ()) {
                tracing::warn!(error = %e, "Failed to tell the frontend that the app is quitting");
            }
        });
    }

    let close_local = async {
        let shells = take_local_shells(&pty, None).await;
        shut_down_shells(&ready, &logger, shells).await
    };
    let ((), shells) = tokio::join!(
        close_remote_sessions(&ready, &logger, (ssh_sessions, telnet_sessions)),
        close_local
    );
    drop(in_flight);
    // Side by side: a connect can take as long as its timeout, and must not
    // keep the logs of the sessions that have closed from being written.
    tokio::join!(
        wait_for_work_elsewhere(&ready.in_flight, &crate::ssh::BACKGROUND_CLOSES),
        wait_for_session_logs(&logger)
    );
    remote + shells
}

/// How often [`wait_for_work_elsewhere`] looks again.
const WORK_ELSEWHERE_POLL: std::time::Duration = std::time::Duration::from_millis(20);

/// Wait until nothing is under way in `ready` (connects, and the closes of
/// an update or another quit) or in `background` (closes of SSH sessions
/// dropped without being waited for). A connect counts until it has dropped
/// what it set up, which starts such a close, so the two are never both
/// none in between. The caller bounds the wait: a connect can take as long
/// as its timeout.
async fn wait_for_work_elsewhere(ready: &InFlight, background: &InFlight) {
    while ready.count() > 0 || background.count() > 0 {
        tokio::time::sleep(WORK_ELSEWHERE_POLL).await;
    }
}

/// Close the sessions as the process ends, when it ends without the app's
/// own quit: Tauri's [`tauri::RunEvent::Exit`], which a quit from outside
/// the app brings, as from the macOS Dock or at logout, and a Windows
/// shutdown or logoff. The process ends once this returns, so it blocks,
/// for [`QUIT_TIMEOUT`] at most, closing the sessions as [`quit_app`] does.
///
/// It comes at the end of the app's own quit and restart as well, and after
/// a quit that a signal began. This then has what is left of that quit's
/// [`QUIT_TIMEOUT`], counted from when it began, and nothing once that is
/// up: the two together take no longer than one. A quit to exit may end the
/// process sooner, [`EXIT_BACKSTOP`] after it asked the event loop to. Should the process end
/// while that quit, or the closing for an update, is closing, this waits
/// for it within that time.
///
/// Blocks the thread it is called on, Tauri's main thread: the closing runs
/// on a task of the async runtime, so nothing it does waits for that
/// thread, and the timeout bounds the block whatever it does.
pub fn close_sessions_at_exit(app: &tauri::AppHandle) {
    let Some(ready) = app.try_state::<TerminalReadyState>() else {
        return;
    };
    // From here on every connect is refused, as in a quit.
    let _ = begin_quit(&ready, AppEnd::Exit);
    let started = std::time::Instant::now();
    let left = ready.quit_began.get().map_or(QUIT_TIMEOUT, |began| {
        QUIT_TIMEOUT.saturating_sub(began.elapsed())
    });
    if left.is_zero() {
        return;
    }
    let closing_app = app.clone();
    let closed = tauri::async_runtime::block_on(async move {
        let closing =
            tauri::async_runtime::spawn(async move { close_sessions_for_quit(&closing_app).await });
        tokio::time::timeout(left, closing).await
    });
    match closed {
        Ok(Ok(0)) => {}
        Ok(Ok(count)) => {
            tracing::info!(count, elapsed = ?started.elapsed(), "Closed the sessions as the app ended");
        }
        Ok(Err(e)) => {
            tracing::warn!(error = %e, "Closing the sessions as the app ended failed");
        }
        Err(_) => {
            tracing::warn!(timeout = ?left, "Sessions still closing as the app ended");
        }
    }
}

/// Quit as the app's own quit does at `SIGTERM`, `SIGHUP` and `SIGINT`:
/// how a Linux desktop ends the app at logout and shutdown, a terminal that
/// started it when it closes, and `kill`. Without a handler each ends the
/// process at once, with every connection left to the operating system.
/// A second signal changes nothing; the quit ends the process within
/// [`QUIT_TIMEOUT`] and [`EXIT_BACKSTOP`], whatever the event loop does.
#[cfg(unix)]
pub fn quit_on_signals(app: &tauri::AppHandle) {
    use tokio::signal::unix::{signal, SignalKind};
    for (kind, name) in [
        (SignalKind::terminate(), "SIGTERM"),
        (SignalKind::hangup(), "SIGHUP"),
        (SignalKind::interrupt(), "SIGINT"),
    ] {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut signals = match signal(kind) {
                Ok(signals) => signals,
                Err(e) => {
                    tracing::warn!(signal = name, error = %e, "Cannot quit cleanly at this signal");
                    return;
                }
            };
            while signals.recv().await.is_some() {
                tracing::info!(signal = name, "Quitting at a signal");
                quit_app(&app);
            }
        });
    }
}

/// Close the SSH and Telnet sessions taken out of their managers, all at the
/// same time, and wait until each has closed: an SSH session until its
/// server and jump hosts have been sent `SSH_MSG_DISCONNECT` and have closed,
/// or [`DISCONNECT_TIMEOUT`] is up.
async fn close_remote_sessions(
    ready: &TerminalReadyState,
    logger: &SessionLogState,
    (ssh_sessions, telnet_sessions): RemoteSessions,
) {
    let mut closing = tokio::task::JoinSet::new();
    for (id, session) in ssh_sessions {
        closing.spawn(async move {
            session.close().await;
            id
        });
    }
    for (id, session) in telnet_sessions {
        closing.spawn(async move {
            session.close().await;
            id
        });
    }
    while let Some(closed) = closing.join_next().await {
        match closed {
            Ok(id) => release_session(&id, ready, logger),
            Err(e) => tracing::warn!(error = %e, "Closing a session failed"),
        }
    }
}

/// Close every session log and wait until what the sessions put out is
/// written. Each log is written by a thread of its own, which the exit would
/// stop wherever it is. Closing them all takes in the log of a connection
/// still being set up, whose writer would otherwise never end. The wait is on
/// a blocking thread, and ends with [`QUIT_TIMEOUT`] at the latest: a log
/// directory that does not answer must not keep the app from quitting, or
/// from installing an update. It comes after the sessions have closed, and
/// [`quit_app`] and [`update_install_begin`] give the two [`QUIT_TIMEOUT`]
/// between them: after an SSH close that took its three seconds, the logs
/// have what is left. Most are written by then, as a log is closed as soon
/// as its session is.
async fn wait_for_session_logs(logger: &SessionLogState) {
    let writers = lock_or_recover(&logger.0).close_all();
    let written =
        tauri::async_runtime::spawn_blocking(move || writers.wait_until_done(QUIT_TIMEOUT)).await;
    if !matches!(written, Ok(true)) {
        tracing::warn!("Session logs still being written; not waiting for them any longer");
    }
}

/// Close every session before the page with token `page` installs an update.
/// The frontend calls this once the update is downloaded and checked, and
/// right before it has the updater plugin install it: on Windows the plugin
/// starts the installer and ends the process itself, and elsewhere the
/// frontend restarts the app once the files are replaced, and neither is
/// anything the app could hold to close its sessions.
///
/// The sessions are closed as [`quit_app`] closes them: each SSH connection,
/// the jump hosts included, is sent `SSH_MSG_DISCONNECT` and waited for, each
/// Telnet socket is closed, each local shell killed, and each session log
/// closed and waited for until it is written. From here on the page opens no
/// session, so that a connect still on its way is not left to the operating
/// system: until [`update_install_failed`] says that the install has failed,
/// or another page takes this one's place.
///
/// Returns within [`QUIT_TIMEOUT`], whatever is still closing then, and that
/// goes on closing while the update installs. A session still closing when
/// the process ends gets only what the operating system does for it.
///
/// An error means that no session was closed for this call: the page is not
/// the announced one, is installing an update already, or the app is
/// quitting, which closes the sessions itself.
///
/// A page load can still leave a connection to the operating system: it
/// takes the refusal with it, since the page that comes knows nothing of the
/// update and would never take it back, so that page can connect while the
/// installer runs. A quit that begins while this is closing waits for it,
/// within its own [`QUIT_TIMEOUT`]: the closing counts as work under way
/// ([`TerminalReadyState::in_flight`]).
#[tauri::command]
pub async fn update_install_begin(app: tauri::AppHandle, page: String) -> Result<(), String> {
    if !is_page_token(&page) {
        return Err("Invalid page token".to_string());
    }
    let started = std::time::Instant::now();
    // On a task of its own, so that it goes on closing once the wait is over.
    let closing = tauri::async_runtime::spawn(async move {
        let (Some(ready), Some(logger), Some(ssh), Some(telnet), Some(pty)) = (
            app.try_state::<TerminalReadyState>(),
            app.try_state::<SessionLogState>(),
            app.try_state::<SshState>(),
            app.try_state::<TelnetState>(),
            app.try_state::<PtyState>(),
        ) else {
            return Err("Terminal state not set up yet".to_string());
        };
        let in_flight = ready.in_flight.begin();
        let closed = close_sessions_for_update(&ready, &logger, &ssh, &telnet, &pty, &page).await;
        drop(in_flight);
        let closed = closed?;
        // A session closed from here has its reader stopped, which is what
        // tells its tab that the session has ended. Should the install
        // fail, the tabs are still there and have to show it. Before the
        // wait for the logs, which a slow log directory can draw out.
        for id in &closed {
            if let Err(e) = app.emit(&format!("terminal-exit-{id}"), ()) {
                tracing::warn!(error = %e, "Failed to tell a tab that its session was closed");
            }
        }
        wait_for_session_logs(&logger).await;
        Ok(closed.len())
    });
    match tokio::time::timeout(QUIT_TIMEOUT, closing).await {
        Ok(Ok(Ok(0))) => {}
        Ok(Ok(Ok(count))) => {
            tracing::info!(count, elapsed = ?started.elapsed(), "Closed the sessions before installing an update");
        }
        Ok(Ok(Err(reason))) => {
            tracing::warn!(%reason, "Sessions not closed before installing an update");
            return Err(reason);
        }
        // Neither keeps the update from being installed: a version that
        // could not close its sessions must still be able to replace itself.
        Ok(Err(e)) => {
            tracing::warn!(
                error = %e,
                "Closing the sessions before an update failed; the page may open none until the install has failed"
            );
        }
        Err(_) => {
            tracing::warn!(timeout = ?QUIT_TIMEOUT, "Sessions still closing before an update; not waiting any longer");
        }
    }
    Ok(())
}

/// Let the page with token `page` open sessions again: the update it closed
/// them for ([`update_install_begin`]) was not installed, so the app stays.
/// The sessions that were closed stay closed. Does nothing for a page that
/// is not installing an update.
#[tauri::command]
pub fn update_install_failed(
    ready: tauri::State<'_, TerminalReadyState>,
    page: String,
) -> Result<(), String> {
    if !is_page_token(&page) {
        return Err("Invalid page token".to_string());
    }
    if ready.set_installing_update(&page, false) {
        tracing::info!("The update was not installed; sessions can be opened again");
    }
    Ok(())
}

/// Close every session for [`update_install_begin`], and wait until they
/// have closed. Returns the `ID`s of the sessions that were there, or why
/// none was closed. The logs are left to the caller
/// ([`wait_for_session_logs`]).
///
/// The page is noted as installing an update while both manager locks are
/// held, as a change of page is made, so a connect of the page is either
/// taken here or refused. It takes its turn among the changes of page as
/// well ([`change_page`]), until it has the local shells, so that it takes
/// no shell of a page that comes after. The shells' lock is waited for as a
/// change of page waits for it, while the SSH and Telnet sessions close; a
/// shell that is not got hold of is left to the end of the process.
async fn close_sessions_for_update(
    ready: &TerminalReadyState,
    logger: &SessionLogState,
    ssh: &SshState,
    telnet: &TelnetState,
    pty: &PtyState,
    token: &str,
) -> Result<Vec<String>, String> {
    let change = PageChange::InstallUpdate(token.to_string());
    let turn = ready.page_change.lock().await;
    let Some(remote) = take_remote_sessions(ready, ssh, telnet, Some(&change)).await else {
        // Whatever kept the page from being noted keeps it from connecting.
        return Err(ready
            .check_page(token)
            .err()
            .unwrap_or_else(|| "The sessions were not closed".to_string()));
    };
    let mut closed: Vec<String> = remote.0.iter().map(|(id, _)| id.clone()).collect();
    closed.extend(remote.1.iter().map(|(id, _)| id.clone()));
    let close_local = async move {
        let shells = take_local_shells(pty, Some(SHELL_LOCK_TIMEOUT)).await;
        drop(turn);
        let ids: Vec<String> = shells.iter().map(|(id, _)| id.clone()).collect();
        shut_down_shells(ready, logger, shells).await;
        ids
    };
    let ((), shells) = tokio::join!(close_remote_sessions(ready, logger, remote), close_local);
    closed.extend(shells);
    Ok(closed)
}

/// Maximum terminal dimensions to prevent resource exhaustion.
const MAX_COLS: u16 = 500;
const MAX_ROWS: u16 = 500;

/// Maximum bytes per single write call.
const MAX_WRITE_SIZE: usize = 65536;

/// Maximum number of jump host hops.
const MAX_JUMP_HOPS: usize = 10;

fn validate_dimensions(cols: u16, rows: u16) -> Result<(), String> {
    if cols == 0 || rows == 0 || cols > MAX_COLS || rows > MAX_ROWS {
        return Err(format!(
            "Invalid terminal dimensions: cols and rows must be 1\u{2013}{MAX_COLS}/{MAX_ROWS}"
        ));
    }
    Ok(())
}

fn validate_port(port: i32) -> Result<(), String> {
    if !(1..=65535).contains(&port) {
        return Err(format!("Invalid port {port}: must be 1\u{2013}65535"));
    }
    Ok(())
}

/// Maximum length for session string fields to prevent resource exhaustion.
const MAX_NAME_LEN: usize = 255;
pub(crate) const MAX_HOSTNAME_LEN: usize = 255;
const MAX_TAGS_LEN: usize = 1024;
const MAX_ICON_LEN: usize = 128;
/// A session's user name, in bytes, as **My Login** can confirm it
/// (`login_pins`). The imports leave a longer one empty.
pub(crate) const MAX_USERNAME_LEN: usize = 255;

/// Refuse a folder or session name with a character that the imports drop
/// from one: a control character, or one that reorders or hides text
/// ([`crate::import::is_display_spoofing_char`]), with which a name could
/// show as another.
pub(crate) fn validate_name_characters(name: &str) -> Result<(), String> {
    if name
        .chars()
        .any(|c| c.is_control() || crate::import::is_display_spoofing_char(c))
    {
        return Err(
            "Name must not contain control characters or characters that reorder or hide text"
                .to_string(),
        );
    }
    Ok(())
}

fn validate_session_fields(
    name: Option<&str>,
    hostname: Option<&str>,
    username: Option<&str>,
    tags: Option<&str>,
) -> Result<(), String> {
    if let Some(v) = name {
        if v.len() > MAX_NAME_LEN {
            return Err(format!("Name too long (max {MAX_NAME_LEN} characters)"));
        }
        validate_name_characters(v)?;
    }
    if let Some(v) = hostname {
        if v.len() > MAX_HOSTNAME_LEN {
            return Err(format!(
                "Hostname too long (max {MAX_HOSTNAME_LEN} characters)"
            ));
        }
        // What **My Login** cannot confirm, and no session that connects
        // has: a host that could show as another, or that a connect refuses.
        if let Some(why) = crate::login_pins::unconfirmable_host(v) {
            return Err(format!("The session cannot be saved: {why}"));
        }
    }
    if let Some(v) = username {
        if v.len() > MAX_USERNAME_LEN {
            return Err(format!("Username too long (max {MAX_USERNAME_LEN} bytes)"));
        }
        // What **My Login** cannot confirm (`login_pins::unconfirmable`).
        if v.chars().any(char::is_control) {
            return Err("Username must not contain control characters".to_string());
        }
        if v.starts_with(char::is_whitespace) || v.ends_with(char::is_whitespace) {
            return Err("Username must not start or end with whitespace".to_string());
        }
    }
    if let Some(v) = tags {
        if v.len() > MAX_TAGS_LEN {
            return Err(format!("Tags too long (max {MAX_TAGS_LEN} characters)"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_logger::SessionLogManager;
    use std::sync::{Arc, Mutex};

    /// Ready and logger state for one test. No log gets a file, as no
    /// session has any output; only the log directory is created, by the
    /// logs' writers, and removed again on drop.
    struct Fixture {
        ready: TerminalReadyState,
        logger: SessionLogState,
        dir: std::path::PathBuf,
    }

    /// The token of the page that connects in these tests.
    const PAGE: &str = "page-a";

    impl Fixture {
        /// A fixture whose page [`PAGE`] has loaded and announced itself.
        fn new() -> Self {
            let fx = Self::unannounced();
            fx.load_page();
            assert!(fx.ready.enter_page(PAGE));
            fx
        }

        fn unannounced() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "shellstation-connect-setup-{}",
                uuid::Uuid::new_v4()
            ));
            Self {
                ready: TerminalReadyState::default(),
                logger: SessionLogState(Arc::new(Mutex::new(SessionLogManager::new(
                    true,
                    dir.clone(),
                    "{name}.log".to_string(),
                )))),
                dir,
            }
        }

        /// Set up a connect that the page [`PAGE`] sent.
        fn begin(&self, id: &str) -> ConnectSetup<'_> {
            ConnectSetup::begin(id, "host", PAGE.to_string(), &self.ready, &self.logger)
                .expect("connect refused")
        }

        /// A page load starts and the task it spawns runs, with nothing in
        /// between.
        fn load_page(&self) {
            let load = self.ready.count_page_load();
            assert!(PageChange::Load(load).apply(&self.ready));
        }

        fn has_ready_signal(&self, id: &str) -> bool {
            self.ready.senders.lock().unwrap().contains_key(id)
        }

        fn has_log(&self, id: &str) -> bool {
            self.logger.0.lock().unwrap().has_log(id)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            // Each log's writer creates the log directory when it starts:
            // wait until they have ended, or one could create it again.
            let writers = lock_or_recover(&self.logger.0).close_all();
            writers.wait_until_done(std::time::Duration::from_secs(30));
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn validate_session_fields_limits_the_username_in_bytes() {
        let at = "u".repeat(MAX_USERNAME_LEN);
        assert_eq!(validate_session_fields(None, None, Some(&at), None), Ok(()));
        let over = "u".repeat(MAX_USERNAME_LEN + 1);
        assert!(validate_session_fields(None, None, Some(&over), None)
            .unwrap_err()
            .starts_with("Username too long"));
        // 128 two-byte characters are 256 bytes.
        let wide = "é".repeat(128);
        assert!(validate_session_fields(None, None, Some(&wide), None).is_err());
        // Not given is not changed, and empty is no user name.
        assert_eq!(validate_session_fields(None, None, None, None), Ok(()));
        assert_eq!(validate_session_fields(None, None, Some(""), None), Ok(()));
    }

    #[test]
    fn validate_session_fields_refuses_a_username_my_login_cannot_confirm() {
        use crate::login_pins::{tests::session, unconfirmable, UsedAs};
        let user = |u: &str| validate_session_fields(None, None, Some(u), None);
        let confirmable = |u: &str| {
            let mut s = session("s");
            s.username = u.to_string();
            unconfirmable(&s, UsedAs::Target).is_none()
        };
        for fine in ["admin", "ad min", "Ärger", "\u{202E}admin"] {
            assert_eq!(user(fine), Ok(()), "{fine:?}");
            assert!(confirmable(fine), "{fine:?}");
        }
        for control in ["ad\tmin", "admin\n", "\u{1b}[31m", "a\u{85}b", "a\u{7f}"] {
            assert!(
                user(control).unwrap_err().contains("control"),
                "{control:?}"
            );
            assert!(!confirmable(control), "{control:?}");
        }
        for spaced in [" admin", "admin ", "\u{a0}admin", "admin\u{3000}"] {
            assert!(
                user(spaced).unwrap_err().contains("whitespace"),
                "{spaced:?}"
            );
            assert!(!confirmable(spaced), "{spaced:?}");
        }
        // The longest the commands save can be confirmed, also in letters
        // of two bytes.
        for at in [
            "u".repeat(MAX_USERNAME_LEN),
            "é".repeat(MAX_USERNAME_LEN / 2),
        ] {
            assert_eq!(user(&at), Ok(()));
            assert!(confirmable(&at));
        }
    }

    #[test]
    fn validate_session_fields_refuses_a_host_my_login_cannot_confirm() {
        use crate::login_pins::{tests::session, unconfirmable, UsedAs};
        let host = |h: &str| validate_session_fields(None, Some(h), None, None);
        let confirmable = |h: &str| {
            let mut s = session("s");
            s.hostname = h.to_string();
            unconfirmable(&s, UsedAs::Target).is_none()
        };
        for fine in [
            "example.com",
            "10.0.0.1",
            "[::1]",
            "fe80::1%eth0",
            "münchen.example",
            "router-1_a",
        ] {
            assert_eq!(host(fine), Ok(()), "{fine:?}");
            assert!(confirmable(fine), "{fine:?}");
        }
        let cyrillic = "ж".repeat(40);
        for refused in [
            "",
            " example.com",
            "example.com ",
            "exa mple.com",
            "example.com\t",
            "ex\\ample.com",
            "exa\u{200B}mple.com",
            "moc.elpmaxe\u{202E}",
            "a\u{2066}b",
            "example.com\u{FE0F}",
            "x,example.com",
            "a\u{1b}b",
            // Each letter written out takes several characters.
            cyrillic.as_str(),
        ] {
            assert!(
                host(refused)
                    .unwrap_err()
                    .starts_with("The session cannot be saved: "),
                "{refused:?}"
            );
            assert!(!confirmable(refused), "{refused:?}");
        }
    }

    #[test]
    fn validate_session_fields_refuses_a_name_with_a_character_the_imports_drop() {
        let name = |n: &str| validate_session_fields(Some(n), None, None, None);
        for fine in ["web 1", "Ärger", "שלום", "a\u{200D}b", "x\u{200F}y"] {
            assert_eq!(name(fine), Ok(()), "{fine:?}");
            assert_eq!(validate_name_characters(fine), Ok(()), "{fine:?}");
        }
        for refused in [
            "prod\u{202E}txt.exe",
            "a\u{200B}",
            "a\nb",
            "\u{1b}[2J",
            "a\u{2029}b",
        ] {
            assert!(name(refused).is_err(), "{refused:?}");
            assert!(validate_name_characters(refused).is_err(), "{refused:?}");
        }
    }

    #[test]
    fn connect_setup_is_undone_on_early_return() {
        let fx = Fixture::new();
        {
            let setup = fx.begin("c");
            setup.add_ready_signal(|| {});
            assert!(fx.has_ready_signal("c"));
            assert!(fx.has_log("c"));
        }
        assert!(!fx.has_ready_signal("c"));
        assert!(!fx.has_log("c"));
    }

    #[test]
    fn disarmed_connect_setup_is_kept() {
        let fx = Fixture::new();
        let setup = fx.begin("c");
        setup.add_ready_signal(|| {});
        setup.disarm();
        assert!(fx.has_ready_signal("c"));
        assert!(fx.has_log("c"));
    }

    #[test]
    fn page_load_during_connect_is_refused() {
        let fx = Fixture::new();
        let setup = fx.begin("c");
        assert!(setup.check_page_unchanged().is_ok());

        fx.load_page();
        assert!(setup.check_page_unchanged().is_err());

        // Nor may the new page connect before it has announced itself: it
        // is refused at the setup already.
        let early = ConnectSetup::begin("d", "host", "page-b".to_string(), &fx.ready, &fx.logger);
        assert!(early.is_err());
        assert_eq!(
            fx.ready.in_flight.count(),
            1,
            "only the first setup is counted"
        );
        assert!(fx.ready.enter_page("page-b"));
        let announced =
            ConnectSetup::begin("d", "host", "page-b".to_string(), &fx.ready, &fx.logger).unwrap();
        assert!(announced.check_page_unchanged().is_ok());
        assert!(setup.check_page_unchanged().is_err());
    }

    #[test]
    fn connect_of_an_earlier_page_is_refused_whenever_it_arrives() {
        // The known issue this replaces: a connect the old page sent in the
        // instant of a reload started running after the load was counted,
        // and passed for one of the new page. Its token tells it apart.
        let fx = Fixture::new();
        fx.load_page();
        assert!(fx.ready.check_page(PAGE).is_err());

        assert!(fx.ready.enter_page("page-b"));
        assert!(fx.ready.check_page(PAGE).is_err());
        assert!(fx.ready.check_page("page-b").is_ok());
    }

    #[test]
    fn connect_before_any_announcement_is_refused() {
        let fx = Fixture::unannounced();
        assert!(fx.ready.check_page(PAGE).is_err());
        assert!(fx.ready.check_page("").is_err());
    }

    #[test]
    fn page_token_is_short_and_plain() {
        assert!(is_page_token("3f2b8c1e-9a4d-4e7b-8f6a-0c1d2e3f4a5b"));
        assert!(is_page_token(&"a".repeat(MAX_PAGE_TOKEN_LEN)));
        assert!(!is_page_token(""));
        assert!(!is_page_token(&"a".repeat(MAX_PAGE_TOKEN_LEN + 1)));
        assert!(!is_page_token("page a"));
        assert!(!is_page_token("pag\u{e9}"));
    }

    #[test]
    fn announcing_the_same_page_again_changes_nothing() {
        // The frontend announces before every connect. Only a new page may
        // close the sessions, or each connect would close the ones before.
        let fx = Fixture::new();
        let again = PageChange::Announce(PAGE.to_string());
        assert!(!again.apply(&fx.ready));
        assert!(fx.ready.check_page(PAGE).is_ok());

        let other = PageChange::Announce("page-b".to_string());
        assert!(other.apply(&fx.ready));
        assert!(fx.ready.check_page(PAGE).is_err());
    }

    #[test]
    fn page_load_task_running_late_keeps_the_new_page() {
        // The load is counted when the webview reports it; the task that
        // closes the sessions runs later. A new page that announces itself
        // in between has closed the old sessions itself, and the sessions
        // there when the task runs are its own.
        let fx = Fixture::new();
        let load = PageChange::Load(fx.ready.count_page_load());
        assert!(fx.ready.enter_page("page-b"));

        assert!(!load.apply(&fx.ready));
        assert!(fx.ready.check_page("page-b").is_ok());

        // The next load leaves that page like any other.
        let next = PageChange::Load(fx.ready.count_page_load());
        assert!(next.apply(&fx.ready));
        assert!(fx.ready.check_page("page-b").is_err());
    }

    #[test]
    fn late_announcement_of_the_old_page_yields_to_the_new_page() {
        // An announcement the old page sent in the instant of a reload makes
        // it the announced page once more, and a connect it sent in that
        // moment is opened. The new page's announcement, sent as it starts,
        // is a change again, which closes whatever the old page opened.
        let fx = Fixture::new();
        fx.load_page();
        assert!(fx.ready.check_page(PAGE).is_err());
        assert!(fx.ready.enter_page(PAGE));
        assert!(fx.ready.check_page(PAGE).is_ok());

        let new_page = PageChange::Announce("page-b".to_string());
        assert!(new_page.apply(&fx.ready));
        assert!(fx.ready.check_page(PAGE).is_err());
    }

    /// The session managers a change of page takes from, all empty.
    #[derive(Default)]
    struct Managers {
        ssh: SshState,
        telnet: TelnetState,
        pty: PtyState,
    }

    impl Managers {
        async fn announce(&self, fx: &Fixture, token: &str) -> usize {
            self.change(fx, PageChange::Announce(token.to_string()))
                .await
        }

        async fn change(&self, fx: &Fixture, change: PageChange) -> usize {
            close_sessions_left_behind(
                &fx.ready,
                &fx.logger,
                &self.ssh,
                &self.telnet,
                &self.pty,
                change,
            )
            .await
        }

        /// Close the sessions and the logs for an update that the page
        /// `token` installs, as `update_install_begin` does, returning how
        /// many sessions there were.
        async fn begin_update(&self, fx: &Fixture, token: &str) -> Result<usize, String> {
            let closed = close_sessions_for_update(
                &fx.ready,
                &fx.logger,
                &self.ssh,
                &self.telnet,
                &self.pty,
                token,
            )
            .await?;
            wait_for_session_logs(&fx.logger).await;
            Ok(closed.len())
        }

        /// Hold the local shells' lock on a thread of its own until the
        /// returned sender is dropped, as a stuck write to a shell does.
        fn hold_shells(&self) -> std::sync::mpsc::Sender<()> {
            let manager = Arc::clone(&self.pty.0);
            let (release, released) = std::sync::mpsc::channel::<()>();
            let (held, is_held) = std::sync::mpsc::channel::<()>();
            std::thread::spawn(move || {
                let _guard = manager.lock().unwrap();
                held.send(()).unwrap();
                let _ = released.recv();
            });
            is_held.recv().unwrap();
            release
        }
    }

    #[tokio::test]
    async fn announcement_waits_for_a_change_of_page_under_way() {
        // The frontend announces its page as it starts and again before each
        // connect. The first makes the page the announced one and then takes
        // the local shells; a second that returned meanwhile would let the
        // page open a shell for the first to take.
        const WAIT: std::time::Duration = std::time::Duration::from_millis(100);
        let fx = Fixture::new();
        let managers = Managers::default();
        let release = managers.hold_shells();

        let first = managers.announce(&fx, "page-b");
        let second = managers.announce(&fx, "page-b");
        tokio::pin!(first, second);

        assert!(tokio::time::timeout(WAIT, &mut first).await.is_err());
        assert!(fx.ready.is_current_page("page-b"));
        assert!(tokio::time::timeout(WAIT, &mut second).await.is_err());

        drop(release);
        assert_eq!(first.await, 0);
        assert_eq!(second.await, 0);
        assert!(fx.ready.check_page("page-b").is_ok());
    }

    #[test]
    fn a_quit_notes_when_it_began_once() {
        let ready = TerminalReadyState::default();
        assert!(ready.quit_began.get().is_none());
        assert!(begin_quit(&ready, AppEnd::Restart));
        let began = *ready.quit_began.get().unwrap();
        // A quit that comes later, as at the end of the process, has what is
        // left of the first one's time, not a time of its own.
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert!(!begin_quit(&ready, AppEnd::Exit));
        assert_eq!(*ready.quit_began.get().unwrap(), began);
    }

    #[test]
    fn a_connect_counts_as_under_way_until_its_setup_is_dropped() {
        let fx = Fixture::new();
        assert_eq!(fx.ready.in_flight.count(), 0);
        let refused = fx.begin("a");
        let kept = fx.begin("b");
        assert_eq!(fx.ready.in_flight.count(), 2);
        // Refused: the setup is dropped as the connect returns.
        drop(refused);
        assert_eq!(fx.ready.in_flight.count(), 1);
        // Registered: the session owns the setup, and the connect is done.
        kept.disarm();
        assert_eq!(fx.ready.in_flight.count(), 0);

        // Once the app is quitting, a connect that comes to its setup goes
        // no further, and leaves nothing counted.
        assert!(begin_quit(&fx.ready, AppEnd::Exit));
        let refused =
            ConnectSetup::begin("c", "host", PAGE.to_string(), &fx.ready, &fx.logger).err();
        assert_eq!(refused.as_deref(), Some("The app is quitting"));
        assert_eq!(fx.ready.in_flight.count(), 0);
    }

    #[tokio::test]
    async fn quit_waits_for_work_under_way_elsewhere() {
        // What the quit itself did not take: a connect that has not yet
        // dropped what it set up, and a close started by a session dropped
        // without being waited for.
        let ready = InFlight::new();
        let background = InFlight::new();
        let connect = ready.begin();
        let close = background.begin();

        let mut waiting = std::pin::pin!(wait_for_work_elsewhere(&ready, &background));
        let wait = tokio::time::timeout(4 * WORK_ELSEWHERE_POLL, &mut waiting).await;
        assert!(
            wait.is_err(),
            "returned with a connect and a close under way"
        );
        // The refused connect starts its close before its own count ends.
        drop(connect);
        let wait = tokio::time::timeout(4 * WORK_ELSEWHERE_POLL, &mut waiting).await;
        assert!(wait.is_err(), "returned with a close under way");
        drop(close);
        tokio::time::timeout(std::time::Duration::from_secs(2), &mut waiting)
            .await
            .expect("still waiting with nothing under way");

        // With nothing under way, it does not wait at all.
        tokio::time::timeout(
            std::time::Duration::from_millis(1),
            wait_for_work_elsewhere(&ready, &background),
        )
        .await
        .expect("waited with nothing under way");
    }

    #[tokio::test]
    async fn page_does_not_change_once_the_app_is_quitting() {
        // Quitting closes the sessions itself, waiting for each to end. A
        // change of page then must not take them first and drop them.
        let fx = Fixture::new();
        let managers = Managers::default();
        assert!(begin_quit(&fx.ready, AppEnd::Exit));

        assert_eq!(managers.announce(&fx, "page-b").await, 0);
        assert!(fx.ready.is_current_page(PAGE));
        assert!(!fx.ready.is_current_page("page-b"));

        let load = PageChange::Load(fx.ready.count_page_load());
        assert_eq!(managers.change(&fx, load).await, 0);
        assert!(fx.ready.is_current_page(PAGE));
    }

    #[tokio::test]
    async fn change_of_page_does_not_wait_for_a_held_shell_lock() {
        // A stuck write to a local shell holds the shells' lock. Every
        // connect announces its page first, so a change of page that waited
        // on that lock would keep SSH and Telnet from connecting as well.
        let fx = Fixture::new();
        let managers = Managers::default();
        let release = managers.hold_shells();

        let started = std::time::Instant::now();
        assert_eq!(managers.announce(&fx, "page-b").await, 0);
        assert!(started.elapsed() >= SHELL_LOCK_TIMEOUT);
        assert!(fx.ready.check_page("page-b").is_ok());

        // Nor does the next announcement, before a connect, wait again.
        let again = tokio::time::timeout(SHELL_LOCK_TIMEOUT / 2, managers.announce(&fx, "page-b"));
        assert_eq!(again.await, Ok(0));
        drop(release);
    }

    #[tokio::test]
    async fn quit_waits_for_a_held_shell_lock() {
        // Nothing comes after the quit to take the shells, and it has a
        // time limit of its own, so it waits for the lock.
        let managers = Managers::default();
        let release = managers.hold_shells();

        let taking = take_local_shells(&managers.pty, None);
        tokio::pin!(taking);
        let waited = tokio::time::timeout(SHELL_LOCK_TIMEOUT * 2, &mut taking);
        assert!(waited.await.is_err());

        drop(release);
        assert!(taking.await.is_empty());
    }

    #[tokio::test]
    async fn abandoned_shell_take_takes_nothing_later() {
        // Should the wait be dropped while the lock is held, the thread must
        // not take the shells once it gets the lock: nobody would shut them
        // down, and they may be the next page's by then.
        let take = Arc::new(ShellTake(AtomicU8::new(ShellTake::WAITING)));
        drop(GiveUpOnDrop(Arc::clone(&take)));
        assert!(!take.settle(ShellTake::TAKING));

        // A take the thread has begun stays the thread's.
        let take = Arc::new(ShellTake(AtomicU8::new(ShellTake::WAITING)));
        assert!(take.settle(ShellTake::TAKING));
        drop(GiveUpOnDrop(Arc::clone(&take)));
        assert_eq!(take.0.load(Ordering::SeqCst), ShellTake::TAKING);
    }

    #[test]
    fn connect_finishing_while_the_app_quits_is_refused() {
        // `quit_app` closes the sessions registered so far; one registered
        // after it began would be left to the operating system.
        let fx = Fixture::new();
        let setup = fx.begin("c");
        assert!(setup.check_page_unchanged().is_ok());

        assert!(begin_quit(&fx.ready, AppEnd::Exit));
        assert!(setup.check_page_unchanged().is_err());
        // One that comes to its setup only now goes no further.
        assert!(ConnectSetup::begin("d", "host", PAGE.to_string(), &fx.ready, &fx.logger).is_err());
    }

    #[test]
    fn connect_while_an_update_installs_is_refused() {
        // `update_install_begin` closes the sessions registered so far; one
        // registered after it would be left to the operating system when the
        // installer ends the process.
        let fx = Fixture::new();
        let setup = fx.begin("c");
        assert!(setup.check_page_unchanged().is_ok());

        assert!(PageChange::InstallUpdate(PAGE.to_string()).apply(&fx.ready));
        assert!(setup.check_page_unchanged().is_err());
        assert!(ConnectSetup::begin("d", "host", PAGE.to_string(), &fx.ready, &fx.logger).is_err());
        // Announcing the page again, as every connect does first, changes
        // nothing about that.
        assert!(!PageChange::Announce(PAGE.to_string()).apply(&fx.ready));
        assert!(fx.ready.check_page(PAGE).is_err());

        // An install that failed leaves an app that has to connect again.
        assert!(fx.ready.set_installing_update(PAGE, false));
        assert!(setup.check_page_unchanged().is_ok());
        assert!(!fx.ready.set_installing_update(PAGE, false));
    }

    #[test]
    fn update_of_an_earlier_page_does_not_keep_the_next_from_connecting() {
        // The note is the page's own. A reload in the middle of an install
        // brings a page that knows nothing of it and would never take it
        // back, and what the page before still sends must not set it again.
        let fx = Fixture::new();
        assert!(fx.ready.set_installing_update(PAGE, true));

        fx.load_page();
        assert!(fx.ready.enter_page("page-b"));
        assert!(fx.ready.check_page("page-b").is_ok());

        assert!(!fx.ready.set_installing_update(PAGE, true));
        assert!(!fx.ready.set_installing_update(PAGE, false));
        assert!(fx.ready.check_page("page-b").is_ok());
        assert!(fx.ready.check_page(PAGE).is_err());
    }

    #[tokio::test]
    async fn closing_for_an_update_is_for_the_announced_page_and_once() {
        let fx = Fixture::new();
        let managers = Managers::default();

        // Not for a page that is not the announced one, whose request would
        // close the sessions of the page that is.
        assert!(managers.begin_update(&fx, "page-b").await.is_err());
        assert!(fx.ready.check_page(PAGE).is_ok());

        assert_eq!(managers.begin_update(&fx, PAGE).await, Ok(0));
        assert!(fx.ready.check_page(PAGE).is_err());

        // A second request must not return as if the sessions were closed
        // while the first is still closing them.
        assert!(managers.begin_update(&fx, PAGE).await.is_err());

        // After a failed install the next try closes what was opened since.
        assert!(fx.ready.set_installing_update(PAGE, false));
        assert_eq!(managers.begin_update(&fx, PAGE).await, Ok(0));
    }

    #[tokio::test]
    async fn closing_for_an_update_closes_the_logs_of_connects_under_way() {
        // A connect still being set up has a log already, whose writer the
        // end of the process would stop wherever it is.
        let fx = Fixture::new();
        let managers = Managers::default();
        let setup = fx.begin("c");
        assert!(fx.has_log("c"));

        assert_eq!(managers.begin_update(&fx, PAGE).await, Ok(0));
        assert!(!fx.has_log("c"));
        assert!(setup.check_page_unchanged().is_err());
    }

    #[tokio::test]
    async fn update_leaves_the_sessions_to_a_quit_that_has_begun() {
        // Quitting closes the sessions itself; the update takes none of
        // them, and does not note a page that will not connect again.
        let fx = Fixture::new();
        let managers = Managers::default();
        assert!(begin_quit(&fx.ready, AppEnd::Exit));

        assert!(managers.begin_update(&fx, PAGE).await.is_err());
        assert!(!fx.ready.set_installing_update(PAGE, false));
    }

    #[tokio::test]
    async fn closing_for_an_update_does_not_wait_out_a_held_shell_lock() {
        // A stuck write to a local shell holds the shells' lock. The update
        // waits for it as a change of page does and then goes on: the end
        // of the process takes the shells with it.
        let fx = Fixture::new();
        let managers = Managers::default();
        let release = managers.hold_shells();

        let closing =
            tokio::time::timeout(SHELL_LOCK_TIMEOUT * 3, managers.begin_update(&fx, PAGE));
        assert_eq!(closing.await, Ok(Ok(0)));
        assert!(fx.ready.check_page(PAGE).is_err());

        // It has given up its turn: the next page is not kept waiting.
        let next = tokio::time::timeout(SHELL_LOCK_TIMEOUT * 3, managers.announce(&fx, "page-b"));
        assert_eq!(next.await, Ok(0));
        assert!(fx.ready.check_page("page-b").is_ok());
        drop(release);
    }

    #[test]
    fn quit_begins_only_once() {
        // A second request — the menu item and Ctrl+Q together, say — must
        // not start a second closing.
        let ready = TerminalReadyState::default();
        assert_eq!(ready.app_end(), None);
        assert!(begin_quit(&ready, AppEnd::Exit));
        assert!(!begin_quit(&ready, AppEnd::Exit));
        assert_eq!(ready.app_end(), Some(AppEnd::Exit));
    }

    #[tokio::test]
    async fn restart_is_a_quit_that_ends_in_a_start() {
        // Settings restarts the app after a change of database. Its
        // sessions are closed first, as for a quit, so from then on no
        // connect may register, and no change of page take the sessions.
        let fx = Fixture::new();
        let managers = Managers::default();
        let setup = fx.begin("c");
        assert!(setup.check_page_unchanged().is_ok());

        assert!(begin_quit(&fx.ready, AppEnd::Restart));
        assert_eq!(fx.ready.app_end(), Some(AppEnd::Restart));
        assert!(setup.check_page_unchanged().is_err());
        assert_eq!(managers.announce(&fx, "page-b").await, 0);
        assert!(fx.ready.is_current_page(PAGE));

        // A second click on the button changes nothing.
        assert!(!begin_quit(&fx.ready, AppEnd::Restart));
        assert_eq!(fx.ready.app_end(), Some(AppEnd::Restart));
    }

    #[test]
    fn quit_is_kept_to_over_a_restart() {
        // Whoever quits while the app closes its sessions for a restart
        // wants it gone, not back: the app ends as an exit.
        let ready = TerminalReadyState::default();
        assert!(begin_quit(&ready, AppEnd::Restart));
        assert!(!begin_quit(&ready, AppEnd::Exit));
        assert_eq!(ready.app_end(), Some(AppEnd::Exit));
        assert_eq!(settle_end(&ready), AppEnd::Exit);

        // And a restart asked for while the app quits does not bring it
        // back either.
        let ready = TerminalReadyState::default();
        assert!(begin_quit(&ready, AppEnd::Exit));
        assert!(!begin_quit(&ready, AppEnd::Restart));
        assert_eq!(ready.app_end(), Some(AppEnd::Exit));
        assert_eq!(settle_end(&ready), AppEnd::Exit);
    }

    #[test]
    fn restart_is_settled_once_the_sessions_are_closed() {
        // The app ends the way that is settled then. A quit that comes
        // later still must not be noted where nobody reads it any more,
        // as if it had been kept to.
        let ready = TerminalReadyState::default();
        assert!(begin_quit(&ready, AppEnd::Restart));
        assert_eq!(settle_end(&ready), AppEnd::Restart);

        assert!(!begin_quit(&ready, AppEnd::Exit));
        assert_eq!(ready.app_end(), Some(AppEnd::Restart));
        assert_eq!(settle_end(&ready), AppEnd::Restart);
        assert!(ready.is_quitting());

        // A quit is settled as an exit, also where it never began.
        let ready = TerminalReadyState::default();
        assert!(begin_quit(&ready, AppEnd::Exit));
        assert_eq!(settle_end(&ready), AppEnd::Exit);
        assert_eq!(settle_end(&TerminalReadyState::default()), AppEnd::Exit);
    }
}
