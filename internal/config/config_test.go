package config

import (
	"log/slog"
	"testing"
)

func TestDefaults(t *testing.T) {
	cfg, err := Load(nil, func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != ":8080" {
		t.Errorf("Addr = %q, want :8080", cfg.Addr)
	}
	if !cfg.AdhocRooms {
		t.Error("AdhocRooms should default to true")
	}
	if cfg.UDPPortMin != 50000 || cfg.UDPPortMax != 50199 {
		t.Errorf("UDP range = %d-%d, want 50000-50199", cfg.UDPPortMin, cfg.UDPPortMax)
	}
	if cfg.Secret != "" {
		t.Errorf("Secret should default empty, got %q", cfg.Secret)
	}
	if cfg.TrustProxy {
		t.Error("TrustProxy should default to false")
	}
}

func TestFlagBeatsEnv(t *testing.T) {
	env := map[string]string{"WVC_ADDR": ":9999", "WVC_SECRET": "envsecret", "WVC_ADHOC": "false"}
	cfg, err := Load([]string{"-addr", ":7777"}, func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != ":7777" {
		t.Errorf("flag should beat env, got %q", cfg.Addr)
	}
	if cfg.Secret != "envsecret" {
		t.Errorf("Secret = %q, want envsecret", cfg.Secret)
	}
	if cfg.AdhocRooms {
		t.Error("WVC_ADHOC=false should disable ad-hoc rooms")
	}
}

func TestInvertedUDPRangeRejected(t *testing.T) {
	if _, err := Load([]string{"-udp-min", "60000", "-udp-max", "50000"}, func(string) string { return "" }); err == nil {
		t.Fatal("want error for inverted UDP range")
	}
}

func TestLogLevelDefaultsToInfo(t *testing.T) {
	cfg, err := Load(nil, func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.LogLevel != slog.LevelInfo {
		t.Errorf("LogLevel = %v, want %v", cfg.LogLevel, slog.LevelInfo)
	}
}

func TestLogLevelFromEnvAndFlag(t *testing.T) {
	env := map[string]string{"WVC_LOG_LEVEL": "warn"}
	getenv := func(k string) string { return env[k] }

	cfg, err := Load(nil, getenv)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.LogLevel != slog.LevelWarn {
		t.Errorf("env LogLevel = %v, want %v", cfg.LogLevel, slog.LevelWarn)
	}

	cfg, err = Load([]string{"-log-level", "debug"}, getenv)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.LogLevel != slog.LevelDebug {
		t.Errorf("flag should beat env: LogLevel = %v, want %v", cfg.LogLevel, slog.LevelDebug)
	}
}

// A typo must fail loudly. Silently falling back to info is the worst outcome for
// the thing this setting exists for: someone turning debug on mid-incident, seeing
// no new output, and concluding the code paths are silent rather than that their
// value never parsed.
func TestInvalidLogLevelRejected(t *testing.T) {
	if _, err := Load([]string{"-log-level", "chatty"}, func(string) string { return "" }); err == nil {
		t.Fatal("want error for an unparseable log level")
	}
	if _, err := Load(nil, func(k string) string { return map[string]string{"WVC_LOG_LEVEL": "debgu"}[k] }); err == nil {
		t.Fatal("want error for an unparseable log level from the environment")
	}
}

func TestAppLinkSettings(t *testing.T) {
	env := map[string]string{
		"WVC_APPLE_APP_ID":        "ABCDE12345.net.swiftirc.coyote",
		"WVC_ANDROID_PACKAGE":     "net.swiftirc.coyote",
		"WVC_ANDROID_CERT_SHA256": "AA:BB, CC:DD ,",
	}
	cfg, err := Load(nil, func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AppleAppID != "ABCDE12345.net.swiftirc.coyote" {
		t.Errorf("AppleAppID = %q", cfg.AppleAppID)
	}
	if cfg.AndroidPackage != "net.swiftirc.coyote" {
		t.Errorf("AndroidPackage = %q", cfg.AndroidPackage)
	}
	if len(cfg.AndroidCertSHA256) != 2 || cfg.AndroidCertSHA256[0] != "AA:BB" || cfg.AndroidCertSHA256[1] != "CC:DD" {
		t.Errorf("AndroidCertSHA256 = %q, want [AA:BB CC:DD]", cfg.AndroidCertSHA256)
	}
}

func TestAppLinkSettingsDefaultEmpty(t *testing.T) {
	cfg, err := Load(nil, func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AppleAppID != "" || cfg.AndroidPackage != "" || len(cfg.AndroidCertSHA256) != 0 {
		t.Errorf("app-link settings should default empty: %+v", cfg)
	}
}

func TestTURNSettings(t *testing.T) {
	env := map[string]string{
		"WVC_PUBLIC_IP": "203.0.113.7",
		"WVC_TURN_ADDR": "203.0.113.7:3478",
		"WVC_TURN_URLS": " turns:turn.example.com:443?transport=tcp , turn:turn.example.com:3478?transport=tcp,",
	}
	cfg, err := Load(nil, func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.TURNAddr != "203.0.113.7:3478" {
		t.Errorf("TURNAddr = %q", cfg.TURNAddr)
	}
	want := []string{"turns:turn.example.com:443?transport=tcp", "turn:turn.example.com:3478?transport=tcp"}
	if len(cfg.TURNURLs) != 2 || cfg.TURNURLs[0] != want[0] || cfg.TURNURLs[1] != want[1] {
		t.Errorf("TURNURLs = %q, want %q", cfg.TURNURLs, want)
	}
}

func TestTURNDefaultsOff(t *testing.T) {
	cfg, err := Load(nil, func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.TURNAddr != "" || cfg.TURNURLs != nil {
		t.Errorf("TURN should default off, got addr=%q urls=%q", cfg.TURNAddr, cfg.TURNURLs)
	}
}

func TestTURNHalfConfigRejected(t *testing.T) {
	for name, env := range map[string]map[string]string{
		"addr only":          {"WVC_PUBLIC_IP": "203.0.113.7", "WVC_TURN_ADDR": ":3478"},
		"urls only":          {"WVC_PUBLIC_IP": "203.0.113.7", "WVC_TURN_URLS": "turns:turn.example.com:443?transport=tcp"},
		"no public ip":       {"WVC_TURN_ADDR": ":3478", "WVC_TURN_URLS": "turns:turn.example.com:443?transport=tcp"},
		"hostname public ip": {"WVC_PUBLIC_IP": "vc.example.com", "WVC_TURN_ADDR": ":3478", "WVC_TURN_URLS": "turns:turn.example.com:443?transport=tcp"},
	} {
		if _, err := Load(nil, func(k string) string { return env[k] }); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}

func TestUDPPortSetsSinglePort(t *testing.T) {
	env := map[string]string{"WVC_UDP_PORT": "3479"}
	cfg, err := Load(nil, func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if cfg.UDPPortMin != 3479 || cfg.UDPPortMax != 3479 || !cfg.SingleUDPPort() {
		t.Errorf("got %d-%d single=%v, want 3479 single-port", cfg.UDPPortMin, cfg.UDPPortMax, cfg.SingleUDPPort())
	}
	if got := cfg.UDPPorts(); got != "3479 (single port)" {
		t.Errorf("UDPPorts() = %q", got)
	}
}

func TestEqualMinMaxIsSinglePort(t *testing.T) {
	cfg, err := Load([]string{"-udp-min", "50000", "-udp-max", "50000"}, func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.SingleUDPPort() {
		t.Error("min == max should be single-port mode")
	}
	if (Config{}).SingleUDPPort() {
		t.Error("0/0 (any ephemeral port) must not be single-port mode")
	}
}

func TestUDPPortOutOfRangeRejected(t *testing.T) {
	if _, err := Load([]string{"-udp-port", "70000"}, func(string) string { return "" }); err == nil {
		t.Fatal("want error for port > 65535")
	}
}
