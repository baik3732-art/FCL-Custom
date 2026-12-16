#!/usr/bin/env python3
"""Apply the FCL-Custom lifecycle patch to a pinned Terracotta checkout."""

from pathlib import Path
import sys


def replace_once(path: Path, old: str, new: str, label: str) -> None:
    source = path.read_text(encoding="utf-8")
    count = source.count(old)
    if count != 1:
        raise SystemExit(f"{label}: expected exactly one match in {path}, found {count}")
    path.write_text(source.replace(old, new, 1), encoding="utf-8")


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("usage: patch_terracotta_native.py <terracotta-source-directory>")

    root = Path(sys.argv[1]).resolve()
    api_path = root / "src/controller/api.rs"
    room_path = root / "src/controller/rooms/scaffolding/room.rs"
    lib_path = root / "src/lib.rs"
    cargo_path = root / "Cargo.toml"

    replace_once(api_path, "use std::sync::mpsc;", "use std::sync::{atomic::{AtomicBool, Ordering}, mpsc, Mutex};", "API mutex import")
    replace_once(api_path, "use std::thread;", "use std::thread::{self, JoinHandle};", "API thread import")
    replace_once(
        api_path,
        "use std::time::{Duration, SystemTime};",
        "use std::time::{Duration, Instant, SystemTime};",
        "API time import",
    )
    replace_once(
        api_path,
        "use crate::easytier::publics::fetch_public_nodes;\n",
        """use crate::easytier::publics::fetch_public_nodes;

static SESSION_WORKER_GATE: Mutex<()> = Mutex::new(());
static SESSION_WORKERS: Mutex<Vec<JoinHandle<()>>> = Mutex::new(Vec::new());
static STOP_WAIT_ACTIVE: AtomicBool = AtomicBool::new(false);

fn take_finished_session_workers() -> Vec<JoinHandle<()>> {
    let mut workers = SESSION_WORKERS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut finished = Vec::new();
    let mut index = 0;
    while index < workers.len() {
        if workers[index].is_finished() {
            finished.push(workers.swap_remove(index));
        } else {
            index += 1;
        }
    }
    finished
}

fn reap_finished_session_workers() {
    for worker in take_finished_session_workers() {
        if let Err(error) = worker.join() {
            logging!("Core", "Session worker panicked while stopping: {:?}", error);
        }
    }
}

fn has_active_session_worker() -> bool {
    SESSION_WORKERS.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).iter().any(|worker| !worker.is_finished())
}
""",
        "session worker registry",
    )
    replace_once(
        api_path,
        """pub fn set_waiting() {
    logging!("Core", "Setting to state WAITING.");

    let state = AppState::acquire();
    if matches!(state.as_ref(), AppState::Waiting) {
        return;
    }
    state.set(AppState::Waiting);
}""",
        """fn set_waiting_locked() {
    logging!("Core", "Setting to state WAITING.");

    let state = AppState::acquire();
    if !matches!(state.as_ref(), AppState::Waiting) {
        state.set(AppState::Waiting);
    }
}

pub fn set_waiting() {
    let _gate = SESSION_WORKER_GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    set_waiting_locked();
}

/// Stop EasyTier and wait for tracked host/guest session workers to exit.
/// The timeout bounds worker draining; established EasyTier teardown still uses
/// the upstream synchronous native join. Call from a background thread.
pub fn stop_and_wait(timeout_ms: u64) -> bool {
    // The timeout covers session-worker draining. Dropping an established EasyTier
    // state below still performs the upstream synchronous native join.
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    {
        let _gate = SESSION_WORKER_GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        STOP_WAIT_ACTIVE.store(true, Ordering::Release);
        set_waiting_locked();
    }
    loop {
        reap_finished_session_workers();
        if !has_active_session_worker() {
            let _gate = SESSION_WORKER_GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if !has_active_session_worker() {
                STOP_WAIT_ACTIVE.store(false, Ordering::Release);
                return true;
            }
        }
        if Instant::now() >= deadline {
            let _gate = SESSION_WORKER_GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let remaining = SESSION_WORKERS.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).len();
            STOP_WAIT_ACTIVE.store(false, Ordering::Release);
            logging!("Core", "Timed out waiting for {} session worker(s) to stop.", remaining);
            return false;
        }
        thread::sleep(Duration::from_millis(50));
    }
}""",
        "stop-and-wait controller API",
    )
    replace_once(
        api_path,
        """pub fn set_scanning(room: Option<String>, player: Option<String>, public_nodes: Vec<String>) {
    let capture = {""",
        """pub fn set_scanning(room: Option<String>, player: Option<String>, public_nodes: Vec<String>) {
    let _gate = SESSION_WORKER_GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    reap_finished_session_workers();
    if STOP_WAIT_ACTIVE.load(Ordering::Acquire) || has_active_session_worker() {
        logging!("Core", "Refusing to start host while a previous session worker is still stopping.");
        return;
    }
    let capture = {""",
        "serialize host startup",
    )
    replace_once(
        api_path,
        """    thread::spawn(move || {
        let room = room
""",
        """    let worker = thread::spawn(move || {
        let room = room
""",
        "track host session worker",
    )
    replace_once(
        api_path,
        """        scaffolding::start_host(room, port, player, capture, receiver.recv().unwrap())
    });
}""",
        """        scaffolding::start_host(room, port, player, capture, receiver.recv().unwrap())
    });
    SESSION_WORKERS.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(worker);
}""",
        "register host session worker",
    )
    replace_once(
        api_path,
        """pub fn set_guesting(room: Room, player: Option<String>, public_nodes: Vec<String>) -> bool {
    let capture = {""",
        """pub fn set_guesting(room: Room, player: Option<String>, public_nodes: Vec<String>) -> bool {
    let _gate = SESSION_WORKER_GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    reap_finished_session_workers();
    if STOP_WAIT_ACTIVE.load(Ordering::Acquire) || has_active_session_worker() {
        logging!("Core", "Refusing to start guest while a previous session worker is still stopping.");
        return false;
    }
    let capture = {""",
        "serialize guest startup",
    )
    replace_once(
        api_path,
        """    thread::spawn(move || {
        let public_nodes = fetch_public_nodes(&room, public_nodes);
""",
        """    let worker = thread::spawn(move || {
        let public_nodes = fetch_public_nodes(&room, public_nodes);
""",
        "track guest session worker",
    )
    replace_once(
        api_path,
        """        scaffolding::start_guest(room, player, capture, public_nodes)
    });

    true
}""",
        """        scaffolding::start_guest(room, player, capture, public_nodes)
    });
    SESSION_WORKERS.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(worker);

    true
}""",
        "register guest session worker",
    )

    replace_once(
        room_path,
        """    thread::spawn(move || {
        let mut counter = 0;""",
        """    let mut counter = 0;""",
        "run host monitor on tracked session worker",
    )
    replace_once(
        room_path,
        """    });
}

pub fn start_guest""",
        """}
 
pub fn start_guest""",
        "inline host monitor loop",
    )
    replace_once(
        room_path,
        """    thread::spawn(move || {
        loop {
            thread::sleep(Duration::from_secs(5));""",
        """    loop {
        thread::sleep(Duration::from_secs(5));""",
        "run guest monitor on tracked session worker",
    )
    replace_once(
        room_path,
        """    });
}

fn compute_arguments""",
        """}
 
fn compute_arguments""",
        "inline guest monitor loop",
    )

    lib = lib_path.read_text(encoding="utf-8")
    if "use jni::sys" not in lib or "jlong" not in lib or "JNI_TRUE" not in lib or "JNI_FALSE" not in lib:
        raise SystemExit("JNI source does not expose the expected jlong/JNI boolean imports")

    replace_once(
        lib_path,
        'of!["setWaiting0", "()V", jni_set_waiting],',
        'of!["setWaiting0", "()V", jni_set_waiting],\n                of!["stopAndWait0", "(J)Z", jni_stop_and_wait],',
        "register stopAndWait0 JNI method",
    )
    replace_once(
        lib_path,
        """extern "system" fn jni_set_waiting<'l>(jenv: JNIEnv<'l>, _: JClass<'l>) {
    try_jvm! { |jenv|
        controller::set_waiting()
    }
}
""",
        """extern "system" fn jni_set_waiting<'l>(jenv: JNIEnv<'l>, _: JClass<'l>) {
    try_jvm! { |jenv|
        controller::set_waiting()
    }
}

extern "system" fn jni_stop_and_wait<'l>(
    jenv: JNIEnv<'l>,
    _: JClass<'l>,
    timeout_ms: jlong,
) -> jboolean {
    try_jvm! { |jenv|
        *VPN_SERVICE_CFG.lock().unwrap() = None;
        let stopped = controller::stop_and_wait(timeout_ms.clamp(0, 120_000) as u64);
        *VPN_SERVICE_CFG.lock().unwrap() = None;
        if stopped { JNI_TRUE } else { JNI_FALSE }
    }
}
""",
        "implement stopAndWait0 JNI method",
    )
    replace_once(
        cargo_path,
        'easytier = { git = "https://github.com/burningtnt/EasyTier.git", branch = "main"}',
        'easytier = { git = "https://github.com/burningtnt/EasyTier.git", rev = "66c82d0a99ae6733463e37eaa3b8c91f584c4689" }',
        "pin compatible EasyTier revision",
    )

    room_text = room_path.read_text(encoding="utf-8")
    if "thread::spawn(move || {" in room_text:
        raise SystemExit("room monitor threads must run inline on the tracked session worker")

    for path, markers in (
        (api_path, ("pub fn stop_and_wait(timeout_ms: u64) -> bool", "STOP_WAIT_ACTIVE.store(true, Ordering::Release)", "SESSION_WORKERS.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(worker)")),
        (room_path, ("pub fn start_host", "pub fn start_guest")),
        (lib_path, ('of!["stopAndWait0", "(J)Z", jni_stop_and_wait]', "controller::stop_and_wait(")),
        (cargo_path, ('rev = "66c82d0a99ae6733463e37eaa3b8c91f584c4689"',)),
    ):
        text = path.read_text(encoding="utf-8")
        for marker in markers:
            if marker not in text:
                raise SystemExit(f"post-patch verification failed: {marker} not found in {path}")

    print("Terracotta native stop barrier patch applied and verified.")


if __name__ == "__main__":
    main()
