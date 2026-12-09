package sfu

import (
	"log/slog"
	"net"
	"strings"
	"testing"

	"github.com/pion/webrtc/v4"

	"github.com/SwiftIRC/coyote/internal/config"
)

func TestNewEngineBuildsPeerConnections(t *testing.T) {
	e, err := NewEngine(config.Config{UDPPortMin: 50000, UDPPortMax: 50050})
	if err != nil {
		t.Fatal(err)
	}
	pc, err := e.NewPeerConnection()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	if pc.ConnectionState() != webrtc.PeerConnectionStateNew {
		t.Errorf("new PC state = %v, want new", pc.ConnectionState())
	}
}

func TestEngineRejectsInvalidPortRange(t *testing.T) {
	// min > max must surface as an error from the setting engine.
	if _, err := NewEngine(config.Config{UDPPortMin: 60000, UDPPortMax: 50000}); err == nil {
		t.Fatal("want error for inverted UDP range")
	}
}

// Single-port mode: every peer's media must share the one configured port. With an
// ephemeral range of one port, only the first PeerConnection could bind it.
func TestSingleUDPPortCarriesEveryPeer(t *testing.T) {
	l, err := net.ListenPacket("udp4", ":0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.LocalAddr().(*net.UDPAddr).Port
	l.Close()

	e, err := NewEngine(config.Config{UDPPortMin: port, UDPPortMax: port})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { e.Close() })
	s := NewSFU(e, slog.New(slog.NewTextHandler(&strings.Builder{}, nil)))

	for _, id := range []string{"p1", "p2", "p3"} {
		c := newTestClient(t, s, "room", id)
		c.publish("camera")
		c.waitConnected()
		pair, err := c.pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
		if err != nil || pair == nil {
			t.Fatalf("%s: no selected candidate pair (%v)", id, err)
		}
		if int(pair.Remote.Port) != port {
			t.Errorf("%s: SFU side of the pair is port %d, want %d", id, pair.Remote.Port, port)
		}
	}
}
