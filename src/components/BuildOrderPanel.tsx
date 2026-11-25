import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  UNIT_BUILD_TIME,
  UNIT_LABEL,
  allocateBuildTime,
  normalizeBuildPlan,
  planWithCount,
  planWithRemainder,
} from '../game/productionEngine';
import type { PlanetBuildPlan, UnitKind } from '../game/types';
import { BuilderIcon } from './BuilderIcon';
import { ShipIcon } from './ShipIcon';

const KINDS: readonly UnitKind[] = ['fighter', 'builder'];

const COLORS = {
  text: '#1c1c2e',
  textMuted: '#6a6880',
  accent: '#4060c8',
  accentDim: '#e2e8f8',
  panel: '#faf7f4',
  border: '#ccc4b8',
  iconWell: '#ffffff',
};

function formatBuildTime(value: number): string {
  const hundredths = Math.round(value * 100) / 100;
  const tenths = Math.round(hundredths * 10) / 10;
  if (Math.abs(hundredths - tenths) < 0.001) {
    return tenths.toFixed(1);
  }
  return hundredths.toFixed(2);
}

function summaryLine(allocation: { fighter: number; builder: number; unspent: number }): string {
  const parts: string[] = [];
  if (allocation.fighter > 0) {
    parts.push(`${allocation.fighter} ${allocation.fighter === 1 ? 'fighter' : 'fighters'}`);
  }
  if (allocation.builder > 0) {
    parts.push(`${allocation.builder} ${allocation.builder === 1 ? 'builder' : 'builders'}`);
  }
  const built = parts.length > 0 ? parts.join(', ') : 'nothing finishes';
  const carry =
    allocation.unspent > 0 ? ` · ${allocation.unspent} build time carries over` : '';
  return `This turn: ${built}${carry}`;
}

export function BuildOrderPanel({
  buildTimePerTurn,
  wholeBuildTime,
  plan,
  onChangePlan,
}: {
  buildTimePerTurn: number;
  wholeBuildTime: number;
  plan: PlanetBuildPlan | undefined;
  onChangePlan: (plan: PlanetBuildPlan) => void;
}) {
  const resolved = normalizeBuildPlan(plan);
  const allocation = allocateBuildTime(wholeBuildTime, resolved);

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Build</Text>
      <Text style={styles.rate}>{formatBuildTime(buildTimePerTurn)} build time / turn</Text>
      <Text style={styles.hint}>Leftover time builds the remainder.</Text>
      <View style={styles.row}>
        {KINDS.map((kind) => {
          const isRemainder = resolved.remainder === kind;
          const ordered = resolved.counts?.[kind] ?? 0;
          const built = allocation[kind];
          const label = UNIT_LABEL[kind];
          return (
            <View key={kind} style={[styles.unit, isRemainder && styles.unitSelected]}>
              <View style={styles.unitHeader}>
                <View style={styles.iconBox}>
                  {kind === 'fighter' ? <ShipIcon size={28} /> : <BuilderIcon size={28} />}
                </View>
                <View style={styles.unitTitle}>
                  <Text style={styles.name}>{label}</Text>
                  <Text style={styles.cost}>Costs {UNIT_BUILD_TIME[kind]}</Text>
                </View>
              </View>
              <View style={styles.countRow}>
                {isRemainder ? (
                  <Text style={styles.countValue}>{built}</Text>
                ) : (
                  <>
                    <Pressable
                      style={[styles.stepBtn, ordered <= 0 && styles.stepBtnDisabled]}
                      disabled={ordered <= 0}
                      onPress={() => onChangePlan(planWithCount(plan, kind, ordered - 1))}
                      accessibilityRole="button"
                      accessibilityLabel={`Order one fewer ${label}`}
                    >
                      <Text style={styles.stepBtnText}>−</Text>
                    </Pressable>
                    <Text style={styles.countValue}>{ordered}</Text>
                    <Pressable
                      style={styles.stepBtn}
                      onPress={() => onChangePlan(planWithCount(plan, kind, ordered + 1))}
                      accessibilityRole="button"
                      accessibilityLabel={`Order one more ${label}`}
                    >
                      <Text style={styles.stepBtnText}>+</Text>
                    </Pressable>
                  </>
                )}
              </View>
              {!isRemainder && built !== ordered && (
                <Text style={styles.buildsNote}>Builds {built}</Text>
              )}
              <Pressable
                style={[styles.remainderBtn, isRemainder && styles.remainderBtnSelected]}
                disabled={isRemainder}
                onPress={() => onChangePlan(planWithRemainder(plan, kind))}
                accessibilityRole="button"
                accessibilityState={{ selected: isRemainder }}
                accessibilityLabel={`Give leftover build time to ${label}`}
              >
                <Text
                  style={[styles.remainderText, isRemainder && styles.remainderTextSelected]}
                >
                  Remainder
                </Text>
              </Pressable>
            </View>
          );
        })}
      </View>
      <Text style={styles.summary}>{summaryLine(allocation)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    width: '100%',
    backgroundColor: COLORS.panel,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 16,
  },
  title: {
    color: COLORS.text,
    fontSize: 18,
    fontWeight: '700',
    textAlign: 'center',
  },
  rate: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 6,
  },
  hint: {
    color: COLORS.textMuted,
    fontSize: 12,
    textAlign: 'center',
    marginTop: 4,
    marginBottom: 12,
  },
  row: {
    flexDirection: 'row',
    gap: 10,
  },
  unit: {
    flex: 1,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 10,
    backgroundColor: COLORS.iconWell,
    padding: 8,
  },
  unitSelected: {
    borderColor: COLORS.accent,
    backgroundColor: COLORS.accentDim,
  },
  unitHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  unitTitle: {
    flex: 1,
  },
  iconBox: {
    width: 36,
    height: 36,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.iconWell,
    alignItems: 'center',
    justifyContent: 'center',
  },
  name: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: '700',
  },
  cost: {
    color: COLORS.textMuted,
    fontSize: 12,
    marginTop: 1,
  },
  countRow: {
    minHeight: 32,
    marginTop: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  countValue: {
    minWidth: 24,
    color: COLORS.text,
    fontSize: 20,
    fontWeight: '800',
    textAlign: 'center',
  },
  stepBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.panel,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBtnDisabled: {
    opacity: 0.35,
  },
  stepBtnText: {
    color: COLORS.text,
    fontSize: 18,
    fontWeight: '700',
    lineHeight: 20,
  },
  buildsNote: {
    color: COLORS.textMuted,
    fontSize: 11,
    textAlign: 'center',
    marginTop: 2,
  },
  remainderBtn: {
    marginTop: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    paddingVertical: 4,
    paddingHorizontal: 8,
    alignSelf: 'stretch',
    alignItems: 'center',
  },
  remainderBtnSelected: {
    backgroundColor: COLORS.accent,
    borderColor: COLORS.accent,
  },
  remainderText: {
    color: COLORS.text,
    fontSize: 12,
    fontWeight: '700',
  },
  remainderTextSelected: {
    color: '#ffffff',
  },
  summary: {
    color: COLORS.text,
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 12,
  },
});
