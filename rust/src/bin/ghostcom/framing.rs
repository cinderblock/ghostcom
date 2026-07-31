//! Output framing for the CLI.
//!
//! Raw passthrough is the default and deliberately adds nothing. The
//! other formats exist so that signal changes can travel *with* the
//! data on one stream, instead of forcing the consumer to correlate
//! two channels or to interpret in-band escape sequences.
//!
//! All sinks are used from more than one thread (the port reader and
//! the signal watcher both emit), so the caller wraps one in a mutex
//! and each `emit` writes a whole record while holding it. Records
//! therefore never interleave.

use std::io::{self, Write};

use clap::ValueEnum;
use ghostcom::signals;
use ghostcom::wire::GcomSignalState;

/// One thing worth reporting.
pub enum Record<'a> {
    /// Bytes that arrived from the COM side.
    Data(&'a [u8]),
    /// A serial configuration change.
    Signal(&'a GcomSignalState),
}

/// How to render records on stdout.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum Format {
    /// Byte-for-byte passthrough. Data only; nothing is added.
    Raw,
    /// Length-prefixed binary records: `[u8 kind][u32-le len][payload]`.
    Framed,
    /// Newline-delimited JSON, one object per record.
    Json,
}

/// Record kind byte used by [`Format::Framed`].
pub mod kind {
    /// Payload is raw bytes from the port.
    pub const DATA: u8 = 0x01;
    /// Payload is a `GcomSignalState` exactly as the driver sent it.
    pub const SIGNAL: u8 = 0x02;
}

/// Somewhere records go.
pub trait Sink: Send {
    /// Write one complete record.
    fn emit(&mut self, rec: Record<'_>) -> io::Result<()>;
}

/// Build the sink for a format, writing to stdout.
pub fn sink_for(format: Format) -> Box<dyn Sink> {
    match format {
        Format::Raw => Box::new(RawSink),
        Format::Framed => Box::new(FramedSink),
        Format::Json => Box::new(JsonSink),
    }
}

// ── raw ───────────────────────────────────────────────────────

struct RawSink;

impl Sink for RawSink {
    fn emit(&mut self, rec: Record<'_>) -> io::Result<()> {
        match rec {
            Record::Data(bytes) => {
                let stdout = io::stdout();
                let mut lock = stdout.lock();
                lock.write_all(bytes)?;
                // Unbuffered: a passthrough that batches is useless for
                // watching an interactive protocol.
                lock.flush()
            }
            // Signals never touch stdout in raw mode — that is the
            // whole point of raw. The CLI reports them on stderr
            // instead when asked.
            Record::Signal(_) => Ok(()),
        }
    }
}

// ── framed ────────────────────────────────────────────────────

struct FramedSink;

impl FramedSink {
    fn write_record(kind: u8, payload: &[u8]) -> io::Result<()> {
        let stdout = io::stdout();
        let mut lock = stdout.lock();
        lock.write_all(&[kind])?;
        lock.write_all(&(payload.len() as u32).to_le_bytes())?;
        lock.write_all(payload)?;
        lock.flush()
    }
}

impl Sink for FramedSink {
    fn emit(&mut self, rec: Record<'_>) -> io::Result<()> {
        match rec {
            Record::Data(bytes) => Self::write_record(kind::DATA, bytes),
            Record::Signal(state) => {
                // Ship the struct verbatim. A consumer that already has
                // the protocol definitions can cast it; one that does
                // not should be using --format json.
                let size = std::mem::size_of::<GcomSignalState>();
                // SAFETY: #[repr(C)] plain-old-data, read-only view.
                let bytes = unsafe {
                    std::slice::from_raw_parts(state as *const _ as *const u8, size)
                };
                Self::write_record(kind::SIGNAL, bytes)
            }
        }
    }
}

// ── json ──────────────────────────────────────────────────────

struct JsonSink;

impl Sink for JsonSink {
    fn emit(&mut self, rec: Record<'_>) -> io::Result<()> {
        // Hand-rolled rather than pulling in serde_json: every field is
        // a number or a fixed identifier we control, and data is hex,
        // so nothing here needs string escaping.
        let line = match rec {
            Record::Data(bytes) => {
                let mut hex = String::with_capacity(bytes.len() * 2);
                for b in bytes {
                    use std::fmt::Write as _;
                    let _ = write!(hex, "{b:02x}");
                }
                format!(r#"{{"t":"data","len":{},"hex":"{hex}"}}"#, bytes.len())
            }
            Record::Signal(s) => {
                let changed: Vec<String> = signals::changed_names(s.changed_mask)
                    .into_iter()
                    .map(|n| format!("\"{n}\""))
                    .collect();
                format!(
                    r#"{{"t":"signal","seq":{seq},"changed":[{changed}],"baud":{baud},"dataBits":{bits},"parity":"{parity}","stopBits":"{stop}","dtr":{dtr},"rts":{rts},"break":{brk},"waitMask":{wait}}}"#,
                    seq = s.sequence_number,
                    changed = changed.join(","),
                    baud = s.baud_rate,
                    bits = s.data_bits,
                    parity = signals::parity_name(s.parity),
                    stop = signals::stop_bits_name(s.stop_bits),
                    dtr = s.dtr_state != 0,
                    rts = s.rts_state != 0,
                    brk = s.break_state != 0,
                    wait = s.wait_mask,
                )
            }
        };

        let stdout = io::stdout();
        let mut lock = stdout.lock();
        lock.write_all(line.as_bytes())?;
        lock.write_all(b"\n")?;
        lock.flush()
    }
}
