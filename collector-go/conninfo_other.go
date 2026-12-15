//go:build !linux

package main

import "net"

// tcpInfoFields: TCP_INFO is Linux-only; elsewhere no "tcp" records are written.
func tcpInfoFields(net.Conn) map[string]any { return nil }
