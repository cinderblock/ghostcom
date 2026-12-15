//! The control device (`\\.\GCOMControl`).
//!
//! Management operations that are not tied to a single port: querying
//! the driver, listing ports, and creating/destroying them.
//!
//! ```no_run
//! # fn main() -> Result<(), ghostcom::Error> {
//! let control = ghostcom::Control::open()?;
//! let v = control.version()?;
//! println!("driver {}.{}.{}", v.major, v.minor, v.patch);
//! for port in control.list_ports()? {
//!     println!("COM{} (companion {})", port.port_number, port.companion_index);
//! }
//! # Ok(())
//! # }
//! ```

use std::mem;

use crate::error::{Error, Result};
use crate::ioctl::{
    IOCTL_GCOM_CREATE_PORT, IOCTL_GCOM_DESTROY_PORT, IOCTL_GCOM_GET_VERSION, IOCTL_GCOM_LIST_PORTS,
};
use crate::sys::Device;
use crate::wire::{
    GcomCreatePortRequest, GcomCreatePortResponse, GcomDestroyPortRequest, GcomListPortsHeader,
    GcomPortInfo, GcomVersionInfo,
};

/// The driver's hard cap on simultaneous ports (`GCOM_MAX_PORTS` in
/// `driver/windows/src/driver.h`). Used to size the list buffer — the
/// driver truncates rather than telling us how much room it needs.
pub const MAX_PORTS: usize = 64;

/// An open connection to the driver's control device.
#[derive(Debug)]
pub struct Control {
    device: Device,
}

impl Control {
    /// Open the control device.
    ///
    /// Fails if the driver is not installed, or if another process
    /// currently holds the control device open.
    pub fn open() -> Result<Self> {
        Ok(Self {
            device: Device::open_control()?,
        })
    }

    /// Whether the control device can be opened at all.
    ///
    /// Cheaper to reason about than matching on [`Control::open`]'s
    /// error when all you want is a yes/no.
    pub fn is_driver_available() -> bool {
        Self::open().is_ok()
    }

    /// Query the driver's version and protocol information.
    pub fn version(&self) -> Result<GcomVersionInfo> {
        let mut info = GcomVersionInfo::default();
        let size = mem::size_of::<GcomVersionInfo>();

        // SAFETY: GcomVersionInfo is #[repr(C)] and plain-old-data, so
        // viewing it as a byte buffer for the driver to fill is sound.
        let out =
            unsafe { std::slice::from_raw_parts_mut(&mut info as *mut _ as *mut u8, size) };

        let got = self.device.ioctl(IOCTL_GCOM_GET_VERSION, &[], out)? as usize;
        if got < size {
            return Err(Error::ShortResponse {
                what: "version",
                got,
                expected: size,
            });
        }
        Ok(info)
    }

    /// Verify the driver speaks a protocol major version this crate
    /// understands.
    ///
    /// Major versions are incompatible by definition, so callers should
    /// run this once after opening rather than discovering a layout
    /// mismatch as garbled struct fields later.
    pub fn check_protocol(&self) -> Result<GcomVersionInfo> {
        let info = self.version()?;
        if info.protocol_major != crate::wire::GCOM_PROTOCOL_VERSION_MAJOR {
            return Err(Error::ProtocolMismatch {
                driver: info.protocol_major,
                expected: crate::wire::GCOM_PROTOCOL_VERSION_MAJOR,
            });
        }
        Ok(info)
    }

    /// List every virtual port the driver currently has.
    pub fn list_ports(&self) -> Result<Vec<GcomPortInfo>> {
        let header_size = mem::size_of::<GcomListPortsHeader>();
        let entry_size = mem::size_of::<GcomPortInfo>();
        let mut buffer = vec![0u8; header_size + MAX_PORTS * entry_size];

        let got = self.device.ioctl(IOCTL_GCOM_LIST_PORTS, &[], &mut buffer)? as usize;
        if got < header_size {
            // No header means no ports rather than an error — the
            // driver returns an empty payload when its table is empty.
            return Ok(Vec::new());
        }

        // SAFETY: buffer is at least header_size bytes and correctly
        // aligned (Vec<u8> from the global allocator satisfies the
        // 4-byte alignment these #[repr(C)] structs need).
        let header: GcomListPortsHeader =
            unsafe { std::ptr::read_unaligned(buffer.as_ptr() as *const GcomListPortsHeader) };

        // Trust the smaller of what the header claims and what actually
        // arrived; a malformed count must not read past the buffer.
        let by_bytes = got.saturating_sub(header_size) / entry_size;
        let count = (header.count as usize).min(by_bytes).min(MAX_PORTS);

        let mut ports = Vec::with_capacity(count);
        for i in 0..count {
            let offset = header_size + i * entry_size;
            // SAFETY: offset + entry_size <= got <= buffer.len().
            let entry: GcomPortInfo = unsafe {
                std::ptr::read_unaligned(buffer.as_ptr().add(offset) as *const GcomPortInfo)
            };
            ports.push(entry);
        }
        Ok(ports)
    }

    /// Create a virtual COM port.
    ///
    /// `port_number` of 0 asks the driver to auto-assign the lowest
    /// free number.
    pub fn create_port(&self, port_number: u32) -> Result<GcomCreatePortResponse> {
        // No GCOM_CREATE_FLAG_OWNED_BY_HANDLE: `ghostcom create` relies on
        // the port outliving this process.
        let request = GcomCreatePortRequest {
            port_number,
            flags: 0,
        };
        let mut response = GcomCreatePortResponse::default();

        let in_size = mem::size_of::<GcomCreatePortRequest>();
        let out_size = mem::size_of::<GcomCreatePortResponse>();

        // SAFETY: both are #[repr(C)] plain-old-data.
        let input =
            unsafe { std::slice::from_raw_parts(&request as *const _ as *const u8, in_size) };
        let output = unsafe {
            std::slice::from_raw_parts_mut(&mut response as *mut _ as *mut u8, out_size)
        };

        let got = self.device.ioctl(IOCTL_GCOM_CREATE_PORT, input, output)? as usize;
        if got < out_size {
            return Err(Error::ShortResponse {
                what: "create-port",
                got,
                expected: out_size,
            });
        }
        Ok(response)
    }

    /// Destroy a virtual COM port by its companion index.
    pub fn destroy_port(&self, companion_index: u32) -> Result<()> {
        let request = GcomDestroyPortRequest { companion_index };
        let in_size = mem::size_of::<GcomDestroyPortRequest>();

        // SAFETY: #[repr(C)] plain-old-data.
        let input =
            unsafe { std::slice::from_raw_parts(&request as *const _ as *const u8, in_size) };

        self.device
            .ioctl(IOCTL_GCOM_DESTROY_PORT, input, &mut [])?;
        Ok(())
    }
}
