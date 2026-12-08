import { Reactions } from "../src/core/reactions";
import { MAX_FLOATING, REACTION_MS } from "../src/shared/web";
import { FakeTimers } from "./fakes";

function make(connected = true) {
  const sent: any[] = [];
  const timers = new FakeTimers();
  const r = new Reactions((type, fields) => {
    if (!connected) return false;
    sent.push({ type, ...fields });
    return true;
  }, timers, () => "me");
  return { r, sent, timers };
}

test("toggleHand sends the opposite of the confirmed state; only our peer-hand flips it", () => {
  const { r, sent } = make();
  expect(r.toggleHand()).toBe("sent");
  expect(sent).toEqual([{ type: "raise-hand", raised: true }]);
  expect(r.getSnapshot().hand).toBe(false); // nothing until the server says so
  r.onPeerHand({ type: "peer-hand", id: "p2", raised: true });
  expect(r.getSnapshot().hand).toBe(false); // someone else's hand
  r.onPeerHand({ type: "peer-hand", id: "me", raised: true });
  expect(r.getSnapshot().hand).toBe(true);
  r.toggleHand();
  expect(sent[1]).toEqual({ type: "raise-hand", raised: false });
});

test("react sends only known emoji, and reports offline", () => {
  const { r, sent } = make();
  expect(r.react("🎉")).toBe("sent");
  expect(r.react("✋")).toBe("unknown");
  expect(r.react("💩")).toBe("unknown");
  expect(sent).toEqual([{ type: "react", emoji: "🎉" }]);
  expect(make(false).r.react("👍")).toBe("offline");
  expect(make(false).r.toggleHand()).toBe("offline");
});

test("a reaction floats on its sender's tile, then expires", () => {
  const { r, timers } = make();
  r.onReaction({ type: "reaction", id: "p2", emoji: "👍" });
  r.onReaction({ type: "reaction", id: "p2", emoji: "<script>" }); // not ours to render
  expect(r.getSnapshot().floating.p2.map((f) => f.emoji)).toEqual(["👍"]);
  timers.advance(REACTION_MS / 2);
  r.onReaction({ type: "reaction", id: "p2", emoji: "❤️" });
  timers.advance(REACTION_MS / 2);
  expect(r.getSnapshot().floating.p2.map((f) => f.emoji)).toEqual(["❤️"]);
  timers.advance(REACTION_MS);
  expect(r.getSnapshot().floating).toEqual({});
  expect(timers.pending()).toBe(0);
});

test("a burst is capped per tile, oldest dropped, without leaking timers", () => {
  const { r, timers } = make();
  for (let i = 0; i < MAX_FLOATING + 3; i++) r.onReaction({ type: "reaction", id: "p2", emoji: "🔥" });
  expect(r.getSnapshot().floating.p2).toHaveLength(MAX_FLOATING);
  expect(timers.pending()).toBe(MAX_FLOATING);
});

test("reset lowers our hand and clears everything floating", () => {
  const { r, timers } = make();
  r.onPeerHand({ type: "peer-hand", id: "me", raised: true });
  r.onReaction({ type: "reaction", id: "me", emoji: "👋" });
  r.reset();
  expect(r.getSnapshot()).toEqual({ hand: false, floating: {} });
  expect(timers.pending()).toBe(0);
});
