// Reactions: our own raised hand, and the one-shot emoji floating on each
// participant's tile. Everything renders from the server's broadcasts, which include
// our own: raise-hand / react only send intent. Remote hands live on the roster
// (Participant.hand) because they are per-participant state like mic/camera; this
// store holds what the roster can't — our own hand (self is not in the roster) and
// the short-lived floating reactions, self included.
import type { Sender } from "./chat";
import { isReaction, MAX_FLOATING, REACTION_MS } from "../shared/web";
import type { Frame, Timers } from "./types";

export interface Floating { key: number; emoji: string }
export interface ReactionSnapshot {
  hand: boolean; // our own hand
  floating: Record<string, Floating[]>; // participant id -> reactions on screen, oldest first
}

export class Reactions {
  private snap: ReactionSnapshot = { hand: false, floating: {} };
  private next = 1;
  private timers = new Map<number, unknown>();
  private listeners = new Set<() => void>();

  constructor(private sender: Sender, private clock: Timers, private selfId: () => string) {}

  toggleHand(): "sent" | "offline" {
    return this.sender("raise-hand", { raised: !this.snap.hand }) ? "sent" : "offline";
  }

  react(emoji: string): "sent" | "offline" | "unknown" {
    if (!isReaction(emoji)) return "unknown";
    return this.sender("react", { emoji }) ? "sent" : "offline";
  }

  // peer-hand for us. (Remote ones are patched onto the roster by Call.)
  onPeerHand(m: Frame): void {
    if (m.id !== this.selfId()) return;
    if (this.snap.hand !== !!m.raised) this.set({ ...this.snap, hand: !!m.raised });
  }

  onReaction(m: Frame): void {
    const id = String(m.id ?? "");
    const emoji = String(m.emoji ?? "");
    if (!id || !isReaction(emoji)) return;
    let list = this.snap.floating[id] ?? [];
    while (list.length >= MAX_FLOATING) {
      this.drop(list[0].key);
      list = list.slice(1);
    }
    const key = this.next++;
    this.timers.set(key, this.clock.setTimeout(() => this.expire(id, key), REACTION_MS));
    this.set({ ...this.snap, floating: { ...this.snap.floating, [id]: [...list, { key, emoji }] } });
  }

  // A (re)join: the server starts us with the hand down and ids are fresh.
  reset(): void {
    for (const h of this.timers.values()) this.clock.clearTimeout(h);
    this.timers.clear();
    this.set({ hand: false, floating: {} });
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): ReactionSnapshot => this.snap;

  private expire(id: string, key: number) {
    this.timers.delete(key);
    const list = this.snap.floating[id];
    if (!list) return;
    const rest = list.filter((f) => f.key !== key);
    const floating = { ...this.snap.floating };
    if (rest.length) floating[id] = rest;
    else delete floating[id];
    this.set({ ...this.snap, floating });
  }

  private drop(key: number) {
    const h = this.timers.get(key);
    if (h !== undefined) this.clock.clearTimeout(h);
    this.timers.delete(key);
  }

  private set(next: ReactionSnapshot) {
    this.snap = next;
    for (const fn of [...this.listeners]) fn();
  }
}
