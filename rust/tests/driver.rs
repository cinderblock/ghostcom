//! Driver-backed integration tests: they create real virtual ports.
//!
//! They need the GhostCOM driver installed and loaded, so every test is
//! `#[ignore]`d and a plain `cargo test` skips them. CI runs them in the
//! blackhole throwaway VM (`.github/workflows/ci.yml`, `driver-tests`):
//!
//!     cargo test --test driver -- --ignored --test-threads=1
//!
//! Don't run them on a workstation: they create and uninstall real
//! devices, kill child processes and need administrator rights, and the
//! driver only ever runs in the CI VM.
//!
//! The scenario matches `python/tests/test_driver.py` and
//! `go/driver_test.go`; keep the three in step. The devnode-cleanup and
//! process-exit cases mirror `node/tests/devnode-cleanup.test.ts` and
//! `node/tests/process-exit.test.ts`.

#![cfg(windows)]

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use ghostcom::wire::{GCOM_CHANGED_COM_OPEN, GCOM_PROTOCOL_VERSION_MAJOR};
use ghostcom::{Control, Port};

const TIMEOUT: Duration = Duration::from_secs(5);

/// A created port, destroyed on drop so a failing assertion doesn't leak it.
struct TestPort {
    control: Control,
    port_number: u32,
    companion_index: u32,
}

impl TestPort {
    fn create() -> Self {
        let control = Control::open().expect("open the control device (is the driver installed?)");
        let created = control.create_port(0).expect("create a port");
        TestPort {
            control,
            port_number: created.port_number,
            companion_index: created.companion_index,
        }
    }

    fn open_companion(&self) -> Port {
        Port::open(self.companion_index, self.port_number).expect("open the companion")
    }

    /// Opens `\\.\COM<N>` the way an ordinary application would.
    fn open_com(&self) -> File {
        OpenOptions::new()
            .read(true)
            .write(true)
            .open(format!(r"\\.\COM{}", self.port_number))
            .unwrap_or_else(|e| panic!("open COM{}: {e}", self.port_number))
    }
}

impl Drop for TestPort {
    fn drop(&mut self) {
        // Don't panic while already panicking: report and move on.
        if let Err(e) = self.control.destroy_port(self.companion_index) {
            eprintln!("destroy companion {}: {e}", self.companion_index);
        }
    }
}

/// Runs `f` on a thread and fails the test if it doesn't finish in time,
/// so a driver that never completes a request fails instead of hanging CI.
fn within<T: Send + 'static>(what: &str, f: impl FnOnce() -> T + Send + 'static) -> T {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(TIMEOUT)
        .unwrap_or_else(|_| panic!("{what} did not finish within {TIMEOUT:?}"))
}

#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn protocol_matches() {
    let control = Control::open().expect("open the control device");
    let v = control.check_protocol().expect("check the protocol");
    assert_eq!(v.protocol_major, GCOM_PROTOCOL_VERSION_MAJOR);
}

#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn create_list_destroy() {
    let control = Control::open().expect("open the control device");
    let created = control.create_port(0).expect("create a port");
    let listed = |c: &Control| {
        c.list_ports()
            .expect("list ports")
            .iter()
            .any(|p| p.companion_index == created.companion_index && p.port_number == created.port_number)
    };
    assert!(listed(&control), "the new port is listed");

    control.destroy_port(created.companion_index).expect("destroy the port");
    assert!(!listed(&control), "the destroyed port is no longer listed");
}

#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn companion_to_com() {
    let tp = TestPort::create();
    let port = tp.open_companion();
    let mut com = tp.open_com();

    const MSG: &[u8] = b"companion->COM from rust";
    port.writer().unwrap().write_all(MSG).expect("companion write");

    // With a fresh handle's all-zero COMMTIMEOUTS, GhostCOM returns on the
    // first data rather than the full count (ISSUES.md); read_exact loops.
    let got = within("COM read", move || {
        let mut buf = vec![0u8; MSG.len()];
        com.read_exact(&mut buf).map(|_| buf)
    })
    .expect("COM read");
    assert_eq!(got, MSG);
}

#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn com_to_companion() {
    let tp = TestPort::create();
    let port = tp.open_companion();
    let mut com = tp.open_com();

    const MSG: &[u8] = b"COM->companion from rust";
    com.write_all(MSG).expect("COM write");

    let mut reader = port.reader().unwrap();
    let got = within("companion read", move || {
        let mut got = Vec::new();
        let mut buf = [0u8; 256];
        while got.len() < MSG.len() {
            let n = reader.read(&mut buf).expect("companion read");
            assert!(n > 0, "companion read hit end-of-stream after {} bytes", got.len());
            got.extend_from_slice(&buf[..n]);
        }
        got
    });
    assert_eq!(got, MSG);
}

#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn com_open_signal() {
    let tp = TestPort::create();
    let port = tp.open_companion();
    let mut watcher = port.watcher().unwrap();

    // Open the COM side before any wait is pending: the driver latches the
    // change, so the first wait must still report it.
    let _com = tp.open_com();

    let (tx, rx) = mpsc::channel();
    thread::spawn(move || loop {
        match watcher.wait() {
            Ok(Some(s)) if s.changed_mask & GCOM_CHANGED_COM_OPEN != 0 => break tx.send(Ok(s)).unwrap(),
            Ok(Some(_)) => continue,
            Ok(None) => break tx.send(Err("wait cancelled".to_string())).unwrap(),
            Err(e) => break tx.send(Err(e.to_string())).unwrap(),
        }
    });
    let got = rx.recv_timeout(TIMEOUT);
    if got.is_err() {
        // Unblock the watcher thread so the port can be torn down.
        port.cancel_io();
    }
    got.expect("no COM_OPEN signal within the timeout").expect("signal watcher");
}

#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn set_signals_round_trip() {
    let tp = TestPort::create();
    let port = tp.open_companion();

    for (dtr, rts) in [(true, true), (true, false), (false, true), (false, false)] {
        port.set_signals(dtr, rts).expect("set signals");
        let s = port.signals().expect("get signals");
        assert_eq!((s.dtr_state != 0, s.rts_state != 0), (dtr, rts), "set_signals({dtr}, {rts})");
    }
}

// ── Devnode cleanup ─────────────────────────────────────────────

/// Runs a PowerShell script and returns its trimmed stdout. The checks
/// below read PnP and the registry independently of the binding.
fn ps(script: &str) -> String {
    let out = Command::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script])
        .output()
        .expect("run powershell");
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// Port numbers of every `GCOM\COMPORT` devnode, present or not. The driver
/// makes the port number the PDO's instance ID; PnP may prefix it.
fn devnode_ports() -> Vec<u32> {
    ps(r"Get-PnpDevice -ErrorAction SilentlyContinue |
           Where-Object { $_.InstanceId -like 'GCOM\COMPORT\*' } |
           ForEach-Object { $_.InstanceId }")
    .lines()
    .filter_map(|id| id.rsplit('\\').next()?.rsplit('&').next()?.trim().parse().ok())
    .collect()
}

/// Is COM<n> installed in the Ports class (which is what claims its number)?
fn installed_in_ports(n: u32) -> bool {
    ps(&format!(
        r"Get-PnpDevice -Class Ports -Status OK -ErrorAction SilentlyContinue |
            Where-Object {{ $_.FriendlyName -match '\(COM{n}\)' }} |
            ForEach-Object {{ 'OK' }}"
    ))
    .contains("OK")
}

/// Is COM<n> claimed in the COM Name Arbiter database?
fn comdb_claims(n: u32) -> bool {
    let bytes: Vec<u8> = ps(
        r"(Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\COM Name Arbiter' -Name ComDB).ComDB -join ','",
    )
    .split(',')
    .filter_map(|b| b.trim().parse().ok())
    .collect();
    let i = (n - 1) as usize;
    bytes.get(i >> 3).is_some_and(|b| (b >> (i & 7)) & 1 == 1)
}

fn wait_for(limit: Duration, mut check: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    loop {
        if check() {
            return true;
        }
        if Instant::now() > deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(500));
    }
}

/// Destroys a port on drop unless disarmed, so a failing assertion doesn't
/// leak it.
struct Cleanup(Option<u32>);

impl Drop for Cleanup {
    fn drop(&mut self) {
        if let Some(ci) = self.0 {
            if let Err(e) = Control::open().and_then(|c| c.destroy_port(ci)) {
                eprintln!("destroy companion {ci}: {e}");
            }
        }
    }
}

#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn destroy_removes_devnode_and_comdb_claim() {
    let control = Control::open().expect("open the control device");
    let created = control.create_port(0).expect("create a port");
    let n = created.port_number;
    let mut cleanup = Cleanup(Some(created.companion_index));

    // Let PnP enumerate it and msports install it (that is what claims the
    // COM number), so there is something to leak.
    assert!(wait_for(Duration::from_secs(20), || installed_in_ports(n)), "COM{n} was never installed");
    assert!(devnode_ports().contains(&n), "COM{n} has no devnode");
    assert!(comdb_claims(n), "COM{n} is not claimed in ComDB");

    control.destroy_port(created.companion_index).expect("destroy the port");
    cleanup.0 = None;

    assert!(
        wait_for(Duration::from_secs(5), || !devnode_ports().contains(&n)),
        "COM{n}'s devnode survived destroy"
    );
    assert!(!comdb_claims(n), "COM{n}'s ComDB claim survived destroy");
}

// ── Process exit ────────────────────────────────────────────────

const CHILD_ENV: &str = "GHOSTCOM_TEST_CHILD";
const CHILD_MARK: &str = "GHOSTCOM_TEST_CHILD_PORT";

/// Not a real test: the child process for the process-exit tests, which
/// re-run this binary with only this test selected and `GHOSTCOM_TEST_CHILD`
/// set. It creates a port, opens its companion if asked, reports the
/// companion index, then idles until killed. Without the variable it does
/// nothing.
#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn process_exit_child() {
    let Ok(mode) = std::env::var(CHILD_ENV) else {
        return;
    };
    let control = Control::open().expect("child: open the control device");
    let created = control.create_port(0).expect("child: create a port");
    let _port = (mode == "open").then(|| {
        Port::open(created.companion_index, created.port_number).expect("child: open the companion")
    });
    println!("{CHILD_MARK} {}", created.companion_index);
    std::io::stdout().flush().unwrap();
    loop {
        thread::sleep(Duration::from_secs(3600));
    }
}

/// Runs [`process_exit_child`] in a child process, waits for it to report
/// its port, then kills it (TerminateProcess: no destructors, no destroy).
/// Returns the port's companion index.
fn run_and_kill(open_companion: bool) -> u32 {
    let exe = std::env::current_exe().expect("current test binary");
    let mut child = Command::new(exe)
        .args(["process_exit_child", "--exact", "--ignored", "--nocapture", "--test-threads=1"])
        .env(CHILD_ENV, if open_companion { "open" } else { "create" })
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn the child");

    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            // Not a prefix: libtest prints "test process_exit_child ... "
            // without a newline before the test body runs.
            if let Some(at) = line.find(CHILD_MARK) {
                let _ = tx.send(line[at + CHILD_MARK.len()..].trim().parse::<u32>());
                break;
            }
        }
    });
    let reported = rx.recv_timeout(Duration::from_secs(15));
    let _ = child.kill();
    let _ = child.wait();
    reported
        .expect("child never reported its port")
        .expect("child reported a companion index")
}

fn is_listed(control: &Control, companion_index: u32) -> bool {
    control
        .list_ports()
        .expect("list ports")
        .iter()
        .any(|p| p.companion_index == companion_index)
}

fn wait_gone(control: &Control, companion_index: u32, limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    loop {
        if !is_listed(control, companion_index) {
            return true;
        }
        if Instant::now() > deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn unattached_port_dies_with_its_killed_creator() {
    let control = Control::open().expect("open the control device");
    let ci = run_and_kill(false);
    let _cleanup = Cleanup(Some(ci));
    assert!(
        wait_gone(&control, ci, Duration::from_secs(5)),
        "a port whose companion was never opened outlived its killed creator"
    );
}

#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn attached_port_dies_with_its_killed_owner() {
    let control = Control::open().expect("open the control device");
    let ci = run_and_kill(true);
    let _cleanup = Cleanup(Some(ci));
    assert!(
        wait_gone(&control, ci, Duration::from_secs(5)),
        "a port with an open companion outlived its killed owner"
    );
}

#[test]
#[ignore = "needs the GhostCOM driver; run in the CI VM"]
fn created_port_stays_while_its_process_lives() {
    let control = Control::open().expect("open the control device");
    let created = control.create_port(0).expect("create a port");
    let _cleanup = Cleanup(Some(created.companion_index));
    // Dropping the Control it was created through must not destroy it
    // either.
    drop(control);
    thread::sleep(Duration::from_millis(300));
    let control = Control::open().expect("reopen the control device");
    assert!(
        is_listed(&control, created.companion_index),
        "a port this process created vanished while the process lives"
    );
}
