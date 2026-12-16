//go:build windows

package ghostcom

import (
	"fmt"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// Removing the PnP devnode a destroyed port leaves behind.
//
// When a port is destroyed the driver reports its child PDO missing, and
// PnP removes the device. But a removed device is only non-present: its
// devnode (the Enum\GCOM\COMPORT\... key) stays, and so does the COM
// number msports claimed for it in the COM Name Arbiter database (ComDB).
// For a virtual port that will never come back, that burns one of ComDB's
// 256 numbers per distinct port number ever used.
//
// The kernel has no supported way to uninstall a devnode, so this is done
// in user mode, with the call Device Manager's "Uninstall device" and
// `pnputil /remove-device` use: DiUninstallDevice. It runs the Ports class
// installer's DIF_REMOVE, which releases the ComDB claim. Not
// CM_Uninstall_DevNode: that skips the class installer, so the claim would
// survive.
//
// A port of the Node addon's platform/windows/devnode.rs; keep the two in
// step. Needs administrator rights, which destroying a port already
// requires (the control device's ACL).

const (
	// How long to let PnP finish removing the device the driver just
	// reported missing, before uninstalling it regardless (DiUninstallDevice
	// removes a present device too, it just has more to do).
	removalWait = 3 * time.Second
	// How long to let a pending install (the Ports class installer claiming
	// the COM number) finish, so the uninstall does not race it.
	installWaitMs = 10_000

	digcfAllClasses   = 0x00000004
	errorNoMoreItems  = 259
	crSuccess         = 0
	invalidHandleUint = ^uintptr(0)
)

// spDevinfoData is SP_DEVINFO_DATA: 32 bytes on 64-bit, 28 on 32-bit.
type spDevinfoData struct {
	cbSize    uint32
	classGUID [16]byte
	devInst   uint32
	reserved  uintptr
}

var procGetSystemDirectoryW = kernel32.NewProc("GetSystemDirectoryW")

// The setup and configuration-manager entry points, loaded on first use
// by absolute System32 path: unlike kernel32, newdev.dll is not a
// KnownDLL, and syscall.NewLazyDLL with a bare name would search the
// application directory and PATH first.
var devnodeAPI struct {
	once sync.Once
	err  error

	getClassDevs, enumDeviceInfo, getInstanceID, destroyInfoList *syscall.LazyProc
	getDevNodeStatus, waitNoPendingInstalls                      *syscall.LazyProc
	uninstallDevice                                              *syscall.LazyProc
}

func systemDirectory() (string, error) {
	buf := make([]uint16, syscall.MAX_PATH)
	n, _, err := procGetSystemDirectoryW.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 || int(n) > len(buf) {
		return "", fmt.Errorf("GetSystemDirectoryW: %w", err)
	}
	return syscall.UTF16ToString(buf[:n]), nil
}

func loadDevnodeAPI() error {
	api := &devnodeAPI
	api.once.Do(func() {
		dir, err := systemDirectory()
		if err != nil {
			api.err = err
			return
		}
		setupapi := syscall.NewLazyDLL(dir + `\setupapi.dll`)
		cfgmgr32 := syscall.NewLazyDLL(dir + `\cfgmgr32.dll`)
		newdev := syscall.NewLazyDLL(dir + `\newdev.dll`)

		api.getClassDevs = setupapi.NewProc("SetupDiGetClassDevsW")
		api.enumDeviceInfo = setupapi.NewProc("SetupDiEnumDeviceInfo")
		api.getInstanceID = setupapi.NewProc("SetupDiGetDeviceInstanceIdW")
		api.destroyInfoList = setupapi.NewProc("SetupDiDestroyDeviceInfoList")
		api.getDevNodeStatus = cfgmgr32.NewProc("CM_Get_DevNode_Status")
		api.waitNoPendingInstalls = cfgmgr32.NewProc("CMP_WaitNoPendingInstallEvents")
		api.uninstallDevice = newdev.NewProc("DiUninstallDevice")

		// Find now, so a missing entry point is an error, not a panic in Call.
		for _, p := range []*syscall.LazyProc{
			api.getClassDevs, api.enumDeviceInfo, api.getInstanceID, api.destroyInfoList,
			api.getDevNodeStatus, api.waitNoPendingInstalls, api.uninstallDevice,
		} {
			if err := p.Find(); err != nil {
				api.err = err
				return
			}
		}
	})
	return api.err
}

// instancePortNumber extracts the port number from a GCOM\COMPORT instance
// ID. The driver gives each port's PDO the port number as its instance ID
// (driver.c, WdfPdoInitAssignInstanceID); PnP may prefix it with the
// parent's ID (GCOM\COMPORT\1&431A56F&1&30), so take the last
// &-separated field of the last path component.
func instancePortNumber(instanceID string) (uint32, bool) {
	leaf := instanceID[strings.LastIndexByte(instanceID, '\\')+1:]
	leaf = leaf[strings.LastIndexByte(leaf, '&')+1:]
	n, err := strconv.ParseUint(leaf, 10, 32)
	return uint32(n), err == nil
}

func instanceID(set uintptr, data *spDevinfoData) (string, bool) {
	buf := make([]uint16, 512)
	var needed uint32
	r, _, _ := devnodeAPI.getInstanceID.Call(
		set,
		uintptr(unsafe.Pointer(data)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		uintptr(unsafe.Pointer(&needed)),
	)
	if r == 0 {
		return "", false
	}
	return syscall.UTF16ToString(buf), true
}

func isPresent(devInst uint32) bool {
	var status, problem uint32
	r, _, _ := devnodeAPI.getDevNodeStatus.Call(
		uintptr(unsafe.Pointer(&status)),
		uintptr(unsafe.Pointer(&problem)),
		uintptr(devInst),
		0,
	)
	return r == crSuccess
}

// removePortDevice uninstalls every GCOM\COMPORT devnode for portNumber.
// Finding none is success: PnP may never have enumerated a port destroyed
// right after it was created.
func removePortDevice(portNumber uint32) error {
	fail := func(step string, err error) error {
		return &DeviceRecordError{PortNumber: portNumber, Step: step, Err: err}
	}
	if err := loadDevnodeAPI(); err != nil {
		return fail("loading the setup API", err)
	}
	api := &devnodeAPI

	enumerator, err := syscall.UTF16PtrFromString("GCOM")
	if err != nil {
		return fail("SetupDiGetClassDevs(GCOM)", err)
	}
	set, _, callErr := api.getClassDevs.Call(0, uintptr(unsafe.Pointer(enumerator)), 0, digcfAllClasses)
	if set == 0 || set == invalidHandleUint {
		return fail("SetupDiGetClassDevs(GCOM)", callErr)
	}
	defer api.destroyInfoList.Call(set)

	type match struct {
		id   string
		data spDevinfoData
	}
	var matches []match
	for index := uint32(0); ; index++ {
		var data spDevinfoData
		data.cbSize = uint32(unsafe.Sizeof(data))
		r, _, callErr := api.enumDeviceInfo.Call(set, uintptr(index), uintptr(unsafe.Pointer(&data)))
		if r == 0 {
			if errno, ok := callErr.(syscall.Errno); ok && errno == errorNoMoreItems {
				break
			}
			return fail("SetupDiEnumDeviceInfo", callErr)
		}
		id, ok := instanceID(set, &data)
		if !ok {
			continue
		}
		if n, ok := instancePortNumber(id); ok && n == portNumber {
			matches = append(matches, match{id, data})
		}
	}
	if len(matches) == 0 {
		return nil
	}

	deadline := time.Now().Add(removalWait)
	for time.Now().Before(deadline) {
		present := false
		for _, m := range matches {
			if isPresent(m.data.devInst) {
				present = true
				break
			}
		}
		if !present {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	api.waitNoPendingInstalls.Call(installWaitMs)

	for i := range matches {
		m := &matches[i]
		r, _, callErr := api.uninstallDevice.Call(0, set, uintptr(unsafe.Pointer(&m.data)), 0, 0)
		if r == 0 {
			return fail(fmt.Sprintf("DiUninstallDevice(%s)", m.id), callErr)
		}
	}
	return nil
}
