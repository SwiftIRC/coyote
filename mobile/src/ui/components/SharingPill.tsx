import React from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { colors } from "../theme";

// Always-visible way to stop your own screenshare; the call screen places it just above the controls.
export function SharingPill({ onStop }: { onStop(): void }) {
  return (
    <Pressable
      onPress={onStop}
      hitSlop={{ left: 8, right: 8, bottom: 8 }}
      accessibilityRole="button"
      accessibilityLabel="Stop sharing your screen"
      style={styles.pill}
    >
      <Text style={styles.text}>Sharing your screen · Stop</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: { alignSelf: "center", backgroundColor: colors.danger, paddingHorizontal: 16, paddingVertical: 8, borderRadius: 18 },
  text: { color: colors.text, fontSize: 15, fontWeight: "600" },
});
