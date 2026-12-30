import type { Participant } from "./roster";
import type { StreamLike } from "./types";
import type { Volumes } from "./volumes";

// How loud everyone is for us: each person's volume, the share volume set in the
// full-screen viewer, and deafen, which silences all of it. Applied from here and not
// by the tiles, because picture-in-picture mounts a single tile: someone joining while
// we're deafened there would otherwise be heard. The snapshot is "deafened".
export class Listening {
  private deafened = false;
  private shares = new Map<string, number>();
  private listeners = new Set<() => void>();

  constructor(
    private setVolume: (stream: StreamLike, volume: number) => void,
    private volumes: Volumes,
    private participants: () => Participant[],
  ) {
    volumes.subscribe(() => this.apply());
  }

  setDeafened(on: boolean): void {
    if (on === this.deafened) return;
    this.deafened = on;
    this.apply();
    for (const fn of [...this.listeners]) fn();
  }

  setShareVolume(id: string, volume: number): void {
    this.shares.set(id, volume);
    this.apply();
  }

  // Also called on every roster change, so new and replaced streams get their level.
  apply(): void {
    for (const p of this.participants()) {
      if (p.audio) this.setVolume(p.audio, this.deafened ? 0 : this.volumes.get(p.id));
      if (p.screenAudio) this.setVolume(p.screenAudio, this.deafened ? 0 : this.shares.get(p.id) ?? 1);
    }
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): boolean => this.deafened;
}
