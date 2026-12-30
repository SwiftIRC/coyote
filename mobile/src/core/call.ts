// The call controller: one room session from join to end. Owns the signaling
// socket, the media Peer (rebuilt on every server-side rejoin), local tracks, the
// roster and the system-call integration (CallKit / ConnectionService), and exposes
// one immutable CallState snapshot for the UI. Port of the join/rejoin/removal flow
// in internal/web/assets/app.js, plus the mobile lifecycle rules from the spec.
import { Backgrounds, effectOutputHeight, parseScenes, type EffectPort } from "./backgrounds";
import { ChatLog } from "./chat";
import type { Section } from "./debug";
import { Chimes, type ChimeName } from "./chimes";
import { inCallErrorText, joinErrorText, LOCKED_WHILE_AWAY_TEXT } from "./errors";
import { Moderation } from "./moderation";
import { wsUrl, type RoomLink } from "./link";
import { Polls } from "./polls";
import type { Peer, PeerEvents } from "./peer";
import { RoomClock } from "./roomClock";
import { Roster, type Participant, type PeerInfo } from "./roster";
import type { Signaling } from "./signaling";
import { Soundboard, type ClipPort } from "./soundboard";
import { Reactions } from "./reactions";
import { discard, ScreenShare, type ScreenCapturePort } from "./screenShare";
import type { Frame, Kind, Logger, StreamLike, Timers, TrackLike } from "./types";
import { Volumes } from "./volumes";
import { Listening } from "./listening";
import type { Camera } from "./cameras";

export type Facing = "user" | "environment";
// A camera by facing, or a specific one (devices sheet); deviceId wins when given.
export interface CameraChoice {
  facing: Facing;
  deviceId?: string;
}
export type PeerLike = Pick<Peer, "start" | "publish" | "replaceTrack" | "unpublish" | "setQuality" | "setCameraSourceHeight" | "close">
  & Partial<Pick<Peer, "debugStats" | "debugDump">>;
export type SignalingLike = Pick<Signaling, "onOpen" | "onClose" | "on" | "off" | "connect" | "send" | "stop" | "reconnectNow" | "isOpen">;

export interface MediaPort {
  getMic(): Promise<TrackLike | null>; // null: denied or unavailable
  getCamera(choice: CameraChoice): Promise<TrackLike | null>;
  // Points the live camera track at another camera, in place; false if it can't.
  switchCamera(track: TrackLike, choice: CameraChoice): Promise<boolean>;
  createStream(tracks: TrackLike[]): StreamLike;
  // The cameras there are right now; null when the platform couldn't say. Camera
  // tracks never report "ended" here (react-native-webrtc only does for screen
  // capture), so an unplugged camera is noticed by its absence from this list.
  listCameras?(): Promise<Camera[] | null>;
}

export interface SystemCallPort {
  start(callId: string, room: string, video: boolean): void;
  connected(callId: string): void;
  end(callId: string): void;
  setMuted(callId: string, muted: boolean): void;
}

export interface CallDeps {
  createSignaling(url: string): SignalingLike;
  createPeer(sig: SignalingLike, events: PeerEvents): PeerLike;
  media: MediaPort;
  system: SystemCallPort;
  uuid(): string;
  log: Logger;
  timers: Timers;
  now(): number; // ms, wall clock
  playChime(n: ChimeName): void;
  setVolume(stream: StreamLike, volume: number): void; // 0–2; 1 = 100%
  clips: ClipPort;
  fetchBoard(origin: string): Promise<unknown[] | null>;
  screen: ScreenCapturePort;
  effects: EffectPort;
  fetchScenes(origin: string): Promise<unknown[] | null>;
  // Long-side limit a native background effect scales the camera to (Android 640),
  // or null when effects keep the camera's resolution (iOS).
  effectMaxLongSide: number | null;
}

export interface JoinRequest {
  link: RoomLink;
  name: string;
  password: string;
  gravatar: string;
  mic: boolean;
  camera: boolean;
  dataSaver: boolean;
  background?: string; // effect id; "none" when absent
  locked?: boolean; // PreJoin's last peek; used only if the server's joined omits it
}

export type Phase = "idle" | "connecting" | "in-call" | "reconnecting" | "ended";
export type Banner = "" | "reconnecting" | "media-lost";

export interface CallState {
  phase: Phase;
  banner: Banner;
  slug: string;
  selfId: string;
  role: string;
  name: string;
  mic: boolean;
  camera: boolean;
  facing: Facing;
  cameraId: string | null; // the camera in use, or picked for the next turn-on
  dataSaver: boolean;
  localStream: StreamLike | null;
  participants: Participant[];
}

export type CallOutcome =
  | { kind: "left" }
  | { kind: "rejected"; code: string; text: string }
  | { kind: "removed"; reason: "kicked" | "banned"; by: string };

export interface CallEvents {
  change(state: CallState): void;
  end(outcome: CallOutcome): void;
  notice(text: string): void;
  selfRenamed?(name: string): void;
}

export const NAME_MAX = 24;

// How often the camera list is re-read: while the camera is on (to notice it being
// unplugged), and faster while the devices sheet shows the list.
const CAMERA_LIST_MS = 3000;
const CAMERA_LIST_WATCHED_MS = 2000;

export class Call {
  private sig: SignalingLike | null = null;
  private peer: PeerLike | null = null;
  // The newest peer, kept after the call ends so debug mode can still report on it.
  private lastPeer: PeerLike | null = null;
  private roster = new Roster();
  readonly clock = new RoomClock();
  readonly chat: ChatLog;
  readonly polls: Polls;
  readonly moderation: Moderation;
  readonly soundboard: Soundboard;
  readonly reactions: Reactions;
  readonly screenShare: ScreenShare;
  readonly background: Backgrounds;
  readonly volumes = new Volumes();
  readonly listening: Listening;
  private boardRequested = false;
  private chimes: Chimes;
  private pendingRename: string | null = null;
  private req: JoinRequest | null = null;
  private session = "";
  private callId = "";
  private micTrack: TrackLike | null = null;
  private camTrack: TrackLike | null = null;
  private joinedOnce = false;
  // Set once join() has finished acquiring devices. Until then media toggles only
  // amend the request (join reads it after acquisition) instead of racing it.
  private ready = false;
  // Bumped on every set call for that device; an acquisition that finds the counter
  // moved on while it awaited was superseded, so it stops its track and does nothing.
  private micGen = 0;
  private camGen = 0;
  // A camera picked in the devices sheet; the next turn-on asks for it. Flip clears it.
  private cameraPick: string | null = null;
  // True from each socket open (join sent) until that socket's `joined`: an `error`
  // in this window is a refused join and is fatal, even on a reconnect.
  private awaitingJoined = false;
  // "Restore the camera on the next foreground". Set only by backgrounding; any other
  // explicit camera-off, or a finished restore attempt (even a denied one), clears it.
  private cameraBeforeBackground = false;
  private backgrounding = false;
  private restores = 0; // foreground restores in flight
  private cameraOns = 0; // setCamera(true) acquisitions in flight (user or restore)
  private micBeforeHold: boolean | null = null;
  private quality = { camera: "auto", screen: "auto" };
  // The camera's outgoing height while an effect resizes it; null otherwise.
  private cameraHeightCap: number | null = null;
  // Camera list polling: while the camera is on (to notice it being unplugged) and
  // while someone watches the list (the devices sheet).
  private camWatcher: ((list: Camera[]) => void) | null = null;
  private camPoll: unknown = null;
  private camPollGen = 0;
  private camSeen = new Set<string>(); // ids some list has shown; only these can go missing
  private state: CallState = {
    phase: "idle", banner: "", slug: "", selfId: "", role: "", name: "", mic: false, camera: false,
    facing: "user", cameraId: null, dataSaver: false, localStream: null, participants: [],
  };

  // The id the system call (CallKit / ConnectionService) was started with; "" before join.
  get systemCallId(): string {
    return this.callId;
  }

  constructor(private deps: CallDeps, private events: CallEvents) {
    this.listening = new Listening((s, v) => deps.setVolume(s, v), this.volumes, () => this.roster.list());
    this.roster.subscribe(() => {
      this.listening.apply();
      this.update({ participants: this.roster.list() });
    });
    this.chat = new ChatLog((type, fields) => this.trySend(type, fields), () => deps.now());
    this.polls = new Polls((type, fields) => this.trySend(type, fields), () => this.state.role === "op");
    this.moderation = new Moderation((type, fields) => this.trySend(type, fields), () => this.state.role === "op");
    this.soundboard = new Soundboard((type, fields) => this.trySend(type, fields), deps.clips);
    this.reactions = new Reactions((type, fields) => this.trySend(type, fields), deps.timers, () => this.state.selfId);
    this.screenShare = new ScreenShare(deps.screen, {
      publish: async (t) => {
        if (this.peer) await this.peer.publish(t, "screen");
      },
      unpublish: () => this.peer?.unpublish("screen"),
      notice: (text) => this.events.notice(text),
      canShare: () => this.state.phase === "in-call",
    }, deps.log);
    this.background = new Backgrounds(deps.effects, async () => {
      const origin = this.req?.link.origin;
      if (!origin) return null;
      const list = await deps.fetchScenes(origin);
      return list ? parseScenes(list, origin) : null;
    }, (text) => this.events.notice(text), deps.log);
    this.background.subscribe(() => this.syncCameraHeight());
    this.chimes = new Chimes((n) => deps.playChime(n), deps.timers);
  }

  getState(): CallState {
    return this.state;
  }

  // Silences everything we hear except chimes and our own soundboard clips. Local only:
  // nobody is told, our mic is untouched, and it lasts until turned off or the call ends.
  setDeafened(on: boolean): void {
    this.listening.setDeafened(on);
    this.soundboard.setDeafened(on);
  }

  async join(req: JoinRequest): Promise<void> {
    if (this.state.phase !== "idle") throw new Error("Call.join may only be called once");
    this.req = req;
    this.background.select(req.background || "none").catch((err) => this.deps.log.warn("[call] background failed", err));
    this.session = this.deps.uuid(); // binds a #i= invite to this call, across reconnects
    this.callId = this.deps.uuid();
    this.update({ phase: "connecting", slug: req.link.slug, name: req.name, dataSaver: req.dataSaver });
    this.deps.system.start(this.callId, req.link.slug, req.camera);

    this.micTrack = await this.deps.media.getMic();
    if (!this.micTrack && this.req.mic) this.events.notice("Microphone unavailable — joining muted.");
    if (this.isLive() && this.req.camera) { // the request may have been amended meanwhile
      this.camTrack = await this.deps.media.getCamera({ facing: "user" });
      if (!this.camTrack) this.events.notice("Camera unavailable — joining with it off.");
    }
    if (!this.isLive()) {
      this.releaseTracks(); // left while devices were being acquired
      return;
    }
    this.ready = true;
    const want = this.req;
    if (this.camTrack && !want.camera) {
      discard(this.camTrack); // turned off while it was being acquired
      this.camTrack = null;
    }
    const mic = !!this.micTrack && want.mic;
    if (this.micTrack) this.micTrack.enabled = mic;
    this.update({ mic, camera: !!this.camTrack, cameraId: this.cameraIdOf(this.camTrack) });
    this.refreshLocalStream();
    if (!mic) this.deps.system.setMuted(this.callId, true);

    const sig = this.deps.createSignaling(wsUrl(req.link));
    this.sig = sig;
    sig.onOpen(() => {
      this.awaitingJoined = true;
      sig.send("join", this.joinFrame());
    });
    sig.onClose(() => {
      if (this.state.phase === "in-call") this.update({ phase: "reconnecting", banner: "reconnecting" });
    });
    sig.on("joined", (m) => this.onJoined(m));
    sig.on("error", (m) => this.onServerError(m));
    sig.on("kicked", (m) => this.finish({ kind: "removed", reason: "kicked", by: m.by || "" }));
    sig.on("banned", (m) => this.finish({ kind: "removed", reason: "banned", by: m.by || "" }));
    sig.on("server-restarting", () => this.update({ banner: "reconnecting" }));
    sig.on("peer-joined", (m) => {
      this.roster.upsert(m as unknown as PeerInfo);
      this.chimes.joined(String(m.ref || ""));
    });
    sig.on("peer-left", (m) => {
      const ref = this.roster.refOf(m.id);
      this.roster.remove(m.id);
      this.chimes.left(ref);
    });
    sig.on("chat", (m) => this.chat.onChat(m));
    sig.on("poll", (m) => {
      this.polls.onPoll(m);
      this.chat.onPollEvent(String(m.action), String(m.id));
    });
    sig.on("sound", (m) => this.soundboard.onSound(m));
    sig.on("moderation", (m) => this.chat.onModeration(m));
    sig.on("peer-media-state", (m) => this.roster.patch(m.id, { mic: !!m.mic, camera: !!m.camera }));
    sig.on("peer-renamed", (m) => this.onRenamed(m));
    sig.on("peer-hand", (m) => {
      this.roster.patch(m.id, { hand: !!m.raised });
      this.reactions.onPeerHand(m);
    });
    sig.on("reaction", (m) => this.reactions.onReaction(m));
    sig.on("role", (m) => this.onRole(m));
    sig.on("muted", (m) => {
      this.onForceMuted(m.kind).catch((err) => this.deps.log.warn("[call] force-mute failed", err));
    });
    sig.on("quality", (m) => this.onQuality(m));
    sig.on("room-locked", () => this.moderation.onLocked(true));
    sig.on("room-unlocked", () => this.moderation.onLocked(false));
    sig.connect();
  }

  leave(): void {
    this.finish({ kind: "left" });
  }

  rename(name: string): "sent" | "empty" | "unchanged" | "offline" {
    // Mirror the server's sanitizeName so its echo matches pendingRename.
    const clean = [...name].filter((c) => !/\p{Cc}/u.test(c)).join("").trim().split(/\s+/).join(" ");
    const n = [...clean].slice(0, NAME_MAX).join("").trim();
    if (!n) return "empty";
    if (n === this.state.name) return "unchanged";
    if (!this.trySend("rename", { name: n })) return "offline";
    this.pendingRename = n;
    return "sent";
  }

  // Data saver: the SFU stops forwarding video to us. Remembered for the call and
  // re-sent after every joined; if offline now, the next joined sends it.
  setDataSaver(on: boolean): void {
    this.update({ dataSaver: on });
    this.trySend("set-receive-video", { enabled: !on });
  }

  async setMic(on: boolean, fromSystem = false): Promise<void> {
    if (!this.isLive()) return;
    if (!this.ready) {
      if (this.req) this.req = { ...this.req, mic: on };
      return;
    }
    const gen = ++this.micGen;
    if (on === this.state.mic) return; // equal: e.g. CallKit echoing our setMuted
    if (on && !this.micTrack) {
      const t = await this.deps.media.getMic();
      if (gen !== this.micGen || !this.isLive() || this.micTrack) {
        if (t) discard(t); // superseded (or a track appeared) while acquiring
        return;
      }
      if (!t) {
        this.events.notice("Microphone unavailable.");
        if (fromSystem) this.deps.system.setMuted(this.callId, true);
        return;
      }
      this.micTrack = t;
      if (this.peer) await this.peer.publish(t, "mic");
    }
    if (this.micTrack) this.micTrack.enabled = on;
    this.update({ mic: on });
    if (!fromSystem) this.deps.system.setMuted(this.callId, !on);
    this.sendMediaState();
  }

  async setCamera(on: boolean): Promise<void> {
    if (!this.isLive()) return;
    if (!on && !this.backgrounding) this.cameraBeforeBackground = false; // explicit off wins
    if (!this.ready) {
      if (this.req) this.req = { ...this.req, camera: on };
      return;
    }
    const gen = ++this.camGen;
    if (on === this.state.camera) return;
    if (!on) {
      const old = this.camTrack;
      this.camTrack = null;
      this.update({ camera: false });
      this.refreshLocalStream();
      if (this.peer) await this.peer.replaceTrack("camera", null);
      if (old) discard(old);
      this.sendMediaState();
      return;
    }
    let t: TrackLike | null;
    const choice: CameraChoice = { facing: this.state.facing, deviceId: this.cameraPick ?? undefined };
    this.cameraOns++;
    try {
      t = await this.deps.media.getCamera(choice);
      // The picked camera is gone (an iPad's USB camera unplugged): fall back to its facing.
      if (!t && choice.deviceId && gen === this.camGen && this.isLive()) t = await this.deps.media.getCamera({ facing: choice.facing });
    } finally {
      this.cameraOns--;
    }
    if (gen !== this.camGen || !this.isLive()) {
      if (t) discard(t);
      return;
    }
    if (!t) {
      this.events.notice("Camera unavailable.");
      return;
    }
    this.camTrack = t;
    this.update({ camera: true, cameraId: this.cameraIdOf(t) ?? choice.deviceId ?? null });
    this.refreshLocalStream();
    if (this.peer && !(await this.peer.replaceTrack("camera", t))) await this.peer.publish(t, "camera");
    this.sendMediaState();
  }

  async flipCamera(): Promise<void> {
    if (!this.isLive() || !this.ready) return;
    const facing: Facing = this.state.facing === "user" ? "environment" : "user";
    this.cameraPick = null;
    if (!this.state.camera) {
      this.update({ facing, cameraId: null });
      return;
    }
    await this.swapCamera({ facing });
  }

  // A camera picked in the devices sheet: swapped in live, or used by the next turn-on.
  async selectCamera(id: string, facing: Facing): Promise<void> {
    if (!this.isLive() || !this.ready) return;
    if (!this.state.camera) {
      this.cameraPick = id;
      this.update({ facing, cameraId: id });
      return;
    }
    if (id === this.state.cameraId) return;
    if (await this.swapCamera({ facing, deviceId: id })) this.cameraPick = id;
  }

  // Switches the live camera track to another camera in place; false when superseded or
  // the camera won't open. Never opens a second camera alongside the first: phones can't
  // run two at once (Android delivers no frames, iOS stalls for seconds). The track, its
  // sender and its background effect all stay as they are, unless the switch fails.
  private async swapCamera(choice: CameraChoice): Promise<boolean> {
    const t = this.camTrack;
    if (!t) return false; // a failed switch is still reopening
    const gen = ++this.camGen;
    const ok = await this.deps.media.switchCamera(t, choice);
    if (gen !== this.camGen || !this.isLive() || this.camTrack !== t) return false; // superseded, off, or ended
    if (!ok) return this.reopenCamera(t, choice);
    this.update({ facing: choice.facing, cameraId: this.cameraIdOf(t) ?? choice.deviceId ?? null });
    return true;
  }

  // After a failed switch the track is dead: Android closes the old camera before it
  // tries the new one, and a capturer with no camera refuses every later switch. (One
  // whose camera died by itself is in the same state.) So release it, then open the
  // wanted camera on a fresh track, or failing that the previous one.
  private async reopenCamera(dead: TrackLike, choice: CameraChoice): Promise<boolean> {
    const prev: CameraChoice = { facing: this.state.facing, deviceId: this.state.cameraId ?? undefined };
    // Turned off (or off and on again) meanwhile: that wins.
    const wanted = () => this.isLive() && this.state.camera && !this.camTrack;
    this.camTrack = null;
    this.refreshLocalStream();
    if (this.peer) await this.peer.replaceTrack("camera", null);
    discard(dead);
    let used = choice;
    let t = wanted() ? await this.deps.media.getCamera(choice) : null;
    if (!t && wanted()) {
      used = prev;
      t = await this.deps.media.getCamera(prev);
    }
    if (!wanted()) {
      if (t) discard(t);
      return false;
    }
    if (!t) {
      this.events.notice("Camera unavailable.");
      await this.setCamera(false);
      return false;
    }
    this.camTrack = t;
    this.update({ facing: used.facing, cameraId: this.cameraIdOf(t) ?? used.deviceId ?? null });
    this.refreshLocalStream();
    if (this.peer && !(await this.peer.replaceTrack("camera", t))) await this.peer.publish(t, "camera");
    if (used !== choice) this.events.notice("Could not switch camera.");
    return used === choice;
  }

  private cameraIdOf(t: TrackLike | null): string | null {
    return t?.getSettings?.().deviceId ?? null;
  }

  // Camera off in the background on both platforms (spec); on return, restore it if
  // it was on, and reconnect at once if the socket died while we were away.
  async onAppState(s: "active" | "background" | "inactive"): Promise<void> {
    if (!this.isLive()) return;
    if (s === "background") {
      if (!this.ready) {
        // Still acquiring devices: amend the request so join() leaves the camera off.
        if (this.req?.camera) {
          this.cameraBeforeBackground = true;
          this.req = { ...this.req, camera: false };
        }
        return;
      }
      // A camera-on still acquiring (the user's or a restore) counts: backgrounding
      // cancels it but keeps the intent.
      const pending = this.cameraOns > 0 || this.restores > 0;
      this.camGen++; // supersedes any camera acquisition in flight
      if (this.state.camera || pending) {
        this.cameraBeforeBackground = true;
        this.backgrounding = true;
        try {
          await this.setCamera(false);
        } finally {
          this.backgrounding = false;
        }
      }
      return;
    }
    if (s === "active") {
      if (this.sig && !this.sig.isOpen) this.sig.reconnectNow();
      if (this.cameraBeforeBackground) {
        this.cameraBeforeBackground = false; // a background during the restore sets it again
        this.restores++;
        try {
          await this.setCamera(true);
        } finally {
          this.restores--;
        }
      }
    }
  }

  // Debug overlay lines: the call's own state, then the media connection's.
  async debugStats(): Promise<string[]> {
    const s = this.state;
    const bg = this.background.getSnapshot();
    const head = [
      `${s.phase}${s.banner ? ` (${s.banner})` : ""} #${s.slug} ${s.role || "-"} sig ${this.sig?.isOpen ? "open" : "closed"} peers ${s.participants.length}`,
      `mic ${s.mic} cam ${s.camera} ${s.facing} saver ${s.dataSaver} share ${this.screenShare.getSnapshot().status} bg ${bg.applied}`,
    ];
    return [...head, ...(this.lastPeer?.debugStats ? await this.lastPeer.debugStats() : ["no media connection"])];
  }

  // Debug report sections: a short summary, and the bulky detail (offers, answers and
  // raw stats) that goes last. Participants are listed by id and media state, not name.
  async debugReport(): Promise<{ summary: Section[]; detail: Section[] }> {
    const people = this.roster.list().map((p) =>
      `${p.id} ${p.role || "-"} mic ${p.mic} cam ${p.camera} video ${!!p.video} screen ${!!p.screen}`);
    return {
      summary: [
        ["call", [`host ${this.req?.link.host ?? "-"}`, ...(await this.debugStats())]],
        ["participants", people.length ? people : ["(none)"]],
      ],
      detail: this.lastPeer?.debugDump ? await this.lastPeer.debugDump() : [],
    };
  }

  onNetworkChange(connected: boolean): void {
    if (connected && this.isLive() && this.sig && !this.sig.isOpen) this.sig.reconnectNow();
  }

  async onSystemMute(muted: boolean): Promise<void> {
    await this.setMic(!muted, true);
  }

  onSystemEnd(): void {
    this.leave();
  }

  async onHold(held: boolean): Promise<void> {
    if (held) {
      if (this.micBeforeHold === null) this.micBeforeHold = this.ready ? this.state.mic : !!this.req?.mic;
      await this.setMic(false, true);
      return;
    }
    const restore = this.micBeforeHold;
    this.micBeforeHold = null;
    if (restore) await this.setMic(true, true);
  }

  // --- server frames ---

  private onJoined(m: Frame) {
    this.awaitingJoined = false;
    const first = !this.joinedOnce;
    this.joinedOnce = true;
    if (m.quality) this.quality = { camera: m.quality.camera || "auto", screen: m.quality.screen || "auto" };
    // Reset before the server's chat replay, which follows this frame.
    this.chat.clear();
    this.polls.seed(m.poll);
    this.moderation.seed(m, !!this.req?.locked, first);
    if (m.poll?.id) this.chat.addPollCard(m.poll.id);
    this.soundboard.reset();
    this.reactions.reset();
    if (this.state.dataSaver) this.sig?.send("set-receive-video", { enabled: false });
    if (!this.boardRequested) {
      this.boardRequested = true;
      const origin = this.req!.link.origin;
      this.deps.fetchBoard(origin).then((list) => {
        if (list) this.soundboard.setBoard(list, origin);
        else this.soundboard.unavailable();
      }).catch(() => this.soundboard.unavailable());
    }
    this.clock.anchor(m.roomAge, this.deps.now());
    this.chimes.seed(m.peers || []);
    this.roster.seed((m.peers || []) as PeerInfo[]);
    this.update({ phase: "in-call", banner: "", selfId: m.selfId, role: m.role || "" });
    if (first) this.deps.system.connected(this.callId);
    this.rebuildPeer();
  }

  private onServerError(m: Frame) {
    if (this.awaitingJoined || !this.joinedOnce) {
      // A rejoin refused for the password: the room was locked while we were away
      // (an older server; a current one admits members it already let in).
      if (this.joinedOnce && m.code === "bad-password") {
        this.finish({ kind: "rejected", code: "locked-while-away", text: LOCKED_WHILE_AWAY_TEXT });
        return;
      }
      this.finish({ kind: "rejected", code: m.code || "error", text: joinErrorText(m.code || "", m.message || "") });
      return;
    }
    const text = inCallErrorText(m.code || "", m.message || "");
    this.events.notice(text);
    this.chat.notice(text);
  }

  private onRenamed(m: Frame) {
    if (m.id === this.state.selfId) {
      if (this.req) this.req = { ...this.req, name: m.name }; // the next join must carry it
      this.update({ name: m.name });
      if (this.pendingRename !== null && m.name === this.pendingRename) this.events.selfRenamed?.(m.name);
      this.pendingRename = null;
      return;
    }
    this.roster.patch(m.id, { name: m.name });
  }

  private onRole(m: Frame) {
    if (m.id === this.state.selfId) this.update({ role: m.role });
    else this.roster.patch(m.id, { role: m.role });
  }

  private async onForceMuted(kind: string) {
    if (kind === "mic") await this.setMic(false);
    else if (kind === "camera") await this.setCamera(false);
    else if (kind === "screen") this.screenShare.stop("op");
  }

  private onQuality(m: Frame) {
    this.quality = { camera: m.camera || "auto", screen: m.screen || "auto" };
    this.peer?.setQuality(this.quality.camera, this.quality.screen);
    this.moderation.onQuality(m);
  }

  // --- media ---

  // The server builds a fresh SFU peer on every join, so ours is rebuilt to match
  // and republishes whatever we currently send.
  private rebuildPeer() {
    this.peer?.close();
    const peer = this.deps.createPeer(this.sig!, {
      remoteTrack: (e) => {
        if (e.kind === "camera" || e.kind === "mic" || e.kind === "screen" || e.kind === "screen-audio") {
          this.roster.setStream(e.participantId, e.kind, e.stream);
        }
        if (e.kind === "screen" || e.kind === "screen-audio") this.chimes.shareStarted(this.roster.refOf(e.participantId));
      },
      peerGone: (e) => {
        if (!e.participantId) return;
        if (e.kind === "camera" || e.kind === "mic" || e.kind === "screen" || e.kind === "screen-audio") {
          this.roster.setStream(e.participantId, e.kind, null);
        }
        const p = this.roster.get(e.participantId);
        if (p && !p.screen && !p.screenAudio) this.chimes.shareStopped(p.ref);
      },
      error: (e) => this.deps.log.warn(`[call] peer ${e.phase} failed`, e.error),
      mediaFailed: () => {
        this.update({ banner: "media-lost" });
        this.sig?.reconnectNow();
      },
    });
    this.peer = peer;
    this.lastPeer = peer;
    peer.setQuality(this.quality.camera, this.quality.screen);
    peer.setCameraSourceHeight(this.cameraHeightCap);
    const local: Array<{ track: TrackLike; kind: Kind }> = [];
    if (this.micTrack) local.push({ track: this.micTrack, kind: "mic" });
    if (this.camTrack) local.push({ track: this.camTrack, kind: "camera" });
    const screen = this.screenShare.liveTrack();
    if (screen) local.push({ track: screen, kind: "screen" });
    peer.start(local).catch((err) => this.deps.log.warn("[call] peer start failed", err));
  }

  private sendMediaState() {
    if (this.state.phase === "in-call") this.sig?.send("media-state", { mic: this.state.mic, camera: this.state.camera });
  }

  // Sends only when the server can receive it; Signaling drops frames sent while
  // reconnecting, so callers must be told rather than lose the user's input.
  private trySend(type: string, fields: Record<string, unknown>): boolean {
    if (this.state.phase !== "in-call" || !this.sig?.isOpen) return false;
    this.sig.send(type, fields);
    return true;
  }

  private joinFrame() {
    const r = this.req!;
    return {
      name: r.name, password: r.password, gravatar: r.gravatar, token: r.link.token, invite: r.link.invite,
      session: this.session, mic: this.state.mic, camera: this.state.camera,
    };
  }

  private refreshLocalStream() {
    this.update({ localStream: this.camTrack ? this.deps.media.createStream([this.camTrack]) : null });
    this.syncBackground();
  }

  // Quality tiers scale from the camera's real outgoing height, which an effect can
  // shrink (Android). Re-sent only when it changes.
  private syncCameraHeight() {
    const on = this.background.getSnapshot().applied !== "none";
    const settings = this.camTrack?.getSettings?.();
    const cap = on && settings ? effectOutputHeight(settings, this.deps.effectMaxLongSide) : null;
    if (cap === this.cameraHeightCap) return;
    this.cameraHeightCap = cap;
    this.peer?.setCameraSourceHeight(cap);
  }

  // The background effect follows whichever camera track is current.
  private syncBackground() {
    this.background.setTrack(this.camTrack).catch((err) => this.deps.log.warn("[call] background failed", err));
  }

  private releaseTracks() {
    if (this.micTrack) discard(this.micTrack);
    if (this.camTrack) discard(this.camTrack);
    this.micTrack = null;
    this.camTrack = null;
    this.update({ localStream: null });
    this.syncBackground();
  }

  private isLive(): boolean {
    return this.state.phase !== "idle" && this.state.phase !== "ended";
  }

  private finish(outcome: CallOutcome) {
    if (this.state.phase === "ended") return;
    this.camWatcher = null;
    this.stopCameraPoll();
    this.screenShare.stop("leave");
    this.sig?.stop();
    this.peer?.close();
    this.peer = null;
    this.releaseTracks();
    this.chimes.dispose();
    this.soundboard.reset();
    this.reactions.reset();
    if (this.callId) this.deps.system.end(this.callId);
    this.update({ phase: "ended", banner: "" });
    this.events.end(outcome);
  }

  private update(patch: Partial<CallState>) {
    this.state = { ...this.state, ...patch };
    this.events.change(this.state);
    this.syncCameraPoll();
  }

  // The devices sheet's camera list: fn gets it now and every couple of seconds while
  // set, so a camera plugged in or out shows up without reopening. null stops.
  watchCameras(fn: ((list: Camera[]) => void) | null): void {
    this.camWatcher = fn;
    this.stopCameraPoll();
    if (fn) this.checkCameras().catch(() => {});
    else this.syncCameraPoll();
  }

  private syncCameraPoll() {
    if (!this.deps.media.listCameras) return;
    const want = this.isLive() && (this.camWatcher !== null || this.state.camera);
    if (!want) this.stopCameraPoll();
    else if (this.camPoll === null) this.camPoll = this.deps.timers.setTimeout(() => {
      this.camPoll = null;
      this.checkCameras().catch(() => {});
    }, this.camWatcher ? CAMERA_LIST_WATCHED_MS : CAMERA_LIST_MS);
  }

  private stopCameraPoll() {
    if (this.camPoll !== null) this.deps.timers.clearTimeout(this.camPoll);
    this.camPoll = null;
    this.camPollGen++; // a list in flight is stale
  }

  private async checkCameras() {
    const list = this.deps.media.listCameras;
    if (!list || !this.isLive()) return;
    const gen = this.camPollGen;
    const activeId = this.state.camera ? this.state.cameraId : null;
    let cams: Camera[] | null = null;
    try {
      cams = await list();
    } catch {
      cams = null;
    }
    if (gen !== this.camPollGen || !this.isLive()) return;
    if (cams) {
      this.camWatcher?.(cams);
      const gone = activeId !== null && this.camSeen.has(activeId) && !cams.some((c) => c.id === activeId);
      for (const c of cams) this.camSeen.add(c.id);
      // Only if it is still the camera in use: a switch or turn-off meanwhile wins.
      if (gone && this.state.camera && this.state.cameraId === activeId) {
        this.deps.log.warn(`camera ${activeId} went away; turning the camera off`);
        if (this.cameraPick === activeId) this.cameraPick = null;
        this.events.notice("Camera disconnected.");
        await this.setCamera(false);
        return; // setCamera's update re-arms polling as needed
      }
    }
    this.syncCameraPoll();
  }
}
