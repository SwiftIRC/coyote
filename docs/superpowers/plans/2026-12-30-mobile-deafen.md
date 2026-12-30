# Mobile Deafen Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Deafen toggle in the mobile ☰ sheet that silences all incoming call audio, with an always-visible pill to undo it.

**Architecture:** Listening volume moves out of the React views into a core `Listening` class owned by `Call`, which applies every participant's voice and screen-share volume whenever the roster, a volume or the deafen state changes. This is needed because picture-in-picture mounts only one tile, so view effects would miss people who join meanwhile. The soundboard gets its own deafen flag.

**Tech Stack:** TypeScript, React Native 0.87, Jest

**Spec:** `docs/superpowers/specs/2026-12-30-mobile-deafen-design.md`

## Global Constraints

- No server or native code changes; no new dependencies.
- Nothing sent to the server or saved; every call starts un-deafened; a reconnect keeps the state.
- Our mic and the join/leave chimes are unaffected.
- Tiles and sliders keep showing the chosen volume while deafened, not 0%.
- Copy: toggle label `Deafen`; pill `🔇 Deafened · Tap to hear`.
- Commit messages carry no Co-Authored-By trailer.

## Review Focus

- Someone joins, or everyone's streams are rebuilt by a reconnect, while deafened: silent.
- A volume slider is moved while deafened: still silent, and the new level applies on undeafen.
- The screen-share viewer is closed while deafened (it resets the share to 100%): still silent.
- We start a clip while deafened: it plays and its end still sends `stop`, so the board frees up.
- Deafen is turned on halfway through our own clip: the clip continues.

All five are pinned by tests in Task 1.

---

### Task 1: Deafen in the call core

**Files:**
- Create: `mobile/src/core/listening.ts`
- Modify: `mobile/src/core/call.ts`, `mobile/src/core/soundboard.ts`, `mobile/src/native/callFactory.ts`
- Modify: `mobile/src/ui/components/Tile.tsx`, `ScreenViewer.tsx`, `mobile/src/ui/screens/Call.tsx` (remove view-side volume)
- Test: `mobile/test/listening.test.ts` (new), `mobile/test/soundboard.test.ts`, `mobile/test/call.test.ts`

**Interfaces:**
- Consumes: `Volumes`, `Participant`, `setStreamVolume(stream, volume)` (all existing)
- Produces:
  - `class Listening { constructor(setVolume: (s: StreamLike, v: number) => void, volumes: Volumes, participants: () => Participant[]) }`
    with `setDeafened(on: boolean): void`, `setShareVolume(id: string, v: number): void`, `apply(): void`, `subscribe(fn): () => void`, `getSnapshot(): boolean` (deafened)
  - `Soundboard.setDeafened(on: boolean): void`
  - `Call.listening: Listening` (readonly), `Call.setDeafened(on: boolean): void`
  - `CallDeps.setVolume(stream: StreamLike, volume: number): void`
  - `ScreenViewer` prop `onVolume(id: string, v: number): void`

- [ ] **Step 1: Write failing tests**

`listening.test.ts`, recording the last level per stream id in `level`:
- "applies each person's volume and 100% to shares": volume a = 0.5 → `level[a.audio] === 0.5`, `level[a.screenAudio] === 1`
- "deafen silences voices and shares; undeafen restores": all 0, then 0.5 and 1
- "a volume moved while deafened stays silent, then applies": set a to 1.5 → 0; undeafen → 1.5
- "closing the viewer while deafened stays silent": `setShareVolume("a", 1.4)`, deafen, `setShareVolume("a", 1)` → 0; undeafen → 1
- "notifies once per change": `setDeafened(true)` twice → 1 notification

`soundboard.test.ts`:
- "deafened: someone else's clip locks the board without playing": `plays` is `[]`, `playing` is `{ id, mine: false }`
- "deafened: our own clip plays and its end sends stop": `plays` is `["clip:1f680"]`, last sent is `{ type: "sound", action: "stop", id: "1f680" }`
- "deafening mid-clip stops someone else's but not ours": `stops` is `["clip:1f9ea"]` and `[]`

`call.test.ts` (add `setVolume` to `setup()`'s deps, recording levels by stream id):
- "deafen: late joiners and a reconnect's new streams are silent; chimes and mic unchanged": deafen; `peer-joined` and `remoteTrack` for p9 → 0; drop, reopen, `joined`, new `remoteTrack` → 0; `call.listening.getSnapshot() === true`; `state.mic` unchanged; the join chime was recorded; no frame sent by `setDeafened`

- [ ] **Step 2: Run them.** `cd mobile && npx jest listening soundboard call.test` → FAIL (module and methods missing)

- [ ] **Step 3: Implement**
  - `Listening.apply()` sets every non-null `audio` to `deafened ? 0 : volumes.get(id)` and every non-null `screenAudio` to `deafened ? 0 : shareVolume(id) ?? 1`. It subscribes to `volumes` itself.
  - `Call` calls `listening.apply()` from its existing roster subscription. `Call.setDeafened` forwards to `listening` and `soundboard`.
  - `Soundboard.onSound` start: play only if ready and (`mine` or not deafened). `setDeafened(true)` stops a playing clip that isn't ours.
  - `callFactory`: `setVolume: setStreamVolume`.
  - Remove the `setStreamVolume` effects from `Tile` and `ScreenViewer`. The viewer keeps its slider state and calls `onVolume(p.id, volume)`, and `onVolume(id, 1)` on close or switch. `Call.tsx` passes `(id, v) => call()?.listening.setShareVolume(id, v)`.

- [ ] **Step 4: Verify.** `npx jest && npm run typecheck && npm run lint` → all pass, 0 lint errors; `grep -rn setStreamVolume src/ui` → nothing

- [ ] **Step 5: Commit** `feat(mobile): deafen in the call core`

### Task 2: Toggle, pill and manual tests

**Files:**
- Create: `mobile/src/ui/components/DeafenedPill.tsx`
- Modify: `mobile/src/ui/hooks.ts`, `MoreSheet.tsx`, `ScreenViewer.tsx`, `mobile/src/ui/screens/Call.tsx`, `mobile/MANUAL-TEST.md`

**Interfaces:**
- Consumes: `Call.listening`, `Call.setDeafened` from Task 1
- Produces: `useDeafened(): boolean`; `DeafenedPill({ bottom, onPress }: { bottom: number; onPress(): void })`; `MoreSheet` props `deafened: boolean; onDeafen(v: boolean): void`; `ScreenViewer` prop `deafened: boolean`

- [ ] **Step 1: Implement**
  - `useDeafened` follows the `useVolumes` pattern, fallback `false`.
  - `MoreSheet`: `<Toggle label="Deafen">` as the first row of the main view, above Name, with the hint `Silences everyone. They can still hear you.`
  - `DeafenedPill`: styled like `SharingPill` but with `colors.surface` background; accessibility label `Deafened. Tap to hear everyone`.
  - `Call.tsx`: show it whenever deafened, at the sharing pill's `bottom`, or 44 higher while the sharing pill is also up. It doesn't fade with the controls.
  - `ScreenViewer` covers the pill, so its volume label reads `Volume 100% · Deafened` while deafened.

- [ ] **Step 2: Add a "Deafen" section to the end of `MANUAL-TEST.md`** (next free number) covering: voices, a boosted person and share audio go silent and come back at their old levels; the pill stays when the menu hides, and sits above the sharing pill; someone joining during Android PiP is silent; airplane mode for 5 s keeps it on; clips from others silent, our own audible; chimes audible; others still hear us; a new call starts with it off.

- [ ] **Step 3: Verify.** `npx jest && npm run typecheck && npm run lint`, then a release JS bundle for `ios` and `android` → all succeed

- [ ] **Step 4: Commit** `feat(mobile): deafen toggle and pill`
