// Package room holds all per-room state and fan-out logic. It performs no
// I/O of its own: participants' connections are reached only through the
// Conn interface, whose Send must be non-blocking.
package room

import (
	"crypto/subtle"
	"errors"
	"sync"
	"time"

	"github.com/SwiftIRC/coyote/internal/signal"
)

type Role string

const (
	RoleOp    Role = "op"
	RoleVoice Role = "voice"
	RoleUser  Role = "user"
	RoleGuest Role = "guest"
)

type Conn interface {
	Send(v any) bool
	Close()
	// CloseAfter closes the connection after d elapses. Used to evict a
	// kicked/banned client after its notification frame has been delivered,
	// without racing the frame write (the socket stays open during d).
	CloseAfter(d time.Duration)
}

type Participant struct {
	ID       string
	Name     string
	Gravatar string // SHA-256 email hash for the participant's Gravatar; "" if none. Guarded by Room.mu.
	Account  string // NickServ account; "" for guests
	IP       string
	Role     Role
	Conn     Conn
	// Ref is a stable, opaque per-session id (server-derived from the join frame's
	// session nonce). Unlike ID it survives a reconnect, so it is carried in the
	// roster / PeerJoined / PeerLeft frames purely so peers can recognise a
	// reconnecting member and suppress the join/leave chime. "" when no nonce was sent.
	Ref string
	// Self-reported media state: is the mic / camera currently enabled? Updated by
	// SetMediaState when the participant broadcasts a change, and stored here so the
	// roster can convey it to late joiners. Guarded by Room.mu. The initial value
	// comes from SetInitialMedia (the join frame) when the client reported it, else
	// Join defaults both ON.
	Mic    bool
	Camera bool
	// mediaProvided is true once SetInitialMedia has supplied the join-time state,
	// so Join knows not to overwrite it with the ON default. Lets Join tell "client
	// said muted" (Mic=false, provided) apart from "client said nothing" (Mic=false,
	// the bool zero value).
	mediaProvided bool
	// Hand is the participant's raised-hand state (sticky until they lower it, or
	// leave). Guarded by Room.mu; carried in the roster for late joiners.
	Hand bool
	// lastReact is when this participant's last reaction was accepted, for the
	// per-participant reaction throttle. Guarded by Room.mu.
	lastReact time.Time
	// joinSeq orders joins within the room (set by Join under Room.mu): after a
	// reconnect the live session is the newer holder of a shared Ref, its ghost the
	// older one.
	joinSeq uint64
	// ICEServers are this join's TURN relay entries (credentials minted for this
	// participant), set before Join and delivered only to them in their Joined frame.
	// Nil when the server runs no relay. Immutable once Join runs.
	ICEServers []signal.ICEServer
}

// SetInitialMedia records the joiner's self-reported mic/camera state from its
// join frame, before Join. Because it runs before the participant is in the room,
// it needs no lock; Join then broadcasts this state (rather than the ON default)
// so existing peers never briefly see a join-muted peer as un-muted.
func (p *Participant) SetInitialMedia(mic, camera bool) {
	p.Mic = mic
	p.Camera = camera
	p.mediaProvided = true
}

type Config struct {
	Slug           string
	Channel        string
	IdentifiedOnly bool
	Adhoc          bool
	Now            func() time.Time
}

const ChatHistory = 200

var (
	ErrBadPassword    = errors.New("room: bad password")
	ErrBanned         = errors.New("room: banned")
	ErrIdentifiedOnly = errors.New("room: identified only")
	ErrNotOp          = errors.New("room: not op")
	ErrNoSuchPeer     = errors.New("room: no such peer")

	ErrSoundActive   = errors.New("room: a sound is already playing")
	ErrSoundInactive = errors.New("room: no sound playing")
	ErrSoundNotOwner = errors.New("room: only the starter can stop the sound")
	ErrBadSound      = errors.New("room: bad sound action")
)

// evictGrace is how long a kicked/banned client's socket stays open after its
// notification frame is sent, before being force-closed. Long enough for the
// client to receive the frame; bounded so an uncooperative client is still
// evicted.
var evictGrace = 5 * time.Second

type Room struct {
	mu             sync.Mutex
	cfg            Config
	locked         bool
	password       string
	parts          map[string]*Participant
	chat           []signal.ChatEvent
	bannedAccounts map[string]struct{}
	bannedIPs      map[string]struct{}
	// Op grants outlive the Participant (discarded on reconnect) so a network blip or
	// a screenshare-induced reconnect doesn't silently demote an op. Two keys, because
	// a grant must be restorable however the joiner is identified:
	//   opAccounts — identified users, keyed by NickServ account (survives across tabs).
	//   opRefs     — guests and the ad-hoc first-joiner, keyed by the stable per-session
	//                ref (a hash of the client's crypto-random session nonce; survives a
	//                reconnect in the same tab). The raw nonce is never broadcast, so a
	//                ref cannot be forged — same trust model as the single-use invite.
	// A "" key is never stored in either (see rememberOp): it would match every
	// anonymous/no-nonce joiner and hand them op.
	opAccounts map[string]struct{}
	opRefs     map[string]struct{}

	// admittedRefs are the session refs of everyone this room has let in. A rejoin
	// carrying one skips the password check, so locking a room mid-call doesn't lock
	// out its own members on their next reconnect (they rejoin with the password they
	// typed before the lock). It covers anyone admitted earlier in this room's life,
	// including people who left on purpose, until the next lock or password change,
	// which keeps only the refs of those present; Kick and Ban revoke it.
	admittedRefs map[string]struct{}
	joins        uint64 // last joinSeq handed out

	// Op-set session video caps: tier ids the clients map to a resolution/framerate
	// cap for their camera / screenshare senders. "" means uncapped (auto).
	qualityCamera string
	qualityScreen string
	emptySince    time.Time
	startedAt     time.Time // when the room/call began (New); sent as roomAge in Joined
	// The soundboard's one playing sound. soundID is the board sound ("" when idle,
	// so it doubles as the active flag and gates the board for everyone); soundBy is
	// the starter's participant ID so only they may stop it.
	soundID string
	soundBy string

	// The room's single active poll (nil until an op creates one) and the counter its
	// ids come from. A counter, not randomness: the id only has to invalidate votes
	// against a superseded poll within this room's lifetime, it is never a secret, and
	// a deterministic id keeps the room tests reproducible. newID() lives in
	// internal/server and is unreachable from here anyway (server imports room).
	poll    *Poll
	pollSeq int
}

func New(cfg Config) *Room {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Room{
		cfg:            cfg,
		parts:          map[string]*Participant{},
		bannedAccounts: map[string]struct{}{},
		bannedIPs:      map[string]struct{}{},
		opAccounts:     map[string]struct{}{},
		opRefs:         map[string]struct{}{},
		admittedRefs:   map[string]struct{}{},
		startedAt:      cfg.Now(),
	}
}

// rememberOp records p's op grant so it survives p's future reconnects: by account
// for identified users, and by session ref for everyone else (a guest or ad-hoc op
// has no account, but its ref is stable across a reconnect in the same tab). Called
// with r.mu held. A "" key is never stored — it would match every anonymous/no-nonce
// joiner and hand them op.
func (r *Room) rememberOp(p *Participant) {
	if p.Account != "" {
		r.opAccounts[p.Account] = struct{}{}
	}
	if p.Ref != "" {
		r.opRefs[p.Ref] = struct{}{}
	}
}

// forgetRef drops a removed participant's session ref from admittedRefs, so the old
// session can't rejoin past a lock. After a reconnect the stale old participant can
// linger holding the live session's ref: kicking that ghost (an older holder) keeps
// the ref so the live session's bypass survives, but kicking the live session (the
// newest holder) revokes it even though its ghost still lingers.
func (r *Room) forgetRef(targetID, ref string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if ref != "" {
		tgt := r.parts[targetID]
		for id, p := range r.parts {
			if id != targetID && p.Ref == ref && (tgt == nil || p.joinSeq > tgt.joinSeq) {
				return
			}
		}
	}
	delete(r.admittedRefs, ref)
}

func (r *Room) Slug() string { r.mu.Lock(); defer r.mu.Unlock(); return r.cfg.Slug }

func (r *Room) Join(p *Participant, password string) error {
	r.mu.Lock()
	_, admitted := r.admittedRefs[p.Ref]
	if r.locked && !(p.Ref != "" && admitted) && subtle.ConstantTimeCompare([]byte(password), []byte(r.password)) != 1 {
		r.mu.Unlock()
		return ErrBadPassword
	}
	if r.cfg.IdentifiedOnly && p.Account == "" {
		r.mu.Unlock()
		return ErrIdentifiedOnly
	}
	if _, banned := r.bannedAccounts[p.Account]; banned && p.Account != "" {
		r.mu.Unlock()
		return ErrBanned
	}
	if _, banned := r.bannedIPs[p.IP]; banned && p.Account == "" {
		r.mu.Unlock()
		return ErrBanned
	}
	// The first person into an EMPTY ad-hoc room is op, not just the first ever: the
	// Room lingers for GCGrace after a call ends, and someone arriving in that window
	// would otherwise start a call with no op in it.
	if r.cfg.Adhoc && len(r.parts) == 0 {
		p.Role = RoleOp
		r.rememberOp(p) // an ad-hoc op is a guest — record it so it survives its own reconnect
	}
	// Restore an op grant this participant earned before a reconnect: by account for
	// identified users, or by session ref for a guest/ad-hoc op. Without this a
	// network blip or a screenshare-induced reconnect silently demotes them.
	if p.Account != "" {
		if _, ok := r.opAccounts[p.Account]; ok {
			p.Role = RoleOp
		}
	}
	if p.Ref != "" {
		if _, ok := r.opRefs[p.Ref]; ok {
			p.Role = RoleOp
		}
	}
	r.joins++
	p.joinSeq = r.joins
	if p.Ref != "" {
		r.admittedRefs[p.Ref] = struct{}{}
	}
	// Media defaults ON unless the client reported its true state (which may be
	// muted, e.g. a pre-join toggle) in the join frame via SetInitialMedia.
	if !p.mediaProvided {
		p.Mic = true
		p.Camera = true
	}
	roster := make([]signal.PeerInfo, 0, len(r.parts))
	for _, q := range r.parts {
		roster = append(roster, signal.PeerInfo{ID: q.ID, Name: q.Name, Role: string(q.Role), Mic: q.Mic, Camera: q.Camera, Ref: q.Ref, Gravatar: q.Gravatar, Hand: q.Hand})
	}
	replay := append([]signal.ChatEvent(nil), r.chat...)
	quality := signal.Quality{Camera: r.qualityCamera, Screen: r.qualityScreen}
	pollSnap := r.pollSnapshot(p)
	locked := r.locked
	r.parts[p.ID] = p
	r.emptySince = time.Time{}
	r.mu.Unlock()

	p.Conn.Send(signal.Joined{SelfID: p.ID, Role: string(p.Role), Peers: roster, Quality: quality, RoomAgeSec: int64(r.cfg.Now().Sub(r.startedAt).Seconds()), Poll: pollSnap, Locked: locked, ICEServers: p.ICEServers})
	for _, ce := range replay {
		p.Conn.Send(ce)
	}
	r.Broadcast(signal.PeerJoined{ID: p.ID, Name: p.Name, Role: string(p.Role), Mic: p.Mic, Camera: p.Camera, Ref: p.Ref, Gravatar: p.Gravatar}, p.ID)
	return nil
}

func (r *Room) Leave(id string) {
	r.mu.Lock()
	p, ok := r.parts[id]
	if !ok {
		r.mu.Unlock()
		return
	}
	delete(r.parts, id)
	if len(r.parts) == 0 {
		r.emptySince = r.cfg.Now()
	}
	// If the leaver owned the playing sound, clear it so the board does not stay
	// locked for everyone else with no one able to stop it.
	clearedSound := ""
	if r.soundID != "" && r.soundBy == id {
		clearedSound = r.soundID
		r.soundID, r.soundBy = "", ""
	}
	r.mu.Unlock()
	if clearedSound != "" {
		r.Broadcast(signal.SoundEvent{Action: "stop", ID: clearedSound, By: p.Name}, "")
	}
	r.Broadcast(signal.PeerLeft{ID: id, Ref: p.Ref}, "")
}

// Sound starts or stops the room's soundboard sound. It is authoritative: a
// start is refused while any sound is playing, and only the participant who
// started it may stop it. id names the board sound to start; the room only relays
// it, so the caller checks it is a real one. Mutations happen under the mutex; the
// resulting SoundEvent fans out after the lock is released (lock discipline
// matching Chat/SetLock). A late joiner is not synced — the sounds are short, so a
// client that arrives mid-sound simply won't hear it or see the lock.
func (r *Room) Sound(actorID, action, id string) error {
	r.mu.Lock()
	actor, ok := r.parts[actorID]
	if !ok {
		r.mu.Unlock()
		return ErrNoSuchPeer
	}
	switch action {
	case "start":
		if id == "" {
			r.mu.Unlock()
			return ErrBadSound
		}
		if r.soundID != "" {
			r.mu.Unlock()
			return ErrSoundActive
		}
		r.soundID, r.soundBy = id, actorID
		by := actor.Name
		r.mu.Unlock()
		r.Broadcast(signal.SoundEvent{Action: "start", ID: id, By: by}, "")
		return nil
	case "stop":
		if r.soundID == "" {
			r.mu.Unlock()
			return ErrSoundInactive
		}
		if r.soundBy != actorID {
			r.mu.Unlock()
			return ErrSoundNotOwner
		}
		stopped := r.soundID
		r.soundID, r.soundBy = "", ""
		by := actor.Name
		r.mu.Unlock()
		r.Broadcast(signal.SoundEvent{Action: "stop", ID: stopped, By: by}, "")
		return nil
	default:
		r.mu.Unlock()
		return ErrBadSound
	}
}

func (r *Room) Chat(fromID, text string) {
	r.mu.Lock()
	from, ok := r.parts[fromID]
	if !ok {
		r.mu.Unlock()
		return
	}
	ev := signal.ChatEvent{From: from.Name, Text: text, TS: r.cfg.Now().Unix()}
	r.chat = append(r.chat, ev)
	if len(r.chat) > ChatHistory {
		r.chat = r.chat[len(r.chat)-ChatHistory:]
	}
	r.mu.Unlock()
	r.Broadcast(ev, "")
}

// SetMediaState records a participant's self-reported mic/camera enabled state
// and fans the change out to the OTHER participants so everyone's remote mute
// indicators stay correct. The sender is excluded (its own tile is driven locally,
// not by this echo). Unknown ids are a silent no-op. Lock discipline matches
// Chat/Sound: the state is mutated under the mutex, then the PeerMediaState is
// broadcast after the lock is released. Stored on the Participant so a late joiner's
// roster (built in Join) reflects the current state without a replayed event.
func (r *Room) SetMediaState(id string, mic, camera bool) {
	r.mu.Lock()
	p, ok := r.parts[id]
	if !ok {
		r.mu.Unlock()
		return
	}
	p.Mic = mic
	p.Camera = camera
	r.mu.Unlock()
	r.Broadcast(signal.PeerMediaState{ID: id, Mic: mic, Camera: camera}, id)
}

// Rename changes a participant's display name and tells everyone (the sender
// included, so it renders the sanitized result). No-op if the participant is gone
// or the name is empty/unchanged. Display-only: Account and Role are untouched.
func (r *Room) Rename(id, name string) {
	r.mu.Lock()
	p, ok := r.parts[id]
	if !ok || name == "" || name == p.Name {
		r.mu.Unlock()
		return
	}
	p.Name = name
	r.mu.Unlock()
	r.Broadcast(signal.PeerRenamed{ID: id, Name: name}, "")
}

// Reactions is the fixed set of emoji a participant may react with, in the order
// clients show them. ✋ is not here: raising a hand is the sticky RaiseHand, not a
// reaction. Clients carry the same list; the server is the gate.
var Reactions = []string{"👍", "👎", "👏", "❤️", "😂", "😮", "😢", "🎉", "🔥", "🙏", "👋", "🤔"}

// ReactInterval is the minimum gap between two accepted reactions from one
// participant, so a held-down key or a script cannot flood the room.
const ReactInterval = 300 * time.Millisecond

func isReaction(emoji string) bool {
	for _, e := range Reactions {
		if e == emoji {
			return true
		}
	}
	return false
}

// React fans a one-shot emoji reaction out to everyone, the sender included (it
// renders on receipt like everyone else). Silently dropped when the emoji is not in
// Reactions, the participant is gone, or it arrives within ReactInterval of their
// last accepted one. Nothing is stored: a late joiner never sees past reactions.
func (r *Room) React(id, emoji string) {
	if !isReaction(emoji) {
		return
	}
	r.mu.Lock()
	p, ok := r.parts[id]
	if !ok {
		r.mu.Unlock()
		return
	}
	now := r.cfg.Now()
	if !p.lastReact.IsZero() && now.Sub(p.lastReact) < ReactInterval {
		r.mu.Unlock()
		return
	}
	p.lastReact = now
	r.mu.Unlock()
	r.Broadcast(signal.Reaction{ID: id, Emoji: emoji}, "")
}

// RaiseHand records a participant's raised-hand state and tells everyone, the
// sender included. A no-op when unchanged or the participant is gone. Stored on
// the Participant so a late joiner's roster shows it; a reconnect mints a fresh
// participant, so the hand comes back down.
func (r *Room) RaiseHand(id string, raised bool) {
	r.mu.Lock()
	p, ok := r.parts[id]
	if !ok || p.Hand == raised {
		r.mu.Unlock()
		return
	}
	p.Hand = raised
	r.mu.Unlock()
	r.Broadcast(signal.PeerHand{ID: id, Raised: raised}, "")
}

// Broadcast sends v to every participant except exceptID ("" = everyone).
// Connections that report overflow are closed; their Leave arrives when the
// transport notices the close.
func (r *Room) Broadcast(v any, exceptID string) {
	r.mu.Lock()
	targets := make([]*Participant, 0, len(r.parts))
	for _, p := range r.parts {
		if p.ID != exceptID {
			targets = append(targets, p)
		}
	}
	r.mu.Unlock()
	for _, p := range targets {
		if !p.Conn.Send(v) {
			p.Conn.Close()
		}
	}
}

// requireOp returns the actor if present and op, along with its name snapshotted
// under the lock. Callers hold no lock. Name must be captured here rather than read
// from the returned pointer afterward: Rename mutates Participant.Name under r.mu,
// and an unlocked read of it after this call returns would race.
func (r *Room) requireOp(actorID string) (*Participant, string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	actor, ok := r.parts[actorID]
	if !ok {
		return nil, "", ErrNoSuchPeer
	}
	if actor.Role != RoleOp {
		return nil, "", ErrNotOp
	}
	return actor, actor.Name, nil
}

// target returns the participant if present, along with its name snapshotted under
// the lock (see requireOp for why: Rename mutates Name under r.mu, so it must not be
// read from the pointer after the lock is released).
func (r *Room) target(id string) (*Participant, string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, ok := r.parts[id]
	if !ok {
		return nil, "", ErrNoSuchPeer
	}
	return p, p.Name, nil
}

func (r *Room) Kick(actorID, targetID string) error {
	_, actorName, err := r.requireOp(actorID)
	if err != nil {
		return err
	}
	tgt, tgtName, err := r.target(targetID)
	if err != nil {
		return err
	}
	r.forgetRef(tgt.ID, tgt.Ref)
	tgt.Conn.Send(signal.Kicked{By: actorName})
	// Do not close the socket here: closing cancels the target's read context,
	// which hard-closes the connection and would race (drop) the frame just
	// sent. The client closes itself on "kicked"; the server reaps on EOF or
	// ping-eviction.
	r.Leave(targetID) // broadcasts PeerLeft
	r.Broadcast(signal.Moderation{Actor: actorName, Action: "kick", Target: tgtName}, "")
	// Frame delivered; now schedule a bounded force-close so a live but
	// uncooperative client is still evicted rather than lingering indefinitely.
	tgt.Conn.CloseAfter(evictGrace)
	return nil
}

func (r *Room) Ban(actorID, targetID string) error {
	_, actorName, err := r.requireOp(actorID)
	if err != nil {
		return err
	}
	tgt, tgtName, err := r.target(targetID)
	if err != nil {
		return err
	}
	r.mu.Lock()
	if tgt.Account != "" {
		r.bannedAccounts[tgt.Account] = struct{}{}
	} else if tgt.IP != "" {
		r.bannedIPs[tgt.IP] = struct{}{}
	}
	delete(r.admittedRefs, tgt.Ref) // inline: r.mu is already held (Kick uses forgetRef)
	r.mu.Unlock()
	tgt.Conn.Send(signal.Banned{By: actorName})
	// Same as Kick: deliver the frame, don't close. The ban is recorded above,
	// so any rejoin attempt is refused; the client closes itself on "banned".
	r.Leave(targetID)
	r.Broadcast(signal.Moderation{Actor: actorName, Action: "ban", Target: tgtName}, "")
	// Frame delivered; schedule a bounded force-close (same as Kick) so an
	// uncooperative client is evicted deterministically.
	tgt.Conn.CloseAfter(evictGrace)
	return nil
}

// GrantOp promotes another participant to op (op-only). Idempotent: promoting an
// existing op is a no-op with no broadcast. On success it announces the new role to
// the room — clients update the badge, and the promoted client gains its op controls
// — and adds a moderation feed entry. The role is stored so late joiners' rosters
// show the new op too.
func (r *Room) GrantOp(actorID, targetID string) error {
	_, actorName, err := r.requireOp(actorID)
	if err != nil {
		return err
	}
	tgt, tgtName, err := r.target(targetID)
	if err != nil {
		return err
	}
	r.mu.Lock()
	if tgt.Role == RoleOp {
		r.mu.Unlock()
		return nil // already op
	}
	tgt.Role = RoleOp
	r.rememberOp(tgt) // survive this participant's future reconnects (by account and/or ref)
	r.mu.Unlock()
	r.Broadcast(signal.RoleChange{ID: tgt.ID, Role: string(RoleOp)}, "")
	r.Broadcast(signal.Moderation{Actor: actorName, Action: "op", Target: tgtName}, "")
	return nil
}

// validQualityTiers are the tier ids clients understand; the server only relays a tier,
// but rejects anything else so a buggy/malicious client can't inject garbage.
var validQualityTiers = map[string]bool{
	"auto": true, "ultra": true, "fast": true, "high": true, "medium": true, "low": true,
}

// SetQuality caps the session's outbound video for one target ("camera" or "screen") to
// a tier (op-only), stores it, and broadcasts the full Quality so every client — present
// and, via Joined, future — applies it to its own senders. Invalid input from an op is
// ignored (not an error) so a UI glitch can't disrupt the session; a non-op is rejected.
func (r *Room) SetQuality(actorID, target, tier string) error {
	_, actorName, err := r.requireOp(actorID)
	if err != nil {
		return err
	}
	if tier == "" {
		tier = "auto"
	}
	if !validQualityTiers[tier] || (target != "camera" && target != "screen") {
		return nil
	}
	r.mu.Lock()
	if target == "camera" {
		r.qualityCamera = tier
	} else {
		r.qualityScreen = tier
	}
	q := signal.Quality{Camera: r.qualityCamera, Screen: r.qualityScreen}
	r.mu.Unlock()
	r.Broadcast(q, "")
	r.Broadcast(signal.Moderation{Actor: actorName, Action: "quality", Target: target, Kind: tier}, "")
	return nil
}

// MutePeer is a nudge: it tells the target to stop a track. The target may
// re-enable at will; nothing is torn down. (Plan 2 additionally pauses
// server-side forwarding of that track until the target re-enables.)
func (r *Room) MutePeer(actorID, targetID, kind string) error {
	if kind != "mic" && kind != "camera" && kind != "screen" {
		return errors.New("room: bad kind")
	}
	_, actorName, err := r.requireOp(actorID)
	if err != nil {
		return err
	}
	tgt, tgtName, err := r.target(targetID)
	if err != nil {
		return err
	}
	tgt.Conn.Send(signal.Muted{Kind: kind})
	r.Broadcast(signal.Moderation{Actor: actorName, Action: "mute", Target: tgtName, Kind: kind}, "")
	return nil
}

// SetLock sets (non-empty) or clears (empty) the room password. Op-only.
func (r *Room) SetLock(actorID, password string) error {
	_, actorName, err := r.requireOp(actorID)
	if err != nil {
		return err
	}
	r.mu.Lock()
	r.password = password
	r.locked = password != ""
	locked := r.locked
	if locked {
		// A new password must keep out people who already left, so only the refs of
		// those in the room now keep their bypass (their reconnects stay seamless).
		present := map[string]struct{}{}
		for _, p := range r.parts {
			if p.Ref != "" {
				present[p.Ref] = struct{}{}
			}
		}
		for ref := range r.admittedRefs {
			if _, ok := present[ref]; !ok {
				delete(r.admittedRefs, ref)
			}
		}
	}
	r.mu.Unlock()
	if locked {
		r.Broadcast(signal.RoomLocked{}, "")
		r.Broadcast(signal.Moderation{Actor: actorName, Action: "lock"}, "")
	} else {
		r.Broadcast(signal.RoomUnlocked{}, "")
		r.Broadcast(signal.Moderation{Actor: actorName, Action: "unlock"}, "")
	}
	return nil
}

func (r *Room) Count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.parts)
}

func (r *Room) Locked() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.locked
}

func (r *Room) EmptySince() (time.Time, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.parts) > 0 || r.emptySince.IsZero() {
		return time.Time{}, false
	}
	return r.emptySince, true
}

func (r *Room) SetIdentifiedOnly(v bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.cfg.IdentifiedOnly = v
}

// CloseConns closes every participant's connection. It does NOT broadcast:
// the caller (Hub.Shutdown) broadcasts ServerRestarting first and waits a grace
// so the frame flushes before these closes tear the sockets down.
func (r *Room) CloseConns() {
	r.mu.Lock()
	targets := make([]*Participant, 0, len(r.parts))
	for _, p := range r.parts {
		targets = append(targets, p)
	}
	r.mu.Unlock()
	for _, p := range targets {
		p.Conn.Close()
	}
}
