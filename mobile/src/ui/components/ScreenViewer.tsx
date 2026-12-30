import React, { useEffect, useRef, useState } from "react";
import { Animated, Modal, PanResponder, Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { RTCView } from "react-native-webrtc";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MOD_RESULT_TEXT, type ModResult } from "../../core/moderation";
import type { Participant } from "../../core/roster";
import { colors } from "../theme";
import { DeafenedPill } from "./DeafenedPill";
import { Slider } from "./Slider";

const MAX_ZOOM = 5;
const dist = (t: ReadonlyArray<{ pageX: number; pageY: number }>) => Math.hypot(t[0].pageX - t[1].pageX, t[0].pageY - t[1].pageY);

// Full-screen share or camera: pinch to zoom, drag to pan, ⟲ rotates 90° (for a
// landscape share with the phone held upright, or rotation locked). A share also gets a volume slider when it has audio, and
// Stop share for ops.
export function ScreenViewer({ v, onClose, isOp, onStopShare, onVolume, deafened, onUndeafen }: {
  v: { kind: "screen" | "camera"; p: Participant } | null; onClose(): void; isOp: boolean; onStopShare(id: string): ModResult;
  onVolume(id: string, volume: number): void; deafened: boolean; onUndeafen(): void;
}) {
  const p = v?.p ?? null;
  const screen = v?.kind === "screen";
  const win = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [rotated, setRotated] = useState(false);
  const [volume, setVolume] = useState(1);
  const [stopMsg, setStopMsg] = useState("");
  const scale = useRef(new Animated.Value(1)).current;
  const tx = useRef(new Animated.Value(0)).current;
  const ty = useRef(new Animated.Value(0)).current;
  const g = useRef({ scale: 1, x: 0, y: 0, startDist: 0, startScale: 1, startX: 0, startY: 0 }).current;

  const reset = () => {
    Object.assign(g, { scale: 1, x: 0, y: 0 });
    scale.setValue(1);
    tx.setValue(0);
    ty.setValue(0);
  };

  // Start fresh only when a different share or camera is opened. The body
  // touches only stable refs, so it is inlined rather than calling `reset`.
  const id = v ? `${v.kind}:${v.p.id}` : undefined;
  useEffect(() => {
    if (!id) return;
    Object.assign(g, { scale: 1, x: 0, y: 0 });
    scale.setValue(1);
    tx.setValue(0);
    ty.setValue(0);
    setRotated(false);
    setVolume(1);
    setStopMsg("");
  }, [id, g, scale, tx, ty]);

  const screenAudio = screen ? p?.screenAudio ?? null : null;
  // Closing (or switching) the viewer puts the share's audio back to 100%, so a
  // boosted or muted level does not linger on the tile with no control.
  // The callback is read through a ref: a new one each render must not trigger the reset.
  const onVolumeRef = useRef(onVolume);
  onVolumeRef.current = onVolume;
  const shareId = screen ? p?.id : undefined;
  useEffect(() => {
    if (!shareId) return;
    return () => onVolumeRef.current(shareId, 1);
  }, [shareId]);

  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      const t = e.nativeEvent.touches;
      g.startDist = t.length >= 2 ? dist(t) : 0;
      g.startScale = g.scale;
      g.startX = g.x;
      g.startY = g.y;
    },
    onPanResponderMove: (e, gs) => {
      const t = e.nativeEvent.touches;
      if (t.length >= 2) {
        if (!g.startDist) { g.startDist = dist(t); g.startScale = g.scale; return; }
        g.scale = Math.max(1, Math.min(MAX_ZOOM, g.startScale * (dist(t) / g.startDist)));
        scale.setValue(g.scale);
      } else if (g.scale > 1) {
        g.x = g.startX + gs.dx;
        g.y = g.startY + gs.dy;
        tx.setValue(g.x);
        ty.setValue(g.y);
      }
    },
    // On Android something behind the viewer asks for the touch as the first finger
    // moves; handing it over (the default) ended every pinch before the second finger
    // counted. The viewer covers the screen, so it keeps its touches.
    onPanResponderTerminationRequest: () => false,
    onPanResponderRelease: () => {
      if (g.scale <= 1.01) reset();
    },
  })).current;

  if (!p) return null;
  const stream = screen ? p.screen : p.video;
  const w = rotated ? win.height : win.width;
  const h = rotated ? win.width : win.height;
  return (
    <Modal visible animationType="fade" onRequestClose={onClose} supportedOrientations={["portrait", "landscape-left", "landscape-right"]} statusBarTranslucent>
      <View style={styles.root} {...pan.panHandlers}>
        <Animated.View style={{ width: w, height: h, transform: [{ translateX: tx }, { translateY: ty }, { rotate: rotated ? "90deg" : "0deg" }, { scale }] }}>
          {stream?.toURL ? (
            <RTCView streamURL={stream.toURL()} style={StyleSheet.absoluteFill} objectFit="contain" />
          ) : (
            <Text style={styles.audioOnly}>🔊 {p.name} is sharing audio</Text>
          )}
        </Animated.View>
      </View>
      <View style={[styles.top, { top: insets.top + 8 }]}>
        <Pressable onPress={onClose} style={styles.btn} accessibilityRole="button" accessibilityLabel="Close"><Text style={styles.btnText}>✕</Text></Pressable>
        <Text style={styles.title} numberOfLines={1}>{screen ? `${p.name} (screen)` : p.name}</Text>
        <Pressable onPress={() => { setRotated((r) => !r); reset(); }} style={styles.btn} accessibilityRole="button" accessibilityLabel="Rotate"><Text style={styles.btnText}>⟲</Text></Pressable>
      </View>
      {screen && isOp ? (
        <View style={[styles.stopWrap, { top: insets.top + 60 }]}>
          <Pressable
            onPress={() => { const r = onStopShare(p.id); setStopMsg(r === "sent" ? "" : MOD_RESULT_TEXT[r] || ""); }}
            style={styles.stop}
            accessibilityRole="button"
            accessibilityLabel={`Stop ${p.name}'s screenshare`}
          >
            <Text style={styles.btnText}>Stop share</Text>
          </Pressable>
          {stopMsg ? <Text style={styles.vol}>{stopMsg}</Text> : null}
        </View>
      ) : null}
      <View style={[styles.bottom, { bottom: insets.bottom + 12 }]} pointerEvents="box-none">
        {deafened ? <DeafenedPill onPress={onUndeafen} /> : null}
        {screenAudio ? (
        <View style={styles.volBox}>
          <Text style={styles.vol}>Volume {Math.round(volume * 100)}%</Text>
          <Slider value={volume} min={0} max={2} step={0.05} onChange={(x) => { setVolume(x); onVolume(p.id, x); }} accessibilityLabel="Screen share volume" />
        </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000", alignItems: "center", justifyContent: "center", overflow: "hidden" },
  audioOnly: { color: colors.muted, textAlign: "center", marginTop: "50%" },
  top: { position: "absolute", left: 12, right: 12, flexDirection: "row", alignItems: "center", gap: 12 },
  title: { flex: 1, color: colors.text, textAlign: "center" },
  btn: { width: 44, height: 44, borderRadius: 22, backgroundColor: "rgba(0,0,0,0.6)", alignItems: "center", justifyContent: "center" },
  btnText: { color: colors.text, fontSize: 20 },
  stopWrap: { position: "absolute", left: 0, right: 0, alignItems: "center", gap: 4 },
  stop: { paddingHorizontal: 16, height: 40, borderRadius: 20, backgroundColor: colors.danger, alignItems: "center", justifyContent: "center" },
  bottom: { position: "absolute", left: 20, right: 20, gap: 10 },
  volBox: { backgroundColor: "rgba(0,0,0,0.6)", borderRadius: 12, padding: 12 },
  vol: { color: colors.text, marginBottom: 4 },
});
