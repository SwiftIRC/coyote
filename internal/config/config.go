// Package config holds process configuration for coyote.
package config

import (
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strconv"
	"strings"
)

type Config struct {
	Addr       string // HTTP listen address
	PublicIP   string // advertised ICE address (used by the media plane in Plan 2)
	// Media UDP ports. A range gives each PeerConnection its own port from it; setting
	// both ends to the same port (or -udp-port) puts every peer on that one port via
	// a UDP mux. Clients learn the port from the SFU's ICE candidates, so they need
	// no configuration either way. 0/0 = any ephemeral port (tests).
	UDPPortMin int
	UDPPortMax int
	Secret     string // shared HMAC secret; empty disables channel-room features
	AdhocRooms bool   // allow non-IRC rooms created by first join
	TLSCert    string // optional built-in TLS
	TLSKey     string
	TrustProxy bool // trust X-Forwarded-For (only enable behind a trusted reverse proxy)
	// Mobile app links (Universal Links / Android App Links). Each .well-known
	// document is served only when its settings are present.
	AppleAppID        string   // "<TEAMID>.<bundle id>"
	AndroidPackage    string   // applicationId
	AndroidCertSHA256 []string // signing-cert SHA-256 fingerprints, "AA:BB:..." form
	// Embedded TURN relay — the fallback media path for a client that cannot reach the
	// SFU's UDP ports directly (a browser restricted to proxied traffic by a VPN or
	// privacy extension or a policy, a UDP-hostile network). TURNAddr is the plain-TCP
	// listen address; TLS is expected to be terminated in front of it (Traefik on
	// :443). TURNURLs are the URLs clients are told to use, e.g.
	// "turns:turn.example.com:443?transport=tcp". Both empty = no relay.
	TURNAddr string
	TURNURLs []string
	// Minimum level the process logs at. The media plane reports per-peer signaling
	// failures — an offer or answer that would not apply, a candidate rejected — at
	// debug, because they are per-frame chatter on a healthy server and a flood on a
	// flapping one. They are also the only evidence of a peer whose forwards are
	// announced but never bound, which presents as a participant nobody can see or
	// hear while everything else looks connected. Without a way to raise the level in
	// place, diagnosing that costs a redeploy.
	LogLevel slog.Level
}

// Load parses configuration: flags (highest precedence), then env via
// getenv (WVC_*), then defaults. getenv is injected for testability.
func Load(args []string, getenv func(string) string) (Config, error) {
	str := func(key, fallback string) string {
		if v := getenv(key); v != "" {
			return v
		}
		return fallback
	}
	boolean := func(key string, fallback bool) bool {
		if v := getenv(key); v != "" {
			b, err := strconv.ParseBool(v)
			if err == nil {
				return b
			}
		}
		return fallback
	}
	integer := func(key string, fallback int) int {
		if v := getenv(key); v != "" {
			n, err := strconv.Atoi(v)
			if err == nil {
				return n
			}
		}
		return fallback
	}

	fs := flag.NewFlagSet("coyote", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var cfg Config
	fs.StringVar(&cfg.Addr, "addr", str("WVC_ADDR", ":8080"), "HTTP listen address")
	fs.StringVar(&cfg.PublicIP, "public-ip", str("WVC_PUBLIC_IP", ""), "advertised ICE address")
	fs.IntVar(&cfg.UDPPortMin, "udp-min", integer("WVC_UDP_MIN", 50000), "media UDP port range start")
	fs.IntVar(&cfg.UDPPortMax, "udp-max", integer("WVC_UDP_MAX", 50199), "media UDP port range end")
	udpPort := fs.Int("udp-port", integer("WVC_UDP_PORT", 0), "single media UDP port shared by all peers (overrides -udp-min/-udp-max)")
	fs.StringVar(&cfg.Secret, "secret", str("WVC_SECRET", ""), "shared HMAC secret for tokens and provisioning")
	fs.BoolVar(&cfg.AdhocRooms, "adhoc", boolean("WVC_ADHOC", true), "allow ad-hoc (non-IRC) rooms")
	fs.StringVar(&cfg.TLSCert, "tls-cert", str("WVC_TLS_CERT", ""), "TLS certificate file (optional)")
	fs.StringVar(&cfg.TLSKey, "tls-key", str("WVC_TLS_KEY", ""), "TLS key file (optional)")
	fs.BoolVar(&cfg.TrustProxy, "trust-proxy", boolean("WVC_TRUST_PROXY", false), "trust X-Forwarded-For (enable only behind a trusted reverse proxy)")
	fs.StringVar(&cfg.AppleAppID, "apple-app-id", str("WVC_APPLE_APP_ID", ""), "iOS app id <TEAMID>.<bundle> for Universal Links (empty = no AASA)")
	fs.StringVar(&cfg.AndroidPackage, "android-package", str("WVC_ANDROID_PACKAGE", ""), "Android applicationId for App Links (empty = no assetlinks)")
	androidCerts := fs.String("android-cert-sha256", str("WVC_ANDROID_CERT_SHA256", ""), "comma-separated Android signing-cert SHA-256 fingerprints")
	logLevel := fs.String("log-level", str("WVC_LOG_LEVEL", "info"), "log verbosity: debug, info, warn, error")
	fs.StringVar(&cfg.TURNAddr, "turn-addr", str("WVC_TURN_ADDR", ""), "embedded TURN relay TCP listen address (empty = no relay)")
	turnURLs := fs.String("turn-urls", str("WVC_TURN_URLS", ""), "comma-separated TURN URLs advertised to clients, e.g. turns:turn.example.com:443?transport=tcp")
	if err := fs.Parse(args); err != nil {
		return Config{}, err
	}
	if *udpPort != 0 {
		cfg.UDPPortMin, cfg.UDPPortMax = *udpPort, *udpPort
	}
	for _, p := range []int{cfg.UDPPortMin, cfg.UDPPortMax} {
		if p < 0 || p > 65535 {
			return Config{}, fmt.Errorf("udp port %d out of range", p)
		}
	}
	cfg.AndroidCertSHA256 = splitList(*androidCerts)
	cfg.TURNURLs = splitList(*turnURLs)
	// Half a TURN config is always a mistake, and each half fails quietly: a listener
	// nobody is told about is never used, and advertised URLs with no listener make
	// every client's relay attempt time out. Both read as "TURN doesn't help".
	if (cfg.TURNAddr == "") != (len(cfg.TURNURLs) == 0) {
		return Config{}, fmt.Errorf("turn-addr and turn-urls must be set together")
	}
	// The relay only ever relays to the SFU, which it finds by the public IP.
	if cfg.TURNAddr != "" && net.ParseIP(cfg.PublicIP) == nil {
		return Config{}, fmt.Errorf("turn-addr needs public-ip set to the SFU's IP address (got %q)", cfg.PublicIP)
	}
	// slog.Level.UnmarshalText accepts the names case-insensitively (and offsets like
	// "debug+2"), so it is both the idiomatic parse and a slightly richer one.
	//
	// An unparseable value is an ERROR, not a fall back to the default. This setting
	// exists to be turned up mid-incident, and a typo that silently left the level at
	// info would read as "those code paths never fire" — sending the reader off to
	// look for a bug in the wrong place, which is the exact failure it is meant to end.
	if err := cfg.LogLevel.UnmarshalText([]byte(*logLevel)); err != nil {
		return Config{}, fmt.Errorf("log-level %q: %w", *logLevel, err)
	}
	if cfg.UDPPortMin > cfg.UDPPortMax {
		return Config{}, fmt.Errorf("udp-min %d > udp-max %d", cfg.UDPPortMin, cfg.UDPPortMax)
	}
	if (cfg.TLSCert == "") != (cfg.TLSKey == "") {
		return Config{}, fmt.Errorf("tls-cert and tls-key must be set together")
	}
	return cfg, nil
}

// SingleUDPPort reports whether media runs on one shared UDP port (a mux) rather
// than a per-peer port range.
func (c Config) SingleUDPPort() bool {
	return c.UDPPortMin != 0 && c.UDPPortMin == c.UDPPortMax
}

// UDPPorts renders the media port setting for logs and messages.
func (c Config) UDPPorts() string {
	if c.SingleUDPPort() {
		return fmt.Sprintf("%d (single port)", c.UDPPortMin)
	}
	return fmt.Sprintf("%d-%d", c.UDPPortMin, c.UDPPortMax)
}

// splitList splits a comma-separated setting, trimming entries and dropping empties.
func splitList(s string) []string {
	var out []string
	for _, v := range strings.Split(s, ",") {
		if v = strings.TrimSpace(v); v != "" {
			out = append(out, v)
		}
	}
	return out
}
