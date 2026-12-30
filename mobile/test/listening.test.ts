import { Listening } from "../src/core/listening";
import { Roster } from "../src/core/roster";
import { Volumes } from "../src/core/volumes";
import { FakeStream } from "./fakes";

function make() {
  const level: Record<string, number> = {};
  const roster = new Roster();
  const volumes = new Volumes();
  const listening = new Listening((s, v) => { level[s.id] = v; }, volumes, () => roster.list());
  const audio = new FakeStream([]);
  const share = new FakeStream([]);
  roster.seed([{ id: "a", name: "A", role: "user", mic: true, camera: false }]);
  roster.setStream("a", "mic", audio);
  roster.setStream("a", "screen-audio", share);
  listening.apply();
  return { listening, volumes, voice: () => level[audio.id], share: () => level[share.id] };
}

test("applies each person's volume and 100% to shares", () => {
  const t = make();
  expect([t.voice(), t.share()]).toEqual([1, 1]);
  t.volumes.set("a", 0.5);
  expect([t.voice(), t.share()]).toEqual([0.5, 1]);
  t.listening.setShareVolume("a", 1.4);
  expect([t.voice(), t.share()]).toEqual([0.5, 1.4]);
});

test("deafen silences voices and shares; undeafen restores", () => {
  const t = make();
  t.volumes.set("a", 0.5);
  t.listening.setDeafened(true);
  expect(t.listening.getSnapshot()).toBe(true);
  expect([t.voice(), t.share()]).toEqual([0, 0]);
  t.listening.setDeafened(false);
  expect(t.listening.getSnapshot()).toBe(false);
  expect([t.voice(), t.share()]).toEqual([0.5, 1]);
});

test("a volume moved while deafened stays silent, then applies", () => {
  const t = make();
  t.listening.setDeafened(true);
  t.volumes.set("a", 1.5);
  expect(t.voice()).toBe(0);
  t.listening.setDeafened(false);
  expect(t.voice()).toBe(1.5);
});

test("closing the viewer while deafened stays silent", () => {
  const t = make();
  t.listening.setShareVolume("a", 1.4);
  t.listening.setDeafened(true);
  t.listening.setShareVolume("a", 1);
  expect(t.share()).toBe(0);
  t.listening.setDeafened(false);
  expect(t.share()).toBe(1);
});

test("notifies once per change", () => {
  const t = make();
  let n = 0;
  const stop = t.listening.subscribe(() => n++);
  t.listening.setDeafened(true);
  t.listening.setDeafened(true);
  expect(n).toBe(1);
  stop();
  t.listening.setDeafened(false);
  expect(n).toBe(1);
});
