//! Driver-backed integration tests: they create real virtual ports.
//!
//! They need the GhostCOM driver installed and loaded, so every test is
//! `#[ignore]`d and a plain `cargo test` skips them. CI runs them in the
//! blackhole throwaway VM (`.github/workflows/ci.yml`, `driver-tests`):
//!
//!     cargo test --test driver -- --ignored --test-threads=1
//!
//! Don't run them on a workstation: every create/destroy cycle leaves a
//! phantom devnode behind (ISSUES.md, "Destroying a port leaves its PnP
//! devnode and ComDB claim behind").
//!
//! The scenario matches `python/tests/test_driver.py` and
//! `go/driver_test.go`; keep the three in step.

#![cfg(windows)]

use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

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

    let (tx, rx) = mpsc::channel();
    thread::spawn(move || loop {
        match watcher.wait() {
            Ok(Some(s)) if s.changed_mask & GCOM_CHANGED_COM_OPEN != 0 => break tx.send(Ok(s)).unwrap(),
            Ok(Some(_)) => continue,
            Ok(None) => break tx.send(Err("wait cancelled".to_string())).unwrap(),
            Err(e) => break tx.send(Err(e.to_string())).unwrap(),
        }
    });
    // Changes with no pending waiter are lost (ISSUES.md, "Signal changes
    // with no pending waiter are lost"), so let the wait reach the driver.
    thread::sleep(Duration::from_millis(200));

    let _com = tp.open_com();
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
