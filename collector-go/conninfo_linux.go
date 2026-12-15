//go:build linux

package main

import (
	"net"
	"reflect"
	"strings"
	"unsafe"

	"golang.org/x/sys/unix"
)

// tcpInfoFields returns every field of the socket's struct tcp_info that the kernel filled in, named as in
// linux/tcp.h without the tcpi_ prefix (units as the kernel gives them: µs for times, bytes, segments). Nothing is
// chosen in advance; a field an older kernel doesn't fill in is left out. nil if the kernel gives nothing.
func tcpInfoFields(c net.Conn) map[string]any {
	tc, ok := c.(*net.TCPConn)
	if !ok {
		return nil
	}
	raw, err := tc.SyscallConn()
	if err != nil {
		return nil
	}
	var info unix.TCPInfo
	l := uint32(unsafe.Sizeof(info))
	got := false
	if raw.Control(func(fd uintptr) {
		_, _, e := unix.Syscall6(unix.SYS_GETSOCKOPT, fd, unix.IPPROTO_TCP, unix.TCP_INFO,
			uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&l)), 0)
		got = e == 0
	}) != nil || !got {
		return nil
	}
	return tcpInfoMap(&info, int(l))
}

// tcpInfoMap turns the first n bytes of a tcp_info into a map. The two bytes after tcpi_options are bit fields
// that unix.TCPInfo leaves as padding: tcpi_snd_wscale:4, tcpi_rcv_wscale:4 (the window scales the pool and we
// announced), then tcpi_delivery_rate_app_limited:1, tcpi_fastopen_client_fail:2.
func tcpInfoMap(info *unix.TCPInfo, n int) map[string]any {
	out := map[string]any{"len": n}
	v := reflect.ValueOf(info).Elem()
	t := v.Type()
	for i := range t.NumField() {
		f := t.Field(i)
		if f.Name == "_" || int(f.Offset+f.Type.Size()) > n {
			continue
		}
		out[strings.ToLower(f.Name)] = v.Field(i).Interface()
	}
	if n >= 8 {
		b := (*[8]byte)(unsafe.Pointer(info))
		out["snd_wscale"] = b[6] & 0x0f
		out["rcv_wscale"] = b[6] >> 4
		out["delivery_rate_app_limited"] = b[7] & 1
		out["fastopen_client_fail"] = (b[7] >> 1) & 3
	}
	return out
}
