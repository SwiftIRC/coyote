// Reactions' pure logic: the emoji set and the per-tile cap. Kept free of the DOM so
// it runs under `node --test`; ui/controls.js owns the button and picker, ui/grid.js
// the on-tile animation.

// The raised hand: the reaction button's default action. Sticky (stays on your tile
// until you lower it), so it travels as raise-hand, never as a react.
export const HAND = "✋";

// The picker's one-shot reactions, in display order. Must match the server's
// room.Reactions exactly — the server drops anything not on it.
export const REACTIONS = ["👍", "👎", "👏", "❤️", "😂", "😮", "😢", "🎉", "🔥", "🙏", "👋", "🤔"];

// How long one reaction floats on a tile, and how many may float at once per tile
// (the server throttles each sender, but a cap keeps the tile readable regardless).
export const REACTION_MS = 3500;
export const MAX_FLOATING = 5;

export function isReaction(emoji) {
  return REACTIONS.includes(emoji);
}

// The hand button's tooltip / accessible name for the current state.
export function handTitle(raised) {
  return raised ? "Lower hand (H)" : "Raise hand (H)";
}

// A horizontal start offset (percent of tile width) for a new floating reaction, so
// a burst fans out instead of stacking in one column. `rand` is injectable for tests.
export function floatOffset(rand = Math.random) {
  return Math.round(35 + rand() * 30); // 35%–65%
}
