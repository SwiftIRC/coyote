# Mobile deafen — design

**Intent:** the mobile apps have no way to silence the whole call at once; the web
client does. Add deafen to iOS and Android.

## Behaviour

- **Toggle:** "Deafen", first in the ☰ (More) sheet, as on web.
- **Pill:** while deafened, a "🔇 Deafened · Tap to hear" pill stays on screen even when
  the controls auto-hide. Tapping it turns deafen off.
- **Silenced:** every participant's voice and all screen-share audio, including people
  who join or reconnect while deafened, in the grid, picture-in-picture and the
  screen-share viewer. Turning it off restores each volume setting.
- **Soundboard:** other people's clips are silent, and one already playing stops. Clips
  we start still play. (Web keeps playing all clips.)
- **Unchanged:** our mic, and the join/leave chimes.
- **Local and transient:** nothing is sent to the server, nothing is saved, and every
  call starts with it off. A reconnect within a call keeps it.

## Constraints

- No server or native code changes.
- The starter of a clip must still play it: its natural end is what sends `stop`, which
  frees the board for everyone.
- Closing the screen-share viewer resets the share to 100%; that must not undo deafen.
- Tiles keep showing the person's own volume setting, not 0%.

## Approaches

- **A. Toggle in ☰ plus a pill (chosen):** two taps to deafen, one to undo. Matches web
  and leaves the full control bar alone.
- **B. Floating button beside reactions:** one tap, but covers more video and is easier
  to hit by accident.
- A seventh control-bar button was ruled out: the bar is already full at 360 pt.

## Left to the builder

Exact pill placement alongside the "sharing" pill, and naming. Actual silence needs
checking on a device; the call logic is covered by unit tests.
