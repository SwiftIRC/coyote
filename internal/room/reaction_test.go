package room

import (
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/SwiftIRC/coyote/internal/signal"
)

func reactions(c *fakeConn) []signal.Reaction {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []signal.Reaction
	for _, m := range c.msgs {
		if r, ok := m.(signal.Reaction); ok {
			out = append(out, r)
		}
	}
	return out
}

func hands(c *fakeConn) []signal.PeerHand {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []signal.PeerHand
	for _, m := range c.msgs {
		if h, ok := m.(signal.PeerHand); ok {
			out = append(out, h)
		}
	}
	return out
}

func lastJoined(c *fakeConn) (signal.Joined, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := len(c.msgs) - 1; i >= 0; i-- {
		if j, ok := c.msgs[i].(signal.Joined); ok {
			return j, true
		}
	}
	return signal.Joined{}, false
}

// twoMembers joins alice (p1) and bob (p2) to a room driven by the given clock.
func twoMembers(t *testing.T, now func() time.Time) (*Room, *fakeConn, *fakeConn) {
	t.Helper()
	r := New(Config{Slug: "s", Adhoc: true, Now: now})
	alice, ac := member("p1", "alice", RoleUser)
	bob, bc := member("p2", "bob", RoleUser)
	if err := r.Join(alice, ""); err != nil {
		t.Fatal(err)
	}
	if err := r.Join(bob, ""); err != nil {
		t.Fatal(err)
	}
	return r, ac, bc
}

func TestReactBroadcastsToEveryoneIncludingSender(t *testing.T) {
	r, ac, bc := twoMembers(t, nil)
	r.React("p1", "🎉")
	for who, c := range map[string]*fakeConn{"alice": ac, "bob": bc} {
		got := reactions(c)
		if len(got) != 1 || got[0] != (signal.Reaction{ID: "p1", Emoji: "🎉"}) {
			t.Errorf("%s: reactions = %+v, want one {p1 🎉}", who, got)
		}
	}
}

func TestReactDropsUnknownEmojiAndMissingPeer(t *testing.T) {
	r, ac, _ := twoMembers(t, nil)
	r.React("p1", "💩")
	r.React("p1", "✋") // raising a hand is RaiseHand, not a reaction
	r.React("p1", "")
	r.React("nobody", "👍")
	if got := reactions(ac); len(got) != 0 {
		t.Errorf("reactions = %+v, want none", got)
	}
}

func TestReactThrottlesPerParticipant(t *testing.T) {
	now := time.Unix(1000, 0)
	r, ac, _ := twoMembers(t, func() time.Time { return now })
	r.React("p1", "👍")
	now = now.Add(ReactInterval / 2)
	r.React("p1", "👍") // too soon: dropped
	r.React("p2", "👍") // a different participant is not throttled by p1
	now = now.Add(ReactInterval)
	r.React("p1", "❤️")
	got := reactions(ac)
	want := []signal.Reaction{{ID: "p1", Emoji: "👍"}, {ID: "p2", Emoji: "👍"}, {ID: "p1", Emoji: "❤️"}}
	if len(got) != len(want) {
		t.Fatalf("reactions = %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("reaction %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestRaiseHandBroadcastsChangesOnly(t *testing.T) {
	r, ac, bc := twoMembers(t, nil)
	r.RaiseHand("p1", true)
	r.RaiseHand("p1", true) // unchanged: no second broadcast
	r.RaiseHand("p1", false)
	r.RaiseHand("nobody", true)
	want := []signal.PeerHand{{ID: "p1", Raised: true}, {ID: "p1", Raised: false}}
	for who, c := range map[string]*fakeConn{"alice": ac, "bob": bc} {
		got := hands(c)
		if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
			t.Errorf("%s: hands = %+v, want %+v", who, got, want)
		}
	}
}

func TestRaisedHandReachesLateJoinerRoster(t *testing.T) {
	r, _, _ := twoMembers(t, nil)
	r.RaiseHand("p2", true)
	carol, cc := member("p3", "carol", RoleUser)
	if err := r.Join(carol, ""); err != nil {
		t.Fatal(err)
	}
	j, ok := lastJoined(cc)
	if !ok {
		t.Fatal("carol got no joined frame")
	}
	for _, p := range j.Peers {
		if want := p.ID == "p2"; p.Hand != want {
			t.Errorf("peer %s hand = %v, want %v", p.ID, p.Hand, want)
		}
	}
}

func TestReactionWireNames(t *testing.T) {
	for v, want := range map[any]string{signal.Reaction{}: "reaction", signal.PeerHand{}: "peer-hand"} {
		b, err := signal.Encode(v)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(b), `"type":"`+want+`"`) {
			t.Errorf("encode %T = %s, want type %q", v, b, want)
		}
	}
	m, err := signal.Decode([]byte(`{"type":"react","emoji":"👍"}`))
	if err != nil {
		t.Fatal(err)
	}
	if r, ok := m.(*signal.React); !ok || r.Emoji != "👍" {
		t.Errorf("decode react = %#v", m)
	}
	m, err = signal.Decode([]byte(`{"type":"raise-hand","raised":true}`))
	if err != nil {
		t.Fatal(err)
	}
	if h, ok := m.(*signal.RaiseHand); !ok || !h.Raised {
		t.Errorf("decode raise-hand = %#v", m)
	}
}

// The web client's picker must offer exactly the set the server accepts, in the
// same order; a drift would make picker buttons that silently do nothing.
func TestReactionsMatchWebClient(t *testing.T) {
	src, err := os.ReadFile("../web/assets/lib/reactions.js")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`export const REACTIONS = \[(.*)\];`).FindSubmatch(src)
	if m == nil {
		t.Fatal("REACTIONS not found in reactions.js")
	}
	var web []string
	for _, q := range regexp.MustCompile(`"([^"]*)"`).FindAllSubmatch(m[1], -1) {
		web = append(web, string(q[1]))
	}
	if strings.Join(web, " ") != strings.Join(Reactions, " ") {
		t.Errorf("web REACTIONS = %q, server Reactions = %q", web, Reactions)
	}
}
