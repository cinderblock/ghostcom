package ghostcom

import "fmt"

// Decoding helpers for signal state.
//
// The wire structures are deliberately raw mirrors of the driver's.
// These turn them into something printable without changing them.

// Fixed order, not bit order, so output is stable and diffable.
var changedFlags = []struct {
	bit  uint32
	name string
}{
	{ChangedBaud, "baud"},
	{ChangedLineCtrl, "line-ctrl"},
	{ChangedDtr, "dtr"},
	{ChangedRts, "rts"},
	{ChangedBreak, "break"},
	{ChangedHandflow, "handflow"},
	{ChangedChars, "chars"},
	{ChangedWaitMask, "wait-mask"},
	{ChangedComOpen, "com-open"},
	{ChangedComClose, "com-close"},
}

// ChangedNames lists every ChangedXxx flag set in mask, as short names.
//
// Note the driver's mask is approximate: one SetCommState from the COM
// side produces several notifications, and a parity change can arrive
// flagged "baud". The full snapshot in each record is the reliable part.
func ChangedNames(mask uint32) []string {
	names := make([]string, 0, len(changedFlags))
	for _, f := range changedFlags {
		if mask&f.bit != 0 {
			names = append(names, f.name)
		}
	}
	return names
}

// ParityName gives the human name for a parity code.
func ParityName(v uint8) string {
	switch v {
	case 0:
		return "none"
	case 1:
		return "odd"
	case 2:
		return "even"
	case 3:
		return "mark"
	case 4:
		return "space"
	}
	return "?"
}

// StopBitsName gives the human name for a stop-bits code.
func StopBitsName(v uint8) string {
	switch v {
	case 0:
		return "1"
	case 1:
		return "1.5"
	case 2:
		return "2"
	}
	return "?"
}

func boolBit(v uint32) int {
	if v != 0 {
		return 1
	}
	return 0
}

// Summary renders a one-line description of a snapshot, for humans.
func (s *SignalState) Summary() string {
	changed := "-"
	if names := ChangedNames(s.ChangedMask); len(names) > 0 {
		changed = joinComma(names)
	}
	parity := ParityName(s.Parity)
	return fmt.Sprintf("#%d [%s] %d %d%s%s dtr=%d rts=%d break=%d",
		s.SequenceNumber, changed, s.BaudRate,
		s.DataBits, parity[:1], StopBitsName(s.StopBits),
		boolBit(s.DtrState), boolBit(s.RtsState), boolBit(s.BreakState))
}

func joinComma(parts []string) string {
	out := ""
	for i, p := range parts {
		if i > 0 {
			out += ","
		}
		out += p
	}
	return out
}
