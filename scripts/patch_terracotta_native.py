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

static STARTUP_WORKER_GATE: Mutex<()> = Mutex::new(());
static STARTUP_WORKERS: Mutex<Vec<JoinHandle<()>>> = Mutex::new(Vec::new());
static STOP_WAIT_ACTIVE: AtomicBool = AtomicBool::new(false);

fn take_finished_startup_workers() -> Vec<JoinHandle<()>> {
    let mut workers = STARTUP_WORKERS.lock().unwrap();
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

fn reap_finished_startup_workers() {
    for worker in take_finished_startup_workers() {
        if let Err(error) = worker.join() {
            logging!("Core", "Startup worker panicked while stopping: {:?}", error);
        }
    }
}

fn has_active_startup_worker() -> bool {
    STARTUP_WORKERS.lock().unwrap().iter().any(|worker| !worker.is_finished())
}
""",
        "startup worker registry",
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
    let _gate = STARTUP_WORKER_GATE.lock().unwrap();
    set_waiting_locked();
}

/// Stop EasyTier and wait for detached startup workers to release their resources.
/// Returns false on timeout; callers must not acquire VPN ownership in that case.
pub fn stop_and_wait(timeout_ms: u64) -> bool {
    {
        let _gate = STARTUP_WORKER_GATE.lock().unwrap();
        STOP_WAIT_ACTIVE.store(true, Ordering::Release);
        set_waiting_locked();
    }

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        reap_finished_startup_workers();
        if !has_active_startup_worker() {
            let _gate = STARTUP_WORKER_GATE.lock().unwrap();
            if !has_active_startup_worker() {
                STOP_WAIT_ACTIVE.store(false, Ordering::Release);
                return true;
            }
        }
        if Instant::now() >= deadline {
            let _gate = STARTUP_WORKER_GATE.lock().unwrap();
            let remaining = STARTUP_WORKERS.lock().unwrap().len();
            STOP_WAIT_ACTIVE.store(false, Ordering::Release);
            logging!("Core", "Timed out waiting for {} startup worker(s) to stop.", remaining);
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
    let _gate = STARTUP_WORKER_GATE.lock().unwrap();
    reap_finished_startup_workers();
    if STOP_WAIT_ACTIVE.load(Ordering::Acquire) || has_active_startup_worker() {
        logging!("Core", "Refusing to start host while a previous startup worker is still stopping.");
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
        "track host startup worker",
    )
    replace_once(
        api_path,
        """        scaffolding::start_host(room, port, player, capture, receiver.recv().unwrap())
    });
}""",
        """        scaffolding::start_host(room, port, player, capture, receiver.recv().unwrap())
    });
    STARTUP_WORKERS.lock().unwrap().push(worker);
}""",
        "register host startup worker",
    )
    replace_once(
        api_path,
        """pub fn set_guesting(room: Room, player: Option<String>, public_nodes: Vec<String>) -> bool {
    let capture = {""",
        """pub fn set_guesting(room: Room, player: Option<String>, public_nodes: Vec<String>) -> bool {
    let _gate = STARTUP_WORKER_GATE.lock().unwrap();
    reap_finished_startup_workers();
    if STOP_WAIT_ACTIVE.load(Ordering::Acquire) || has_active_startup_worker() {
        logging!("Core", "Refusing to start guest while a previous startup worker is still stopping.");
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
        "track guest startup worker",
    )
    replace_once(
        api_path,
        """        scaffolding::start_guest(room, player, capture, public_nodes)
    });

    true
}""",
        """        scaffolding::start_guest(room, player, capture, public_nodes)
    });
    STARTUP_WORKERS.lock().unwrap().push(worker);

    true
}""",
        "register guest startup worker",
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

    for path, markers in (
        (api_path, ("pub fn stop_and_wait(timeout_ms: u64) -> bool", "STOP_WAIT_ACTIVE.store(true, Ordering::Release)", "STARTUP_WORKERS.lock().unwrap().push(worker)")),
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
