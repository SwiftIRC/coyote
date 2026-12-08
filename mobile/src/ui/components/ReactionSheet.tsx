import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { HAND, REACTIONS } from "../../shared/web";
import { colors, radius } from "../theme";
import { Sheet } from "./Sheet";

// The emoji picker: raise/lower hand, then the one-shot reactions. Picking one sends
// it and closes the sheet, so the reaction is seen rising rather than hidden by it.
export function ReactionSheet({ visible, onClose, hand, onHand, onReact }: {
  visible: boolean; onClose(): void; hand: boolean; onHand(): void; onReact(emoji: string): void;
}) {
  return (
    <Sheet visible={visible} onClose={onClose} heightFraction={0.34}>
      <View style={styles.wrap}>
        <Pressable
          onPress={() => { onHand(); onClose(); }}
          accessibilityRole="button"
          accessibilityState={{ selected: hand }}
          style={[styles.handRow, hand && styles.raised]}
        >
          <Text style={styles.emoji}>{HAND}</Text>
          <Text style={styles.label}>{hand ? "Lower hand" : "Raise hand"}</Text>
        </Pressable>
        <View style={styles.grid}>
          {REACTIONS.map((e) => (
            <Pressable key={e} onPress={() => { onReact(e); onClose(); }} accessibilityRole="button" accessibilityLabel={`React ${e}`} style={styles.btn}>
              <Text style={styles.emoji}>{e}</Text>
            </Pressable>
          ))}
        </View>
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  wrap: { padding: 12, gap: 12 },
  handRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, height: 52, borderRadius: radius, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  raised: { borderColor: colors.accent },
  label: { color: colors.text, fontSize: 16, fontWeight: "600" },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 10, justifyContent: "center" },
  btn: { width: 52, height: 52, borderRadius: radius, backgroundColor: colors.surface, alignItems: "center", justifyContent: "center" },
  emoji: { fontSize: 28 },
});
