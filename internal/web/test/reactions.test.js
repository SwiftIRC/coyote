import { test } from "node:test";
import assert from "node:assert/strict";
import { HAND, REACTIONS, isReaction, handTitle, floatOffset } from "../assets/lib/reactions.js";

test("the picker set excludes the hand and has no duplicates", () => {
  assert.equal(REACTIONS.includes(HAND), false);
  assert.equal(new Set(REACTIONS).size, REACTIONS.length);
});

test("isReaction accepts only the fixed set", () => {
  assert.equal(isReaction("👍"), true);
  assert.equal(isReaction("❤️"), true);
  assert.equal(isReaction("❤"), false); // bare heart without the variation selector is a different string
  assert.equal(isReaction(HAND), false);
  assert.equal(isReaction("<b>"), false);
  assert.equal(isReaction(undefined), false);
});

test("hand title names the action and shortcut", () => {
  assert.equal(handTitle(false), "Raise hand (H)");
  assert.equal(handTitle(true), "Lower hand (H)");
});

test("float offsets stay within the middle band", () => {
  assert.equal(floatOffset(() => 0), 35);
  assert.equal(floatOffset(() => 0.999), 65);
});
