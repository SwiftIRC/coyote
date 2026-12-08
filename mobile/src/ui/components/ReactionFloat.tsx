import React, { useEffect, useRef } from "react";
import { Animated, Easing, StyleSheet, View } from "react-native";
import type { Floating } from "../../core/reactions";
import { REACTION_MS } from "../../shared/web";

// One reaction rising and fading. Mounts once per key; the store removes it when its
// time is up, so the animation only has to look right, not clean up.
function Rising({ emoji, size, offset }: { emoji: string; size: number; offset: number }) {
  const t = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(t, { toValue: 1, duration: REACTION_MS, easing: Easing.out(Easing.quad), useNativeDriver: true }).start();
  }, [t]);
  const translateY = t.interpolate({ inputRange: [0, 1], outputRange: [0, -size * 2.6] });
  const opacity = t.interpolate({ inputRange: [0, 0.08, 0.75, 1], outputRange: [0, 1, 1, 0] });
  const scale = t.interpolate({ inputRange: [0, 0.1, 0.2, 1], outputRange: [0.6, 1.1, 1, 1] });
  return (
    <Animated.Text style={[styles.emoji, { fontSize: size, left: `${offset}%`, opacity, transform: [{ translateY }, { scale }] }]}>
      {emoji}
    </Animated.Text>
  );
}

// The reactions floating over a tile (or over the corner, for our own). Never takes
// touches, so the tile underneath still opens and long-presses.
export function ReactionFloat({ items, size }: { items: Floating[] | undefined; size: number }) {
  if (!items?.length) return null;
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {items.map((f) => <Rising key={f.key} emoji={f.emoji} size={size} offset={25 + ((f.key * 37) % 40)} />)}
    </View>
  );
}

const styles = StyleSheet.create({
  emoji: { position: "absolute", bottom: 8 },
});
