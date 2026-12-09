// In-call controls: a local control bar for every participant, plus op-only
// moderation.
//
// Local controls (all participants):
//   - mute        -> Media.toggleMic() (just disables the track; device stays open)
//   - camera      -> Media.enableCamera()/disableCamera() (releases the device when
//                    off, so its indicator light goes out; re-acquires when on)
//   - screenshare -> Media.startScreen()/stopScreen(); the resulting track is
//                    published to / unpublished from the SFU as kind "screen".
//   - leave       -> onLeave() (app.js tears the call down)
// Button labels always reflect live state. Screen state is driven off Media's
// own screen-start/screen-stop events so the browser's native "Stop sharing"
// UI keeps the button (and the SFU publication) honest.
//
// Op controls (only when the joined role is "op"):
//   - per remote tile: kick / mute / ban  -> Signaling "kick" | "mute-peer" |
//     "ban" {id, kind?}. opActionsFor(participant) returns the tile's button
//     group; grid.js places it. Non-ops get null, so the markup never exists.
//   - a room lock toggle -> Signaling "set-lock" {password?} (empty password
//     unlocks). The lock INDICATOR reflects the authoritative room-locked /
//     room-unlocked broadcasts, never the click.
//
// Inbound "muted" {kind} (an op muted THIS client) disables the named local
// track as a re-enableable nudge and reflects it on the buttons + self tile.

import { loadMediaPrefs, saveMediaPrefs, loadLayoutPrefs, saveLayoutPrefs } from "../lib/prefs.js";
import { QUALITY_TIERS } from "../lib/quality.js";
import { svgIcon, MIC_PATHS, MIC_OFF_PATHS, CAM_PATHS, CAM_OFF_PATHS, EYE_PATHS, EYE_OFF_PATHS, SPEAKER_PATHS, SPEAKER_OFF_PATHS, WAVE_PATHS } from "../lib/icons.js";
import { confirmDialog } from "../lib/confirm.js";
import { primeAudio, unlockSounds } from "../lib/sounds.js";
import { shortcutFor } from "../lib/shortcuts.js";
import { soundboardFromPage, boardButtonState, boardToggleTitle } from "../lib/soundboard.js";
import { HAND, REACTIONS, handTitle } from "../lib/reactions.js";
import { fullscreenSupported, isFullscreen, toggleFullscreen } from "../lib/fullscreen.js";
import { fillDeviceSelect, findDevice, labelOf } from "../lib/deviceSelect.js";
import { BackgroundPicker } from "./background.js";
import { log } from "../lib/log.js";

// Tiny DOM helper: el("button", {class:"x", onClick:fn}, "text"). The "text" key
// sets textContent, so any caller string is inert markup-wise.
function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) node.setAttribute(k, "");
    else if (v !== false && v != null) node.setAttribute(k, v);
  }
  for (const kid of kids) if (kid != null) node.append(kid);
  return node;
}

// Camera-grid column choices: Auto (value null) or a fixed 2/3/4.
const COLS_OPTIONS = [
  { label: "Auto", value: null },
  { label: "2", value: 2 },
  { label: "3", value: 3 },
  { label: "4", value: 4 },
];

// True when a key event's target is a control the browser already handles Space for
// (typing into a field, or activating a focused button/link) — so push-to-talk leaves
// Space alone there.
function isInteractive(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  switch (el.tagName) {
    case "INPUT":
    case "TEXTAREA":
    case "SELECT":
    case "OPTION":
    case "BUTTON":
    case "A":
      return true;
    default:
      return false;
  }
}

export class Controls {
  // { media, peer, signaling, role, onLeave }. role is the joined role; only "op"
  // renders moderation. Call attachGrid(grid) after construction so toggles can
  // refresh the self tile's indicators.
  constructor({ media, peer, signaling, role, onLeave, lowBandwidth, onLowBandwidth } = {}) {
    this.media = media || null;
    this.peer = peer || null;
    this.signaling = signaling || null;
    this.isOp = role === "op";
    this.onLeave = typeof onLeave === "function" ? onLeave : () => {};
    // Per-user "data saver": when on, this client downloads no video (audio only).
    // Local and independent of everyone else; onLowBandwidth lets app.js (un)gate our
    // downlink and persist the choice. The initial value is the restored preference.
    this.lowBandwidth = !!lowBandwidth;
    this.onLowBandwidth = typeof onLowBandwidth === "function" ? onLowBandwidth : () => {};
    this.grid = null;

    // Pinned camera-grid column count (2/3/4) or null for auto, restored from last time.
    const savedCols = loadLayoutPrefs().columns;
    this._cols = savedCols === 2 || savedCols === 3 || savedCols === 4 ? savedCols : null;

    // Hide-self-view: hide our OWN camera tile from our OWN grid (local only), restored.
    this._selfHidden = !!loadLayoutPrefs().selfHidden;

    // Chosen audio-output device (setSinkId), restored; "" = the browser default output.
    // _speakerWanted is the saved choice ({id, label}); _speakerId is what is in use
    // now, which drops to the default while the chosen speaker is unplugged and
    // returns to it when it is back.
    this._speakerWanted = { id: loadMediaPrefs().speakerId || "", label: loadMediaPrefs().speakerLabel || "" };
    this._speakerId = this._speakerWanted.id;

    // Current session video caps (tier ids), kept in sync via setQualityState so the op
    // menu — built now or on a mid-call promotion — always reflects the live values.
    this._qCam = "auto";
    this._qScr = "auto";

    this.sharing = false; // local screen-share active?
    this.locked = false; // authoritative room lock state (from broadcasts)

    // Soundboard. State is driven ENTIRELY by the server's `sound` broadcasts
    // (non-authoritative UI): soundPlaying is the room's playing sound id ("" when
    // idle) and locks the board for everyone, soundByMe is true only for the
    // participant who started it (they alone may stop it). _startPending records that
    // WE just asked to start, so when the accepting broadcast returns we know it is
    // ours. Each sound's Audio element is created lazily on first use.
    this.board = soundboardFromPage();
    this.soundPlaying = "";
    this.soundByMe = false;
    this._startPending = false;
    this.boardAudio = new Map(); // sound id -> Audio
    this._onBoardEnded = (e) => this._reportSoundEnded(e.target);
    this.nsOn = false; // noise suppression active? (opt-in; default OFF, like Jitsi)
    this.nsBusy = false; // true while the ~2MB worklet loads / graph (re)builds

    this._build();

    // Screen state follows Media's events: startScreen/stopScreen AND the
    // browser's own "Stop sharing" UI both surface here, so the button and the
    // SFU publication stay in sync no matter who ended the share.
    this._onScreenStart = (e) => this._onScreenStarted(e);
    this._onScreenStop = () => this._onScreenStopped();
    this._onScreenChange = (e) => this._onScreenChanged(e);
    // A camera/mic unplugged mid-call, and any plug/unplug at all (menus refresh).
    this._onDeviceLostEv = (e) => this._onDeviceLost(e.detail && e.detail.kind);
    this._onDevicesChangedEv = (e) => this._onDevicesChanged(e.detail);
    if (this.media) {
      this.media.addEventListener("screen-start", this._onScreenStart);
      this.media.addEventListener("screen-stop", this._onScreenStop);
      this.media.addEventListener("screen-change", this._onScreenChange);
      this.media.addEventListener("device-lost", this._onDeviceLostEv);
      this.media.addEventListener("devices-changed", this._onDevicesChangedEv);
    }

    // Chat panel state (wired via attachChat).
    this.chat = null;
    this.chatOpen = false;
    this.unread = 0;

    // Autohide: reveal on any pointer/keyboard activity, hide after a few seconds
    // idle. Window-level so activity anywhere on the call surface counts.
    this._hideDelayMs = 3000;
    this._hideTimer = null;
    this._activityEvents = ["mousemove", "mousedown", "touchstart", "keydown", "focusin"];
    this._onActivity = () => this._revealControls();
    for (const ev of this._activityEvents) {
      window.addEventListener(ev, this._onActivity, { passive: true });
    }

    // iOS Safari blocks HTMLAudioElement.play() outside a user gesture until the
    // element has been played once within one. The soundboard and chimes are played
    // from network events, so prime every sound element on the first REAL gesture in
    // the call (once), then drop these listeners. mousemove is deliberately excluded —
    // it is not a user-activation gesture.
    this._audioUnlocked = false;
    this._audioUnlockEvents = ["touchstart", "mousedown", "keydown"];
    this._onAudioUnlock = () => {
      if (this._audioUnlocked) return;
      this._audioUnlocked = true;
      for (const s of this.board) primeAudio(this._boardSound(s));
      unlockSounds();
      this._removeAudioUnlock();
    };
    for (const ev of this._audioUnlockEvents) {
      window.addEventListener(ev, this._onAudioUnlock, { passive: true });
    }

    // Push-to-talk: hold Space to go live while muted, release to re-mute. Separate
    // (non-passive) key listeners so they can preventDefault the page scroll.
    this._pttHeld = false; // Space currently held for PTT
    this._pttUnmuted = false; // we temporarily unmuted for this hold
    this._onKeyDown = (e) => {
      this._pttKeyDown(e);
      this._shortcutKeyDown(e); // V = video, M = mic
    };
    this._onKeyUp = (e) => this._pttKeyUp(e);
    this._onWinBlur = () => this._pttRelease(); // releasing focus while held must re-mute
    window.addEventListener("keydown", this._onKeyDown);
    window.addEventListener("keyup", this._onKeyUp);
    window.addEventListener("blur", this._onWinBlur);
    // Close the Share / mic / camera popovers on any pointer-down outside them.
    this._onDocPointer = (e) => {
      if (this.shareMenu && !this.shareMenu.hidden && this.shareWrap && !this.shareWrap.contains(e.target)) {
        this.shareMenu.hidden = true;
      }
      if (this.shareLiveMenu && !this.shareLiveMenu.hidden && this.shareWrap && !this.shareWrap.contains(e.target)) {
        this.shareLiveMenu.hidden = true;
        this.shareArrow.setAttribute("aria-expanded", "false");
      }
      if (this.micMenu && !this.micMenu.hidden && this.micWrap && !this.micWrap.contains(e.target)) {
        this.micMenu.hidden = true;
        this.micArrow.setAttribute("aria-expanded", "false");
      }
      if (this.cameraMenu && !this.cameraMenu.hidden && this.cameraWrap && !this.cameraWrap.contains(e.target)) {
        this.cameraMenu.hidden = true;
        this.cameraArrow.setAttribute("aria-expanded", "false");
      }
      if (this.settingsMenu && !this.settingsMenu.hidden && this.settingsWrap && !this.settingsWrap.contains(e.target)) {
        this.settingsMenu.hidden = true;
        this.settingsBtn.setAttribute("aria-expanded", "false");
      }
      if (this.reactMenu && !this.reactMenu.hidden && this.reactWrap && !this.reactWrap.contains(e.target)) {
        this.reactMenu.hidden = true;
        this.reactArrow.setAttribute("aria-expanded", "false");
      }
      if (this.soundMenu && !this.soundMenu.hidden && this.soundWrap && !this.soundWrap.contains(e.target)) {
        this.soundMenu.hidden = true;
        this.soundBtn.setAttribute("aria-expanded", "false");
      }
    };
    document.addEventListener("pointerdown", this._onDocPointer);
    // Fullscreen can also be left with Esc or a system gesture, with no click through us,
    // so the button's state follows the document's event rather than its own handler.
    this._onFullscreenChange = () => this._setFullscreenButton();
    document.addEventListener("fullscreenchange", this._onFullscreenChange);
    // An open settings menu re-fits when the viewport changes (rotation, a mobile URL
    // bar collapsing, the window being resized).
    this._onWinResize = () => {
      if (this.settingsMenu && !this.settingsMenu.hidden) this._fitSettingsMenu();
    };
    window.addEventListener("resize", this._onWinResize);
    this._revealControls(); // start visible, then arm the idle timer
  }

  attachGrid(grid) {
    this.grid = grid || null;
    if (this.grid && this._cols) this.grid.setColumns(this._cols); // apply the restored choice
    if (this.grid) this.grid.setSelfHidden(this._selfHidden); // restore hide-self-view
    if (this.grid && this._speakerId) this.grid.setAudioOutput(this._speakerId); // restore output device
    // The saved id may have been re-issued since (found again by name), so check it
    // against the real list once.
    if (this.grid && this._speakerWanted.label && this.media) {
      this.media
        .enumerate()
        .then((d) => this._followSpeaker(d.speakers || []))
        .catch(() => {});
    }
  }

  // --- chat panel toggle ---

  // Wire the chat panel so the toggle button shows/hides it. The panel starts
  // hidden; keep the button + unread badge in sync with that.
  attachChat(chat) {
    this.chat = chat || null;
    this.chatOpen = false;
    if (this.chat) this.chat.setVisible(false);
    if (this.chat) this.chat.setOp(this.isOp);
    this._clearUnread();
    this._setChatButton();
  }

  _toggleChat() {
    if (!this.chat) return;
    this.chatOpen = !this.chatOpen;
    this.chat.setVisible(this.chatOpen);
    if (this.chatOpen) this._clearUnread();
    this._setChatButton();
  }

  // Close the panel from outside the control bar — the chat pane's own ✕ routes here
  // rather than hiding itself, so this stays the single owner of chatOpen and the
  // toggle button can never disagree with what's on screen. Idempotent.
  closeChat() {
    if (!this.chat || !this.chatOpen) return;
    // Hiding the panel takes whatever was focused inside it (the compose box, the ✕)
    // out of the page, which drops keyboard focus to <body> — so Tab would restart from
    // the top of the document. Hand focus to the toggle instead: it is where the panel
    // came from, and Enter there reopens it.
    const refocus = this.chat.el && this.chat.el.contains(document.activeElement);
    this.chatOpen = false;
    this.chat.setVisible(false);
    this._setChatButton();
    if (refocus) this.chatBtn.focus();
  }

  // Called by app.js on every inbound chat frame. While the panel is closed this
  // bumps an unread badge so new messages don't go unnoticed.
  notifyChatActivity() {
    if (this.chatOpen) return;
    this.unread += 1;
    this.chatBadge.textContent = this.unread > 99 ? "99+" : String(this.unread);
    this.chatBadge.hidden = false;
  }

  _clearUnread() {
    this.unread = 0;
    this.chatBadge.textContent = "";
    this.chatBadge.hidden = true;
  }

  _setChatButton() {
    this.chatBtn.classList.toggle("active", this.chatOpen);
  }

  // --- autohide control bar ---

  _revealControls() {
    document.body.classList.remove("ui-idle");
    if (this._hideTimer) clearTimeout(this._hideTimer);
    this._hideTimer = setTimeout(() => this._maybeHide(), this._hideDelayMs);
  }

  _maybeHide() {
    this._hideTimer = null;
    // Never hide while a control has focus (keyboard users) — reschedule instead.
    if (this.el.contains(document.activeElement)) {
      this._hideTimer = setTimeout(() => this._maybeHide(), this._hideDelayMs);
      return;
    }
    document.body.classList.add("ui-idle");
  }

  _build() {
    // Mic + camera are SPLIT buttons: the main button toggles mute/video, and a caret
    // on its right opens a small menu to switch that input's device on the fly. Each
    // menu is populated fresh on open (labels/ids appear once permission is granted;
    // hot-plugged devices show up), and a change hot-swaps via replaceTrack — no
    // renegotiation, and for the mic the NS graph is rebuilt.
    this.muteBtn = el("button", { type: "button", class: "ctl mic icon", onClick: () => this._toggleMic() });
    this.micSelect = el("select", { class: "device", onChange: () => this._switchMicDevice() });
    // Output-device selection rides in the SAME mic menu (saves a control-bar button), but
    // only where the browser can actually switch outputs (Chrome/Edge/Firefox; NOT iOS).
    this._outputSupported = typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
    this.speakerSelect = this._outputSupported
      ? el("select", { class: "device", onChange: () => this._switchSpeakerDevice() })
      : null;
    this.micArrow = this._deviceArrow("Choose microphone", () => this._toggleMicMenu());
    this.micMenu = this._deviceMenu2("Microphone", this.micSelect, "Speaker", this.speakerSelect);
    this.micWrap = el("div", { class: "split-ctl" }, this.muteBtn, this.micArrow, this.micMenu);

    this.cameraBtn = el("button", { type: "button", class: "ctl cam icon", onClick: () => this._toggleCamera() });
    this.cameraSelect = el("select", { class: "device", onChange: () => this._switchCameraDevice() });
    this.cameraArrow = this._deviceArrow("Choose camera", () => this._toggleCameraMenu());
    this.cameraMenu = this._deviceMenu("Camera", this.cameraSelect);
    this.cameraWrap = el("div", { class: "split-ctl" }, this.cameraBtn, this.cameraArrow, this.cameraMenu);
    // "Share" opens a small menu (Screen / Audio) when idle; while sharing it becomes
    // "Stop share" and a click stops it. One share at a time (one screenStream).
    // While sharing, a caret beside it opens a second menu with "Change stream": pick a
    // different window/tab in place, without the stop+start (and the room's "bloop").
    this.shareBtn = el("button", { type: "button", class: "ctl present", onClick: () => this._onShareClick() });
    this.shareMenu = el(
      "div",
      { class: "ctl-menu", hidden: true },
      el("button", { type: "button", class: "ctl-menu-item", onClick: () => this._share("screen") }, "Screen"),
      el("button", { type: "button", class: "ctl-menu-item", onClick: () => this._share("audio") }, "Audio"),
    );
    this.shareArrow = this._deviceArrow("More sharing options", () => this._toggleShareLiveMenu());
    this.shareArrow.hidden = true; // only while sharing
    this.shareLiveMenu = el(
      "div",
      { class: "ctl-menu", hidden: true },
      el("button", { type: "button", class: "ctl-menu-item", onClick: () => this._changeShare() }, "Change stream"),
    );
    this.shareWrap = el("div", { class: "menu-wrap" }, this.shareBtn, this.shareArrow, this.shareMenu, this.shareLiveMenu);
    // Noise suppression: opt-in (default OFF — it adds CPU/latency, so the user
    // enables it), and disabled while the large worklet loads on first enable.
    this.nsBtn = el("button", { type: "button", class: "ctl ns icon", onClick: () => this._onNsToggle() }, svgIcon(WAVE_PATHS));

    // Camera columns as an inline segmented group (reuses _pickCols/_markColsActive),
    // placed into the ☰ menu below.
    this.colsSeg = el(
      "div",
      { class: "seg cols-seg" },
      ...COLS_OPTIONS.map((opt) =>
        el("button", { type: "button", class: "ctl-menu-item cols-item", "data-cols": String(opt.value ?? "auto"), onClick: () => this._pickCols(opt.value) }, opt.label),
      ),
    );

    this.hideSelfBtn = el("button", {
      type: "button", class: "ctl hide-self icon",
      "aria-label": "Hide yourself from your view",
      onClick: () => this._toggleSelfHidden(),
    });
    this._setSelfHiddenButton();

    // Deafen: mute ALL incoming audio locally. Lives in the ☰ menu; while deafened the
    // ☰ button lights up so the state stays visible from the bar. Transient — every
    // call starts un-deafened.
    this.deafenBtn = el("button", {
      type: "button", class: "ctl deafen icon",
      "aria-label": "Deafen (mute all incoming audio)",
      onClick: () => this._toggleDeafen(),
    });
    this._deafened = false;

    // Chat toggle: shows/hides the (default-hidden) chat panel; the badge counts
    // unread messages that arrive while the panel is closed.
    this.chatBadge = el("span", { class: "chat-badge", hidden: true });
    // Compact icon toggle (title/aria give it an accessible name) so it doesn't
    // dominate the control bar; the badge counts unread while the panel is closed.
    this.chatBtn = el(
      "button",
      { type: "button", class: "ctl chat icon", title: "Toggle chat", "aria-label": "Toggle chat", onClick: () => this._toggleChat() },
      el("span", { class: "glyph", text: "💬" }),
      this.chatBadge,
    );

    // Soundboard: a compact icon (matching the chat toggle) opening a popover with one
    // emoji button per board sound, each played for everyone, synchronized.
    // Non-authoritative — a click just sends intent; the server's broadcast drives
    // the actual state. A build with an empty board gets no control at all.
    this.soundWrap = null;
    if (this.board.length) {
      this.soundBtn = el(
        "button",
        { type: "button", class: "ctl soundboard icon", "aria-label": "Soundboard", "aria-haspopup": "menu", "aria-expanded": "false", onClick: () => this._toggleSoundMenu() },
        el("span", { class: "glyph", text: "🎶" }),
      );
      this.soundItems = new Map(); // sound id -> its board button
      for (const s of this.board) {
        this.soundItems.set(s.id, el("button", { type: "button", class: "ctl-menu-item board-item", onClick: () => this._onBoardClick(s.id) }, s.label));
      }
      this.soundMenu = el("div", { class: "ctl-menu soundboard-menu", hidden: true }, ...this.soundItems.values());
      this.soundWrap = el("div", { class: "menu-wrap" }, this.soundBtn, this.soundMenu);
    }

    // Reactions: a split control. The main button raises/lowers your hand (sticky,
    // server-stored, shown on your tile until lowered); the caret opens a picker of
    // one-shot emoji that float up on your tile for everyone. Non-authoritative like
    // the soundboard: we send intent, and the server's peer-hand / reaction broadcasts
    // (which include us) drive what renders.
    this.handRaised = false;
    this.handBtn = el(
      "button",
      { type: "button", class: "ctl hand icon", onClick: () => this._toggleHand() },
      el("span", { class: "glyph", text: HAND }),
    );
    this.reactArrow = this._deviceArrow("More reactions", () => this._toggleReactMenu());
    this.reactMenu = el(
      "div",
      { class: "ctl-menu react-menu", hidden: true },
      ...REACTIONS.map((emoji) =>
        el("button", { type: "button", class: "ctl-menu-item react-item", title: `React ${emoji}`, "aria-label": `React ${emoji}`, onClick: () => this._react(emoji) }, emoji),
      ),
    );
    this.reactWrap = el("div", { class: "split-ctl" }, this.handBtn, this.reactArrow, this.reactMenu);
    this._setHandButton(false);

    // Full screen: hands the whole page to the browser, which on a phone also reclaims
    // the space the URL bar and chrome occupy. A row in the ☰ menu. Feature-detected,
    // and the row is simply absent where the root element cannot go fullscreen
    // (notably iOS Safari), so the menu never carries a control that does nothing.
    this.fullscreenBtn = fullscreenSupported()
      ? el("button", { type: "button", class: "ctl fullscreen icon", onClick: () => this._toggleFullscreen() })
      : null;
    this._setFullscreenButton();

    // Low-bandwidth (data saver): a per-user switch that asks the SFU to stop
    // forwarding ALL inbound video to us (audio only). Available to everyone and
    // affects only our own downlink; the grid collapses to audio-only on its own as
    // the server renegotiates our video away.
    this.lowBwBtn = el("button", { type: "button", class: "ctl lowbw", onClick: () => this._toggleLowBandwidth() });
    this._setLowBwButton();

    // ☰ settings menu: houses the low-frequency controls so the bar stays lean. Built
    // here, after nsBtn/hideSelfBtn/deafenBtn/fullscreenBtn/lowBwBtn/colsSeg all exist.
    this.settingsBtn = el(
      "button",
      { type: "button", class: "ctl settings icon", title: "Settings", "aria-label": "Settings", "aria-haspopup": "menu", "aria-expanded": "false", onClick: () => this._toggleSettingsMenu() },
      el("span", { class: "glyph", text: "☰" }),
    );
    this._setDeafenButton(); // after settingsBtn exists: it mirrors the deafen state
    // Rename: change your own display name. Enter submits; Esc reverts + closes.
    this.renameInput = el("input", {
      class: "rename-input device", type: "text", maxlength: "24",
      "aria-label": "Your display name",
      onKeydown: (e) => {
        if (e.key === "Enter") { e.preventDefault(); this._submitRename(); }
        else if (e.key === "Escape") { e.preventDefault(); this._closeMenus(); }
      },
    });
    // Background effects, compact variant so the popover stays a sane width. A
    // watchdog revert is never persisted — see the same rule on the denoise
    // toggle below: writing a state the user did not choose means reading it back
    // forever as though they had.
    this.backgroundPicker = new BackgroundPicker({
      media: this.media,
      compact: true,
      onChange: (effectId, reverted) => {
        if (!reverted) saveMediaPrefs({ background: effectId });
      },
    });
    this.settingsMenu = el(
      "div",
      { class: "ctl-menu settings-menu", hidden: true },
      this._settingsRow("Name", this.renameInput),
      // The quick toggles share one unlabeled row of icon buttons; each carries its
      // name (and current state) in title/aria-label instead.
      el("div", { class: "settings-item settings-icons" },
        this.deafenBtn, this.hideSelfBtn, ...(this.fullscreenBtn ? [this.fullscreenBtn] : []), this.nsBtn),
      this._settingsRow("Background", this.backgroundPicker.el),
      this._settingsRow("Data saver", this.lowBwBtn),
      this._settingsRow("Columns", this.colsSeg),
    );
    this.settingsWrap = el("div", { class: "menu-wrap" }, this.settingsBtn, this.settingsMenu);
    this._markColsActive();

    const leaveBtn = el("button", { type: "button", class: "ctl leave", onClick: () => this.onLeave() }, "Leave");

    // A mic/camera button is meaningless with no such track; disable it up front.
    // Noise suppression likewise needs a mic to process.
    // A mic that EXISTS keeps it usable even with no track (the one in use was
    // unplugged): unmuting then opens whichever mic is there now.
    if (!this._micUsable()) this.muteBtn.disabled = true;
    // Enabled whenever a camera EXISTS (even if joined with it off, so it can be
    // turned back on), not only when a track is currently live.
    if (!(this.media && this.media.cameraAvailable)) this.cameraBtn.disabled = true;

    this._setMicButton(this.media && this.media.micTrack ? this.media.micTrack.enabled : false);
    this._setCameraButton(!!(this.media && this.media.cameraTrack));
    this._setShareButton(false);
    this._setNsButton(false, false); // default OFF
    this._setSoundButtons();

    // Lock indicator (everyone) + lock toggle (op only).
    this.lockStatus = el("span", { class: "lock-status", hidden: true, text: "Room locked" });
    const children = [this.micWrap, this.cameraWrap, this.shareWrap, this.reactWrap];
    if (this.soundWrap) children.push(this.soundWrap);
    children.push(this.chatBtn);
    children.push(this.settingsWrap, this.lockStatus, leaveBtn);
    this.el = el("div", { class: "controls" }, ...children);
    if (this.isOp) this._ensureOpSettingsRows(); // append Lock + Quality rows to the ☰ menu
  }

  // --- local controls ---

  _micUsable() {
    return !!(this.media && (this.media.micTrack || this.media.micAvailable));
  }

  async _toggleMic() {
    if (!this.media) return;
    // The mic in use went away: unmuting opens whichever mic is there now.
    if (!this.media.micTrack) {
      this.muteBtn.blur();
      await this._reopenMic();
      return;
    }
    const enabled = this.media.toggleMic();
    this._setMicButton(enabled);
    if (this.grid) this.grid.refreshSelf();
    this.sendMediaState(); // tell the room so remote mute indicators update
    this.muteBtn.blur(); // drop focus so a following Space is push-to-talk, not a re-toggle
  }

  // --- single-key shortcuts (V = video, M = mic, H = hand) ---

  _shortcutKeyDown(e) {
    if (e.defaultPrevented) return;
    const which = shortcutFor(e);
    if (!which) return;
    if (which === "hand") {
      e.preventDefault();
      this._toggleHand();
    } else if (which === "audio") {
      // Mid push-to-talk the mic belongs to the Space hold; a toggle would be undone on release.
      if (this._pttHeld || !this.muteBtn || this.muteBtn.disabled) return;
      e.preventDefault();
      this._toggleMic();
    } else {
      // A disabled camera button means no camera, or a re-acquire already in flight.
      if (!this.cameraBtn || this.cameraBtn.disabled) return;
      e.preventDefault();
      this._toggleCamera();
    }
  }

  // --- push-to-talk (hold Space) ---

  _pttKeyDown(e) {
    if (e.code !== "Space" || e.repeat || this._pttHeld) return;
    if (isInteractive(e.target)) return; // typing, or Space is activating a focused control
    const t = this.media && this.media.micTrack;
    if (!t || t.enabled) return; // no mic, or already live — nothing to push
    e.preventDefault(); // don't scroll the page
    this._pttHeld = true;
    this._pttUnmuted = true;
    this._setMic(true);
  }
  _pttKeyUp(e) {
    if (e.code !== "Space" || !this._pttHeld) return;
    e.preventDefault();
    this._pttRelease();
  }
  // Re-mute if we unmuted for this hold. Also the safety valve for lost keyups (window
  // blur / teardown).
  _pttRelease() {
    if (!this._pttHeld && !this._pttUnmuted) return;
    this._pttHeld = false;
    if (this._pttUnmuted) {
      this._pttUnmuted = false;
      this._setMic(false);
    }
  }
  // Drive the mic to a specific state and mirror it to the button, self tile, and room.
  _setMic(enabled) {
    if (!this.media) return;
    const now = this.media.setMic(enabled);
    this._setMicButton(now);
    if (this.grid) this.grid.refreshSelf();
    this.sendMediaState();
  }

  async _toggleCamera() {
    if (!this.media) return;
    // Camera OFF releases the device (indicator light off); ON re-acquires it.
    // Guard the button across the async re-acquire so a double-click cannot overlap
    // two getUserMedia captures.
    const turningOn = !this.media.cameraTrack;
    this.cameraBtn.disabled = true;
    this._cameraBusy = true; // so a devices-changed meanwhile doesn't re-enable the button
    try {
      if (turningOn) await this.media.enableCamera();
      else this.media.disableCamera();
    } catch {
      /* re-acquire failed (permission/device busy): leave the camera off */
    }
    this._cameraBusy = false;
    this.cameraBtn.disabled = !(this.media && this.media.cameraAvailable);
    this._setCameraButton(!!this.media.cameraTrack);
    if (this.grid) this.grid.refreshSelf();
    this.sendMediaState(); // tell the room so remote camera indicators update
  }

  // Broadcast this client's CURRENT mic + camera enabled state to the room. A
  // missing track counts as OFF. Called on every local mic/camera toggle and once
  // by app.js right after join, so a client that joined muted/camera-off (a
  // pre-join toggle) is seen correctly — the server otherwise stored the default
  // (on). Idempotent to re-send.
  //
  // remember=false broadcasts without persisting. An op-forced mute must still tell
  // the room (see onMuted) but is not this user's own preference, so it must not
  // decide how their NEXT call starts.
  sendMediaState({ remember = true } = {}) {
    const mic = !!(this.media && this.media.micTrack && this.media.micTrack.enabled);
    const camera = !!(this.media && this.media.cameraTrack && this.media.cameraTrack.enabled);
    this._send("media-state", { mic, camera });
    // One line per broadcast: paired with the receiver's [media-state] line, a pasted
    // console pair shows which side lost a camera-off (sent but never received, or
    // never sent at all). Also says whether the socket was open or the frame queued.
    const open = !!(this.signaling && this.signaling.ws && this.signaling.ws.readyState === WebSocket.OPEN);
    log.info(`[media-state] sent mic=${mic} camera=${camera}${open ? "" : " (socket not open: queued)"}`);
    if (remember) saveMediaPrefs({ mic, camera }); // remember for the next call's lobby
  }

  // Toggle this client's low-bandwidth (data-saver) mode: stop/resume downloading
  // ALL inbound video. Purely local and per-user — it changes only what WE receive —
  // so it just flips the button and hands the new state to app.js, which tells the
  // server and persists the choice.
  _toggleLowBandwidth() {
    this.lowBandwidth = !this.lowBandwidth;
    this._setLowBwButton();
    this.onLowBandwidth(this.lowBandwidth);
  }

  _setLowBwButton() {
    // Active = video downloads are OFF (audio only). Text mirrors the denoise button's
    // on/off wording; the title spells out the effect for both states.
    this.lowBwBtn.textContent = this.lowBandwidth ? "Data saver on" : "Data saver off";
    this.lowBwBtn.classList.toggle("active", this.lowBandwidth);
    const title = this.lowBandwidth
      ? "Low bandwidth on — receiving audio only. Click to receive video again."
      : "Low bandwidth: stop downloading video (receive audio only)";
    this.lowBwBtn.title = title;
    this.lowBwBtn.setAttribute("aria-label", title);
  }

  _onShareClick() {
    if (!this.media) return;
    if (this.sharing) {
      this.media.stopScreen(); // -> screen-stop -> unpublish + button
      return;
    }
    const open = this.shareMenu.hidden;
    this._closeMenus(); // only one popover open at a time
    if (open) this.shareMenu.hidden = false;
  }

  // A menu choice: a screen share (video + optional audio) or an audio-only share.
  // Rejection (cancelled picker, or no audio shared) is non-fatal — Media emits its
  // own error and no screen-start fires, so the button simply stays "Share".
  _share(kind) {
    this.shareMenu.hidden = true;
    if (!this.media) return;
    if (kind === "audio") this.media.startScreenAudioOnly().catch(() => {});
    else this.media.startScreen().catch(() => {});
  }

  _toggleShareLiveMenu() {
    const open = this.shareLiveMenu.hidden;
    this._closeMenus();
    if (open && this.sharing) {
      this.shareLiveMenu.hidden = false;
      this.shareArrow.setAttribute("aria-expanded", "true");
    }
  }

  // "Change stream": re-open the picker and swap the running share in place (Media
  // emits "screen-change" -> _onScreenChanged). A cancelled picker is non-fatal — the
  // old share keeps running untouched.
  _changeShare() {
    this._closeMenus();
    if (!this.media || !this.sharing) return;
    this.media.changeScreen().catch(() => {});
  }

  // The caret button attached to a split control, and the little popover it opens.
  _deviceArrow(label, onClick) {
    return el(
      "button",
      { type: "button", class: "ctl ctl-arrow", title: label, "aria-label": label, "aria-haspopup": "menu", "aria-expanded": "false", onClick },
      el("span", { class: "caret", text: "▾" }),
    );
  }
  _deviceMenu(label, select) {
    return el("div", { class: "device-menu", hidden: true }, el("label", { class: "field" }, el("span", { text: label }), select));
  }
  // Like _deviceMenu but renders one OR two labelled fields; the second is omitted when
  // selectB is null (e.g. where output selection is unsupported). Used by the mic menu,
  // which carries both the Microphone and Speaker selects.
  _deviceMenu2(labelA, selectA, labelB, selectB) {
    const fields = [el("label", { class: "field" }, el("span", { text: labelA }), selectA)];
    if (selectB) fields.push(el("label", { class: "field" }, el("span", { text: labelB }), selectB));
    return el("div", { class: "device-menu", hidden: true }, ...fields);
  }

  // Close every popover (share, mic, camera) and reset the carets' expanded state.
  _closeMenus() {
    if (this.shareMenu) this.shareMenu.hidden = true;
    if (this.shareLiveMenu) this.shareLiveMenu.hidden = true;
    if (this.shareArrow) this.shareArrow.setAttribute("aria-expanded", "false");
    if (this.micMenu) this.micMenu.hidden = true;
    if (this.cameraMenu) this.cameraMenu.hidden = true;
    if (this.settingsMenu) this.settingsMenu.hidden = true;
    if (this.micArrow) this.micArrow.setAttribute("aria-expanded", "false");
    if (this.cameraArrow) this.cameraArrow.setAttribute("aria-expanded", "false");
    if (this.settingsBtn) this.settingsBtn.setAttribute("aria-expanded", "false");
    if (this.soundMenu) this.soundMenu.hidden = true;
    if (this.soundBtn) this.soundBtn.setAttribute("aria-expanded", "false");
    if (this.reactMenu) this.reactMenu.hidden = true;
    if (this.reactArrow) this.reactArrow.setAttribute("aria-expanded", "false");
  }

  // A labelled settings-menu row: a text label plus its control (a toggle button, a
  // segmented group, or the quality selects).
  _settingsRow(label, control) {
    return el("div", { class: "settings-item" }, el("span", { class: "si-label", text: label }), control);
  }

  _toggleSettingsMenu() {
    const open = this.settingsMenu.hidden;
    this._closeMenus();
    if (open) {
      this.settingsMenu.hidden = false;
      this.settingsBtn.setAttribute("aria-expanded", "true");
      if (this.renameInput) this.renameInput.value = (this.grid && this.grid.selfName) || "";
      this._fitSettingsMenu();
    }
  }

  // Cap the settings menu to the space above it so it scrolls instead of running off
  // the top of the screen. It opens UPWARD with its bottom pinned just above the bar,
  // so that bottom edge (in viewport coordinates) is exactly the height available; keep
  // a small margin. The inline cap overrides the CSS fallback.
  _fitSettingsMenu() {
    const bottom = this.settingsMenu.getBoundingClientRect().bottom;
    this.settingsMenu.style.maxHeight = `${Math.max(120, Math.floor(bottom - 8))}px`;
  }

  // Send a rename if the trimmed input is non-empty and actually different from the
  // current self name; the server sanitizes authoritatively and the resulting
  // peer-renamed updates the tile, so no optimistic local edit is needed.
  _submitRename() {
    const name = this.renameInput.value.trim();
    const current = (this.grid && this.grid.selfName) || "";
    if (name && name !== current) this._send("rename", { name });
    this._closeMenus();
  }

  // Camera-grid column picker.
  _pickCols(value) {
    this._closeMenus();
    this._cols = value === 2 || value === 3 || value === 4 ? value : null;
    if (this.grid) this.grid.setColumns(this._cols);
    saveLayoutPrefs({ columns: this._cols });
    this._markColsActive();
  }
  _markColsActive() {
    if (!this.colsSeg) return;
    const key = this._cols == null ? "auto" : String(this._cols);
    for (const item of this.colsSeg.querySelectorAll(".cols-item")) {
      item.classList.toggle("active", item.getAttribute("data-cols") === key);
    }
  }

  _setSelfHiddenButton() {
    this.hideSelfBtn.replaceChildren(svgIcon(this._selfHidden ? EYE_OFF_PATHS : EYE_PATHS));
    this.hideSelfBtn.classList.toggle("active", this._selfHidden);
    const label = this._selfHidden ? "Show yourself" : "Hide yourself from your view";
    this.hideSelfBtn.title = label;
    this.hideSelfBtn.setAttribute("aria-label", label); // keep the AT label in step with the state, like title
  }

  _toggleSelfHidden() {
    this._selfHidden = !this._selfHidden;
    saveLayoutPrefs({ selfHidden: this._selfHidden });
    this._setSelfHiddenButton();
    if (this.grid) this.grid.setSelfHidden(this._selfHidden);
  }

  _setDeafenButton() {
    this.deafenBtn.replaceChildren(svgIcon(this._deafened ? SPEAKER_OFF_PATHS : SPEAKER_PATHS));
    this.deafenBtn.classList.toggle("active", this._deafened);
    const label = this._deafened ? "Undeafen (restore incoming audio)" : "Deafen (mute all incoming audio)";
    this.deafenBtn.title = label;
    this.deafenBtn.setAttribute("aria-label", label); // keep the AT label in step with state
    // The toggle is tucked in the ☰ menu, so the menu button carries the deafened state.
    if (this.settingsBtn) {
      this.settingsBtn.classList.toggle("active", this._deafened);
      const menuLabel = this._deafened ? "Settings (deafened)" : "Settings";
      this.settingsBtn.title = menuLabel;
      this.settingsBtn.setAttribute("aria-label", menuLabel);
    }
  }

  _toggleDeafen() {
    this._deafened = !this._deafened;
    this._setDeafenButton();
    if (this.grid) this.grid.setDeafened(this._deafened);
  }

  // Paint the fullscreen button from the document's actual state. Called on build and
  // from every `fullscreenchange`, so Esc and system gestures keep it honest too.
  _setFullscreenButton() {
    if (!this.fullscreenBtn) return;
    const on = isFullscreen();
    this.fullscreenBtn.replaceChildren(el("span", { class: "glyph", text: on ? "⤡" : "⛶" }));
    this.fullscreenBtn.classList.toggle("active", on);
    const label = on ? "Exit full screen" : "Full screen";
    this.fullscreenBtn.title = label;
    this.fullscreenBtn.setAttribute("aria-label", label); // keep the AT label in step with state
    this.fullscreenBtn.setAttribute("aria-pressed", on ? "true" : "false");
  }

  _toggleFullscreen() {
    // Fire and forget: a refusal resolves false and leaves the button alone, which is
    // right because nothing changed. A success comes back through `fullscreenchange`.
    toggleFullscreen();
    this.fullscreenBtn.blur(); // drop focus so a following Space is push-to-talk
  }

  // Toggle a device menu; populate it from a fresh enumerate each open so late-granted
  // labels and hot-plugged devices appear. Only one popover is open at a time.
  _toggleMicMenu() {
    const open = this.micMenu.hidden;
    this._closeMenus();
    if (open) {
      this.micMenu.hidden = false;
      this.micArrow.setAttribute("aria-expanded", "true");
      this._populateDevices("mic");
    }
  }
  _toggleCameraMenu() {
    const open = this.cameraMenu.hidden;
    this._closeMenus();
    if (open) {
      this.cameraMenu.hidden = false;
      this.cameraArrow.setAttribute("aria-expanded", "true");
      this._populateDevices("camera");
    }
  }

  async _populateDevices(kind) {
    if (!this.media) return;
    let devices;
    try {
      devices = await this.media.enumerate();
    } catch {
      return;
    }
    this._fillDevices(kind, devices);
  }

  _fillDevices(kind, devices) {
    this._devices = devices;
    // Mark the device behind each track, not the track itself: with noise suppression
    // or a background effect on, the track is synthetic and has no device.
    if (kind === "camera") {
      fillDeviceSelect(this.cameraSelect, devices.cameras, this.media.cameraDevice.id, "Camera");
    } else {
      fillDeviceSelect(this.micSelect, devices.mics, this.media.micDevice.id, "Microphone");
      // No active track to read a sink from, so the persisted choice is what gets marked.
      if (this.speakerSelect) fillDeviceSelect(this.speakerSelect, devices.speakers || [], this._speakerId, "Speaker");
    }
  }

  // The camera or mic in use went away (Media has already released it). Same as the
  // user turning it off: flip the button, update the self tile, tell the room. Not
  // remembered as a preference — the user didn't choose it.
  _onDeviceLost(kind) {
    if (!this.media) return;
    if (kind === "camera") {
      this._setCameraButton(false);
      if (!this._cameraBusy) this.cameraBtn.disabled = !this.media.cameraAvailable;
    } else if (kind === "mic") {
      this._pttHeld = false;
      this._pttUnmuted = false;
      this._setMicButton(false);
      this.muteBtn.disabled = !this._micUsable();
    } else {
      return;
    }
    if (this.grid) this.grid.refreshSelf();
    this.sendMediaState({ remember: false });
  }

  // A device was plugged in or removed. Refresh whichever device menu is open, keep
  // the buttons' usability in step with the hardware, and drop a chosen speaker that
  // is gone back to the browser default (for this call only — the saved choice
  // stays, so it is picked again next time it is around).
  _onDevicesChanged(devices) {
    if (!this.media || !devices) return;
    if (this.cameraMenu && !this.cameraMenu.hidden) this._fillDevices("camera", devices);
    this._devices = devices;
    this._followSpeaker(devices.speakers || []);
    if (this.micMenu && !this.micMenu.hidden) this._fillDevices("mic", devices);
    if (!this._cameraBusy) this.cameraBtn.disabled = !this.media.cameraAvailable;
    if (!this._micBusy) this.muteBtn.disabled = !this._micUsable();
  }

  // Keep the output on the chosen speaker whenever it is plugged in (found by id, or
  // by name if its id was re-issued), and on the browser default while it is not.
  // An empty list says nothing (Firefox can list no outputs at all), so it changes
  // nothing.
  _followSpeaker(speakers) {
    // Nor does a list without ids (no permission yet): there is nothing to match.
    if (!this.grid || !speakers.some((d) => d.deviceId)) return;
    const want = this._speakerWanted;
    const found = findDevice(speakers, want.id, want.label);
    if (found && found !== this._speakerId) {
      log.info(`[audio output] chosen speaker is available; using it`);
      this._speakerId = found;
      this.grid.setAudioOutput(found);
      if (found !== want.id) {
        this._speakerWanted = { ...want, id: found };
        saveMediaPrefs({ speakerId: found });
      }
    } else if (!found && want.id && this._speakerId) {
      log.info(`[audio output] chosen speaker went away; using the browser default`);
      this._speakerId = "";
      this.grid.setAudioOutput("");
    }
  }

  // Open a mic again after the one in use went away; it comes up live.
  async _reopenMic() {
    this.muteBtn.disabled = true;
    this._micBusy = true;
    try {
      await this.media.enableMic();
    } catch {
      /* no mic to open; media.js emitted the error */
    }
    this._micBusy = false;
    if (!this.media) return;
    this.muteBtn.disabled = !this._micUsable();
    const t = this.media.micTrack;
    this._setMicButton(!!(t && t.enabled));
    if (this.grid) this.grid.refreshSelf();
    this.sendMediaState();
  }

  // Route all remote audio to the chosen output device (persisted for next time).
  async _switchSpeakerDevice() {
    if (!this.grid || !this.speakerSelect) return;
    this._speakerId = this.speakerSelect.value;
    this.grid.setAudioOutput(this._speakerId);
    // remember this output for next time (its name too, in case its id changes)
    const label = labelOf(this._devices && this._devices.speakers, this._speakerId);
    this._speakerWanted = { id: this._speakerId, label };
    saveMediaPrefs({ speakerId: this._speakerId, speakerLabel: label });
    this._closeMenus(); // selection made — dismiss the popover
  }

  // Hot-swap the camera mid-call. useDevices acquires the chosen device (turning the
  // camera on if it was off) and fires "camera-track", which app.js forwards to the
  // peer via replaceTrack — remotes see the new camera without renegotiation.
  async _switchCameraDevice() {
    if (!this.media || !this.cameraSelect.value) return;
    try {
      await this.media.useDevices({ cameraId: this.cameraSelect.value });
      // remember this camera for next time (its name too, in case its id changes)
      saveMediaPrefs({ cameraId: this.cameraSelect.value, cameraLabel: this.media.cameraDevice.label });
    } catch {
      /* media.js emits its own error event */
    }
    this._setCameraButton(!!this.media.cameraTrack);
    if (this.grid) this.grid.refreshSelf();
    // A device switch can turn the camera ON, so the room has to be told. Selecting a
    // device is a deliberate "use this camera" action and useDevices acquires it even
    // when the camera is currently off — and _swapTrack only carries the previous
    // track's enabled state across when there IS a previous track, which a released
    // camera does not leave behind. The fresh track therefore arrives enabled.
    //
    // Without this the local button and self tile flipped to "on" while the room kept
    // the stored camera:false, and since a remote tile's cameraOn is written nowhere
    // but setPeerMedia, every other participant covered a decoding video with the
    // avatar placeholder for the rest of the call (see the warning in grid.js's
    // onRemoteTrack). Idempotent, so sending it after a switch that changed nothing
    // costs one small frame.
    this.sendMediaState();
    this._closeMenus(); // selection made — dismiss the popover
  }

  // Hot-swap the mic mid-call. useDevices preserves the mute state, rebuilds the NS
  // graph if noise suppression is on, and fires "mic-track" for the peer to replace.
  async _switchMicDevice() {
    if (!this.media || !this.micSelect.value) return;
    try {
      await this.media.useDevices({ micId: this.micSelect.value });
      // remember this mic for next time (its name too, in case its id changes)
      saveMediaPrefs({ micId: this.micSelect.value, micLabel: this.media.micDevice.label });
    } catch {
      /* media.js emits its own error event */
    }
    // Picking a mic after the last one went away opens it live, so the button and
    // the room need to hear about it (idempotent otherwise).
    const t = this.media.micTrack;
    this.muteBtn.disabled = !this._micUsable();
    this._setMicButton(!!(t && t.enabled));
    this.sendMediaState();
    if (this.grid) this.grid.refreshSelf();
    this._closeMenus(); // selection made — dismiss the popover
  }

  // Toggle mic noise suppression. First enable loads the ~2MB worklet, so disable
  // the button and show "Loading…" until Media settles. Media re-reads its own
  // authoritative state (noiseSuppressionOn), so a load failure (raw mic left in
  // place) simply lands us back on OFF — the user is never stuck.
  // Turn on noise suppression by default at call start (opt-out via the button).
  // Called after peer.start so the mic sender exists for the processed-track swap.
  enableDefaultNoiseSuppression() {
    if (loadMediaPrefs().ns === false) return; // user last turned denoise OFF — respect it
    if (this.media && this.media.micTrack && !this.nsOn && !this.nsBusy) {
      this._toggleNoiseSuppression();
    }
  }

  // The denoise BUTTON handler: toggle, then persist. Kept separate from
  // _toggleNoiseSuppression so the default-on path never writes a preference — only an
  // explicit user click does.
  //
  // Persist ONLY when the click achieved what the user asked for. A failed enable (the
  // ~2MB worklet didn't load) settles back on OFF, and writing that would record
  // `ns: false` — read back forever after as "the user turned denoise off", suppressing
  // the default-on for every later call long after the transient failure is gone.
  async _onNsToggle() {
    const target = !this.nsOn;
    await this._toggleNoiseSuppression();
    if (this.nsOn === target) saveMediaPrefs({ ns: this.nsOn });
  }

  async _toggleNoiseSuppression() {
    if (!this.media || this.nsBusy) return;
    const target = !this.nsOn;
    this.nsBusy = true;
    this._setNsButton(this.nsOn, true);
    try {
      await this.media.setNoiseSuppression(target);
    } catch (err) {
      log.error("noise suppression toggle failed", err);
    } finally {
      this.nsBusy = false;
      this.nsOn = !!this.media.noiseSuppressionOn; // trust Media's real state
      this._setNsButton(this.nsOn, false);
    }
  }

  _onScreenStarted(e) {
    const detail = (e && e.detail) || {};
    if (this.peer && detail.track) this.peer.publish(detail.track, "screen");
    // Publish tab/system audio too when the user opted to share it (separate kind so
    // it forwards as its own track, keyed distinctly from the screen video).
    if (this.peer && detail.audioTrack) this.peer.publish(detail.audioTrack, "screen-audio");
    this.sharing = true;
    this._setShareButton(true);
  }

  // The running share switched surfaces (changeScreen). Swap the media on the SAME
  // senders — publish() on an already-published kind is a replaceTrack, so the video
  // needs no renegotiation and remotes keep their screen tile (no second "bloop").
  // The audio may come or go with the new surface (only some picks offer it): publish
  // it when newly present, unpublish it when gone.
  _onScreenChanged(e) {
    const detail = (e && e.detail) || {};
    if (!this.peer) return;
    if (detail.track) this.peer.publish(detail.track, "screen");
    if (detail.audioTrack) this.peer.publish(detail.audioTrack, "screen-audio");
    else this.peer.unpublish("screen-audio"); // idempotent when no sender
  }

  _onScreenStopped() {
    if (this.peer) {
      this.peer.unpublish("screen"); // idempotent when no sender
      this.peer.unpublish("screen-audio");
    }
    this.sharing = false;
    this._setShareButton(false);
  }

  // --- inbound moderation reflected on this client ---

  // An op muted THIS client. Disable the named local track (re-enableable: the
  // user can click the control to turn it back on — it's a nudge, not a lock).
  onMuted(kind) {
    if (!this.media) return;
    if (kind === "mic") {
      const t = this.media.micTrack;
      if (t && t.enabled) {
        t.enabled = false;
        this._setMicButton(false);
        if (this.grid) this.grid.refreshSelf();
        // Tell the room, exactly as _toggleMic does. Without this the track really
        // is disabled — the mute WORKS — but nobody else is told, so every remote
        // mic pill for this user stays showing "unmuted", including the op who just
        // muted them. The op sees no change and concludes the mute did nothing.
        this.sendMediaState({ remember: false });
      }
    } else if (kind === "camera") {
      const t = this.media.cameraTrack;
      if (t && t.enabled) {
        t.enabled = false;
        this._setCameraButton(false);
        if (this.grid) this.grid.refreshSelf();
        this.sendMediaState({ remember: false }); // same as mic above
      }
    } else if (kind === "screen") {
      this.media.stopScreen(); // -> screen-stop -> unpublish + button
    }
  }

  // Authoritative room lock state from a room-locked / room-unlocked broadcast.
  onLock(locked) {
    this.locked = !!locked;
    this.lockStatus.hidden = !this.locked;
    if (this.lockBtn) this._setLockButton(this.locked);
  }

  // --- reactions ---

  _toggleReactMenu() {
    const open = this.reactMenu.hidden;
    this._closeMenus(); // only one popover open at a time
    if (open) {
      this.reactMenu.hidden = false;
      this.reactArrow.setAttribute("aria-expanded", "true");
    }
  }

  // Ask to flip our hand. The button only changes when the server's peer-hand comes
  // back (onHand), so it never shows a state the room doesn't have.
  _toggleHand() {
    this._send("raise-hand", { raised: !this.handRaised });
  }

  // A one-shot reaction from the picker. Closes the picker: a reaction is a single
  // gesture, and the next one is a caret-click away.
  _react(emoji) {
    this._closeMenus();
    this._send("react", { emoji });
  }

  // Our own peer-hand broadcast (app.js routes only ours here; every tile, ours
  // included, gets its badge from grid.setPeerHand). Also called with false on a
  // (re)join: the server starts every join with the hand down.
  onHand(raised) {
    this._setHandButton(!!raised);
  }

  _setHandButton(raised) {
    this.handRaised = raised;
    this.handBtn.classList.toggle("active", raised);
    this.handBtn.setAttribute("aria-pressed", String(raised));
    this.handBtn.title = handTitle(raised);
    this.handBtn.setAttribute("aria-label", handTitle(raised));
  }

  // --- soundboard ---

  _toggleSoundMenu() {
    const open = this.soundMenu.hidden;
    this._closeMenus(); // only one popover open at a time
    if (open) {
      this.soundMenu.hidden = false;
      this.soundBtn.setAttribute("aria-expanded", "true");
    }
  }

  // A board button. Non-authoritative: we only send intent and let the server's
  // broadcast flip our state. When idle, ask to start this sound (and remember it was
  // us, so the accepting broadcast is recognized as ours). When WE own the playing
  // sound, its button asks to stop. Every other button is disabled while a sound
  // plays, so those branches are unreachable from a click. The popover stays open, so
  // the stop is right where the start was.
  _onBoardClick(id) {
    if (this.soundPlaying) {
      if (this.soundByMe && id === this.soundPlaying) this._send("sound", { action: "stop" });
      return;
    }
    this._startPending = true;
    this._send("sound", { action: "start", id });
  }

  // Inbound `sound` {action, id, by} broadcast. On start, lock the board for everyone
  // and play the sound (ours iff we had a start pending); on stop, unlock and reset.
  // The audio itself is best-effort (see _playBoardSound).
  onSound(msg = {}) {
    const action = msg && msg.action;
    if (action === "start") {
      this._stopBoardSound(); // a stop we missed (e.g. across a reconnect) must not leave one playing
      this.soundPlaying = String(msg.id || "");
      this.soundByMe = this._startPending;
      this._startPending = false;
      this._setSoundButtons();
      this._playBoardSound(this.soundPlaying);
    } else if (action === "stop") {
      this._stopBoardSound();
      this.soundPlaying = "";
      this.soundByMe = false;
      this._startPending = false;
      this._setSoundButtons();
    }
  }

  // Reflect the room's sound state on the toggle and every board button.
  _setSoundButtons() {
    if (!this.soundWrap) return;
    const playing = this.soundPlaying;
    const mine = this.soundByMe;
    this.soundBtn.classList.toggle("active", !!playing);
    this.soundBtn.title = boardToggleTitle(playing, mine);
    for (const s of this.board) {
      const st = boardButtonState(s.id, s.label, playing, mine);
      const btn = this.soundItems.get(s.id);
      btn.classList.toggle("active", st.active);
      btn.disabled = st.disabled;
      btn.title = st.title;
      btn.setAttribute("aria-label", st.title);
    }
  }

  // A native <dialog>: it gives the modal backdrop, focus trapping and Escape-to-cancel
  // for free, the same reasons lib/confirm.js uses one.
  _openPollForm() {
    this._closeMenus();
    if (!this.pollDialog) this._buildPollForm();
    this.pollQuestion.value = "";
    for (const input of this.pollOptions) input.value = "";
    this._setPollOptionCount(2);
    this.pollDialog.showModal();
    this.pollQuestion.focus();
  }

  _buildPollForm() {
    // MAX_POLL_OPTIONS matches the server's MaxPollOptions; a mismatch would let the
    // form build a poll the server silently refuses.
    const MAX_POLL_OPTIONS = 6;
    this.pollQuestion = el("input", { class: "poll-input", type: "text", maxlength: "200", placeholder: "Question", "aria-label": "Poll question" });
    this.pollOptions = Array.from({ length: MAX_POLL_OPTIONS }, (_, i) =>
      el("input", { class: "poll-input", type: "text", maxlength: "80", placeholder: `Option ${i + 1}`, "aria-label": `Option ${i + 1}` }),
    );
    this.pollAddBtn = el("button", { type: "button", class: "poll-add", onClick: () => this._setPollOptionCount(this._pollShown + 1) }, "Add option");

    const form = el(
      "form",
      { class: "poll-form", method: "dialog", onSubmit: (e) => { e.preventDefault(); this._submitPoll(); } },
      el("h2", { class: "poll-form-title", text: "New poll" }),
      this.pollQuestion,
      ...this.pollOptions,
      this.pollAddBtn,
      el(
        "div",
        { class: "poll-form-actions" },
        el("button", { type: "button", class: "poll-cancel", onClick: () => this.pollDialog.close() }, "Cancel"),
        el("button", { type: "submit", class: "poll-create" }, "Create"),
      ),
    );
    this.pollDialog = el("dialog", { class: "poll-dialog", "aria-label": "Create a poll" }, form);
    document.body.append(this.pollDialog);
    this._setPollOptionCount(2);
  }

  // Show exactly n option inputs (clamped 2..6) and hide the rest.
  _setPollOptionCount(n) {
    this._pollShown = Math.max(2, Math.min(this.pollOptions.length, n));
    this.pollOptions.forEach((input, i) => {
      input.hidden = i >= this._pollShown;
      if (input.hidden) input.value = "";
    });
    this.pollAddBtn.hidden = this._pollShown >= this.pollOptions.length;
  }

  _submitPoll() {
    const question = this.pollQuestion.value.trim();
    const options = this.pollOptions
      .slice(0, this._pollShown)
      .map((input) => input.value.trim())
      .filter(Boolean);
    // Same limits the server enforces, so an obviously invalid poll never leaves the
    // page — the server refusal would otherwise be silent to the user.
    if (!question || options.length < 2) {
      this.pollQuestion.focus();
      return;
    }
    this._send("create-poll", { question, options });
    this.pollDialog.close();
  }

  _removeAudioUnlock() {
    for (const ev of this._audioUnlockEvents) {
      window.removeEventListener(ev, this._onAudioUnlock);
    }
  }

  // Lazily build a board sound's Audio element and wire its natural-end handler once.
  _boardSound(s) {
    let audio = this.boardAudio.get(s.id);
    if (!audio) {
      audio = new Audio(s.src);
      audio.addEventListener("ended", this._onBoardEnded);
      this.boardAudio.set(s.id, audio);
    }
    return audio;
  }

  _playBoardSound(id) {
    const s = this.board.find((b) => b.id === id);
    if (!s) return; // a sound this page doesn't know (a newer build's board): stay silent
    const audio = this._boardSound(s);
    try {
      audio.currentTime = 0;
    } catch {}
    // Best-effort: this runs from the `sound` broadcast handler for EVERYONE —
    // including the starter, whose click only _send()s — so it is never a user
    // gesture. iOS therefore blocks it unless the element was unlocked on the first
    // in-call gesture (see the audio-unlock in the constructor); desktop permits it
    // once the page has been interacted with. Swallow the rejection either way.
    const p = audio.play();
    if (p && typeof p.catch === "function") p.catch(() => {});
  }

  // Silence whatever board sound is playing locally.
  _stopBoardSound() {
    const audio = this.boardAudio.get(this.soundPlaying);
    if (!audio) return;
    audio.pause();
    try {
      audio.currentTime = 0;
    } catch {}
  }

  // A sound finished on its own. Only its starter reports the end, which lets the
  // server clear the authoritative state and unlock the board for everyone (others
  // just let their own copy finish). A manual stop pauses instead, so it never fires
  // this; nor does a stale element, since only the playing sound's element counts.
  _reportSoundEnded(audio) {
    if (this.soundByMe && audio === this.boardAudio.get(this.soundPlaying)) this._send("sound", { action: "stop" });
  }

  // --- op controls ---

  // Build a remote tile's op-action group, or null for non-ops (so no op markup
  // is ever created for a non-op). Called by grid.js per remote tile.
  opActionsFor(participant) {
    if (!this.isOp || !participant || !participant.id) return null;
    const id = participant.id;
    const name = participant.name || "this participant";
    // No "+op" for someone who is already an op — it would be a no-op grant. The
    // button carries the "makeop" class so grid.js can show/hide it if the target's
    // role changes (a promotion) without rebuilding the whole action group.
    const makeop =
      participant.role === "op"
        ? null
        : el("button", { type: "button", class: "op makeop", title: "Make op", onClick: () => this._send("grant-op", { id }) }, "+op");
    return el(
      "div",
      { class: "op-actions" },
      makeop,
      el("button", {
        type: "button", class: "op kick", title: "Kick",
        onClick: async (e) => {
          const btn = e.currentTarget; // captured before the await; disabled so a double-click can't stack two dialogs / double-send
          btn.disabled = true;
          try {
            if (await confirmDialog({ title: `Kick ${name}?`, message: "They'll be removed from the call.", confirmLabel: "Kick", tone: "danger" })) {
              this._send("kick", { id });
            }
          } finally {
            btn.disabled = false;
          }
        },
      }, "kick"),
      el("button", { type: "button", class: "op mute", title: "Mute mic", onClick: () => this._send("mute-peer", { id, kind: "mic" }) }, "mute"),
      el("button", {
        type: "button", class: "op ban", title: "Ban",
        onClick: async (e) => {
          const btn = e.currentTarget; // captured before the await; disabled so a double-click can't stack two dialogs / double-send
          btn.disabled = true;
          try {
            if (await confirmDialog({ title: `Ban ${name}?`, message: "They'll be removed and blocked from rejoining.", confirmLabel: "Ban", tone: "danger" })) {
              this._send("ban", { id });
            }
          } finally {
            btn.disabled = false;
          }
        },
      }, "ban"),
    );
  }

  // The local participant was just promoted to op mid-call: gain the op controls
  // (the room lock button) and add op actions to every existing remote tile. New
  // tiles get them automatically — opActionsFor now returns markup since isOp is true.
  // Idempotent: a repeat call after already being op does nothing.
  becomeOp() {
    if (this.isOp) return;
    this.isOp = true;
    this._ensureOpSettingsRows();
    if (this.grid) this.grid.addOpControls();
    if (this.chat) this.chat.setOp(true);
  }

  // Add the op-only Lock + Quality rows to the ☰ menu, once. Called from _build (if the
  // join role is op) and from becomeOp (mid-call promotion).
  _ensureOpSettingsRows() {
    if (!this.lockBtn) {
      this.lockBtn = el("button", { type: "button", class: "ctl lock", onClick: () => this._toggleLock() });
      this._setLockButton(!!this.locked);
      this.settingsMenu.append(this._settingsRow("Lock room", this.lockBtn));
    }
    if (!this.qualityRow) {
      this.qualityRow = this._settingsRow("Quality", this._buildQualityControl());
      this.settingsMenu.append(this.qualityRow);
    }
    if (!this.pollBtn) {
      this.pollBtn = el("button", { type: "button", class: "ctl poll", text: "New poll…", onClick: () => this._openPollForm() });
      this.settingsMenu.append(this._settingsRow("Poll", this.pollBtn));
    }
  }

  // Op-only session video-quality control: independent Camera and Screen tier
  // dropdowns, inlined into a ☰ menu row. Changing one sends set-quality; the server
  // relays it to everyone (setQualityState reflects the authoritative value back).
  _buildQualityControl() {
    this.qCameraSelect = el("select", { class: "device", "aria-label": "Camera quality", onChange: () => this._send("set-quality", { target: "camera", tier: this.qCameraSelect.value }) });
    this.qScreenSelect = el("select", { class: "device", "aria-label": "Screenshare quality", onChange: () => this._send("set-quality", { target: "screen", tier: this.qScreenSelect.value }) });
    for (const sel of [this.qCameraSelect, this.qScreenSelect]) {
      for (const t of QUALITY_TIERS) sel.append(el("option", { value: t.id, text: t.label }));
    }
    this.setQualityState(this._qCam, this._qScr); // reflect whatever we already know
    return el(
      "div",
      { class: "quality-inline" },
      el("label", { class: "field" }, el("span", { text: "Cam" }), this.qCameraSelect),
      el("label", { class: "field" }, el("span", { text: "Screen" }), this.qScreenSelect),
    );
  }

  // Reflect the authoritative session caps in the op dropdowns. Called for everyone (a
  // no-op for non-ops, who have no menu) so the op UI always shows the live values.
  setQualityState(camera, screen) {
    this._qCam = camera || "auto";
    this._qScr = screen || "auto";
    if (this.qCameraSelect) this.qCameraSelect.value = this._qCam;
    if (this.qScreenSelect) this.qScreenSelect.value = this._qScr;
  }

  // Build a remote SCREEN tile's op-action group (a single "Stop screenshare"
  // action), or null for non-ops. Reuses the existing mute-peer mechanism with
  // kind:"screen"; the server nudges the sharer, whose onMuted("screen") handler
  // stops the share and unpublishes it. Called by grid.js per remote screen tile.
  screenOpActionsFor(participant) {
    if (!this.isOp || !participant || !participant.id) return null;
    const id = participant.id;
    return el(
      "div",
      { class: "op-actions" },
      el(
        "button",
        { type: "button", class: "op stop-present", title: "Stop screenshare", onClick: () => this._send("mute-peer", { id, kind: "screen" }) },
        "stop share",
      ),
    );
  }

  _toggleLock() {
    if (this.locked) {
      this._send("set-lock", {}); // empty password = unlock
      return;
    }
    const password = window.prompt("Set a room password to lock:");
    if (password) this._send("set-lock", { password });
  }

  _send(type, fields) {
    if (this.signaling) this.signaling.send(type, fields);
  }

  // --- button labels ---

  _setMicButton(enabled) {
    // Live -> microphone; muted -> slashed microphone. The visible text is gone, so the
    // title/aria-label carry the (action-phrased) accessible name.
    this.muteBtn.replaceChildren(svgIcon(enabled ? MIC_PATHS : MIC_OFF_PATHS));
    this.muteBtn.classList.toggle("active", !enabled);
    // The caret shares the button's active tint so the split control reads as one unit.
    if (this.micArrow) this.micArrow.classList.toggle("active", !enabled);
    const label = enabled ? "Mute microphone" : "Unmute microphone";
    // Advertise push-to-talk on the muted-state tooltip so it's discoverable.
    this.muteBtn.title = enabled ? `${label} (M)` : `${label} (M, or hold Space to talk)`;
    this.muteBtn.setAttribute("aria-label", label);
  }

  _setCameraButton(enabled) {
    // Live -> camera; off -> slashed camera. Accessible name moves to title/aria-label
    // now that the visible text is gone (matches the mic button).
    this.cameraBtn.replaceChildren(svgIcon(enabled ? CAM_PATHS : CAM_OFF_PATHS));
    this.cameraBtn.classList.toggle("active", !enabled);
    if (this.cameraArrow) this.cameraArrow.classList.toggle("active", !enabled);
    const label = enabled ? "Stop video" : "Start video";
    this.cameraBtn.title = `${label} (V)`;
    this.cameraBtn.setAttribute("aria-label", label);
  }

  _setShareButton(sharing) {
    this.shareBtn.textContent = sharing ? "Stop share" : "Share";
    this.shareBtn.classList.toggle("active", sharing);
    if (sharing) this.shareMenu.hidden = true; // no menu while a share is active
    // The "Change stream" caret exists only while sharing; fuse it to the button then.
    this.shareArrow.hidden = !sharing;
    this.shareArrow.classList.toggle("active", sharing);
    this.shareWrap.classList.toggle("split", sharing);
    if (!sharing) {
      this.shareLiveMenu.hidden = true;
      this.shareArrow.setAttribute("aria-expanded", "false");
    }
  }

  _setLockButton(locked) {
    if (!this.lockBtn) return;
    this.lockBtn.textContent = locked ? "Unlock room" : "Lock room";
    this.lockBtn.classList.toggle("active", locked);
  }

  // Reflect noise-suppression state. `busy` shows a loading/disabled state while
  // the worklet loads; the button is also disabled when there is no mic to process.
  _setNsButton(on, busy) {
    const label = busy ? "Noise suppression (loading…)" : on ? "Noise suppression: on" : "Noise suppression: off";
    this.nsBtn.title = label;
    this.nsBtn.setAttribute("aria-label", label);
    this.nsBtn.setAttribute("aria-pressed", on && !busy ? "true" : "false");
    this.nsBtn.classList.toggle("active", on && !busy);
    this.nsBtn.classList.toggle("loading", busy);
    this.nsBtn.disabled = busy || !(this.media && this.media.micTrack);
  }

  // Detach Media + activity listeners and cancel the idle timer. After this the
  // control bar drives nothing and holds no timers.
  destroy() {
    if (this.backgroundPicker) this.backgroundPicker.destroy();
    if (this.media) {
      this.media.removeEventListener("screen-start", this._onScreenStart);
      this.media.removeEventListener("screen-stop", this._onScreenStop);
      this.media.removeEventListener("screen-change", this._onScreenChange);
      this.media.removeEventListener("device-lost", this._onDeviceLostEv);
      this.media.removeEventListener("devices-changed", this._onDevicesChangedEv);
    }
    for (const ev of this._activityEvents) {
      window.removeEventListener(ev, this._onActivity);
    }
    this._removeAudioUnlock();
    document.body.classList.remove("ui-idle");
    window.removeEventListener("keydown", this._onKeyDown);
    window.removeEventListener("keyup", this._onKeyUp);
    window.removeEventListener("blur", this._onWinBlur);
    document.removeEventListener("pointerdown", this._onDocPointer);
    document.removeEventListener("fullscreenchange", this._onFullscreenChange);
    window.removeEventListener("resize", this._onWinResize);
    if (this._hideTimer) {
      clearTimeout(this._hideTimer);
      this._hideTimer = null;
    }
    // Stop and release the board's Audio elements so nothing keeps playing after the
    // call is torn down.
    for (const audio of this.boardAudio.values()) {
      audio.removeEventListener("ended", this._onBoardEnded);
      audio.pause();
      audio.src = "";
    }
    this.boardAudio.clear();
    if (this.pollDialog) {
      if (this.pollDialog.open) this.pollDialog.close();
      this.pollDialog.remove();
      this.pollDialog = null;
    }
  }
}
