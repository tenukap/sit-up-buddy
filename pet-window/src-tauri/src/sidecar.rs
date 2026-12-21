//! Runs the bundled Python posture server (release builds only).
//!
//! The server is a PyInstaller one-dir bundle shipped as a Tauri resource at
//! resources/posture-server/. We start it when the app starts and stop it when
//! the app exits. Its contract (see server.py):
//!   - it exits when its stdin reaches EOF, so we hold the write end open for
//!     the whole app lifetime and drop it to ask the server to stop;
//!   - exit code 2 means port 8765 is already taken (it prints PORT_IN_USE).

use std::io::{BufRead, BufReader, Read};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::path::BaseDirectory;
use tauri::{App, AppHandle, Emitter, Manager};

const SERVER_PATH: &str = "resources/posture-server/posture-server";
const EXIT_PORT_IN_USE: i32 = 2;
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
const POLL_INTERVAL: Duration = Duration::from_millis(500);

/// Managed state: the running server process and the pipe that keeps it alive.
#[derive(Default)]
pub struct ServerState {
    inner: Mutex<Inner>,
    /// Set once the app is shutting down, so an exit we caused is not reported
    /// to the frontend as a crash.
    app_exiting: AtomicBool,
}

#[derive(Default)]
struct Inner {
    child: Option<Child>,
    /// Never written to. Dropping it closes the pipe, which tells the server
    /// to shut down, so it must live as long as the app does.
    stdin: Option<ChildStdin>,
}

/// Called from setup: register the state, then start the server.
pub fn start(app: &mut App) {
    app.manage(ServerState::default());

    let path = match app.path().resolve(SERVER_PATH, BaseDirectory::Resource) {
        Ok(path) => path,
        Err(err) => {
            log::error!("posture-server: could not resolve resource path {SERVER_PATH}: {err}");
            return;
        }
    };

    let mut child = match Command::new(&path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(err) => {
            log::error!("posture-server: failed to start {}: {err}", path.display());
            return;
        }
    };
    log::info!("posture-server: started {} (pid {})", path.display(), child.id());

    if let Some(out) = child.stdout.take() {
        forward_lines(out, "stdout");
    }
    if let Some(err) = child.stderr.take() {
        forward_lines(err, "stderr");
    }

    let state = app.state::<ServerState>();
    let mut inner = state.inner.lock().unwrap();
    inner.stdin = child.stdin.take();
    inner.child = Some(child);
    drop(inner);

    watch_for_exit(app.handle().clone());
}

/// Copy a pipe into the app log, one line at a time, on its own thread.
/// The thread ends when the pipe closes (the server exited).
fn forward_lines<R: Read + Send + 'static>(pipe: R, stream: &'static str) {
    thread::Builder::new()
        .name(format!("posture-server-{stream}"))
        .spawn(move || {
            let reader = BufReader::new(pipe);
            // split() instead of lines(): a stray non-UTF-8 byte should not
            // stop the forwarding.
            for line in reader.split(b'\n') {
                match line {
                    Ok(bytes) => {
                        let text = String::from_utf8_lossy(&bytes);
                        log::info!("posture-server [{stream}] {}", text.trim_end());
                    }
                    Err(_) => break,
                }
            }
        })
        .expect("failed to spawn log forwarding thread");
}

/// Poll the child on a background thread and report it if it stops while
/// the app is still running.
fn watch_for_exit(app: AppHandle) {
    thread::Builder::new()
        .name("posture-server-watch".into())
        .spawn(move || loop {
            thread::sleep(POLL_INTERVAL);
            let state = app.state::<ServerState>();
            if state.app_exiting.load(Ordering::SeqCst) {
                return;
            }
            let mut inner = state.inner.lock().unwrap();
            let Some(child) = inner.child.as_mut() else {
                return;
            };
            let status = match child.try_wait() {
                Ok(None) => continue, // still running
                Ok(Some(status)) => status,
                Err(err) => {
                    log::error!("posture-server: could not check process status: {err}");
                    return;
                }
            };
            inner.child = None;
            inner.stdin = None;
            drop(inner);

            let code = status.code(); // None if killed by a signal
            if code == Some(EXIT_PORT_IN_USE) {
                log::error!(
                    "posture-server: port 8765 is already in use, so the server could not \
                     start. Another Sit Up Buddy or a `python server.py` is probably running; \
                     quit it and reopen the app."
                );
            } else {
                log::error!("posture-server: exited unexpectedly ({status})");
            }
            // Tell the frontend either way (it shows a different message for
            // code 2). Exits we cause on quit never get here: the
            // app_exiting check above returns first.
            if let Err(err) = app.emit("server-exit", code) {
                log::error!("posture-server: could not emit server-exit: {err}");
            }
            return;
        })
        .expect("failed to spawn server watch thread");
}

/// Called on RunEvent::Exit: close stdin, give the server up to 2 s to stop
/// on its own, then kill it.
pub fn stop(app: &AppHandle) {
    let Some(state) = app.try_state::<ServerState>() else {
        return;
    };
    state.app_exiting.store(true, Ordering::SeqCst);

    let mut inner = state.inner.lock().unwrap();
    drop(inner.stdin.take()); // EOF on the server's stdin = "please shut down"
    let Some(mut child) = inner.child.take() else {
        return;
    };
    drop(inner);

    let deadline = Instant::now() + SHUTDOWN_GRACE;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                log::info!("posture-server: stopped ({status})");
                return;
            }
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
            _ => break,
        }
    }
    log::warn!("posture-server: did not stop within {SHUTDOWN_GRACE:?}, killing it");
    let _ = child.kill();
    let _ = child.wait(); // reap it so it does not linger as a zombie
}
