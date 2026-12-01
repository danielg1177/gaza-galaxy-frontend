import { useFocusEffect, useNavigation, useRoute } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RouteProp } from '@react-navigation/native';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated as RNAnimated,
  Modal,
  Platform,
  Pressable,
  useWindowDimensions,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { BuilderIcon, BuilderShipGlyph } from '../components/BuilderIcon';
import { PlatformSlider } from '../components/PlatformSlider';
import { ShipIcon, SPACE_SHIP_IMAGE } from '../components/ShipIcon';
import { TurretIcon } from '../components/TurretIcon';
import Svg, {
  Circle,
  Defs,
  G,
  Image as SvgImage,
  Line,
  Path,
  RadialGradient,
  Stop,
  Text as SvgText,
} from 'react-native-svg';
import Animated, {
  runOnJS,
  runOnUI,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { RootStackParamList } from '../../App';
import { BuildOrderPanel } from '../components/BuildOrderPanel';
import { ConversationModal } from '../components/ConversationModal';
import StrategicMapModal from '../components/StrategicMapModal';
import {
  formatOutputMultiplier,
  formatResearchAmount,
  planetOutputMultiplier,
} from '../game/planetMultipliers';
import {
  isFleetParkedOnStructure,
  spaceStructureGoldCost,
  spaceStructureLabel,
  spaceStructureTurnsRemaining,
  turretKillCapacity,
  turretRangeClicks,
  TURRET_BUILDER_TURNS,
  TURRET_GOLD_COST,
} from '../game/spaceStructureEngine';
import {
  computeFactoryOutputs,
  MAX_TECH_LEVEL,
  previewPlayerProduction,
  RESEARCH_LAB_POINTS_PER_TURN,
  researchThreshold,
  scaledBuildingCost,
} from '../game/productionEngine';
import {
  clampPointToDistance,
  computeClickDistance,
  computeTurnsInTransit,
  effectiveRange,
  effectiveSpeed,
  fleetMapPosition,
  isInRange,
  positionAlongRoute,
  routeLength,
  stopStrandsFleet,
} from '../game/movementEngine';
import { scheduledMovementId, resolveScheduledShipCount } from '../game/turnEngine';
import { mulberry32 } from '../game/mapGenerator';
import type {
  BuildingType,
  Fleet,
  OwnerId,
  Planet,
  Player,
  Position,
  RouteVertex,
  ScheduledMovement,
  SpaceStructure,
  StructureBattleRemnant,
  TurnEvent,
} from '../game/types';
import { flexibleMovementEnabled, isTotalAnnihilation } from '../game/types';
import {
  applyVisibility,
  classifyPlanetSight,
  collectBattleLossRevealIds,
  normalizeVisibility,
} from '../game/visibility';
import { needsForfeitPrompt, nextCommanderStatusNoticeFor } from '../game/playerControl';
import { getFriendRequests } from '../services/friendsService';
import { ApiError } from '../services/apiClient';
import { endGame, getGame, saveTurnProgress } from '../services/gamesService';
import { useAuthStore } from '../store/authStore';
import {
  battleReportTurnKey,
  getLocalHumanPlayerId,
  type PendingFleet,
  useGameStore,
  useVisibleGameState,
} from '../store/gameStore';
import { showAlert, showConfirm } from '../utils/webAlert';

type GameNavigationProp = NativeStackNavigationProp<RootStackParamList, 'Game'>;
type GameRouteProp = RouteProp<RootStackParamList, 'Game'>;

interface QueuedBuildOrder {
  type: 'BUILD';
  planetId: string;
  buildingType: BuildingType;
}

interface BuildDisplayEntry {
  planetId: string;
  buildingType: BuildingType;
  buildingIndex: number;
}

interface BuildDisplayGroup {
  planetId: string;
  buildingType: BuildingType;
  buildingIndices: number[];
}

function isBuildOrder(order: PendingFleet | QueuedBuildOrder): order is QueuedBuildOrder {
  return 'type' in order && order.type === 'BUILD';
}

function isLaunchOrder(order: PendingFleet): boolean {
  return (
    order.holdFleetId === undefined &&
    order.redirectFleetId === undefined &&
    order.splitFleetId === undefined
  );
}

function cargoLabel(shipCount: number, builderCount?: number): string {
  const builders = builderCount ?? 0;
  if (builders <= 0) {
    return String(shipCount);
  }
  if (shipCount <= 0) {
    return String(builders);
  }
  return `${shipCount} · ${builders}`;
}

/** Icon centers for a fleet marker, fighter first then builder when both travel. */
function fleetIconCenters(
  cx: number,
  cy: number,
  towardX: number,
  towardY: number,
  size: number,
  shipCount: number,
  builderCount: number,
): Array<{ x: number; y: number; count: number; kind: 'fighter' | 'builder' }> {
  const builders = builderCount;
  if (shipCount > 0 && builders > 0) {
    const part = size * 0.82;
    const dx = towardX - cx;
    const dy = towardY - cy;
    const length = Math.hypot(dx, dy);
    const sideX = length > 0.001 ? -dy / length : 1;
    const sideY = length > 0.001 ? dx / length : 0;
    const spacing = part * 0.42;
    return [
      { x: cx - sideX * spacing, y: cy - sideY * spacing, count: shipCount, kind: 'fighter' },
      { x: cx + sideX * spacing, y: cy + sideY * spacing, count: builders, kind: 'builder' },
    ];
  }
  if (builders > 0) {
    return [{ x: cx, y: cy, count: builders, kind: 'builder' }];
  }
  return [{ x: cx, y: cy, count: shipCount, kind: 'fighter' }];
}

function FleetCargoCounts({
  cx,
  cy,
  towardX,
  towardY,
  size,
  shipCount,
  builderCount,
  fill,
  fontSize,
}: {
  cx: number;
  cy: number;
  towardX: number;
  towardY: number;
  size: number;
  shipCount: number;
  builderCount?: number;
  fill: string;
  fontSize: number;
}) {
  const builders = builderCount ?? 0;
  const icons = fleetIconCenters(cx, cy, towardX, towardY, size, shipCount, builders);
  const mixed = shipCount > 0 && builders > 0;
  const spriteSize = mixed ? size * 0.82 : size;
  // Keep digits clear of the ship art: outside the sprite, then the usual marker gap.
  const countXPad = spriteSize / 2 + FLEET_MARKER_TEXT_OFFSET_X + 2;
  const lineGap = fontSize + 2;

  if (!mixed) {
    const icon = icons[0];
    return (
      <SvgText
        x={icon.x + countXPad}
        y={icon.y - FLEET_MARKER_TEXT_OFFSET_Y}
        fill={fill}
        fontSize={fontSize}
        fontWeight="700"
      >
        {icon.count}
      </SvgText>
    );
  }

  // Fighter then builder, stacked beside the formation and clear of both ships.
  const rightEdge = Math.max(...icons.map((icon) => icon.x)) + spriteSize / 2;
  const labelX = rightEdge + FLEET_MARKER_TEXT_OFFSET_X + 2;
  const midY = (icons[0].y + icons[1].y) / 2;
  return (
    <G>
      {icons.map((icon, index) => (
        <SvgText
          key={icon.kind}
          x={labelX}
          y={midY + (index - 0.5) * lineGap + fontSize * 0.35}
          fill={fill}
          fontSize={fontSize}
          fontWeight="700"
        >
          {icon.count}
        </SvgText>
      ))}
    </G>
  );
}

function fleetTooltipLabel(
  shipCount: number,
  builderCount: number | undefined,
  ownerPrefix: string,
): string {
  const builders = builderCount ?? 0;
  const fighters =
    shipCount === 1 ? '1 fighter' : `${shipCount} fighters`;
  if (builders <= 0) {
    const ships = shipCount === 1 ? '1 ship' : `${shipCount} ships`;
    return ownerPrefix.length > 0 ? `${ownerPrefix} · ${ships}` : ships;
  }
  const builderText = builders === 1 ? '1 builder' : `${builders} builders`;
  const body = shipCount > 0 ? `${fighters} · ${builderText}` : builderText;
  return ownerPrefix.length > 0 ? `${ownerPrefix} · ${body}` : body;
}

/**
 * Queue a hold, redirect, or split for an in-flight fleet.
 * Splits peel ships off and can stack; hold/redirect apply only to the remainder
 * and replace each other without clearing peels.
 */
function queueFleetCourseChange(order: PendingFleet): void {
  const fleetId = order.redirectFleetId ?? order.holdFleetId ?? order.splitFleetId;
  if (fleetId === undefined) {
    useGameStore.getState().queueOrder(order);
    return;
  }
  const previous = useGameStore.getState().queuedOrders;
  let kept: PendingFleet[];
  if (order.splitFleetId !== undefined) {
    // New peel stacks with existing peels; leave remainder hold/redirect alone.
    kept = previous;
  } else {
    // Hold/redirect replace each other but keep peels for this fleet.
    kept = previous.filter(
      (existing) =>
        existing.redirectFleetId !== fleetId && existing.holdFleetId !== fleetId,
    );
  }
  const withOrder = [...kept, order];
  const unrelated = withOrder.filter(
    (item) =>
      item.splitFleetId !== fleetId &&
      item.holdFleetId !== fleetId &&
      item.redirectFleetId !== fleetId,
  );
  const peels = withOrder.filter((item) => item.splitFleetId === fleetId);
  const remainderOrders = withOrder.filter(
    (item) => item.holdFleetId === fleetId || item.redirectFleetId === fleetId,
  );
  useGameStore.setState({ queuedOrders: [...unrelated, ...peels, ...remainderOrders] });
}

function queuedSplitTotals(
  fleetId: string,
  queuedOrders: PendingFleet[],
): { ships: number; builders: number } {
  return queuedOrders.reduce(
    (sum, order) => {
      if (order.splitFleetId !== fleetId) {
        return sum;
      }
      return {
        ships: sum.ships + order.shipCount,
        builders: sum.builders + (order.builderCount ?? 0),
      };
    },
    { ships: 0, builders: 0 },
  );
}

/** Fleet as shown/acted on after queued peels: remaining cargo only. */
function fleetRemainingAfterSplits(fleet: Fleet, queuedOrders: PendingFleet[]): Fleet {
  const peeled = queuedSplitTotals(fleet.id, queuedOrders);
  const shipCount = Math.max(0, fleet.shipCount - peeled.ships);
  const builderCount = Math.max(0, (fleet.builderCount ?? 0) - peeled.builders);
  const next: Fleet = { ...fleet, shipCount };
  if (builderCount > 0) {
    next.builderCount = builderCount;
  } else {
    delete next.builderCount;
  }
  return next;
}

interface PathDraft {
  source:
    | { kind: 'planet'; planetId: string }
    | { kind: 'structure'; structureId: string }
    | { kind: 'fleet'; fleetId: string };
  committed: RouteVertex[];
  pending: RouteVertex | null;
  extending: boolean;
  /** Peel a subset onto this path; remainder keeps its current course or hold. */
  split?: boolean;
}

function fleetCargoTotal(fleet: Fleet): number {
  return fleet.shipCount + (fleet.builderCount ?? 0);
}

function clampClickToMap(point: Position, width: number, height: number): Position {
  const maxX = Math.max(0, width - 1);
  const maxY = Math.max(0, height - 1);
  return {
    x: Math.min(maxX, Math.max(0, point.x)),
    y: Math.min(maxY, Math.max(0, point.y)),
  };
}

function pathSourcePosition(
  source: PathDraft['source'],
  planets: Planet[],
  fleets: Fleet[],
  structures: SpaceStructure[] = [],
): Position | null {
  if (source.kind === 'planet') {
    return planets.find((planet) => planet.id === source.planetId)?.position ?? null;
  }
  if (source.kind === 'structure') {
    return structures.find((site) => site.id === source.structureId)?.position ?? null;
  }
  const fleet = fleets.find((candidate) => candidate.id === source.fleetId);
  return fleet === undefined ? null : fleetMapPosition(fleet, planets);
}

function pathDestinationId(vertex: RouteVertex): string {
  return vertex.planetId ?? vertex.structureId ?? '';
}

function pathFuelBudget(
  source: PathDraft['source'],
  fleets: Fleet[],
  techLevel: number,
): number {
  const range = effectiveRange(techLevel);
  if (source.kind === 'planet' || source.kind === 'structure') {
    return range;
  }
  const fleet = fleets.find((candidate) => candidate.id === source.fleetId);
  return (fleet?.fuelFraction ?? 1) * range;
}

function buildTypeLabel(buildingType: BuildingType): string {
  return buildingType === 'factory' ? 'Factory' : 'Research Lab';
}

function buildTypePrefix(buildingType: BuildingType): string {
  return buildingType === 'factory' ? '🏭' : '🔬';
}

function formatProductionAmount(value: number): string {
  const hundredths = Math.round(value * 100) / 100;
  const tenths = Math.round(hundredths * 10) / 10;
  if (Math.abs(hundredths - tenths) < 0.001) return tenths.toFixed(1);
  return hundredths.toFixed(2);
}

/** UI label for planet tier letter (stored uppercase A–P in game state). */
function displayPlanetClass(planetClass: string | undefined): string {
  return (planetClass ?? '').toLowerCase();
}

/** Class letter for a fog-filtered planet. Hidden worlds show an unknown mark. */
function classLabelForPlanet(planet: Planet | undefined): string {
  if (planet === undefined) {
    return '';
  }
  if (planet.fogSight === 'hidden') {
    return '?';
  }
  return planet.class;
}

/** Per-letter upward shift as a fraction of fontSize (negative translateY). Tuned for a–p. */
const PLANET_CLASS_OPTICAL_OFFSET_RATIO: Partial<Record<string, number>> = {
  a: 0.12,
  c: 0.08,
  e: 0.08,
  g: 0.19,
  m: 0.08,
  n: 0.08,
  o: 0.09,
  p: 0.1,
};

/** Nudge lowercase glyphs up so x-height reads centered in a circle (not the em-box). */
function planetClassOpticalOffsetY(planetClass: string, fontSize: number): number {
  const letter = displayPlanetClass(planetClass);
  const ratio = PLANET_CLASS_OPTICAL_OFFSET_RATIO[letter] ?? 0;
  return -Math.round(fontSize * ratio);
}

function parseFleetShipCountFromDraft(
  draft: string,
  modalMaxShips: number,
  fallback: number,
): number {
  const trimmed = draft.trim();
  const parsed = trimmed === '' ? 0 : parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(modalMaxShips, Math.max(0, parsed));
}

const SCHEDULE_AMOUNT_MAX = 99999;

function parseScheduleAmountFromDraft(draft: string, fallback: number): number {
  const trimmed = draft.trim();
  const parsed = trimmed === '' ? fallback : parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(SCHEDULE_AMOUNT_MAX, Math.max(1, parsed));
}

function RepeatIcon({ color, size = 18 }: { color: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path
        d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"
        fill={color}
      />
    </Svg>
  );
}

function WrenchIcon({ color, size = 18 }: { color: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path
        d="M22.7 19l-9.1-9.1c.9-2.3.4-5-1.5-6.9-2-2-5-2.4-7.4-1.3L9 6 6 9 1.6 4.7C.4 7.1.9 10.1 2.9 12.1c1.9 1.9 4.6 2.4 6.9 1.5l9.1 9.1c.4.4 1 .4 1.4 0l2.3-2.3c.5-.4.5-1.1.1-1.4z"
        fill={color}
      />
    </Svg>
  );
}

type CombatTurnEvent = Extract<TurnEvent, { kind: 'combat' }>;
type MultiwayCombatTurnEvent = Extract<TurnEvent, { kind: 'multiway_combat' }>;
type TurretDefenseTurnEvent = Extract<TurnEvent, { kind: 'turret_defense' }>;
type HumanCombatTurnEvent =
  | CombatTurnEvent
  | MultiwayCombatTurnEvent
  | TurretDefenseTurnEvent;
type FleetArrivedTurnEvent = Extract<TurnEvent, { kind: 'fleet_arrived' }>;
type BuildCompleteTurnEvent = Extract<TurnEvent, { kind: 'build_complete' }>;

function BattleReportRoundLabel({ roundNumber }: { roundNumber?: number }) {
  if (roundNumber === undefined) {
    return null;
  }
  return <Text style={styles.battleReportRoundLabel}>Round {roundNumber}</Text>;
}

interface GroupedBuildComplete {
  planetName: string;
  buildingType: BuildingType;
  count: number;
}

function groupBuildCompleteEvents(events: BuildCompleteTurnEvent[]): GroupedBuildComplete[] {
  const counts = new Map<string, GroupedBuildComplete>();
  for (const event of events) {
    const key = `${event.planetName}\0${event.buildingType}`;
    const existing = counts.get(key);
    if (existing !== undefined) {
      existing.count += 1;
    } else {
      counts.set(key, {
        planetName: event.planetName,
        buildingType: event.buildingType,
        count: 1,
      });
    }
  }
  return [...counts.values()];
}

function formatGroupedBuildComplete(item: GroupedBuildComplete): string {
  const icon = item.buildingType === 'factory' ? '🏭' : '🔬';
  return `${item.planetName}: ${icon} x${item.count}`;
}

function formatTurnEvent(
  event: TurnEvent,
  localHumanPlayerId?: string,
  players?: Player[],
  turnEvents?: TurnEvent[],
): string {
  switch (event.kind) {
    case 'fleet_arrived':
      return `${event.planetName}: ${event.shipCount}`;
    case 'combat': {
      const sides = getBattleReportSides(
        event,
        localHumanPlayerId,
        players ?? [],
        turnEvents ?? [],
      );
      const humanPlayer =
        localHumanPlayerId !== undefined
          ? players?.find((player) => player.id === localHumanPlayerId)
          : undefined;
      const humanWon =
        humanPlayer !== undefined &&
        ((event.attackerName === humanPlayer.name && event.attackerWon) ||
          (event.defenderName === humanPlayer.name && !event.attackerWon));
      const attackPhrase =
        sides.leftLabel === 'You'
          ? `You (${sides.leftTroops}) attacked ${sides.rightLabel} (${sides.rightTroops})`
          : `${sides.leftLabel} (${sides.leftTroops}) attacked You (${sides.rightTroops})`;
      const opponentName =
        sides.leftLabel === 'You' ? sides.rightLabel : sides.leftLabel;
      const remaining = getVictorRemainingShips(event);
      const outcomePhrase = humanWon
        ? `You Won (${remaining} remaining)`
        : `${opponentName} Won (${remaining} remaining)`;
      return `${event.planetName}: ${attackPhrase} — ${outcomePhrase}`;
    }
    case 'research_levelup': {
      const isLocalHuman =
        localHumanPlayerId !== undefined &&
        players?.find((p) => p.id === localHumanPlayerId)?.name === event.playerName;
      const nameLabel = isLocalHuman ? 'You' : event.playerName;
      return `${nameLabel} reached Tech Level ${event.newLevel}`;
    }
    case 'build_complete': {
      const icon = event.buildingType === 'factory' ? '🏭' : '🔬';
      return `${event.planetName}: ${icon} x1`;
    }
    case 'troop_produced':
      return '';
    case 'multiway_combat': {
      const humanPlayer =
        localHumanPlayerId !== undefined
          ? players?.find((p) => p.id === localHumanPlayerId)
          : undefined;
      const humanParticipant =
        humanPlayer !== undefined
          ? event.participants.find((p) => p.name === humanPlayer.name)
          : undefined;
      const humanWon = humanParticipant?.survived === true;
      const outcome = humanWon
        ? `You Won (${event.remainingShips} remaining)`
        : `${event.winnerName} Won (${event.remainingShips} remaining)`;
      return `${event.planetName}: Free-for-all — ${outcome}`;
    }
    case 'turret_defense': {
      const loc = `${event.position.x.toFixed(1)}, ${event.position.y.toFixed(1)}`;
      const humanPlayer =
        localHumanPlayerId !== undefined
          ? players?.find((p) => p.id === localHumanPlayerId)
          : undefined;
      const youOwn =
        humanPlayer !== undefined && event.ownerName === humanPlayer.name;
      const youHit =
        humanPlayer !== undefined && event.victimName === humanPlayer.name;
      if (youOwn) {
        return `Your turret at (${loc}) destroyed ${event.shipsDestroyedByTurret} of ${event.victimName}'s fighters${
          event.turretDestroyed ? ' — turret destroyed' : ''
        }`;
      }
      if (youHit) {
        return `Turret at (${loc}) destroyed ${event.shipsDestroyedByTurret} of your fighters${
          event.turretDestroyed ? ' — you destroyed the turret' : ''
        }`;
      }
      return `Turret at (${loc}): ${event.ownerName} vs ${event.victimName}`;
    }
  }
}

function FleetArrivedReportCard({ event }: { event: FleetArrivedTurnEvent }) {
  return (
    <View style={[styles.battleReportCard, styles.fleetArrivedReportCard]}>
      <BattleReportRoundLabel roundNumber={event.roundNumber} />
      <View style={styles.fleetArrivedCountRow}>
        <Text style={styles.battleReportLine}>
          <Text style={styles.fleetArrivedPlanetName}>{event.planetName}</Text>
          {`: ${event.shipCount} `}
        </Text>
        <ShipIcon />
      </View>
      <Text style={styles.fleetArrivedAttackerName}>{event.attackerName}</Text>
    </View>
  );
}

function getBattleReportDetails(
  event: CombatTurnEvent,
  localHumanPlayerId: string,
  players: Player[],
): {
  opponent: string;
  yourTroops: number;
  theirTroops: number;
  outcomeText: string;
  outcomeIsVictory: boolean | null;
} {
  const humanPlayer = players.find((player) => player.id === localHumanPlayerId);
  const isAttacker =
    humanPlayer !== undefined && event.attackerName === humanPlayer.name;
  const isDefender =
    humanPlayer !== undefined && event.defenderName === humanPlayer.name;
  const isHumanInvolved = isAttacker || isDefender;

  const opponent = !isHumanInvolved
    ? `${event.attackerName} vs ${event.defenderName}`
    : isAttacker
      ? event.defenderName
      : event.attackerName;

  const yourTroops = isAttacker
    ? event.attackerShipsBefore
    : isDefender
      ? event.defenderShipsBefore
      : event.attackerShipsBefore;
  const theirTroops = isAttacker
    ? event.defenderShipsBefore
    : isDefender
      ? event.attackerShipsBefore
      : event.defenderShipsBefore;

  if (!isHumanInvolved) {
    return {
      opponent,
      yourTroops,
      theirTroops,
      outcomeText: event.attackerWon ? 'Attacker Won' : 'Defender Won',
      outcomeIsVictory: null,
    };
  }

  const humanWon =
    (isAttacker && event.attackerWon) || (isDefender && !event.attackerWon);

  return {
    opponent,
    yourTroops,
    theirTroops,
    outcomeText: humanWon ? 'Victory' : 'Defeat',
    outcomeIsVictory: humanWon,
  };
}

function isHumanInvolvedInCombat(
  event: CombatTurnEvent,
  humanPlayerName: string,
): boolean {
  return event.attackerName === humanPlayerName || event.defenderName === humanPlayerName;
}

/** Victor's post-battle garrison on the planet (never the loser's wiped tally). */
function getVictorRemainingShips(event: CombatTurnEvent): number {
  if (event.attackerWon) {
    return event.attackerShipsBefore - event.attackerLost;
  }
  return event.defenderShipsBefore - event.defenderLost;
}

/**
 * Defender landed on a neutral planet this turn (fleet_arrived garrison equals combat
 * defender tally) — both players should see themselves as the attacker on the left.
 */
function isSimultaneousNeutralLanding(
  event: CombatTurnEvent,
  turnEvents: TurnEvent[],
): boolean {
  const landing = turnEvents.find(
    (turnEvent): turnEvent is Extract<TurnEvent, { kind: 'fleet_arrived' }> =>
      turnEvent.kind === 'fleet_arrived' &&
      turnEvent.planetName === event.planetName &&
      turnEvent.attackerName === event.defenderName,
  );
  return landing !== undefined && landing.shipCount === event.defenderShipsBefore;
}

function getBattleReportSides(
  event: CombatTurnEvent,
  localHumanPlayerId: string | undefined,
  players: Player[],
  turnEvents: TurnEvent[],
): {
  leftTroops: number;
  leftLabel: string;
  rightTroops: number;
  rightLabel: string;
} {
  let leftName = event.attackerName;
  let leftTroops = event.attackerShipsBefore;
  let rightName = event.defenderName;
  let rightTroops = event.defenderShipsBefore;

  const humanPlayer =
    localHumanPlayerId !== undefined
      ? players.find((player) => player.id === localHumanPlayerId)
      : undefined;

  if (
    humanPlayer !== undefined &&
    event.defenderName === humanPlayer.name &&
    isSimultaneousNeutralLanding(event, turnEvents)
  ) {
    leftName = event.defenderName;
    leftTroops = event.defenderShipsBefore;
    rightName = event.attackerName;
    rightTroops = event.attackerShipsBefore;
  }

  const leftLabel =
    humanPlayer !== undefined && leftName === humanPlayer.name ? 'You' : leftName;
  const rightLabel =
    humanPlayer !== undefined && rightName === humanPlayer.name ? 'You' : rightName;

  return { leftTroops, leftLabel, rightTroops, rightLabel };
}

function isHumanHomePlanetConquestVictory(
  event: CombatTurnEvent,
  localHumanPlayerId: string | undefined,
  players: Player[],
): boolean {
  if (event.isHomePlanetConquest !== true || !event.attackerWon) {
    return false;
  }
  const humanPlayer =
    localHumanPlayerId !== undefined
      ? players.find((player) => player.id === localHumanPlayerId)
      : undefined;
  return humanPlayer !== undefined && event.attackerName === humanPlayer.name;
}

function isHumanHomePlanetCapturedByEnemy(
  event: HumanCombatTurnEvent,
  localHumanPlayerId: string | undefined,
  players: Player[],
): boolean {
  if (event.kind === 'turret_defense') {
    return false;
  }
  const humanPlayer =
    localHumanPlayerId !== undefined
      ? players.find((player) => player.id === localHumanPlayerId)
      : undefined;
  if (humanPlayer === undefined || event.isHomePlanetConquest !== true) {
    return false;
  }

  if (event.kind === 'combat') {
    return event.defenderName === humanPlayer.name && event.attackerWon;
  }

  if (event.planetId !== undefined && event.planetId !== humanPlayer.homePlanetId) {
    return false;
  }

  return event.winnerName !== humanPlayer.name;
}

/** True when the battle outcome transferred planet ownership (attacker capture or multi-way winner). */
function isPlanetCaptureEvent(event: HumanCombatTurnEvent): boolean {
  if (event.kind === 'turret_defense') {
    return event.turretDestroyed;
  }
  if (event.kind === 'combat') {
    return event.attackerWon;
  }
  return true;
}

/**
 * Higher priority cards appear first in the battle report.
 * 3 = human conquered an enemy home planet (player knockout);
 * 2 = local human lost their home planet;
 * 1 = any other capture;
 * 0 = defender held.
 */
function getBattleReportCapturePriority(
  event: HumanCombatTurnEvent,
  localHumanPlayerId: string | undefined,
  players: Player[],
): number {
  if (
    event.kind === 'combat' &&
    isHumanHomePlanetConquestVictory(event, localHumanPlayerId, players)
  ) {
    return 3;
  }
  if (isHumanHomePlanetCapturedByEnemy(event, localHumanPlayerId, players)) {
    return 2;
  }
  if (isPlanetCaptureEvent(event)) {
    return 1;
  }
  return 0;
}

function getHumanBattleOutcomeIsVictory(
  event: HumanCombatTurnEvent,
  localHumanPlayerId: string,
  players: Player[],
): boolean | null {
  if (event.kind === 'combat') {
    return getBattleReportDetails(event, localHumanPlayerId, players).outcomeIsVictory;
  }
  if (event.kind === 'turret_defense') {
    const humanPlayer = players.find((player) => player.id === localHumanPlayerId);
    if (humanPlayer === undefined) {
      return null;
    }
    if (event.ownerName === humanPlayer.name) {
      return !event.turretDestroyed;
    }
    if (event.victimName === humanPlayer.name) {
      if (event.overflowCombat) {
        return event.attackerWonOverflow;
      }
      return false;
    }
    return null;
  }
  const humanPlayer = players.find((player) => player.id === localHumanPlayerId);
  const humanParticipant =
    humanPlayer !== undefined
      ? event.participants.find((participant) => participant.name === humanPlayer.name)
      : undefined;
  if (humanParticipant === undefined) {
    return null;
  }
  return humanParticipant.survived === true;
}

function countHumanBattleOutcomes(
  events: HumanCombatTurnEvent[],
  localHumanPlayerId: string | undefined,
  players: Player[],
): { wins: number; losses: number } {
  if (localHumanPlayerId === undefined) {
    return { wins: 0, losses: 0 };
  }
  let wins = 0;
  let losses = 0;
  for (const event of events) {
    const outcome = getHumanBattleOutcomeIsVictory(event, localHumanPlayerId, players);
    if (outcome === true) {
      wins += 1;
    } else if (outcome === false) {
      losses += 1;
    }
  }
  return { wins, losses };
}

function BattleReportSummaryBar({ wins, losses }: { wins: number; losses: number }) {
  return (
    <View style={styles.battleReportSummaryBar}>
      <Text style={styles.battleReportSummaryWin}>
        {wins} Win{wins === 1 ? '' : 's'}
      </Text>
      <Text style={styles.battleReportSummaryDivider}>·</Text>
      <Text style={styles.battleReportSummaryLoss}>
        {losses} Loss{losses === 1 ? '' : 'es'}
      </Text>
    </View>
  );
}

function BattleReportScrollArea({
  visible,
  children,
}: {
  visible: boolean;
  children: React.ReactNode;
}) {
  const scrollRef = useRef<ScrollView>(null);
  const [scrollMetrics, setScrollMetrics] = useState({
    contentHeight: 0,
    viewportHeight: 0,
    scrollY: 0,
  });

  useEffect(() => {
    if (!visible) {
      return;
    }
    setScrollMetrics({ contentHeight: 0, viewportHeight: 0, scrollY: 0 });
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [visible]);

  const canScroll = scrollMetrics.contentHeight > scrollMetrics.viewportHeight + 4;
  const atBottom =
    scrollMetrics.scrollY + scrollMetrics.viewportHeight >= scrollMetrics.contentHeight - 12;
  const showScrollHint = canScroll && !atBottom;

  return (
    <View style={styles.battleReportScrollContainer}>
      <ScrollView
        ref={scrollRef}
        style={styles.battleReportScroll}
        nestedScrollEnabled
        showsVerticalScrollIndicator={canScroll}
        onLayout={(event) => {
          const { height } = event.nativeEvent.layout;
          setScrollMetrics((metrics) =>
            metrics.viewportHeight === height ? metrics : { ...metrics, viewportHeight: height },
          );
        }}
        onContentSizeChange={(_, contentHeight) => {
          setScrollMetrics((metrics) =>
            metrics.contentHeight === contentHeight
              ? metrics
              : { ...metrics, contentHeight },
          );
        }}
        onScroll={(event) => {
          const scrollY = event.nativeEvent.contentOffset.y;
          setScrollMetrics((metrics) =>
            metrics.scrollY === scrollY ? metrics : { ...metrics, scrollY },
          );
        }}
        scrollEventThrottle={16}
      >
        {children}
      </ScrollView>
      {showScrollHint && (
        <View style={styles.battleReportScrollHint} pointerEvents="none">
          <Text style={styles.battleReportScrollHintText}>↓ More battles below</Text>
        </View>
      )}
    </View>
  );
}

function BattleReportCard({
  event,
  localHumanPlayerId,
  players,
  planetClass,
  turnEvents,
  homePlanetConquestHighlight = false,
  homePlanetCaptureDanger = false,
}: {
  event: CombatTurnEvent;
  localHumanPlayerId: string | undefined;
  players: Player[];
  /** Absent for structure fights (turret / space build). */
  planetClass?: string;
  turnEvents: TurnEvent[];
  homePlanetConquestHighlight?: boolean;
  homePlanetCaptureDanger?: boolean;
}) {
  const details =
    localHumanPlayerId !== undefined
      ? getBattleReportDetails(event, localHumanPlayerId, players)
      : getBattleReportDetails(event, '', []);
  const sides = getBattleReportSides(event, localHumanPlayerId, players, turnEvents);
  const remainingToShow = getVictorRemainingShips(event);
  const classLabel = (planetClass ?? '').trim();

  return (
    <View
      style={
        homePlanetConquestHighlight || homePlanetCaptureDanger
          ? styles.battleReportCardWrapper
          : undefined
      }
    >
      {homePlanetCaptureDanger && (
        <View style={styles.homePlanetTakenDangerBanner}>
          <Text style={styles.homePlanetTakenDangerBannerText}>
            ⚠️ Your home planet was taken over.
          </Text>
        </View>
      )}
      {homePlanetConquestHighlight && (
        <Text style={styles.homePlanetConquestBanner}>You took their home planet!</Text>
      )}
      <View
        style={[
          styles.battleReportCard,
          homePlanetCaptureDanger
            ? styles.battleReportCardHomeCaptureDanger
            : homePlanetConquestHighlight
              ? styles.battleReportCardHomeConquest
              : details.outcomeIsVictory === true
                ? styles.battleReportCardVictory
                : details.outcomeIsVictory === false
                  ? styles.battleReportCardDefeat
                  : undefined,
        ]}
      >
      <BattleReportRoundLabel roundNumber={event.roundNumber} />
      <View style={styles.battleReportHeader}>
        <View style={styles.battleReportPlanetCircle}>
          {classLabel.length > 0 ? (
            <Text
              style={[
                styles.battleReportPlanetCircleText,
                {
                  transform: [{ translateY: planetClassOpticalOffsetY(classLabel, 16) }],
                },
              ]}
            >
              {displayPlanetClass(classLabel)}
            </Text>
          ) : (
            <TurretIcon size={22} />
          )}
        </View>
        <View style={styles.battleReportHeaderCenter}>
          <Text
            style={[
              styles.battleReportPlanetName,
              homePlanetCaptureDanger && styles.battleReportPlanetNameHomeCaptureDanger,
            ]}
          >
            {homePlanetCaptureDanger ? `⚠️ ${event.planetName}` : event.planetName}
          </Text>
        </View>
        <View style={styles.battleReportHeaderEnd}>
          {details.outcomeIsVictory !== null && (
            <Text
              style={[
                styles.battleReportOutcomeBadge,
                details.outcomeIsVictory === true
                  ? styles.battleReportOutcomeWin
                  : styles.battleReportOutcomeLoss,
              ]}
            >
              {details.outcomeIsVictory ? 'W' : 'L'}
            </Text>
          )}
        </View>
      </View>
      <View style={styles.battleReportTroopsRow}>
        <View style={styles.battleReportTroopColumn}>
          <View style={styles.battleReportTroopCountRow}>
            <Text style={styles.battleReportTroopCount}>{sides.leftTroops}</Text>
            <ShipIcon />
          </View>
          <Text
            style={
              sides.leftLabel === 'You'
                ? styles.battleReportTroopLabelYou
                : styles.battleReportTroopLabelOpponent
            }
          >
            {sides.leftLabel}
          </Text>
        </View>
        <View style={styles.battleReportVsColumn}>
          <Text style={styles.battleReportVsText}>attacked</Text>
        </View>
        <View style={styles.battleReportTroopColumn}>
          <View style={styles.battleReportTroopCountRow}>
            <Text style={styles.battleReportTroopCount}>{sides.rightTroops}</Text>
            <ShipIcon />
          </View>
          <Text
            style={
              sides.rightLabel === 'You'
                ? styles.battleReportTroopLabelYou
                : styles.battleReportTroopLabelOpponent
            }
          >
            {sides.rightLabel}
          </Text>
        </View>
      </View>
      <View style={styles.battleReportRemainingRow}>
        <Text
          style={[
            styles.battleReportRemainingText,
            details.outcomeIsVictory === true
              ? styles.battleReportRemainingVictory
              : details.outcomeIsVictory === false
                ? styles.battleReportRemainingDefeat
                : styles.battleReportRemainingNeutral,
          ]}
        >
          {remainingToShow} remaining
        </Text>
      </View>
      </View>
    </View>
  );
}

function MultiwayBattleReportCard({
  event,
  localHumanPlayerId,
  players,
  planetClass,
  homePlanetCaptureDanger = false,
}: {
  event: MultiwayCombatTurnEvent;
  localHumanPlayerId: string | undefined;
  players: Player[];
  planetClass: string;
  homePlanetCaptureDanger?: boolean;
}) {
  const humanPlayer =
    localHumanPlayerId !== undefined
      ? players.find((player) => player.id === localHumanPlayerId)
      : undefined;
  const humanParticipant =
    humanPlayer !== undefined
      ? event.participants.find((participant) => participant.name === humanPlayer.name)
      : undefined;
  const humanWon = humanParticipant?.survived === true;
  const humanInvolved = humanParticipant !== undefined;
  const homePlanetConquestHighlight =
    event.isHomePlanetConquest === true && humanWon;

  return (
    <View
      style={
        homePlanetConquestHighlight || homePlanetCaptureDanger
          ? styles.battleReportCardWrapper
          : undefined
      }
    >
      {homePlanetCaptureDanger && (
        <View style={styles.homePlanetTakenDangerBanner}>
          <Text style={styles.homePlanetTakenDangerBannerText}>
            ⚠️ Your home planet was taken over.
          </Text>
        </View>
      )}
      {homePlanetConquestHighlight && (
        <Text style={styles.homePlanetConquestBanner}>You took their home planet!</Text>
      )}
      <View
        style={[
          styles.battleReportCard,
          homePlanetCaptureDanger
            ? styles.battleReportCardHomeCaptureDanger
            : homePlanetConquestHighlight
              ? styles.battleReportCardHomeConquest
              : humanWon
                ? styles.battleReportCardVictory
                : humanInvolved && !humanWon
                  ? styles.battleReportCardDefeat
                  : undefined,
        ]}
      >
        <BattleReportRoundLabel roundNumber={event.roundNumber} />
        <View style={styles.battleReportHeader}>
          <View style={styles.battleReportPlanetCircle}>
            <Text
              style={[
                styles.battleReportPlanetCircleText,
                {
                  transform: [{ translateY: planetClassOpticalOffsetY(planetClass, 16) }],
                },
              ]}
            >
              {displayPlanetClass(planetClass)}
            </Text>
          </View>
          <View style={styles.battleReportHeaderCenter}>
            <Text
              style={[
                styles.battleReportPlanetName,
                homePlanetCaptureDanger && styles.battleReportPlanetNameHomeCaptureDanger,
              ]}
            >
              {homePlanetCaptureDanger ? `⚠️ ${event.planetName}` : event.planetName}
            </Text>
          </View>
          <View style={styles.battleReportHeaderEnd}>
            {humanInvolved && (
              <Text
                style={[
                  styles.battleReportOutcomeBadge,
                  humanWon
                    ? styles.battleReportOutcomeWin
                    : styles.battleReportOutcomeLoss,
                ]}
              >
                {humanWon ? 'W' : 'L'}
              </Text>
            )}
          </View>
        </View>
        <Text
          style={{
            fontSize: 11,
            color: '#888',
            textAlign: 'center',
            marginBottom: 6,
            marginTop: 2,
          }}
        >
          ⚔ Free-for-all
        </Text>
        {event.participants.map((participant, index) => {
          const displayName =
            humanPlayer !== undefined && participant.name === humanPlayer.name
              ? 'You'
              : participant.name;
          const isWinner = participant.survived === true;
          return (
            <View
              key={`${participant.name}-${index}`}
              style={[
                styles.battleReportMultiwayParticipantRow,
                !isWinner && { opacity: 0.45 },
              ]}
            >
              <Text
                style={[
                  styles.battleReportMultiwayParticipantName,
                  isWinner && styles.battleReportMultiwayParticipantNameWinner,
                ]}
              >
                {displayName}
              </Text>
              <Text style={styles.battleReportMultiwayParticipantShips}>
                {participant.shipsBefore} ships
              </Text>
              {isWinner ? (
                <Text style={styles.battleReportRemainingVictory}>
                  → {event.remainingShips} remaining
                </Text>
              ) : (
                <Text style={styles.battleReportMultiwayEliminated}>✗</Text>
              )}
            </View>
          );
        })}
      </View>
    </View>
  );
}

function TurretDefenseReportCard({
  event,
  localHumanPlayerId,
  players,
}: {
  event: TurretDefenseTurnEvent;
  localHumanPlayerId: string | undefined;
  players: Player[];
}) {
  const humanPlayer =
    localHumanPlayerId !== undefined
      ? players.find((player) => player.id === localHumanPlayerId)
      : undefined;
  const outcome =
    localHumanPlayerId !== undefined
      ? getHumanBattleOutcomeIsVictory(event, localHumanPlayerId, players)
      : null;
  const youOwn = humanPlayer !== undefined && event.ownerName === humanPlayer.name;
  const youHit = humanPlayer !== undefined && event.victimName === humanPlayer.name;
  const ownerLabel = youOwn ? 'You' : event.ownerName;
  const victimLabel = youHit ? 'You' : event.victimName;

  return (
    <View
      style={[
        styles.battleReportCard,
        outcome === true
          ? styles.battleReportCardVictory
          : outcome === false
            ? styles.battleReportCardDefeat
            : undefined,
      ]}
    >
      <BattleReportRoundLabel roundNumber={event.roundNumber} />
      <View style={styles.battleReportHeader}>
        <View style={styles.battleReportPlanetCircle}>
          <TurretIcon size={22} />
        </View>
        <View style={styles.battleReportHeaderCenter}>
          <Text style={styles.battleReportPlanetName}>{event.planetName}</Text>
        </View>
        <View style={styles.battleReportHeaderEnd}>
          {outcome !== null && (
            <Text
              style={[
                styles.battleReportOutcomeBadge,
                outcome
                  ? styles.battleReportOutcomeWin
                  : styles.battleReportOutcomeLoss,
              ]}
            >
              {outcome ? 'W' : 'L'}
            </Text>
          )}
        </View>
      </View>
      <View style={styles.battleReportTroopsRow}>
        <View style={styles.battleReportTroopColumn}>
          <View style={styles.battleReportTroopCountRow}>
            <TurretIcon size={28} />
            {event.overflowCombat && event.garrisonShipsBefore > 0 && (
              <>
                <Text style={styles.battleReportTurretPlus}>+</Text>
                <Text style={styles.battleReportTroopCount}>
                  {event.garrisonShipsBefore}
                </Text>
                <ShipIcon />
              </>
            )}
          </View>
          <Text
            style={
              ownerLabel === 'You'
                ? styles.battleReportTroopLabelYou
                : styles.battleReportTroopLabelOpponent
            }
          >
            {ownerLabel}
          </Text>
        </View>
        <View style={styles.battleReportVsColumn}>
          <Text style={styles.battleReportVsText}>attacked</Text>
        </View>
        <View style={styles.battleReportTroopColumn}>
          <View style={styles.battleReportTroopCountRow}>
            <Text style={styles.battleReportTroopCount}>{event.shipsHit}</Text>
            <ShipIcon />
          </View>
          <Text
            style={
              victimLabel === 'You'
                ? styles.battleReportTroopLabelYou
                : styles.battleReportTroopLabelOpponent
            }
          >
            {victimLabel}
          </Text>
        </View>
      </View>
      {event.overflowCombat && (
        <View style={styles.battleReportRemainingRow}>
          <Text
            style={[
              styles.battleReportRemainingText,
              outcome === true
                ? styles.battleReportRemainingVictory
                : outcome === false
                  ? styles.battleReportRemainingDefeat
                  : styles.battleReportRemainingNeutral,
            ]}
          >
            {event.remainingShips} remaining
          </Text>
        </View>
      )}
    </View>
  );
}

const CELL_SIZE = 18;
const PLANET_VISUAL_SCALE = 1.5;
const PLANET_HIT_RADIUS = CELL_SIZE * 1.45 * PLANET_VISUAL_SCALE;
// Visual sizes scaled from prior CELL_SIZE=18 baseline, then PLANET_VISUAL_SCALE
const PLANET_SIZE = Math.round((18 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE);
const PLANET_SIZE_SELECTED = Math.round((26 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE);
const PLANET_NAME_LABEL_WIDTH = Math.round((48 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE);
const PLANET_NAME_BELOW_GAP = Math.max(1, Math.round((2 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE));
const PLANET_LABEL_FONT_SIZE = Math.max(2, Math.round((6 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE));
const PLANET_CLASS_FONT_SIZE = Math.max(2, Math.round((10.5 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE));
const PLANET_BATTLE_ICON_MARGIN = Math.max(1, Math.round((1 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE));
const SHIP_COUNT_FONT_SIZE = Math.max(2, Math.round((7 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE));
const SHIP_COUNT_ABOVE_GAP = 0;
const SHIP_COUNT_RIGHT_INSET = Math.max(1, Math.round((3 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE));
const GARRISON_ICON_SIZE = SHIP_COUNT_FONT_SIZE;
const PLANET_BATTLE_ICON_FONT_SIZE = Math.max(2, Math.round((7 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE));
const BUILD_BADGE_SIZE = Math.max(
  6,
  Math.round((11 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE * 0.6),
);
const BUILD_BADGE_COLOR = '#3498db';
const SCHEDULE_BADGE_COLOR = '#e67e22';
const SCHEDULE_ROUTE_START_GAP = PLANET_SIZE / 2 + 2;
const SCHEDULE_ROUTE_END_GAP = PLANET_SIZE / 2 + 6;
const SCHEDULE_ROUTE_ARROW_LENGTH = 10;
const SCHEDULE_ROUTE_ARROW_HALF_WIDTH = 4.5;
const PLANET_HIGHLIGHT_BORDER_WIDTH = Math.max(2, Math.round((3 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE));
const PLANET_HIGHLIGHT_GLOW_PADDING = Math.max(2, Math.round((4 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE));
const PLANET_BOX_SELECT_RING_PADDING = Math.max(2, Math.round((4 / 18) * CELL_SIZE * PLANET_VISUAL_SCALE));
const PLANET_SELECTION_ACCENT = '#4060c8';
const FLEET_SHIP_SIZE = Math.max(16, Math.round((20 / 18) * CELL_SIZE));
/**
 * Fleet tap/drag hit radius in map pixels. Kept to the ship icon so a fleet
 * stacked on a planet (e.g. home) still leaves the rest of the planet tappable;
 * fleet checks stay above planet checks when the pointer is on the icon itself.
 */
const FLEET_HIT_RADIUS = FLEET_SHIP_SIZE * 0.5;
/** Soft halo behind a ship that is holding in space. */
const STATIONARY_GLOW_RADIUS = FLEET_SHIP_SIZE * 1.45;
/** Wider bloom while that ship is the one being dragged. */
const STATIONARY_GLOW_ACTIVE_RADIUS = STATIONARY_GLOW_RADIUS * 1.35;
/** Extra SVG space so a marker on the map edge is not clipped. */
const FLEET_LAYER_PAD = Math.ceil(STATIONARY_GLOW_ACTIVE_RADIUS + 4);
/** A drop this close to where the drag started, and not on a planet, cancels it. */
const PATH_POINT_MIN_CLICKS = 0.4;
/** Releasing inside the glow shown while dragging from a ship cancels the redirect. */
const STATIONARY_DRAG_CANCEL_CLICKS = STATIONARY_GLOW_ACTIVE_RADIUS / CELL_SIZE;
const FLEET_MARKER_FONT_SIZE = Math.max(2, Math.round((8 / 18) * CELL_SIZE));
const FLEET_IN_TRANSIT_FONT_SIZE = Math.max(2, Math.round((10 / 18) * CELL_SIZE));
const FLEET_MARKER_TEXT_OFFSET_X = Math.max(1, Math.round((6 / 18) * CELL_SIZE));
const FLEET_MARKER_TEXT_OFFSET_Y = Math.max(1, Math.round((4 / 18) * CELL_SIZE));
// Small preset (20×20 cells) at ~55% of a ~390px-wide viewport after status bar
const REFERENCE_VIEWPORT_WIDTH = 390;
const SMALL_MAP_CELLS = 20;
const DEFAULT_MAP_SCALE =
  Math.round(
    ((REFERENCE_VIEWPORT_WIDTH * 0.55) / (SMALL_MAP_CELLS * CELL_SIZE)) * 10,
  ) / 10;
const HOME_PLANET_SNAP_SCALE = 0.85;
const MAP_VIEWPORT_PADDING = 150;
const STAR_OVERFLOW_PADDING = 350;
const STAR_PARALLAX_FACTOR = 0.8;
const BG_COLOR = '#080820';
const KNOCKOUT_MAP_BG_COLOR = '#4a1515';
const HUMAN_COLOR = '#2e5bcc';
const FLEET_MOTION_COLOR = '#5a90e8';
const HOME_PLANET_COLOR = '#c8a26b';
const NEUTRAL_COLOR = '#7a7a96';
const ENEMY_PLANET_COLOR = '#cc3333';
const MODAL_BUTTON_BG = '#6e6c7c';
const MODAL_BUTTON_BG_ACTIVE = '#5a5866';
const AI_COLORS = ['#cc3333', '#2a9048', '#d06820', '#8030c0'] as const;

const COLORS = {
  background: '#080820',
  text: '#1c1c2e',
  textMuted: '#6a6880',
  accent: '#4060c8',
  accentDim: '#e2e8f8',
  panel: '#faf7f4',
  border: '#ccc4b8',
  victory: '#276b40',
  defeat: '#b83030',
};

interface Star {
  x: number;
  y: number;
  r: number;
  opacity: number;
}
function generateStars(seed: number, mapWidth: number, mapHeight: number): Star[] {
  const rng = mulberry32(seed ^ 0xdeadbeef);
  const pixelWidth = mapWidth * CELL_SIZE + 2 * STAR_OVERFLOW_PADDING;
  const pixelHeight = mapHeight * CELL_SIZE + 2 * STAR_OVERFLOW_PADDING;
  const area = pixelWidth * pixelHeight;
  const count = Math.floor(area / 4000);
  const stars: Star[] = [];
  for (let i = 0; i < count; i++) {
    const roll = rng();
    const r = roll < 0.7 ? 0.8 : roll < 0.93 ? 1.2 : 1.8;
    stars.push({
      x: rng() * pixelWidth - STAR_OVERFLOW_PADDING,
      y: rng() * pixelHeight - STAR_OVERFLOW_PADDING,
      r,
      opacity: 0.35 + rng() * 0.55,
    });
  }
  return stars;
}

function formatPlanetId(id: string): string {
  return `Planet ${id.replace('planet-', '')}`;
}

function getPlayerColor(ownerId: OwnerId, humanPlayerId: string, players: Player[]): string {
  if (ownerId === 'neutral') {
    return NEUTRAL_COLOR;
  }
  if (ownerId === humanPlayerId) {
    return HUMAN_COLOR;
  }
  const aiPlayers = players.filter((p) => p.isAI);
  const aiIndex = aiPlayers.findIndex((p) => p.id === ownerId);
  return AI_COLORS[Math.max(0, aiIndex) % AI_COLORS.length];
}

function getPlanetColor(
  planet: Planet,
  humanPlayerId: string,
  homePlanetId: string | undefined,
): string {
  if (planet.owner === humanPlayerId) {
    if (homePlanetId !== undefined && planet.id === homePlanetId) {
      return HOME_PLANET_COLOR;
    }
    return '#2e8a50';
  }
  // All non-owned planets (neutral AND enemy) look the same — classic fog of war
  return NEUTRAL_COLOR;
}

/** Scouted neutrals stay gray. Every other scouted world is an enemy, drawn red. */
function scoutedPlanetColor(planet: Planet): string {
  if (planet.owner === 'neutral') {
    return NEUTRAL_COLOR;
  }
  return ENEMY_PLANET_COLOR;
}

/** Map fill. Fog-scouted worlds show owner only by red vs gray; everything else follows classic rules. */
function planetFillColor(
  planet: Planet,
  humanPlayerId: string,
  homePlanetId: string | undefined,
): string {
  if (planet.fogSight === 'scouted') {
    return scoutedPlanetColor(planet);
  }
  return getPlanetColor(planet, humanPlayerId, homePlanetId);
}

function getFinishedViewerPlanetColor(
  planet: Planet,
  winnerId: string,
  winnerHomePlanetId: string | undefined,
  viewerOriginalHomePlanetId: string | undefined,
): string {
  // Viewer's original home planet — always show green even if captured
  if (viewerOriginalHomePlanetId !== undefined && planet.id === viewerOriginalHomePlanetId) {
    return '#2e8a50';
  }
  if (planet.owner === winnerId) {
    // Winner's home planet — blue
    if (winnerHomePlanetId !== undefined && planet.id === winnerHomePlanetId) {
      return HUMAN_COLOR;
    }
    // Winner's other planets — red
    return COLORS.defeat;
  }
  return NEUTRAL_COLOR;
}

function getOwnerName(ownerId: OwnerId, players: Player[]): string {
  if (ownerId === 'neutral') {
    return 'Neutral';
  }
  return players.find((p) => p.id === ownerId)?.name ?? ownerId;
}

const FLEET_TOOLTIP_VISIBLE_MS = 4000;
const FLEET_TOOLTIP_FADE_MS = 300;

type FleetTooltipData = {
  fleet: Fleet;
  absX: number;
  absY: number;
};

function fleetFuelReadout(
  fleet: Fleet,
  players: Player[],
): { percent: number; clicks: string } | null {
  if (fleet.fuelFraction === undefined && fleet.course === undefined) {
    return null;
  }
  const owner = players.find((player) => player.id === fleet.ownerId);
  const fraction = fleet.fuelFraction ?? 1;
  const clicks = fraction * effectiveRange(owner?.techLevel ?? 0);
  return {
    percent: Math.round(fraction * 100),
    clicks: clicks.toFixed(1),
  };
}

function FleetTooltipOverlay({
  tooltip,
  players,
  localHumanPlayerId,
  onDismiss,
  onLeave,
  onSplit,
  onCancelSplit,
  onBuild,
}: {
  tooltip: FleetTooltipData;
  players: Player[];
  localHumanPlayerId: string;
  onDismiss: () => void;
  onLeave?: () => void;
  onSplit?: () => void;
  onCancelSplit?: () => void;
  onBuild?: () => void;
}) {
  const { width: windowWidth } = useWindowDimensions();
  const opacity = useRef(new RNAnimated.Value(1)).current;
  const autoDismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearAutoDismissTimer = useCallback(() => {
    if (autoDismissTimerRef.current !== null) {
      clearTimeout(autoDismissTimerRef.current);
      autoDismissTimerRef.current = null;
    }
  }, []);

  const fadeOutAndDismiss = useCallback(() => {
    clearAutoDismissTimer();
    opacity.stopAnimation();
    RNAnimated.timing(opacity, {
      toValue: 0,
      duration: FLEET_TOOLTIP_FADE_MS,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) {
        onDismiss();
      }
    });
  }, [clearAutoDismissTimer, onDismiss, opacity]);

  const showOrders =
    onLeave !== undefined || onSplit !== undefined || onBuild !== undefined;
  const keepTooltipOpen = showOrders || onCancelSplit !== undefined;
  const fuel = fleetFuelReadout(tooltip.fleet, players);
  const cardWidth = 300;
  const orderRows =
    (onBuild !== undefined ? 1 : 0) +
    (onLeave !== undefined ? 1 : 0) +
    (onSplit !== undefined ? 1 : 0);
  useEffect(() => {
    opacity.setValue(1);
    clearAutoDismissTimer();
    if (keepTooltipOpen) {
      return clearAutoDismissTimer;
    }
    autoDismissTimerRef.current = setTimeout(() => {
      fadeOutAndDismiss();
    }, FLEET_TOOLTIP_VISIBLE_MS);
    return clearAutoDismissTimer;
  }, [tooltip.fleet.id, tooltip.absX, tooltip.absY, clearAutoDismissTimer, fadeOutAndDismiss, opacity, keepTooltipOpen]);

  return (
    <RNAnimated.View
      style={[
        styles.fleetTooltip,
        {
          opacity,
          width: cardWidth,
          top: Math.max(
            8,
            tooltip.absY - (fuel !== null ? 196 : 150) - Math.max(0, orderRows - 2) * 36,
          ),
          left: Math.max(8, Math.min(tooltip.absX - cardWidth / 2, windowWidth - cardWidth - 8)),
        },
      ]}
      pointerEvents="box-none"
    >
      <View
        style={[
          styles.fleetTooltipAccent,
          {
            backgroundColor: getPlayerColor(
              tooltip.fleet.ownerId,
              localHumanPlayerId,
              players,
            ),
          },
        ]}
      />
      <View style={styles.fleetTooltipBody}>
        <View style={styles.fleetTooltipHeader}>
          <Text style={styles.fleetTooltipShips} numberOfLines={1}>
            {tooltip.fleet.ownerId !== localHumanPlayerId
              ? fleetTooltipLabel(
                  tooltip.fleet.shipCount,
                  tooltip.fleet.builderCount,
                  getOwnerName(tooltip.fleet.ownerId, players),
                )
              : fleetTooltipLabel(tooltip.fleet.shipCount, tooltip.fleet.builderCount, '')}
          </Text>
          <Pressable
            style={styles.fleetTooltipClose}
            onPress={fadeOutAndDismiss}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Dismiss fleet info"
          >
            <Text style={styles.fleetTooltipCloseText}>✕</Text>
          </Pressable>
        </View>
        <View style={styles.fleetTooltipInfoRow}>
          <View style={styles.fleetTooltipInfoCopy}>
            <Text style={styles.fleetTooltipTurns}>
              {tooltip.fleet.holding === true
                ? 'Holding in space'
                : tooltip.fleet.turnsRemaining === 1
                  ? 'Arrives next round'
                  : `${tooltip.fleet.turnsRemaining} rounds remaining`}
            </Text>
            {fuel !== null && (
              <View style={styles.fleetTooltipFuel}>
                <Text style={styles.fleetTooltipFuelText}>Fuel left: {fuel.percent}%</Text>
                <Text style={styles.fleetTooltipFuelText}>Can fly {fuel.clicks} clicks</Text>
              </View>
            )}
          </View>
          {onCancelSplit !== undefined && (
            <Pressable
              style={styles.fleetTooltipCancelSplit}
              onPress={onCancelSplit}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Cancel split"
            >
              <Text style={styles.fleetTooltipCancelSplitText}>Cancel split</Text>
            </Pressable>
          )}
        </View>
        {showOrders && (
          <View style={styles.fleetTooltipActions}>
            {onBuild !== undefined && (
              <Pressable
                style={[styles.fleetTooltipAction, styles.fleetTooltipActionPrimary]}
                onPress={onBuild}
              >
                <Text style={styles.fleetTooltipActionPrimaryText}>Build</Text>
              </Pressable>
            )}
            {onLeave !== undefined && (
              <Pressable style={styles.fleetTooltipAction} onPress={onLeave}>
                <Text style={styles.fleetTooltipActionText}>Leave here</Text>
              </Pressable>
            )}
            {onSplit !== undefined && (
              <Pressable
                style={[styles.fleetTooltipAction, styles.fleetTooltipActionPrimary]}
                onPress={onSplit}
              >
                <Text style={styles.fleetTooltipActionPrimaryText}>Split</Text>
              </Pressable>
            )}
          </View>
        )}
      </View>
    </RNAnimated.View>
  );
}

/** Incomplete build sites pulse gray; finished sites use the normal icon. */
function SpaceStructureMarker({
  site,
  color,
  highlighted,
  fighterCount,
  builderCount,
  hadBattleThisTurn = false,
  showCaptureChoiceCue = false,
}: {
  site: SpaceStructure;
  color: string;
  highlighted: boolean;
  fighterCount: number;
  builderCount: number;
  hadBattleThisTurn?: boolean;
  /** True only for the capturer who still owes Keep/Scrap — not the loser. */
  showCaptureChoiceCue?: boolean;
}) {
  const pulse = useRef(new RNAnimated.Value(0.55)).current;
  const center = clickToPixel(site.position);
  const size = PLANET_SIZE * (highlighted ? 1.05 : 0.9);
  const underConstruction = !site.complete;
  const needsCaptureChoice =
    showCaptureChoiceCue && site.awaitingCaptureChoice === true;

  useEffect(() => {
    if (!underConstruction) {
      pulse.setValue(1);
      return;
    }
    const animation = RNAnimated.loop(
      RNAnimated.sequence([
        RNAnimated.timing(pulse, {
          toValue: 1,
          duration: 750,
          useNativeDriver: true,
        }),
        RNAnimated.timing(pulse, {
          toValue: 0.4,
          duration: 750,
          useNativeDriver: true,
        }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [underConstruction, pulse]);

  const showGarrison = fighterCount > 0 || builderCount > 0;

  return (
    <View
      pointerEvents="none"
      style={[
        styles.spaceStructureMarkerWrap,
        {
          left: center.x - size / 2,
          top: center.y - size / 2,
          width: size,
          height: size,
        },
      ]}
    >
      {needsCaptureChoice && (
        <Text
          style={[
            styles.structureCaptureBang,
            {
              left: size / 2 - 6,
              top: -PLANET_BATTLE_ICON_FONT_SIZE - 2,
              fontSize: PLANET_BATTLE_ICON_FONT_SIZE + 4,
              lineHeight: PLANET_BATTLE_ICON_FONT_SIZE + 6,
            },
          ]}
        >
          !
        </Text>
      )}
      <View
        style={[
          styles.spaceStructureMarker,
          {
            width: size,
            height: size,
            // Own mid-builds stay gray; enemy mid-builds use a red ring.
            borderColor: underConstruction
              ? needsCaptureChoice
                ? '#e6b422'
                : color === ENEMY_PLANET_COLOR
                  ? ENEMY_PLANET_COLOR
                  : '#8a8a8a'
              : color,
            borderWidth: highlighted || needsCaptureChoice ? 3 : 2,
            backgroundColor: underConstruction ? '#2a2a2a' : '#1a2438',
          },
        ]}
      >
        <RNAnimated.View style={{ opacity: underConstruction ? pulse : 1 }}>
          <TurretIcon size={size * 0.72} muted={underConstruction} />
        </RNAnimated.View>
      </View>
      {hadBattleThisTurn && (
        <Text
          style={[
            styles.planetBattleIcon,
            {
              left: size + PLANET_BATTLE_ICON_MARGIN,
              top: size / 2 - PLANET_BATTLE_ICON_FONT_SIZE / 2,
            },
          ]}
        >
          🔥
        </Text>
      )}
      {showGarrison && (
        <View
          style={[
            styles.garrisonStack,
            {
              left: size - SHIP_COUNT_RIGHT_INSET,
              top: -SHIP_COUNT_ABOVE_GAP - SHIP_COUNT_FONT_SIZE,
            },
          ]}
        >
          {fighterCount > 0 && (
            <View style={styles.garrisonRow}>
              <Text style={styles.garrisonCount}>{fighterCount}</Text>
              <ShipIcon size={GARRISON_ICON_SIZE} />
            </View>
          )}
          {builderCount > 0 && (
            <View style={[styles.garrisonRow, fighterCount > 0 && styles.garrisonRowBelow]}>
              <Text style={styles.garrisonCount}>{builderCount}</Text>
              <BuilderIcon size={GARRISON_ICON_SIZE} />
            </View>
          )}
        </View>
      )}
    </View>
  );
}

/** One-turn ghost for a lost or destroyed open-space build. */
function SpaceStructureRemnantMarker({
  remnant,
  variant,
  highlighted,
}: {
  remnant: StructureBattleRemnant;
  variant: 'lost' | 'destroyed';
  highlighted: boolean;
}) {
  const center = clickToPixel(remnant.position);
  const size = PLANET_SIZE * (highlighted ? 1.05 : 0.9);
  const color = variant === 'lost' ? ENEMY_PLANET_COLOR : '#8a8a8a';
  return (
    <View
      pointerEvents="none"
      style={[
        styles.spaceStructureMarkerWrap,
        {
          left: center.x - size / 2,
          top: center.y - size / 2,
          width: size,
          height: size,
          opacity: variant === 'lost' ? 0.9 : 0.85,
        },
      ]}
    >
      <View
        style={[
          styles.spaceStructureMarker,
          {
            width: size,
            height: size,
            borderColor: highlighted ? color : variant === 'destroyed' ? '#c0392b' : color,
            borderWidth: highlighted || variant === 'destroyed' ? 3 : 2,
            backgroundColor: '#1a1a1a',
          },
        ]}
      >
        <TurretIcon size={size * 0.72} muted />
        {variant === 'destroyed' && (
          <View style={styles.structureRemnantXOverlay} pointerEvents="none">
            <Text style={styles.structureRemnantX}>✕</Text>
          </View>
        )}
      </View>
      <Text
        style={[
          styles.planetBattleIcon,
          {
            left: size + PLANET_BATTLE_ICON_MARGIN,
            top: size / 2 - PLANET_BATTLE_ICON_FONT_SIZE / 2,
          },
        ]}
      >
        🔥
      </Text>
    </View>
  );
}

function StructureCaptureChoiceActions({
  site,
  onKeep,
  onScrap,
  compact = false,
}: {
  site: SpaceStructure;
  onKeep: () => void;
  onScrap: () => void;
  compact?: boolean;
}) {
  const label = spaceStructureLabel(site.kind);
  return (
    <View style={compact ? styles.structureCaptureChoiceCompact : styles.structureCaptureChoice}>
      <Text style={styles.structureCaptureChoiceTitle}>
        Captured {label} — keep or scrap?
      </Text>
      <Text style={styles.structureCaptureChoiceBody}>
        Progress {site.workDone}/{site.workRequired}
        {site.shipCount > 0
          ? ` · ${site.shipCount} fighter${site.shipCount === 1 ? '' : 's'}`
          : ''}
        {site.builderCount > 0
          ? ` · ${site.builderCount} builder${site.builderCount === 1 ? '' : 's'}`
          : ''}
      </Text>
      <Text style={styles.structureCaptureChoiceHint}>
        Keep continues the project. Scrap leaves your troops holding here.
      </Text>
      <View style={styles.structureCaptureChoiceActions}>
        <Pressable
          style={[styles.modalBtn, styles.modalBtnSecondary, styles.structureCaptureChoiceBtn]}
          onPress={onScrap}
        >
          <Text style={styles.modalBtnSecondaryText}>Scrap</Text>
        </Pressable>
        <Pressable
          style={[styles.modalBtn, styles.modalBtnPrimary, styles.structureCaptureChoiceBtn]}
          onPress={onKeep}
        >
          <Text style={styles.primaryButtonText}>Keep</Text>
        </Pressable>
      </View>
    </View>
  );
}

function StructureBuildTooltipOverlay({
  tooltip,
  onDismiss,
  techLevel = 0,
  fighterCount,
  builderCount,
  isOwned,
  battleEvent,
  localHumanPlayerId,
  players,
  turnEvents,
  onKeepCapture,
  onScrapCapture,
  onShowRange,
  actionsArmed = true,
}: {
  tooltip: {
    site: SpaceStructure;
    remnant?: StructureBattleRemnant;
    absX: number;
    absY: number;
  };
  onDismiss: () => void;
  techLevel?: number;
  fighterCount?: number;
  builderCount?: number;
  /** Current viewer holds this site (or held it, for a lost remnant). */
  isOwned: boolean;
  battleEvent?: HumanCombatTurnEvent;
  localHumanPlayerId?: string;
  players?: Player[];
  turnEvents?: TurnEvent[];
  onKeepCapture?: () => void;
  onScrapCapture?: () => void;
  /** Owned complete turret: dismiss popup but keep the range circle pinned. */
  onShowRange?: () => void;
  /** False until the opening map-tap's click has been swallowed. */
  actionsArmed?: boolean;
}) {
  const { width: windowWidth } = useWindowDimensions();
  const opacity = useRef(new RNAnimated.Value(1)).current;
  const turns = spaceStructureTurnsRemaining(tooltip.site);
  const label = spaceStructureLabel(tooltip.site.kind);
  const fighters = fighterCount ?? tooltip.site.shipCount;
  const builders = builderCount ?? tooltip.site.builderCount;
  const killCap = turretKillCapacity(techLevel);
  const isDestroyedRemnant = tooltip.remnant?.outcome === 'destroyed';
  const isLostRemnant =
    tooltip.remnant !== undefined && tooltip.remnant.outcome !== 'destroyed';
  const underConstruction = !tooltip.site.complete;
  const needsCaptureChoice =
    !isDestroyedRemnant &&
    !isLostRemnant &&
    tooltip.site.awaitingCaptureChoice === true &&
    onKeepCapture !== undefined &&
    onScrapCapture !== undefined;
  const showBattleAbove = battleEvent !== undefined;
  const showRangeAction =
    isOwned &&
    tooltip.site.complete &&
    tooltip.site.kind === 'turret' &&
    onShowRange !== undefined;
  const holdOpen =
    needsCaptureChoice ||
    isDestroyedRemnant ||
    isLostRemnant ||
    showBattleAbove ||
    showRangeAction;
  const cardWidth = showBattleAbove || needsCaptureChoice || isDestroyedRemnant ? 320 : 260;
  const left = Math.max(8, Math.min(tooltip.absX - cardWidth / 2, windowWidth - cardWidth - 8));
  const top = Math.max(8, tooltip.absY - (holdOpen ? (showBattleAbove ? 320 : 200) : 120));
  const accentColor = isDestroyedRemnant
    ? COLORS.defeat
    : isOwned
      ? '#2e8a50'
      : ENEMY_PLANET_COLOR;

  useEffect(() => {
    opacity.setValue(1);
    if (holdOpen) {
      return;
    }
    const timer = setTimeout(() => {
      RNAnimated.timing(opacity, {
        toValue: 0,
        duration: FLEET_TOOLTIP_FADE_MS,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) {
          onDismiss();
        }
      });
    }, 4000);
    return () => clearTimeout(timer);
  }, [tooltip.site.id, onDismiss, opacity, holdOpen]);

  const progressLine = underConstruction
    ? isDestroyedRemnant || isLostRemnant
      ? `Progress was ${tooltip.site.workDone}/${tooltip.site.workRequired}`
      : turns === 0
        ? `Finishing this round · ${tooltip.site.workDone}/${tooltip.site.workRequired}`
        : turns === 1
          ? `1 round remaining · ${tooltip.site.workDone}/${tooltip.site.workRequired}`
          : `${turns} rounds remaining · ${tooltip.site.workDone}/${tooltip.site.workRequired}`
    : null;

  return (
    <RNAnimated.View
      style={[styles.structureTooltipStack, { left, top, width: cardWidth, opacity }]}
      pointerEvents={holdOpen ? 'auto' : 'box-none'}
    >
      {showBattleAbove &&
        battleEvent !== undefined &&
        localHumanPlayerId !== undefined &&
        players !== undefined && (
          <View style={styles.structureBattleReportAbove}>
            {battleEvent.kind === 'combat' ? (
              <BattleReportCard
                event={battleEvent}
                localHumanPlayerId={localHumanPlayerId}
                players={players}
                turnEvents={turnEvents ?? []}
              />
            ) : battleEvent.kind === 'turret_defense' ? (
              <TurretDefenseReportCard
                event={battleEvent}
                localHumanPlayerId={localHumanPlayerId}
                players={players}
              />
            ) : (
              <MultiwayBattleReportCard
                event={battleEvent}
                localHumanPlayerId={localHumanPlayerId}
                players={players}
              />
            )}
          </View>
        )}
      <View
        style={[
          styles.fleetTooltip,
          styles.structureTooltipCard,
          { width: cardWidth, position: 'relative' },
        ]}
      >
        <View style={[styles.fleetTooltipAccent, { backgroundColor: accentColor }]} />
        <View style={styles.fleetTooltipBody}>
          <View style={styles.fleetTooltipHeader}>
            <View style={styles.structureTooltipTitleRow}>
              <TurretIcon size={22} muted={underConstruction || isDestroyedRemnant} />
              <Text style={styles.fleetTooltipShips} numberOfLines={1}>
                {isDestroyedRemnant
                  ? `Destroyed ${label}`
                  : isLostRemnant
                    ? `Lost ${label}`
                    : label}
              </Text>
            </View>
            <Pressable
              style={styles.fleetTooltipClose}
              onPress={() => {
                if (!actionsArmed) {
                  return;
                }
                onDismiss();
              }}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Dismiss build info"
            >
              <Text style={styles.fleetTooltipCloseText}>✕</Text>
            </Pressable>
          </View>
          {isDestroyedRemnant || isLostRemnant ? (
            <>
              <Text style={styles.structureTooltipBattle}>
                {isDestroyedRemnant
                  ? 'This build was destroyed after the fight.'
                  : 'Enemy forces took this build.'}
              </Text>
              {progressLine !== null && (
                <Text style={styles.structureTooltipProgress}>{progressLine}</Text>
              )}
            </>
          ) : needsCaptureChoice ? (
            <>
              <Text style={styles.structureTooltipBattle}>
                You captured this unfinished project.
              </Text>
              <Text style={styles.fleetTooltipTurns}>Under construction</Text>
              {progressLine !== null && (
                <Text style={styles.structureTooltipProgress}>{progressLine}</Text>
              )}
              <Text style={styles.structureTooltipProgress}>
                {`${fighters} fighter${fighters === 1 ? '' : 's'}`}
                {builders > 0
                  ? ` · ${builders} builder${builders === 1 ? '' : 's'}`
                  : ''}
              </Text>
              <StructureCaptureChoiceActions
                site={tooltip.site}
                onKeep={onKeepCapture}
                onScrap={onScrapCapture}
                compact
              />
            </>
          ) : tooltip.site.complete ? (
            <>
              <Text style={styles.fleetTooltipTurns}>Complete</Text>
              <Text style={styles.structureTooltipProgress}>
                {fighters} fighter{fighters === 1 ? '' : 's'}
                {builders > 0
                  ? ` · ${builders} builder${builders === 1 ? '' : 's'}`
                  : ''}
              </Text>
              {isOwned && (
                <View style={styles.structureOverwhelmRow}>
                  <Text style={[styles.structureTooltipProgress, styles.structureOverwhelmText]}>
                    Overwhelm Threshold: {killCap}
                  </Text>
                  <ShipIcon size={14} />
                </View>
              )}
              {showRangeAction && (
                <Pressable
                  style={[styles.modalBtn, styles.modalBtnSecondary, styles.structureRangeBtn]}
                  onPress={() => {
                    if (!actionsArmed) {
                      return;
                    }
                    onShowRange?.();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Show turret range"
                >
                  <Text style={styles.modalBtnSecondaryText}>Range</Text>
                </Pressable>
              )}
            </>
          ) : (
            <>
              <Text style={styles.fleetTooltipTurns}>Under construction</Text>
              {progressLine !== null && (
                <Text style={styles.structureTooltipProgress}>{progressLine}</Text>
              )}
              <Text style={styles.structureTooltipProgress}>
                {fighters} fighter{fighters === 1 ? '' : 's'}
                {builders > 0 || tooltip.site.builderCount > 0
                  ? ` · ${builders > 0 ? builders : tooltip.site.builderCount} builder${
                      (builders > 0 ? builders : tooltip.site.builderCount) === 1 ? '' : 's'
                    }`
                  : ' · no builders'}
              </Text>
            </>
          )}
        </View>
        {Platform.OS === 'web' && !actionsArmed && (
          <View pointerEvents="auto" style={styles.planetModalOpeningShield} />
        )}
      </View>
    </RNAnimated.View>
  );
}

function clickToPixel(point: Position): { x: number; y: number } {
  return {
    x: point.x * CELL_SIZE + CELL_SIZE / 2,
    y: point.y * CELL_SIZE + CELL_SIZE / 2,
  };
}

function pixelToClick(pixelX: number, pixelY: number): Position {
  return {
    x: (pixelX - CELL_SIZE / 2) / CELL_SIZE,
    y: (pixelY - CELL_SIZE / 2) / CELL_SIZE,
  };
}

function positionAhead(vertices: RouteVertex[], distance: number): Position {
  return positionAlongRoute(vertices, Math.min(routeLength(vertices), distance + 0.4));
}

function planetCenterPx(planet: Planet): { x: number; y: number } {
  return {
    x: planet.position.x * CELL_SIZE + CELL_SIZE / 2,
    y: planet.position.y * CELL_SIZE + CELL_SIZE / 2,
  };
}

function scheduledRouteGeometry(
  originPlanet: Planet,
  destPlanet: Planet,
): {
  startX: number;
  startY: number;
  lineEndX: number;
  lineEndY: number;
  tipX: number;
  tipY: number;
  arrowPath: string;
} | null {
  const originCenter = planetCenterPx(originPlanet);
  const destCenter = planetCenterPx(destPlanet);
  const dx = destCenter.x - originCenter.x;
  const dy = destCenter.y - originCenter.y;
  const length = Math.sqrt(dx * dx + dy * dy);
  const minLength =
    SCHEDULE_ROUTE_START_GAP + SCHEDULE_ROUTE_END_GAP + SCHEDULE_ROUTE_ARROW_LENGTH;
  if (length < minLength) {
    return null;
  }
  const ux = dx / length;
  const uy = dy / length;
  const startX = originCenter.x + ux * SCHEDULE_ROUTE_START_GAP;
  const startY = originCenter.y + uy * SCHEDULE_ROUTE_START_GAP;
  const tipX = destCenter.x - ux * SCHEDULE_ROUTE_END_GAP;
  const tipY = destCenter.y - uy * SCHEDULE_ROUTE_END_GAP;
  const lineEndX = tipX - ux * SCHEDULE_ROUTE_ARROW_LENGTH;
  const lineEndY = tipY - uy * SCHEDULE_ROUTE_ARROW_LENGTH;
  const px = -uy * SCHEDULE_ROUTE_ARROW_HALF_WIDTH;
  const py = ux * SCHEDULE_ROUTE_ARROW_HALF_WIDTH;
  const leftX = lineEndX + px;
  const leftY = lineEndY + py;
  const rightX = lineEndX - px;
  const rightY = lineEndY - py;
  return {
    startX,
    startY,
    lineEndX,
    lineEndY,
    tipX,
    tipY,
    arrowPath: `M ${tipX} ${tipY} L ${leftX} ${leftY} L ${rightX} ${rightY} Z`,
  };
}

function screenToMapCoords(
  localX: number,
  localY: number,
  scale: number,
  rawTx: number,
  rawTy: number,
): { x: number; y: number } {
  return {
    x: (localX - rawTx) / scale,
    y: (localY - rawTy) / scale,
  };
}

function formatDragDistanceLabel(
  origin: { position: Position },
  mapPixelX: number,
  mapPixelY: number,
): string {
  // Planet centers sit half a cell in from the cell corner. Dividing raw pixels
  // by the cell size shifts the finger by half a click on each axis.
  const fingerPosition = pixelToClick(mapPixelX, mapPixelY);
  const clicks = computeClickDistance(origin.position, fingerPosition);
  return `${clicks.toFixed(1)} clicks`;
}

function findPlanetAtMapCoords(
  mapX: number,
  mapY: number,
  planets: Planet[],
  scale: number,
  hitRadius = Math.max(PLANET_SIZE / 2, PLANET_HIT_RADIUS / scale),
): Planet | undefined {
  let best: Planet | undefined;
  let bestDist = Infinity;
  for (const planet of planets) {
    const center = planetCenterPx(planet);
    const dx = mapX - center.x;
    const dy = mapY - center.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist <= hitRadius && dist < bestDist) {
      bestDist = dist;
      best = planet;
    }
  }
  return best;
}

function findStructureAtMapCoords(
  mapX: number,
  mapY: number,
  structures: SpaceStructure[],
  scale: number,
  hitRadius = Math.max(PLANET_SIZE / 2, PLANET_HIT_RADIUS / scale),
): SpaceStructure | undefined {
  let best: SpaceStructure | undefined;
  let bestDist = Infinity;
  for (const site of structures) {
    const center = clickToPixel(site.position);
    const dx = mapX - center.x;
    const dy = mapY - center.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist <= hitRadius && dist < bestDist) {
      bestDist = dist;
      best = site;
    }
  }
  return best;
}

function findStructureRemnantAtMapCoords(
  mapX: number,
  mapY: number,
  remnants: StructureBattleRemnant[],
  scale: number,
  hitRadius = Math.max(PLANET_SIZE / 2, PLANET_HIT_RADIUS / scale),
): StructureBattleRemnant | undefined {
  let best: StructureBattleRemnant | undefined;
  let bestDist = Infinity;
  for (const remnant of remnants) {
    const center = clickToPixel(remnant.position);
    const dx = mapX - center.x;
    const dy = mapY - center.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist <= hitRadius && dist < bestDist) {
      bestDist = dist;
      best = remnant;
    }
  }
  return best;
}

function remnantAsStructureSite(remnant: StructureBattleRemnant): SpaceStructure {
  return {
    id: remnant.id,
    kind: remnant.kind,
    position: { x: remnant.position.x, y: remnant.position.y },
    ownerId: remnant.victorId,
    shipCount: 0,
    builderCount: 0,
    workDone: remnant.workDone,
    workRequired: remnant.workRequired,
    complete: remnant.complete,
    capturedFromOwnerId: remnant.previousOwnerId,
  };
}

/** Planet or build site under the finger — structures win ties when closer. */
function findSendTargetAtMapCoords(
  mapX: number,
  mapY: number,
  planets: Planet[],
  structures: SpaceStructure[],
  scale: number,
  hitRadius = Math.max(PLANET_SIZE / 2, PLANET_HIT_RADIUS / scale),
):
  | { kind: 'planet'; target: Planet }
  | { kind: 'structure'; target: SpaceStructure }
  | undefined {
  const planet = findPlanetAtMapCoords(mapX, mapY, planets, scale, hitRadius);
  const structure = findStructureAtMapCoords(mapX, mapY, structures, scale, hitRadius);
  if (planet === undefined && structure === undefined) {
    return undefined;
  }
  if (planet === undefined) {
    return { kind: 'structure', target: structure! };
  }
  if (structure === undefined) {
    return { kind: 'planet', target: planet };
  }
  const planetDist = Math.hypot(
    mapX - planetCenterPx(planet).x,
    mapY - planetCenterPx(planet).y,
  );
  const structureDist = Math.hypot(
    mapX - clickToPixel(structure.position).x,
    mapY - clickToPixel(structure.position).y,
  );
  return structureDist <= planetDist
    ? { kind: 'structure', target: structure }
    : { kind: 'planet', target: planet };
}

function sendTargetVertex(
  target: { kind: 'planet'; target: Planet } | { kind: 'structure'; target: SpaceStructure },
): RouteVertex {
  if (target.kind === 'planet') {
    return {
      x: target.target.position.x,
      y: target.target.position.y,
      planetId: target.target.id,
    };
  }
  return {
    x: target.target.position.x,
    y: target.target.position.y,
    structureId: target.target.id,
  };
}

function sendTargetId(
  target: { kind: 'planet'; target: Planet } | { kind: 'structure'; target: SpaceStructure },
): string {
  return target.target.id;
}

function sendTargetPosition(
  target: { kind: 'planet'; target: Planet } | { kind: 'structure'; target: SpaceStructure },
): Position {
  return target.target.position;
}

/** Same target the tap uses, so a troop drag locks onto the planet under the finger. */
function dragCatchRadius(scale: number): number {
  return Math.max(PLANET_SIZE / 2, PLANET_HIT_RADIUS / scale);
}

/** Drag origin for planet garrisons or space-structure garrisons. */
type FleetDragOrigin = {
  id: string;
  position: Position;
  shipCount: number;
  builderCount: number;
  name: string;
};

function fleetDragOriginFromPlanet(planet: Planet): FleetDragOrigin {
  return {
    id: planet.id,
    position: planet.position,
    shipCount: planet.shipCount,
    builderCount: planet.builderCount ?? 0,
    name: planet.name,
  };
}

function fleetDragOriginFromStructure(site: SpaceStructure): FleetDragOrigin {
  return {
    id: site.id,
    position: site.position,
    shipCount: site.shipCount,
    builderCount: site.builderCount,
    name: spaceStructureLabel(site.kind),
  };
}

function findFleetAtMapCoords(
  mapX: number,
  mapY: number,
  fleets: Fleet[],
  planets: Planet[],
  _scale: number,
): Fleet | undefined {
  const hitRadius = FLEET_HIT_RADIUS;
  let best: Fleet | undefined;
  let bestDist = Infinity;
  for (const fleet of fleets) {
    const click = fleetMapPosition(fleet, planets);
    if (click === null) {
      continue;
    }
    const center = clickToPixel(click);
    const fleetX = center.x;
    const fleetY = center.y;
    const dx = mapX - fleetX;
    const dy = mapY - fleetY;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist <= hitRadius && dist < bestDist) {
      bestDist = dist;
      best = fleet;
    }
  }
  return best;
}

type BoxSelectAction = 'send' | 'schedule' | 'cancel_schedules' | 'cancel_departures' | 'slider';

const BOX_SELECT_ACTIONS: { id: BoxSelectAction; label: string }[] = [
  { id: 'send', label: 'Send all troops' },
  { id: 'schedule', label: 'Schedule send all' },
  { id: 'cancel_schedules', label: 'Cancel schedules' },
  { id: 'cancel_departures', label: 'Cancel schedules and movements' },
  { id: 'slider', label: 'Set troop / gold' },
];

function boxSelectHint(
  action: BoxSelectAction,
  phase: 'idle' | 'drawing' | 'awaiting_destination' | 'adjusting_slider',
  modeOn: boolean,
): string | null {
  if (!modeOn || phase === 'drawing' || phase === 'adjusting_slider') {
    return null;
  }
  if (phase === 'awaiting_destination') {
    return action === 'schedule' ? 'Tap destination to schedule' : 'Tap destination planet';
  }
  switch (action) {
    case 'send':
      return 'Drag a box around planets to send';
    case 'schedule':
      return 'Drag a box around planets to schedule';
    case 'cancel_schedules':
      return 'Drag a box to cancel their schedules';
    case 'cancel_departures':
      return 'Drag a box to cancel schedules and departures';
    case 'slider':
      return 'Drag a box to set troop / gold';
  }
}

/** Four outward arrows in a plus — map pan / scroll mode. */
function ScrollModeToggleIcon({ color }: { color: string }) {
  const stroke = {
    stroke: color,
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  return (
    <Svg width={22} height={22} viewBox="0 0 24 24">
      <Line x1="12" y1="9" x2="12" y2="15" {...stroke} />
      <Line x1="9" y1="12" x2="15" y2="12" {...stroke} />
      <Path d="M12 3 L9 7 L15 7 Z" fill={color} stroke="none" />
      <Path d="M12 21 L9 17 L15 17 Z" fill={color} stroke="none" />
      <Path d="M3 12 L7 9 L7 15 Z" fill={color} stroke="none" />
      <Path d="M21 12 L17 9 L17 15 Z" fill={color} stroke="none" />
    </Svg>
  );
}

function BoxSelectToggleIcon({
  variant,
  color,
}: {
  variant: 'select' | 'target';
  color: string;
}) {
  const stroke = { stroke: color, strokeWidth: 2, strokeLinecap: 'round' as const };
  if (variant === 'target') {
    return (
      <Svg width={22} height={22} viewBox="0 0 24 24">
        <Line x1="12" y1="3" x2="12" y2="7" {...stroke} />
        <Line x1="12" y1="17" x2="12" y2="21" {...stroke} />
        <Line x1="3" y1="12" x2="7" y2="12" {...stroke} />
        <Line x1="17" y1="12" x2="21" y2="12" {...stroke} />
        <Circle cx="12" cy="12" r="4.5" fill="none" {...stroke} />
      </Svg>
    );
  }
  const corner = 6;
  return (
    <Svg width={22} height={22} viewBox="0 0 24 24">
      <Line x1="5" y1="5" x2="5" y2={5 + corner} {...stroke} />
      <Line x1="5" y1="5" x2={5 + corner} y2="5" {...stroke} />
      <Line x1="19" y1="5" x2="19" y2={5 + corner} {...stroke} />
      <Line x1="19" y1="5" x2={19 - corner} y2="5" {...stroke} />
      <Line x1="5" y1="19" x2="5" y2={19 - corner} {...stroke} />
      <Line x1="5" y1="19" x2={5 + corner} y2="19" {...stroke} />
      <Line x1="19" y1="19" x2="19" y2={19 - corner} {...stroke} />
      <Line x1="19" y1="19" x2={19 - corner} y2="19" {...stroke} />
    </Svg>
  );
}

function DragLine({
  startX,
  startY,
  endX,
  endY,
}: {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}) {
  const dx = endX - startX;
  const dy = endY - startY;
  const length = Math.sqrt(dx * dx + dy * dy);
  if (length < 1) {
    return null;
  }
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  return (
    <View
      pointerEvents="none"
      style={[
        styles.dragLine,
        {
          left: startX,
          top: startY - 1.5,
          width: length,
          transform: [{ rotate: `${angle}deg` }],
        },
      ]}
    />
  );
}

function clampTranslation(
  tx: number,
  ty: number,
  currentScale: number,
  mapW: number,
  mapH: number,
  viewW: number,
  viewH: number,
): { x: number; y: number } {
  'worklet';
  const minX = Math.min(
    -(mapW * currentScale - viewW) - MAP_VIEWPORT_PADDING,
    MAP_VIEWPORT_PADDING,
  );
  const maxX = MAP_VIEWPORT_PADDING;
  const minY = Math.min(
    -(mapH * currentScale - viewH) - MAP_VIEWPORT_PADDING,
    MAP_VIEWPORT_PADDING,
  );
  const maxY = MAP_VIEWPORT_PADDING;
  return {
    x: Math.min(maxX, Math.max(minX, tx)),
    y: Math.min(maxY, Math.max(minY, ty)),
  };
}

function snapToHomePlanet(
  homePlanet: Planet,
  viewportWidth: number,
  viewportHeight: number,
  mapPixelWidth: number,
  mapPixelHeight: number,
): { scale: number; translateX: number; translateY: number } {
  const scale = HOME_PLANET_SNAP_SCALE;
  const targetTx = viewportWidth / 2 - homePlanet.position.x * CELL_SIZE * scale;
  const targetTy = viewportHeight / 2 - homePlanet.position.y * CELL_SIZE * scale;
  const clamped = clampTranslation(
    targetTx,
    targetTy,
    scale,
    mapPixelWidth,
    mapPixelHeight,
    viewportWidth,
    viewportHeight,
  );
  return { scale, translateX: clamped.x, translateY: clamped.y };
}

function snapToDefaultZoom(
  viewportWidth: number,
  viewportHeight: number,
  mapPixelWidth: number,
  mapPixelHeight: number,
): { scale: number; translateX: number; translateY: number } {
  const scale = DEFAULT_MAP_SCALE;
  const targetTx = (viewportWidth - mapPixelWidth * scale) / 2;
  const targetTy = (viewportHeight - mapPixelHeight * scale) / 2;
  const clamped = clampTranslation(
    targetTx,
    targetTy,
    scale,
    mapPixelWidth,
    mapPixelHeight,
    viewportWidth,
    viewportHeight,
  );
  return { scale, translateX: clamped.x, translateY: clamped.y };
}

function mapPlanetClassLabelStyle(
  circleSize: number,
  borderWidth: number,
  isOwned: boolean,
  planetClass: string,
) {
  const innerSize = circleSize - borderWidth * 2;
  return [
    styles.planetClassLabel,
    {
      width: innerSize,
      height: innerSize,
      lineHeight: innerSize,
      textAlign: 'center' as const,
      transform: [{ translateY: planetClassOpticalOffsetY(planetClass, PLANET_CLASS_FONT_SIZE) }],
    },
    !isOwned && styles.planetClassLabelFogged,
  ];
}

function PlanetSphereOverlays({ size }: { size: number }) {
  return (
    <>
      {/* Specular highlight — upper-left bright spot */}
      <View
        style={{
          position: 'absolute',
          width: size * 0.55,
          height: size * 0.5,
          borderRadius: size * 0.275,
          top: size * 0.05,
          left: size * 0.08,
          backgroundColor: 'rgba(255,255,255,0.28)',
        }}
      />
      {/* Shadow terminator — lower-right dark arc */}
      <View
        style={{
          position: 'absolute',
          width: size * 1.2,
          height: size * 1.2,
          borderRadius: size * 0.6,
          bottom: -(size * 0.35),
          right: -(size * 0.35),
          backgroundColor: 'rgba(0,0,0,0.22)',
        }}
      />
    </>
  );
}

const PlanetNode = React.memo(function PlanetNode({
  planet,
  color,
  isOwned,
  isSelected,
  isDragOrigin,
  isBoxSelected,
  adjustedShipCount,
  builderCount,
  splitGarrison,
  hadBattleThisTurn,
  hasQueuedBuildThisTurn,
}: {
  planet: Planet;
  color: string;
  isOwned: boolean;
  isSelected: boolean;
  isDragOrigin: boolean;
  isBoxSelected: boolean;
  adjustedShipCount: number;
  builderCount: number;
  splitGarrison: boolean;
  hadBattleThisTurn: boolean;
  hasQueuedBuildThisTurn: boolean;
}) {
  const highlighted = isSelected || isDragOrigin;
  const pulse = useRef(new RNAnimated.Value(0)).current;
  const size = highlighted ? PLANET_SIZE_SELECTED : PLANET_SIZE;
  const planetCenterX = planet.position.x * CELL_SIZE + CELL_SIZE / 2;
  const planetCenterY = planet.position.y * CELL_SIZE + CELL_SIZE / 2;
  const touchTargetHalfSize = PLANET_SIZE_SELECTED / 2;

  useEffect(() => {
    if (!highlighted) {
      pulse.setValue(0);
      return;
    }
    const animation = RNAnimated.loop(
      RNAnimated.sequence([
        RNAnimated.timing(pulse, { toValue: 1, duration: 700, useNativeDriver: false }),
        RNAnimated.timing(pulse, { toValue: 0, duration: 700, useNativeDriver: false }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [highlighted, pulse]);

  const borderColor = pulse.interpolate({
    inputRange: [0, 1],
    outputRange: ['rgba(64, 96, 200, 1)', 'rgba(64, 96, 200, 0.45)'],
  });
  const glowOpacity = pulse.interpolate({
    inputRange: [0, 1],
    outputRange: [0.6, 0.28],
  });

  const touchStyle = [
    styles.planetTouchTarget,
    {
      left: planetCenterX - touchTargetHalfSize,
      top: planetCenterY - touchTargetHalfSize,
    },
  ];

  const circleLeft = touchTargetHalfSize - size / 2;
  const circleTop = touchTargetHalfSize - size / 2;
  const nameTop = circleTop + size + PLANET_NAME_BELOW_GAP;
  const circleFrame = {
    position: 'absolute' as const,
    left: circleLeft,
    top: circleTop,
    width: size,
    height: size,
    borderRadius: size / 2,
    backgroundColor: color,
    overflow: 'hidden' as const,
  };
  const circleBorderWidth = highlighted ? PLANET_HIGHLIGHT_BORDER_WIDTH : 0;
  const classText = classLabelForPlanet(planet);
  const classLabelStyle = mapPlanetClassLabelStyle(size, circleBorderWidth, isOwned, classText);
  const scoutedEnemy = planet.fogSight === 'scouted' && planet.owner !== 'neutral';
  const fighterCount = planet.fogSight === 'scouted' ? planet.shipCount : adjustedShipCount;
  const showShipCount = scoutedEnemy || (isOwned && fighterCount > 0);
  const showSplitGarrison =
    splitGarrison && (scoutedEnemy || isOwned) && (fighterCount > 0 || builderCount > 0);

  const showEnemyName =
    !isOwned && planet.fogSight === 'scouted' && planet.owner !== 'neutral';
  const planetBody = (
    <>
      <Text
        style={[
          styles.planetNameLabel,
          { top: nameTop },
          !isOwned && styles.planetNameLabelFogged,
          showEnemyName && { color: ENEMY_PLANET_COLOR },
        ]}
      >
        {planet.name}
      </Text>
      {highlighted ? (
        <>
          <RNAnimated.View
            style={{
              position: 'absolute',
              left: circleLeft - PLANET_HIGHLIGHT_GLOW_PADDING,
              top: circleTop - PLANET_HIGHLIGHT_GLOW_PADDING,
              width: size + PLANET_HIGHLIGHT_GLOW_PADDING * 2,
              height: size + PLANET_HIGHLIGHT_GLOW_PADDING * 2,
              borderRadius: (size + PLANET_HIGHLIGHT_GLOW_PADDING * 2) / 2,
              borderWidth: PLANET_HIGHLIGHT_BORDER_WIDTH,
              borderColor: PLANET_SELECTION_ACCENT,
              opacity: glowOpacity,
              backgroundColor: 'transparent',
            }}
          />
          <RNAnimated.View
            style={[
              styles.planetCircle,
              circleFrame,
              {
                borderWidth: PLANET_HIGHLIGHT_BORDER_WIDTH,
                borderColor,
              },
            ]}
          >
            <PlanetSphereOverlays size={size} />
            <Text style={classLabelStyle}>{displayPlanetClass(classText)}</Text>
          </RNAnimated.View>
        </>
      ) : (
        <View style={[styles.planetCircle, circleFrame]}>
          <PlanetSphereOverlays size={size} />
          <Text style={classLabelStyle}>{displayPlanetClass(classText)}</Text>
        </View>
      )}
      {showSplitGarrison ? (
        <View
          pointerEvents="none"
          style={[
            styles.garrisonStack,
            {
              left: circleLeft + size - SHIP_COUNT_RIGHT_INSET,
              top: circleTop - SHIP_COUNT_ABOVE_GAP - SHIP_COUNT_FONT_SIZE,
            },
          ]}
        >
          {fighterCount > 0 && (
            <View style={styles.garrisonRow}>
              <Text style={styles.garrisonCount}>{fighterCount}</Text>
              <ShipIcon size={GARRISON_ICON_SIZE} />
            </View>
          )}
          {builderCount > 0 && (
            <View style={[styles.garrisonRow, fighterCount > 0 && styles.garrisonRowBelow]}>
              <Text style={styles.garrisonCount}>{builderCount}</Text>
              <BuilderIcon size={GARRISON_ICON_SIZE} />
            </View>
          )}
        </View>
      ) : (
        showShipCount && (
          <Text
            style={[
              styles.shipCountLabel,
              {
                left: circleLeft + size - SHIP_COUNT_RIGHT_INSET,
                top: circleTop - SHIP_COUNT_ABOVE_GAP - SHIP_COUNT_FONT_SIZE,
              },
            ]}
          >
            {fighterCount}
          </Text>
        )
      )}
      {isOwned && planetOutputMultiplier(planet) > 1 && (
        <Text
          numberOfLines={1}
          style={[
            styles.planetMultiplierLabel,
            {
              left: circleLeft + size + PLANET_BATTLE_ICON_MARGIN,
              top: nameTop - (PLANET_LABEL_FONT_SIZE + 1),
            },
          ]}
        >
          {formatOutputMultiplier(planetOutputMultiplier(planet))}
        </Text>
      )}
      {isOwned && hasQueuedBuildThisTurn && (
        <View
          style={[
            styles.planetBuildBadge,
            {
              left: circleLeft - BUILD_BADGE_SIZE * 0.55,
              top: circleTop - BUILD_BADGE_SIZE * 0.55,
              width: BUILD_BADGE_SIZE,
              height: BUILD_BADGE_SIZE,
              borderRadius: BUILD_BADGE_SIZE / 2,
            },
          ]}
        >
          <WrenchIcon color="#ffffff" size={Math.max(7, BUILD_BADGE_SIZE - 4)} />
        </View>
      )}
      {hadBattleThisTurn && (
        <Text
          style={[
            styles.planetBattleIcon,
            {
              left: circleLeft + size + PLANET_BATTLE_ICON_MARGIN,
              top: touchTargetHalfSize - PLANET_BATTLE_ICON_FONT_SIZE / 2,
            },
          ]}
        >
          🔥
        </Text>
      )}
      {isBoxSelected && (
        <View
          style={{
            position: 'absolute',
            left: circleLeft - PLANET_BOX_SELECT_RING_PADDING,
            top: circleTop - PLANET_BOX_SELECT_RING_PADDING,
            width: size + PLANET_BOX_SELECT_RING_PADDING * 2,
            height: size + PLANET_BOX_SELECT_RING_PADDING * 2,
            borderRadius: (size + PLANET_BOX_SELECT_RING_PADDING * 2) / 2,
            borderWidth: PLANET_HIGHLIGHT_BORDER_WIDTH,
            borderColor: '#00c9d4',
            backgroundColor: 'transparent',
          }}
        />
      )}
    </>
  );

  return (
    <View pointerEvents="none" style={touchStyle}>
      {planetBody}
    </View>
  );
});

const PENDING_DEPARTURE_OFFSET_PX = CELL_SIZE;

function fleetShipRotationDeg(cx: number, cy: number, towardX: number, towardY: number): number {
  const dx = towardX - cx;
  const dy = towardY - cy;
  if (Math.sqrt(dx * dx + dy * dy) < 0.001) {
    return 0;
  }
  // App icon ship faces up; rotate so nose points toward destination.
  return (Math.atan2(dx, -dy) * 180) / Math.PI;
}

function FleetShipSprite({
  cx,
  cy,
  rotationDeg,
  size,
  kind,
  opacity = 1,
}: {
  cx: number;
  cy: number;
  rotationDeg: number;
  size: number;
  kind: 'fighter' | 'builder';
  opacity?: number;
}) {
  const half = size / 2;
  return (
    <G transform={`rotate(${rotationDeg}, ${cx}, ${cy})`} opacity={opacity}>
      {kind === 'builder' ? (
        <BuilderShipGlyph x={cx - half} y={cy - half} size={size} />
      ) : (
        <SvgImage
          x={cx - half}
          y={cy - half}
          width={size}
          height={size}
          href={SPACE_SHIP_IMAGE}
          preserveAspectRatio="xMidYMid meet"
        />
      )}
    </G>
  );
}

function FleetShipMarker({
  cx,
  cy,
  towardX,
  towardY,
  size,
  opacity = 1,
  shipCount = 1,
  builderCount = 0,
}: {
  cx: number;
  cy: number;
  towardX: number;
  towardY: number;
  size: number;
  opacity?: number;
  shipCount?: number;
  builderCount?: number;
}) {
  const builders = builderCount ?? 0;
  const rotationDeg = fleetShipRotationDeg(cx, cy, towardX, towardY);
  const icons = fleetIconCenters(cx, cy, towardX, towardY, size, shipCount, builders);
  const spriteSize = shipCount > 0 && builders > 0 ? size * 0.82 : size;
  return (
    <G opacity={opacity}>
      {icons.map((icon) => (
        <FleetShipSprite
          key={icon.kind}
          cx={icon.x}
          cy={icon.y}
          rotationDeg={rotationDeg}
          size={spriteSize}
          kind={icon.kind}
        />
      ))}
    </G>
  );
}

function StarfieldLayer({
  stars,
  mapPixelWidth,
  mapPixelHeight,
}: {
  stars: Star[];
  mapPixelWidth: number;
  mapPixelHeight: number;
}) {
  return (
    <Svg
      width={mapPixelWidth + 2 * STAR_OVERFLOW_PADDING}
      height={mapPixelHeight + 2 * STAR_OVERFLOW_PADDING}
      style={{
        position: 'absolute',
        top: -STAR_OVERFLOW_PADDING,
        left: -STAR_OVERFLOW_PADDING,
      }}
      pointerEvents="none"
    >
      {stars.map((star, i) => (
        <Circle
          key={i}
          cx={star.x + STAR_OVERFLOW_PADDING}
          cy={star.y + STAR_OVERFLOW_PADDING}
          r={star.r}
          fill="white"
          opacity={star.opacity}
        />
      ))}
    </Svg>
  );
}

function FleetLayer({
  fleets,
  planets,
  spaceStructures = [],
  queuedOrders,
  scheduledMovements,
  humanPlayerId,
  viewingPlayerId,
  players,
  mapPixelWidth,
  mapPixelHeight,
  pathVertices,
  dragHighlightFleetId,
  dragOriginId,
  dragHoverId,
}: {
  fleets: Fleet[];
  planets: Planet[];
  spaceStructures?: SpaceStructure[];
  queuedOrders: PendingFleet[];
  scheduledMovements: ScheduledMovement[];
  humanPlayerId: string;
  viewingPlayerId: string;
  players: Player[];
  mapPixelWidth: number;
  mapPixelHeight: number;
  pathVertices?: RouteVertex[];
  /** Fleet currently being dragged onto a new route, so its glow brightens. */
  dragHighlightFleetId?: string;
  dragOriginId?: string | null;
  dragHoverId?: string | null;
}) {
  return (
    <Svg
      width={mapPixelWidth + FLEET_LAYER_PAD * 2}
      height={mapPixelHeight + FLEET_LAYER_PAD * 2}
      style={[styles.fleetLayer, { top: -FLEET_LAYER_PAD, left: -FLEET_LAYER_PAD }]}
      pointerEvents="none"
    >
    <Defs>
      <RadialGradient id="fleetStationaryGlow" cx="50%" cy="50%" r="50%">
        <Stop offset="0%" stopColor={FLEET_MOTION_COLOR} stopOpacity="0.85" />
        <Stop offset="40%" stopColor={FLEET_MOTION_COLOR} stopOpacity="0.38" />
        <Stop offset="100%" stopColor={FLEET_MOTION_COLOR} stopOpacity="0" />
      </RadialGradient>
      <RadialGradient id="fleetStationaryGlowActive" cx="50%" cy="50%" r="50%">
        <Stop offset="0%" stopColor="#e7f0ff" stopOpacity="1" />
        <Stop offset="28%" stopColor="#b9d2ff" stopOpacity="0.85" />
        <Stop offset="62%" stopColor={FLEET_MOTION_COLOR} stopOpacity="0.42" />
        <Stop offset="100%" stopColor={FLEET_MOTION_COLOR} stopOpacity="0" />
      </RadialGradient>
    </Defs>
    <G transform={`translate(${FLEET_LAYER_PAD}, ${FLEET_LAYER_PAD})`}>
      {pathVertices !== undefined && pathVertices.length > 1 &&
        pathVertices.slice(1).map((vertex, index) => {
          const from = clickToPixel(pathVertices[index]);
          const to = clickToPixel(vertex);
          return (
            <Line
              key={`draft-${index}`}
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              stroke={FLEET_MOTION_COLOR}
              strokeWidth={1.5}
              strokeDasharray="4 3"
              opacity={0.9}
            />
          );
        })}
      {scheduledMovements.map((movement) => {
        const originPlanet = planets.find((p) => p.id === movement.fromPlanetId);
        const destPlanet = planets.find((p) => p.id === movement.toPlanetId);
        if (originPlanet === undefined || originPlanet.owner !== movement.ownerId) {
          return null;
        }
        if (movement.stops !== undefined && movement.stops.length > 0) {
          const points = [
            clickToPixel(originPlanet.position),
            ...movement.stops.map((stop) => clickToPixel(stop)),
          ];
          return (
            <G key={`schedule-${movement.id}`}>
              {points.slice(1).map((point, index) => (
                <Line
                  key={`${movement.id}-seg-${index}`}
                  x1={points[index].x}
                  y1={points[index].y}
                  x2={point.x}
                  y2={point.y}
                  stroke={SCHEDULE_BADGE_COLOR}
                  strokeWidth={1.5}
                  strokeDasharray="3 3"
                  opacity={0.85}
                />
              ))}
            </G>
          );
        }
        if (destPlanet === undefined) {
          return null;
        }
        const geometry = scheduledRouteGeometry(originPlanet, destPlanet);
        if (geometry === null) {
          return null;
        }
        return (
          <G key={`schedule-${movement.id}`}>
            <Line
              x1={geometry.startX}
              y1={geometry.startY}
              x2={geometry.lineEndX}
              y2={geometry.lineEndY}
              stroke={SCHEDULE_BADGE_COLOR}
              strokeWidth={1.5}
              strokeDasharray="3 3"
              opacity={0.85}
            />
            <Path d={geometry.arrowPath} fill={SCHEDULE_BADGE_COLOR} opacity={0.95} />
          </G>
        );
      })}
      {fleets.map((fleet) => {
        const click = fleetMapPosition(fleet, planets);
        if (click === null) {
          return null;
        }
        // Troops on a friendly build site are the site garrison — don't also draw a stack.
        if (spaceStructures.some((site) => isFleetParkedOnStructure(fleet, site))) {
          return null;
        }
        const originPlanet = planets.find((p) => p.id === fleet.originPlanetId);
        const destPlanet = planets.find((p) => p.id === fleet.destinationPlanetId);
        const destStructure = spaceStructures.find((site) => site.id === fleet.destinationPlanetId);
        const marker = clickToPixel(click);
        const x = marker.x;
        const y = marker.y;
        const redirectOrder = [...queuedOrders].reverse().find(
          (order) =>
            order.redirectFleetId === fleet.id &&
            order.stops !== undefined &&
            order.stops.length > 0,
        );
        const splitTotals = queuedSplitTotals(fleet.id, queuedOrders);
        const holdQueued = queuedOrders.some((order) => order.holdFleetId === fleet.id);
        const replacingCourse = redirectOrder !== undefined || holdQueued;
        let destX = x;
        let destY = y;
        const remainingPixels: Array<{ x: number; y: number }> = [];
        if (redirectOrder?.stops !== undefined) {
          remainingPixels.push(marker, ...redirectOrder.stops.map((stop) => clickToPixel(stop)));
          const last = remainingPixels[remainingPixels.length - 1];
          destX = last.x;
          destY = last.y;
        } else if (
          !replacingCourse &&
          fleet.course !== undefined &&
          fleet.holding !== true
        ) {
          const ahead = clickToPixel(positionAhead(fleet.course.vertices, fleet.course.distanceTraveled));
          destX = ahead.x;
          destY = ahead.y;
          let walked = 0;
          remainingPixels.push(marker);
          for (let index = 1; index < fleet.course.vertices.length; index += 1) {
            const segment = computeClickDistance(
              fleet.course.vertices[index - 1],
              fleet.course.vertices[index],
            );
            walked += segment;
            if (walked >= fleet.course.distanceTraveled - 1e-6) {
              remainingPixels.push(clickToPixel(fleet.course.vertices[index]));
            }
          }
        } else if (!replacingCourse && destStructure !== undefined) {
          const destCenter = clickToPixel(destStructure.position);
          destX = destCenter.x;
          destY = destCenter.y;
        } else if (
          !replacingCourse &&
          destPlanet !== undefined &&
          originPlanet !== undefined
        ) {
          const destCenter = planetCenterPx(destPlanet);
          destX = destCenter.x;
          destY = destCenter.y;
        }
        const displayShipCount = Math.max(0, fleet.shipCount - splitTotals.ships);
        const displayBuilderCount = Math.max(
          0,
          (fleet.builderCount ?? 0) - splitTotals.builders,
        );
        const baseColor = getPlayerColor(fleet.ownerId, humanPlayerId, players);
        const color = fleet.ownerId === humanPlayerId ? FLEET_MOTION_COLOR : baseColor;
        const stationary = fleet.holding === true || holdQueued;
        // Holding fleets normally have no course line, but a queued redirect
        // should show the same dotted path as an in-transit ship.
        const showDestinationLine =
          fleet.ownerId === viewingPlayerId &&
          (!stationary || redirectOrder !== undefined);
        const labelColor = stationary || showDestinationLine ? color : ENEMY_PLANET_COLOR;
        const showRemainderMarker = displayShipCount > 0 || displayBuilderCount > 0;

        return (
          <G key={fleet.id}>
            {showDestinationLine && remainingPixels.length > 1 &&
              remainingPixels.slice(1).map((point, index) => (
                <Line
                  key={`${fleet.id}-leg-${index}`}
                  x1={remainingPixels[index].x}
                  y1={remainingPixels[index].y}
                  x2={point.x}
                  y2={point.y}
                  stroke={color}
                  strokeWidth={1}
                  strokeDasharray="3 3"
                  opacity={0.6}
                />
              ))}
            {showDestinationLine && remainingPixels.length <= 1 && (
              <Line
                x1={x}
                y1={y}
                x2={destX}
                y2={destY}
                stroke={color}
                strokeWidth={1}
                strokeDasharray="3 3"
                opacity={0.6}
              />
            )}
            {(stationary || fleet.id === dragHighlightFleetId) && showRemainderMarker && (
              <Circle
                cx={x}
                cy={y}
                r={
                  fleet.id === dragHighlightFleetId
                    ? STATIONARY_GLOW_ACTIVE_RADIUS
                    : STATIONARY_GLOW_RADIUS
                }
                fill={
                  fleet.id === dragHighlightFleetId
                    ? 'url(#fleetStationaryGlowActive)'
                    : 'url(#fleetStationaryGlow)'
                }
              />
            )}
            {showRemainderMarker && (
              <>
                <FleetShipMarker
                  cx={x}
                  cy={y}
                  towardX={destX}
                  towardY={destY}
                  size={FLEET_SHIP_SIZE}
                  shipCount={displayShipCount}
                  builderCount={displayBuilderCount}
                />
                {fleet.ownerId !== humanPlayerId && (
                  <SvgText
                    x={x + FLEET_SHIP_SIZE / 2 + FLEET_MARKER_TEXT_OFFSET_X}
                    y={
                      y -
                      FLEET_MARKER_TEXT_OFFSET_Y -
                      FLEET_IN_TRANSIT_FONT_SIZE -
                      1 -
                      (displayBuilderCount > 0 && displayShipCount > 0
                        ? FLEET_IN_TRANSIT_FONT_SIZE + 2
                        : 0)
                    }
                    fill={labelColor}
                    fontSize={Math.max(8, FLEET_IN_TRANSIT_FONT_SIZE - 1)}
                    fontWeight="700"
                  >
                    {getOwnerName(fleet.ownerId, players)}
                  </SvgText>
                )}
                <FleetCargoCounts
                  cx={x}
                  cy={y}
                  towardX={destX}
                  towardY={destY}
                  size={FLEET_SHIP_SIZE}
                  shipCount={displayShipCount}
                  builderCount={displayBuilderCount}
                  fill={labelColor}
                  fontSize={FLEET_IN_TRANSIT_FONT_SIZE}
                />
              </>
            )}
          </G>
        );
      })}
      <G pointerEvents="none">
        {queuedOrders
          .filter(
            (order) =>
              !isBuildOrder(order) &&
              (isLaunchOrder(order) || order.splitFleetId !== undefined),
          )
          .map((order, index) => {
          const splitFleet =
            order.splitFleetId !== undefined
              ? fleets.find((fleet) => fleet.id === order.splitFleetId)
              : undefined;
          const splitFleetPos =
            splitFleet !== undefined ? fleetMapPosition(splitFleet, planets) : null;
          const originPlanet = planets.find((p) => p.id === order.fromPlanetId);
          const originStructure = spaceStructures.find((site) => site.id === order.fromPlanetId);
          const destPlanet = planets.find((p) => p.id === order.toPlanetId);
          const destStructure = spaceStructures.find((site) => site.id === order.toPlanetId);
          const firstStop = order.stops?.[0];
          const originPos =
            splitFleetPos ?? originPlanet?.position ?? originStructure?.position;
          if (
            originPos === undefined ||
            originPos === null ||
            (destPlanet === undefined &&
              destStructure === undefined &&
              firstStop === undefined)
          ) {
            return null;
          }
          const originCenter = clickToPixel(originPos);
          const destCenter =
            destPlanet !== undefined
              ? planetCenterPx(destPlanet)
              : destStructure !== undefined
                ? clickToPixel(destStructure.position)
                : clickToPixel(firstStop!);
          const dx = destCenter.x - originCenter.x;
          const dy = destCenter.y - originCenter.y;
          const length = Math.sqrt(dx * dx + dy * dy);
          if (length < 1) {
            return null;
          }
          const ux = dx / length;
          const uy = dy / length;
          const dotX = originCenter.x + ux * PENDING_DEPARTURE_OFFSET_PX;
          const dotY = originCenter.y + uy * PENDING_DEPARTURE_OFFSET_PX;

          return (
            <G
              key={
                order.splitFleetId !== undefined
                  ? `pending-split-${order.splitFleetId}-${index}`
                  : `pending-${order.fromPlanetId}-${order.toPlanetId}-${index}`
              }
            >
              <Line
                x1={originCenter.x}
                y1={originCenter.y}
                x2={dotX}
                y2={dotY}
                stroke={FLEET_MOTION_COLOR}
                strokeWidth={1}
                strokeDasharray="3 3"
                opacity={0.5}
              />
              <FleetShipMarker
                cx={dotX}
                cy={dotY}
                towardX={destCenter.x}
                towardY={destCenter.y}
                size={FLEET_SHIP_SIZE}
                opacity={0.7}
                shipCount={order.shipCount}
                builderCount={order.builderCount}
              />
              <FleetCargoCounts
                cx={dotX}
                cy={dotY}
                towardX={destCenter.x}
                towardY={destCenter.y}
                size={FLEET_SHIP_SIZE}
                shipCount={order.shipCount}
                builderCount={order.builderCount}
                fill={FLEET_MOTION_COLOR}
                fontSize={FLEET_MARKER_FONT_SIZE}
              />
            </G>
          );
        })}
      </G>
    </G>
    </Svg>
  );
}

export default function GameScreen() {
  const navigation = useNavigation<GameNavigationProp>();
  const route = useRoute<GameRouteProp>();
  const isReadOnly = route.params?.isReadOnly ?? false;
  const insets = useSafeAreaInsets();
  const gameState = useVisibleGameState();
  const selectedPlanetId = useGameStore((s) => s.selectedPlanetId);
  const pendingFleet = useGameStore((s) => s.pendingFleet);
  const queuedOrders = useGameStore((s) => s.queuedOrders);
  const selectPlanet = useGameStore((s) => s.selectPlanet);
  const setPendingFleet = useGameStore((s) => s.setPendingFleet);
  const confirmPendingFleet = useGameStore((s) => s.confirmPendingFleet);
  const cancelQueuedOrder = useGameStore((s) => s.cancelQueuedOrder);
  const updateQueuedOrder = useGameStore((s) => s.updateQueuedOrder);
  const queueOrder = useGameStore((s) => s.queueOrder);
  const endTurn = useGameStore((s) => s.endTurn);
  const forfeitCurrentPlayer = useGameStore((s) => s.forfeitCurrentPlayer);
  const rejoinFromForfeit = useGameStore((s) => s.rejoinFromForfeit);
  const letAiTakeForfeitTurn = useGameStore((s) => s.letAiTakeForfeitTurn);
  const dismissCommanderStatusNotice = useGameStore((s) => s.dismissCommanderStatusNotice);
  const isResolvingAiTurns = useGameStore((s) => s.isResolvingAiTurns);
  const queueBuildOrder = useGameStore((s) => s.queueBuildOrder);
  const cancelBuildOrder = useGameStore((s) => s.cancelBuildOrder);
  const demolishBuilding = useGameStore((s) => s.demolishBuilding);
  const setProductionSlider = useGameStore((s) => s.setProductionSlider);
  const setPlanetBuildPlan = useGameStore((s) => s.setPlanetBuildPlan);
  const setProductionSliders = useGameStore((s) => s.setProductionSliders);
  const upsertScheduledMovement = useGameStore((s) => s.upsertScheduledMovement);
  const scheduleSendAll = useGameStore((s) => s.scheduleSendAll);
  const cancelScheduledMovement = useGameStore((s) => s.cancelScheduledMovement);
  const cancelScheduledMovementsFromPlanets = useGameStore(
    (s) => s.cancelScheduledMovementsFromPlanets,
  );
  const cancelSchedulesAndDeparturesFromPlanets = useGameStore(
    (s) => s.cancelSchedulesAndDeparturesFromPlanets,
  );
  const holdFleet = useGameStore((s) => s.holdFleet);
  const absorbHoldingFleetsAtStructures = useGameStore((s) => s.absorbHoldingFleetsAtStructures);
  const startSpaceBuild = useGameStore((s) => s.startSpaceBuild);
  const keepSpaceStructure = useGameStore((s) => s.keepSpaceStructure);
  const scrapSpaceStructure = useGameStore((s) => s.scrapSpaceStructure);
  const { currentUser } = useAuthStore();
  const activeGameId = useGameStore((s) => s.activeGameId);
  const activeRecord = useGameStore((s) => {
    if (s.activeGameId === null) {
      return null;
    }
    return s.games.find((g) => g.id === s.activeGameId) ?? null;
  });
  const asyncGameId = activeRecord?.asyncGameId ?? null;
  const showingLockScreen = useGameStore((s) => s.showingLockScreen);
  const dismissLockScreen = useGameStore((s) => s.dismissLockScreen);
  const eliminatedPlayerPendingKnockout = useGameStore(
    (s) => s.eliminatedPlayerPendingKnockout,
  );
  const acknowledgeKnockout = useGameStore((s) => s.acknowledgeKnockout);
  const resetGame = useGameStore((s) => s.resetGame);
  const isAsyncGame = useGameStore((s) => {
    if (s.activeGameId === null) {
      return false;
    }
    const record = s.games.find((g) => g.id === s.activeGameId);
    return record?.asyncGameId != null;
  });
  const isSubmittingTurn = useGameStore((s) => s.isSubmittingTurn);
  const shouldReturnHome = useGameStore((s) => s.shouldReturnHome);
  const clearReturnHome = useGameStore((s) => s.clearReturnHome);
  const isViewingFinishedGame = useGameStore((s) => s.isViewingFinishedGame);
  const markFinalBattleViewed = useGameStore((s) => s.markFinalBattleViewed);
  const acknowledgeBattleReport = useGameStore((s) => s.acknowledgeBattleReport);
  const acknowledgedBattleReportTurnKeyByGameId = useGameStore(
    (s) => s.acknowledgedBattleReportTurnKeyByGameId,
  );
  const turnReport = useGameStore((s) => s.turnReport);
  const playerBattleArchiveByPlayerId = useGameStore(
    (s) => s.playerBattleArchiveByPlayerId,
  );
  const playerTurnReportByPlayerId = useGameStore(
    (s) => s.playerTurnReportByPlayerId,
  );
  const showingAiObserver = useGameStore((s) => s.showingAiObserver);
  const pendingAiTurnInput = useGameStore((s) => s.pendingAiTurnInput);
  const pendingAiPlayerId = useGameStore((s) => s.pendingAiPlayerId);
  const advanceStagedAiTurn = useGameStore((s) => s.advanceStagedAiTurn);

  const [dragOriginPlanetId, setDragOriginPlanetId] = useState<string | null>(null);
  const [measureDragOriginPlanetId, setMeasureDragOriginPlanetId] = useState<string | null>(
    null,
  );
  const [dragFingerLocal, setDragFingerLocal] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [dragDistanceLabel, setDragDistanceLabel] = useState<string | null>(null);
  const [dragHoverPlanetId, setDragHoverPlanetId] = useState<string | null>(null);
  const dragHoverPlanetIdRef = useRef<string | null>(null);
  const [pathDraft, setPathDraft] = useState<PathDraft | null>(null);
  const [pathLineFrom, setPathLineFrom] = useState<Position | null>(null);
  const pathDraftRef = useRef<PathDraft | null>(null);
  pathDraftRef.current = pathDraft;
  const pathExtendFromRef = useRef<Position | null>(null);
  /** This gesture began on a stationary fleet, so a tiny release should not leave redirect mode on. */
  const directFleetDragRef = useRef(false);
  const fleetDragActivatedRef = useRef(false);
  const measureDragActivatedRef = useRef(false);
  const fleetDragOriginPlanetRef = useRef<FleetDragOrigin | null>(null);
  const measureOriginPlanetRef = useRef<Planet | null>(null);
  const [outOfRangeMessage, setOutOfRangeMessage] = useState(false);
  const [showResearchModal, setShowResearchModal] = useState(false);
  const [showPerTurnModal, setShowPerTurnModal] = useState(false);
  const [showQueuedModal, setShowQueuedModal] = useState(false);
  const [showReportModal, setShowReportModal] = useState(false);
  const [battleReportForcedOpen, setBattleReportForcedOpen] = useState(false);
  const [planetBattleReportName, setPlanetBattleReportName] = useState<string | null>(null);
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const [showStrategicMapModal, setShowStrategicMapModal] = useState(false);
  const [showConversationModal, setShowConversationModal] = useState(false);
  const [unreadMessageCount, setUnreadMessageCount] = useState(0);
  const unreadFetchGeneration = useRef(0);
  const [pendingRequestCount, setPendingRequestCount] = useState(0);
  const [isSavingExit, setIsSavingExit] = useState(false);
  const [isEndingGame, setIsEndingGame] = useState(false);
  const [dontAskAgainForfeit, setDontAskAgainForfeit] = useState(false);
  const [fleetTooltip, setFleetTooltip] = useState<{
    fleet: Fleet;
    absX: number;
    absY: number;
  } | null>(null);
  const [spaceBuildFleetId, setSpaceBuildFleetId] = useState<string | null>(null);
  const [spaceBuildError, setSpaceBuildError] = useState<string | null>(null);
  const [structureTooltip, setStructureTooltip] = useState<{
    site: SpaceStructure;
    remnant?: StructureBattleRemnant;
    absX: number;
    absY: number;
  } | null>(null);
  /** Owned turret whose range stays visible after the Range button dismisses the popup. */
  const [pinnedTurretRangeId, setPinnedTurretRangeId] = useState<string | null>(null);
  // Same ghost-click guard as the planet modal: map taps open this from pointerup,
  // and the matching click would otherwise hit the backdrop and close it.
  const spaceBuildModalPressLockedRef = useRef(false);
  const [spaceBuildModalArmed, setSpaceBuildModalArmed] = useState(Platform.OS !== 'web');
  // Map turret taps open this overlay from pointerup; swallow the matching click so
  // Range / Keep / Scrap under the cursor cannot fire on the same press.
  const structureTooltipPressLockedRef = useRef(false);
  const [structureTooltipArmed, setStructureTooltipArmed] = useState(Platform.OS !== 'web');
  const structureTooltipOpenKey =
    structureTooltip === null
      ? null
      : `${structureTooltip.site.id}:${structureTooltip.remnant?.outcome ?? 'live'}`;
  const [editingOrderIndex, setEditingOrderIndex] = useState<number | null>(null);
  const [isEditingFleetShipCount, setIsEditingFleetShipCount] = useState(false);
  const [fleetShipCountDraft, setFleetShipCountDraft] = useState('');
  const [schedulePanelOpen, setSchedulePanelOpen] = useState(false);
  const [scheduleAmount, setScheduleAmount] = useState<number | 'all'>(1);
  const [isEditingScheduleAmount, setIsEditingScheduleAmount] = useState(false);
  const [scheduleAmountDraft, setScheduleAmountDraft] = useState('');
  const [hasTouchedCurrentShipCount, setHasTouchedCurrentShipCount] = useState(false);
  const fleetShipCountInputRef = useRef<TextInput>(null);
  const scheduleAmountInputRef = useRef<TextInput>(null);
  const [buildError, setBuildError] = useState<string | null>(null);
  const mapAreaRef = useRef<View>(null);
  const mapAreaWindowRef = useRef({ x: 0, y: 0 });
  const initialSnapGameIdRef = useRef<string | null>(null);
  const prevShowingLockScreenRef = useRef(showingLockScreen);
  const pendingGameOverAlertRef = useRef(false);
  // True while the click that opened the planet modal can still land on a
  // control that mounted under the cursor. Cleared as soon as that click ends.
  const planetModalPressLockedRef = useRef(false);
  const primaryPointerDownCountRef = useRef(0);
  // Web-only. Stays false until the gesture that opened the planet modal has
  // finished its click, so an invisible shield can sit above the buttons.
  const [planetModalArmed, setPlanetModalArmed] = useState(Platform.OS !== 'web');
  const [deferBuildOrder, setDeferBuildOrder] = useState(false);
  useEffect(() => {
    setDeferBuildOrder(false);
  }, [selectedPlanetId]);
  const [mapViewportSize, setMapViewportSize] = useState({ width: 0, height: 0 });
  const [canAdvanceAi, setCanAdvanceAi] = useState(false);

  // Box-select state. The bottom button opens an action menu; drawing a box then
  // runs the chosen action on the owned planets inside it.
  const [scrollMode, setScrollMode] = useState(false);
  const [boxSelectMode, setBoxSelectMode] = useState(false);
  const [boxSelectAction, setBoxSelectAction] = useState<BoxSelectAction>('send');
  const [showBoxSelectMenu, setShowBoxSelectMenu] = useState(false);
  // 'idle' = mode on but not drawing; 'drawing' = drag in progress;
  // 'awaiting_destination' = box released, waiting for a destination tap;
  // 'adjusting_slider' = production-split modal is open
  const [boxSelectPhase, setBoxSelectPhase] = useState<
    'idle' | 'drawing' | 'awaiting_destination' | 'adjusting_slider'
  >('idle');
  const [boxSelectRect, setBoxSelectRect] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [boxSelectedPlanetIds, setBoxSelectedPlanetIds] = useState<string[]>([]);
  const [boxSelectTooFarWarning, setBoxSelectTooFarWarning] = useState(false);
  const [boxSliderValue, setBoxSliderValue] = useState(0.5);

  useEffect(() => {
    if (gameState === null) {
      navigation.replace('Home');
    }
  }, [gameState, navigation]);

  useEffect(() => {
    if (!showingAiObserver) {
      setCanAdvanceAi(false);
      return;
    }
    const timeoutId = setTimeout(() => {
      setCanAdvanceAi(true);
    }, 300);
    return () => {
      clearTimeout(timeoutId);
    };
  }, [showingAiObserver]);

  useEffect(() => {
    if (!shouldReturnHome) {
      return;
    }
    const showGameOverAlert = pendingGameOverAlertRef.current;
    pendingGameOverAlertRef.current = false;
    clearReturnHome();
    if (showGameOverAlert) {
      Alert.alert('Game Over', 'The game has ended.', [
        { text: 'OK', onPress: () => navigation.navigate('Home') },
      ]);
      return;
    }
    navigation.navigate('Home');
  }, [shouldReturnHome, clearReturnHome, navigation]);

  useEffect(() => {
    if (!isSubmittingTurn || !isAsyncGame) {
      return;
    }
    const timeoutId = setTimeout(() => {
      if (useGameStore.getState().isSubmittingTurn) {
        useGameStore.setState({ isSubmittingTurn: false });
        showAlert(
          'Submit Timed Out',
          'The server took too long to respond. Check your connection and try End Turn again.',
        );
      }
    }, 45_000);
    return () => clearTimeout(timeoutId);
  }, [isSubmittingTurn, isAsyncGame]);

  const localHumanPlayerId = useMemo(() => {
    if (gameState === null) return undefined;
    // For async games the record stores which player-N slot the authenticated
    // user occupies. This is critical for finished games where currentPlayerId
    // points to the winner — without this override every player would appear
    // to have won.
    if (activeRecord?.localPlayerId != null) return activeRecord.localPlayerId;
    return getLocalHumanPlayerId(gameState);
  }, [gameState, activeRecord?.localPlayerId]);

  const viewingPlayerId = showingAiObserver ? pendingAiPlayerId ?? undefined : localHumanPlayerId;

  useEffect(() => {
    if (gameState === null || viewingPlayerId === undefined) {
      return;
    }
    if (selectedPlanetId !== null) {
      const p = gameState.map.planets.find((pl) => pl.id === selectedPlanetId);
      if (p === undefined) {
        selectPlanet(null);
      } else if (p.owner !== viewingPlayerId) {
        const allowForeign =
          p.fogSight === 'scouted' ||
          normalizeVisibility(gameState.visibility) === 'classic';
        if (!allowForeign) {
          selectPlanet(null);
        }
      }
    }
    if (dragOriginPlanetId !== null && !fleetDragActivatedRef.current) {
      const p = gameState.map.planets.find((pl) => pl.id === dragOriginPlanetId);
      const site = (gameState.spaceStructures ?? []).find(
        (structure) => structure.id === dragOriginPlanetId,
      );
      const ownsPlanet = p !== undefined && p.owner === viewingPlayerId;
      const ownsSite = site !== undefined && site.ownerId === viewingPlayerId;
      if (!ownsPlanet && !ownsSite) {
        setDragOriginPlanetId(null);
        setDragFingerLocal(null);
      }
    }
  }, [
    gameState,
    viewingPlayerId,
    selectedPlanetId,
    dragOriginPlanetId,
    selectPlanet,
  ]);

  const humanPlayer = useMemo(
    () =>
      localHumanPlayerId !== undefined
        ? gameState?.players.find((p) => p.id === localHumanPlayerId)
        : undefined,
    [gameState?.players, localHumanPlayerId],
  );

  const stars = useMemo(
    () =>
      gameState !== null
        ? generateStars(gameState.seed, gameState.map.width, gameState.map.height)
        : [],
    [gameState?.seed, gameState?.map.width, gameState?.map.height],
  );

  // Clear fleets that parked on a turret instead of merging into its garrison.
  useEffect(() => {
    if (gameState === null || (gameState.spaceStructures ?? []).length === 0) {
      return;
    }
    absorbHoldingFleetsAtStructures();
  }, [
    absorbHoldingFleetsAtStructures,
    gameState?.fleets,
    gameState?.spaceStructures,
    gameState,
  ]);

  const humanCombatEvents = useMemo((): HumanCombatTurnEvent[] => {
    const archiveEvents = playerBattleArchiveByPlayerId[localHumanPlayerId ?? ''] ?? [];
    return archiveEvents.filter(
      (e): e is HumanCombatTurnEvent =>
        e.kind === 'combat' ||
        e.kind === 'multiway_combat' ||
        e.kind === 'turret_defense',
    );
  }, [playerBattleArchiveByPlayerId, localHumanPlayerId]);

  const sortedBattleReportEvents = useMemo((): HumanCombatTurnEvent[] => {
    const players = gameState?.players ?? [];
    return [...humanCombatEvents].sort(
      (a, b) =>
        getBattleReportCapturePriority(b, localHumanPlayerId, players) -
        getBattleReportCapturePriority(a, localHumanPlayerId, players),
    );
  }, [gameState?.players, humanCombatEvents, localHumanPlayerId]);

  const battleReportOutcomeCounts = useMemo(
    () =>
      countHumanBattleOutcomes(
        sortedBattleReportEvents,
        localHumanPlayerId,
        gameState?.players ?? [],
      ),
    [sortedBattleReportEvents, localHumanPlayerId, gameState?.players],
  );

  const playerTurnReport =
    playerTurnReportByPlayerId[localHumanPlayerId ?? ''] ?? [];

  const humanCombatByPlanetKey = useMemo(() => {
    const byKey = new Map<string, CombatTurnEvent | MultiwayCombatTurnEvent>();
    for (const event of humanCombatEvents) {
      if (event.kind === 'turret_defense') {
        continue;
      }
      byKey.set(event.planetId ?? event.planetName, event);
    }
    return byKey;
  }, [humanCombatEvents]);

  const battlePlanetKeys = useMemo(
    () =>
      new Set(
        humanCombatEvents
          .filter((event) => event.kind !== 'turret_defense')
          .map((event) => event.planetId ?? event.planetName),
      ),
    [humanCombatEvents],
  );

  const reportResearchEvents = useMemo(
    () => playerTurnReport.filter((event) => event.kind === 'research_levelup'),
    [playerTurnReport],
  );
  const reportTroopLandingEvents = useMemo(
    () => playerTurnReport.filter((event) => event.kind === 'fleet_arrived'),
    [playerTurnReport],
  );
  const reportBuiltEvents = useMemo(
    () => playerTurnReport.filter((event) => event.kind === 'build_complete'),
    [playerTurnReport],
  );
  const reportSections = useMemo(() => {
    const sections: { label: string; events: TurnEvent[] }[] = [];
    if (humanCombatEvents.length > 0) {
      sections.push({ label: 'Battles', events: humanCombatEvents });
    }
    if (reportResearchEvents.length > 0) {
      sections.push({ label: 'Research', events: reportResearchEvents });
    }
    if (reportTroopLandingEvents.length > 0) {
      sections.push({ label: 'Troop Landings', events: reportTroopLandingEvents });
    }
    if (reportBuiltEvents.length > 0) {
      sections.push({ label: 'Built', events: reportBuiltEvents });
    }
    return sections;
  }, [
    humanCombatEvents,
    reportResearchEvents,
    reportTroopLandingEvents,
    reportBuiltEvents,
  ]);

  const currentBattleReportTurnKey = battleReportTurnKey(
    activeGameId,
    gameState,
    localHumanPlayerId,
    { skipActivePlayerCheck: isViewingFinishedGame },
  );
  const currentTurnPlayerForPrompt =
    gameState?.players.find((p) => p.id === gameState.currentPlayerId);
  const showingForfeitPrompt =
    !isAsyncGame &&
    !isViewingFinishedGame &&
    gameState !== null &&
    gameState.status === 'active' &&
    !eliminatedPlayerPendingKnockout &&
    currentTurnPlayerForPrompt !== undefined &&
    needsForfeitPrompt(currentTurnPlayerForPrompt, gameState.playMode);
  const commanderNoticeViewerId = isAsyncGame
    ? localHumanPlayerId
    : gameState?.currentPlayerId;
  const pendingCommanderNotice =
    gameState !== null
      ? nextCommanderStatusNoticeFor(gameState, commanderNoticeViewerId)
      : null;
  const showingCommanderNotice =
    pendingCommanderNotice !== null &&
    gameState !== null &&
    gameState.status === 'active' &&
    commanderNoticeViewerId !== undefined &&
    gameState.currentPlayerId === commanderNoticeViewerId &&
    !showingLockScreen &&
    !isSubmittingTurn &&
    !isResolvingAiTurns &&
    !isReadOnly &&
    !isViewingFinishedGame &&
    !showingAiObserver &&
    !eliminatedPlayerPendingKnockout;
  const lockScreenBlocksBattleReport =
    (showingLockScreen || showingForfeitPrompt || showingCommanderNotice) &&
    !(isAsyncGame && eliminatedPlayerPendingKnockout);

  useEffect(() => {
    setDontAskAgainForfeit(false);
  }, [gameState?.currentPlayerId]);
  const pendingCaptureSites = useMemo(
    () =>
      (gameState?.spaceStructures ?? []).filter(
        (site) =>
          site.awaitingCaptureChoice === true &&
          localHumanPlayerId !== undefined &&
          site.ownerId === localHumanPlayerId,
      ),
    [gameState?.spaceStructures, localHumanPlayerId],
  );
  const pendingCaptureSiteIds = useMemo(
    () => new Set(pendingCaptureSites.map((site) => site.id)),
    [pendingCaptureSites],
  );
  const hasBattleReportContent =
    sortedBattleReportEvents.length > 0 || pendingCaptureSites.length > 0;
  const shouldAutoShowBattleReport =
    hasBattleReportContent &&
    !isSubmittingTurn &&
    !lockScreenBlocksBattleReport &&
    currentBattleReportTurnKey !== null &&
    acknowledgedBattleReportTurnKeyByGameId[activeGameId ?? ''] !==
      currentBattleReportTurnKey;
  const showBattleReportOverlay =
    !isSubmittingTurn &&
    hasBattleReportContent &&
    (shouldAutoShowBattleReport || battleReportForcedOpen);

  useEffect(() => {
    setBattleReportForcedOpen(false);
  }, [currentBattleReportTurnKey]);

  useEffect(() => {
    if (planetBattleReportName === null) {
      return;
    }
    const stillHasBattle =
      battlePlanetKeys.has(planetBattleReportName) ||
      humanCombatEvents.some(
        (event) => (event.planetId ?? event.planetName) === planetBattleReportName,
      );
    if (!stillHasBattle) {
      setPlanetBattleReportName(null);
    }
  }, [battlePlanetKeys, humanCombatEvents, planetBattleReportName]);

  const selectedPlanet = useMemo(
    () => gameState?.map.planets.find((p) => p.id === selectedPlanetId),
    [gameState?.map.planets, selectedPlanetId],
  );

  const activePlanetBattleEvent =
    planetBattleReportName !== null
      ? (humanCombatByPlanetKey.get(planetBattleReportName) ??
        humanCombatEvents.find(
          (event) => (event.planetId ?? event.planetName) === planetBattleReportName,
        ))
      : undefined;

  const activePlanetBattleOutcome =
    activePlanetBattleEvent !== undefined &&
    localHumanPlayerId !== undefined &&
    gameState !== null
      ? getHumanBattleOutcomeIsVictory(
          activePlanetBattleEvent,
          localHumanPlayerId,
          gameState.players,
        )
      : null;

  const showPlanetBattleAboveModal =
    activePlanetBattleEvent !== undefined &&
    selectedPlanet !== undefined &&
    selectedPlanet.id === planetBattleReportName &&
    selectedPlanet.owner === localHumanPlayerId &&
    activePlanetBattleOutcome === true;

  const showPlanetBattleOnly =
    activePlanetBattleEvent !== undefined &&
    planetBattleReportName !== null &&
    activePlanetBattleOutcome === false;

  const dismissPlanetBattleReport = useCallback(() => {
    setPlanetBattleReportName(null);
  }, []);

  const dismissFleetTooltip = useCallback(() => {
    setFleetTooltip(null);
  }, []);

  const dismissSpaceBuildModal = useCallback(() => {
    if (spaceBuildModalPressLockedRef.current) {
      return;
    }
    setSpaceBuildFleetId(null);
    setSpaceBuildError(null);
  }, []);

  const dismissPlanetDetail = useCallback(() => {
    if (planetModalPressLockedRef.current) {
      return;
    }
    selectPlanet(null);
    setPlanetBattleReportName(null);
  }, [selectPlanet]);

  const pendingOriginPlanet = useMemo(() => {
    if (pendingFleet === null || gameState === null) {
      return undefined;
    }
    if (pendingFleet.splitFleetId !== undefined) {
      const fleet = gameState.fleets.find(
        (candidate) => candidate.id === pendingFleet.splitFleetId,
      );
      if (fleet === undefined) {
        return undefined;
      }
      const position = fleetMapPosition(fleet, gameState.map.planets);
      if (position === null) {
        return undefined;
      }
      // Modal max is remaining cargo after other peels already queued from this fleet.
      const otherPeels = queuedOrders.filter(
        (order, index) =>
          order.splitFleetId === fleet.id && index !== editingOrderIndex,
      );
      const remaining = fleetRemainingAfterSplits(fleet, otherPeels);
      return {
        id: fleet.id,
        name: fleet.holding === true ? 'Holding' : 'In flight',
        position,
        shipCount: remaining.shipCount,
        builderCount: remaining.builderCount ?? 0,
      };
    }
    const planet = gameState.map.planets.find((p) => p.id === pendingFleet.fromPlanetId);
    if (planet !== undefined) {
      return planet;
    }
    const site = (gameState.spaceStructures ?? []).find(
      (structure) => structure.id === pendingFleet.fromPlanetId,
    );
    if (site === undefined) {
      return undefined;
    }
    return {
      id: site.id,
      name: spaceStructureLabel(site.kind),
      position: site.position,
      shipCount: site.shipCount,
      builderCount: site.builderCount,
    };
  }, [gameState, pendingFleet, queuedOrders, editingOrderIndex]);

  const pendingDestPlanet = useMemo(() => {
    if (pendingFleet === null || gameState === null) {
      return undefined;
    }
    const planet = gameState.map.planets.find((p) => p.id === pendingFleet.toPlanetId);
    if (planet !== undefined) {
      return planet;
    }
    const site = (gameState.spaceStructures ?? []).find(
      (structure) => structure.id === pendingFleet.toPlanetId,
    );
    if (site === undefined) {
      return undefined;
    }
    return {
      id: site.id,
      name: spaceStructureLabel(site.kind),
      position: site.position,
    };
  }, [gameState, pendingFleet]);

  const scheduledMovements = gameState?.scheduledMovements ?? [];

  const existingScheduleForPending = useMemo((): ScheduledMovement | undefined => {
    if (pendingFleet === null) {
      return undefined;
    }
    const id = scheduledMovementId(
      pendingFleet.fromPlanetId,
      pendingFleet.toPlanetId,
      pendingFleet.stops,
    );
    return scheduledMovements.find((movement) => movement.id === id);
  }, [pendingFleet, scheduledMovements]);

  const selectedPlanetSchedules = useMemo(() => {
    if (selectedPlanetId === null) {
      return [];
    }
    return scheduledMovements.filter((movement) => movement.fromPlanetId === selectedPlanetId);
  }, [scheduledMovements, selectedPlanetId]);

  const pendingTransitInfo = useMemo(() => {
    if (pendingOriginPlanet === undefined || humanPlayer === undefined) {
      return null;
    }
    const speed = effectiveSpeed(humanPlayer.techLevel);
    if (pendingFleet?.stops !== undefined && pendingFleet.stops.length > 0) {
      const length = routeLength([
        { ...pendingOriginPlanet.position, planetId: pendingOriginPlanet.id },
        ...pendingFleet.stops,
      ]);
      return {
        clickDistLabel: length.toFixed(1),
        turnsInTransit: Math.max(1, Math.ceil(length / speed)),
      };
    }
    if (pendingDestPlanet === undefined) {
      return null;
    }
    const clickDist = computeClickDistance(
      pendingOriginPlanet.position,
      pendingDestPlanet.position,
    );
    const turnsInTransit = computeTurnsInTransit(
      pendingOriginPlanet.position,
      pendingDestPlanet.position,
      speed,
    );
    return {
      clickDistLabel: clickDist.toFixed(1),
      turnsInTransit,
    };
  }, [humanPlayer, pendingDestPlanet, pendingFleet?.stops, pendingOriginPlanet]);

  const selectedPlanetFactories = useMemo(
    () =>
      selectedPlanet?.buildings.filter((building) => building.type === 'factory').length ?? 0,
    [selectedPlanet],
  );
  const selectedPlanetActiveFactories = useMemo(
    () =>
      selectedPlanet?.buildings.filter(
        (building) =>
          building.type === 'factory' && building.builtOnRound < (gameState?.roundNumber ?? -1),
      ).length ?? 0,
    [gameState?.roundNumber, selectedPlanet],
  );
  const selectedPlanetLiveOutput = useMemo(() => {
    if (selectedPlanet === undefined) {
      return { troops: 0, gold: 0 };
    }
    return computeFactoryOutputs(
      selectedPlanetActiveFactories,
      selectedPlanet.class,
      selectedPlanet.productionSlider,
      planetOutputMultiplier(selectedPlanet),
    );
  }, [selectedPlanet, selectedPlanetActiveFactories]);
  const totalAnnihilation = isTotalAnnihilation(gameState?.gameType);
  const showBuildOrder =
    totalAnnihilation &&
    !showingAiObserver &&
    selectedPlanet !== undefined &&
    selectedPlanetActiveFactories > 0 &&
    selectedPlanet.productionSlider > 0 &&
    !deferBuildOrder;
  const wholeBuildTime = Math.floor(
    (selectedPlanet?.troopAccumulator ?? 0) + selectedPlanetLiveOutput.troops,
  );
  const selectedRoundNumber = gameState?.roundNumber ?? -1;
  const selectedPlanetCommittedBuildings = useMemo(
    () =>
      selectedPlanet?.buildings.filter(
        (building) => building.builtOnRound < selectedRoundNumber,
      ).length ?? 0,
    [selectedPlanet, selectedRoundNumber],
  );
  const selectedPlanetQueuedBuildsThisRound = useMemo(
    () =>
      selectedPlanet?.buildings.filter(
        (building) => building.builtOnRound === selectedRoundNumber,
      ).length ?? 0,
    [selectedPlanet, selectedRoundNumber],
  );
  const availableSlots = useMemo(() => {
    if (selectedPlanet === undefined) {
      return 0;
    }
    return (
      selectedPlanet.buildingSlots -
      selectedPlanetCommittedBuildings -
      selectedPlanetQueuedBuildsThisRound
    );
  }, [
    selectedPlanet,
    selectedPlanetCommittedBuildings,
    selectedPlanetQueuedBuildsThisRound,
  ]);
  const noBuildSlotsRemaining = availableSlots <= 0;
  const currentResearchThreshold = humanPlayer
    ? researchThreshold(humanPlayer.techLevel)
    : researchThreshold(0);
  const activeResearchLabCount =
    gameState && localHumanPlayerId !== undefined
      ? gameState.map.planets.reduce((count, planet) => {
          if (planet.owner !== localHumanPlayerId) {
            return count;
          }
          return (
            count +
            planet.buildings.filter(
              (building) =>
                building.type === 'researchLab' && building.builtOnRound < gameState.roundNumber,
            ).length
          );
        }, 0)
      : 0;
  const researchPointsPerTurn =
    gameState && localHumanPlayerId !== undefined
      ? gameState.map.planets.reduce((total, planet) => {
          if (planet.owner !== localHumanPlayerId) {
            return total;
          }
          const labs = planet.buildings.filter(
            (building) =>
              building.type === 'researchLab' && building.builtOnRound < gameState.roundNumber,
          ).length;
          return (
            total + labs * RESEARCH_LAB_POINTS_PER_TURN * planetOutputMultiplier(planet)
          );
        }, 0)
      : 0;
  const projectedTurnsToNextLevel =
    humanPlayer && humanPlayer.techLevel >= MAX_TECH_LEVEL
      ? null
      : researchPointsPerTurn === 0
        ? '∞'
        : String(
            Math.ceil(
              Math.max(0, currentResearchThreshold - (humanPlayer?.researchPoints ?? 0)) /
                researchPointsPerTurn,
            ),
          );
  const perTurnPreview =
    gameState && localHumanPlayerId !== undefined
      ? previewPlayerProduction(
          gameState.map,
          localHumanPlayerId,
          gameState.roundNumber,
          gameState.gameType,
        )
      : { troops: 0, builders: 0, gold: 0, research: 0 };

  const currentRound = gameState?.roundNumber ?? 0;

  const buildDisplayEntries = useMemo((): BuildDisplayEntry[] => {
    if (gameState === null || localHumanPlayerId === undefined) {
      return [];
    }
    const entries: BuildDisplayEntry[] = [];
    for (const planet of gameState.map.planets) {
      if (planet.owner !== localHumanPlayerId) {
        continue;
      }
      for (let buildingIndex = 0; buildingIndex < planet.buildings.length; buildingIndex++) {
        const building = planet.buildings[buildingIndex];
        if (building.builtOnRound === currentRound) {
          entries.push({
            planetId: planet.id,
            buildingType: building.type,
            buildingIndex,
          });
        }
      }
    }
    return entries;
  }, [gameState, localHumanPlayerId, currentRound]);

  const buildDisplayGroups = useMemo((): BuildDisplayGroup[] => {
    const groupMap = new Map<string, BuildDisplayGroup>();
    for (const entry of buildDisplayEntries) {
      const key = `${entry.planetId}:${entry.buildingType}`;
      let group = groupMap.get(key);
      if (group === undefined) {
        group = {
          planetId: entry.planetId,
          buildingType: entry.buildingType,
          buildingIndices: [],
        };
        groupMap.set(key, group);
      }
      group.buildingIndices.push(entry.buildingIndex);
    }
    return Array.from(groupMap.values());
  }, [buildDisplayEntries]);

  const headerMenuBadgeCount = useMemo(() => {
    const unread = asyncGameId != null ? unreadMessageCount : 0;
    return pendingRequestCount + unread;
  }, [asyncGameId, pendingRequestCount, unreadMessageCount]);

  const headerMenuBadgeLabel = useMemo(() => {
    if (headerMenuBadgeCount > 9) {
      return '9+';
    }
    return String(headerMenuBadgeCount);
  }, [headerMenuBadgeCount]);

  useFocusEffect(
    useCallback(() => {
      void (async () => {
        try {
          const requests = await getFriendRequests();
          setPendingRequestCount(requests.length);
        } catch {
          setPendingRequestCount(0);
        }
      })();
    }, []),
  );

  const handleMessagesRead = useCallback(() => {
    unreadFetchGeneration.current += 1;
    setUnreadMessageCount(0);
  }, []);

  useEffect(() => {
    if (asyncGameId == null) {
      setUnreadMessageCount(0);
      return;
    }

    // Opening chat marks the thread read. Skip the count fetch until it closes
    // so a response that left before the read cursor moved cannot restore the badge.
    if (showConversationModal) {
      return;
    }

    const generationAtStart = unreadFetchGeneration.current;
    let cancelled = false;
    void (async () => {
      try {
        const detail = await getGame(asyncGameId);
        if (!cancelled && unreadFetchGeneration.current === generationAtStart) {
          setUnreadMessageCount(detail.unreadMessageCount);
        }
      } catch {
        if (!cancelled && unreadFetchGeneration.current === generationAtStart) {
          setUnreadMessageCount(0);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [asyncGameId, showConversationModal]);

  const queuedOrderCount = useMemo(() => {
    const fleetCount = queuedOrders.filter((order) => !isBuildOrder(order)).length;
    const buildsInQueue = queuedOrders.filter(isBuildOrder).length;
    const buildCount =
      buildsInQueue > 0 ? buildsInQueue : buildDisplayEntries.length;
    return fleetCount + buildCount;
  }, [queuedOrders, buildDisplayEntries]);

  const queuedModalItems = useMemo(() => {
    type ModalItem =
      | { kind: 'fleet'; order: PendingFleet; queueIndex: number }
      | { kind: 'build'; group: BuildDisplayGroup };

    const items: ModalItem[] = [];
    const addedGroupKeys = new Set<string>();
    let buildEntryIndex = 0;

    const addGroupForEntry = (entry: BuildDisplayEntry) => {
      const key = `${entry.planetId}:${entry.buildingType}`;
      if (addedGroupKeys.has(key)) {
        return;
      }
      const group = buildDisplayGroups.find(
        (g) => g.planetId === entry.planetId && g.buildingType === entry.buildingType,
      );
      if (group !== undefined) {
        items.push({ kind: 'build', group });
        addedGroupKeys.add(key);
      }
    };

    for (let queueIndex = 0; queueIndex < queuedOrders.length; queueIndex++) {
      const order = queuedOrders[queueIndex];
      if (isBuildOrder(order)) {
        const entry = buildDisplayEntries[buildEntryIndex];
        if (entry !== undefined) {
          addGroupForEntry(entry);
          buildEntryIndex++;
        }
      } else {
        items.push({ kind: 'fleet', order, queueIndex });
      }
    }

    for (; buildEntryIndex < buildDisplayEntries.length; buildEntryIndex++) {
      addGroupForEntry(buildDisplayEntries[buildEntryIndex]);
    }

    return items;
  }, [queuedOrders, buildDisplayEntries, buildDisplayGroups]);

  const observerEconomyModalRows = useMemo(() => {
    if (!showingAiObserver || pendingAiTurnInput === null || gameState === null) {
      return [] as { key: string; label: string }[];
    }
    const rows: { key: string; label: string }[] = [];
    for (const action of pendingAiTurnInput.actions) {
      if (action.type === 'BUILD') {
        const planetName =
          gameState.map.planets.find((p) => p.id === action.planetId)?.name ?? action.planetId;
        const label = buildTypeLabel(action.buildingType);
        rows.push({
          key: `ai-build-${action.planetId}-${action.buildingType}-${rows.length}`,
          label: `Build ${label} on ${planetName}`,
        });
      } else if (action.type === 'SET_PRODUCTION_SLIDER') {
        const planetName =
          gameState.map.planets.find((p) => p.id === action.planetId)?.name ?? action.planetId;
        rows.push({
          key: `ai-slider-${action.planetId}-${rows.length}`,
          label: `${planetName}: ${Math.round(action.value * 100)}% troops`,
        });
      }
    }
    return rows;
  }, [showingAiObserver, pendingAiTurnInput, gameState]);

  const queuedShipsPerPlanet = useMemo(() => {
    const map: Record<string, number> = {};
    for (const order of queuedOrders) {
      if (isBuildOrder(order) || !isLaunchOrder(order)) {
        continue;
      }
      map[order.fromPlanetId] = (map[order.fromPlanetId] ?? 0) + order.shipCount;
    }
    return map;
  }, [queuedOrders]);
  const queuedBuildersPerPlanet = useMemo(() => {
    const map: Record<string, number> = {};
    for (const order of queuedOrders) {
      if (isBuildOrder(order) || !isLaunchOrder(order)) {
        continue;
      }
      map[order.fromPlanetId] = (map[order.fromPlanetId] ?? 0) + (order.builderCount ?? 0);
    }
    return map;
  }, [queuedOrders]);

  const shipsAlreadyQueued = queuedOrders
    .filter(
      (o, i) =>
        !isBuildOrder(o) &&
        isLaunchOrder(o) &&
        o.fromPlanetId === pendingFleet?.fromPlanetId &&
        i !== editingOrderIndex,
    )
    .reduce((sum, order) => sum + order.shipCount, 0);
  const buildersAlreadyQueued = queuedOrders
    .filter(
      (order, index) =>
        !isBuildOrder(order) &&
        isLaunchOrder(order) &&
        order.fromPlanetId === pendingFleet?.fromPlanetId &&
        index !== editingOrderIndex,
    )
    .reduce((sum, order) => sum + (order.builderCount ?? 0), 0);
  const modalMaxShips =
    pendingFleet?.splitFleetId !== undefined && pendingOriginPlanet !== undefined
      ? pendingOriginPlanet.shipCount
      : pendingOriginPlanet !== undefined
        ? Math.max(0, pendingOriginPlanet.shipCount - shipsAlreadyQueued)
        : 0;
  const modalMaxBuilders =
    pendingFleet?.splitFleetId !== undefined && pendingOriginPlanet !== undefined
      ? pendingOriginPlanet.builderCount ?? 0
      : pendingOriginPlanet !== undefined
        ? Math.max(0, (pendingOriginPlanet.builderCount ?? 0) - buildersAlreadyQueued)
        : 0;

  useEffect(() => {
    if (pendingFleet === null) {
      setIsEditingFleetShipCount(false);
      setFleetShipCountDraft('');
      setSchedulePanelOpen(false);
      setIsEditingScheduleAmount(false);
      setScheduleAmountDraft('');
      setHasTouchedCurrentShipCount(false);
      return;
    }
    setHasTouchedCurrentShipCount(false);
    if (existingScheduleForPending !== undefined) {
      setSchedulePanelOpen(false);
      setScheduleAmount(existingScheduleForPending.amount);
    } else {
      setSchedulePanelOpen(false);
      setScheduleAmount(pendingFleet.shipCount < 1 ? 1 : pendingFleet.shipCount);
    }
    setIsEditingScheduleAmount(false);
    setScheduleAmountDraft('');
  }, [pendingFleet?.fromPlanetId, pendingFleet?.toPlanetId, existingScheduleForPending?.id]);

  useEffect(() => {
    if (isEditingScheduleAmount) {
      scheduleAmountInputRef.current?.focus();
    }
  }, [isEditingScheduleAmount]);

  useEffect(() => {
    if (isEditingFleetShipCount) {
      fleetShipCountInputRef.current?.focus();
    }
  }, [isEditingFleetShipCount]);

  const applyFleetShipCountFromDraft = useCallback(() => {
    if (pendingFleet === null) {
      setIsEditingFleetShipCount(false);
      setFleetShipCountDraft('');
      return;
    }
    const shipCount = parseFleetShipCountFromDraft(
      fleetShipCountDraft,
      modalMaxShips,
      pendingFleet.shipCount,
    );
    setHasTouchedCurrentShipCount(true);
    setPendingFleet({ ...pendingFleet, shipCount });
    setIsEditingFleetShipCount(false);
    setFleetShipCountDraft('');
  }, [pendingFleet, fleetShipCountDraft, modalMaxShips, setPendingFleet]);

  const currentCountFromSchedule = useCallback(
    (amount: number | 'all'): number => {
      if (amount === 'all') {
        return modalMaxShips;
      }
      return Math.min(modalMaxShips, Math.max(0, amount));
    },
    [modalMaxShips],
  );

  const applyScheduleAmountChange = useCallback(
    (next: number | 'all') => {
      setScheduleAmount(next);
      if (!hasTouchedCurrentShipCount && pendingFleet !== null) {
        setPendingFleet({
          ...pendingFleet,
          shipCount: currentCountFromSchedule(next),
        });
      }
    },
    [
      currentCountFromSchedule,
      hasTouchedCurrentShipCount,
      pendingFleet,
      setPendingFleet,
    ],
  );

  const applyScheduleAmountFromDraft = useCallback(() => {
    const fallback = scheduleAmount === 'all' ? 1 : scheduleAmount;
    const next = parseScheduleAmountFromDraft(scheduleAmountDraft, fallback);
    applyScheduleAmountChange(next);
    setIsEditingScheduleAmount(false);
    setScheduleAmountDraft('');
  }, [applyScheduleAmountChange, scheduleAmount, scheduleAmountDraft]);

  const handleSaveSchedule = () => {
    if (pendingFleet === null) {
      return;
    }
    let amount: number | 'all' = scheduleAmount;
    if (isEditingScheduleAmount && amount !== 'all') {
      amount = parseScheduleAmountFromDraft(scheduleAmountDraft, amount);
    }
    if (isEditingScheduleAmount) {
      applyScheduleAmountChange(amount);
      setIsEditingScheduleAmount(false);
      setScheduleAmountDraft('');
    }
    upsertScheduledMovement(
      pendingFleet.fromPlanetId,
      pendingFleet.toPlanetId,
      amount,
      pendingFleet.stops,
    );
    setSchedulePanelOpen(false);
  };

  const toggleSchedulePanel = () => {
    if (schedulePanelOpen) {
      setSchedulePanelOpen(false);
      setIsEditingScheduleAmount(false);
      setScheduleAmountDraft('');
      return;
    }
    setSchedulePanelOpen(true);
    if (existingScheduleForPending === undefined && pendingFleet !== null) {
      setScheduleAmount(pendingFleet.shipCount < 1 ? 1 : pendingFleet.shipCount);
    }
  };

  const resolvedFleetShipCount =
    pendingFleet === null
      ? 0
      : isEditingFleetShipCount
        ? parseFleetShipCountFromDraft(
            fleetShipCountDraft,
            modalMaxShips,
            pendingFleet.shipCount,
          )
        : pendingFleet.shipCount;

  const scale = useSharedValue(DEFAULT_MAP_SCALE);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const savedScale = useSharedValue(DEFAULT_MAP_SCALE);
  const savedTranslateX = useSharedValue(0);
  const savedTranslateY = useSharedValue(0);
  const pinchFocalX = useSharedValue(0);
  const pinchFocalY = useSharedValue(0);
  const pinchStartScale = useSharedValue(1);
  const pinchStartTranslateX = useSharedValue(0);
  const pinchStartTranslateY = useSharedValue(0);
  // isPinching blocks the pan gesture while a pinch is in progress, preventing
  // the two gestures from fighting over translateX and causing viewport jumps.
  const isPinching = useSharedValue(false);
  // Delta-based pan tracking: pan moves by the increment since the last frame
  // rather than accumulating from a fixed onStart baseline. This means the pan
  // self-corrects after a pinch modifies translateX without needing an explicit
  // baseline resync.
  const panPrevTranslationX = useSharedValue(0);
  const panPrevTranslationY = useSharedValue(0);
  const viewportWidth = useSharedValue(0);
  const viewportHeight = useSharedValue(0);
  const mapWidthSV = useSharedValue(1);
  const mapHeightSV = useSharedValue(1);
  const isFleetDragging = useSharedValue(false);
  // True while a redirect or extra path point is waiting for the next drag,
  // so that drag moves the route instead of the map.
  const isPathExtending = useSharedValue(false);
  useEffect(() => {
    isPathExtending.value = pathDraft?.extending === true;
  }, [isPathExtending, pathDraft]);
  const ownFleetDragMarkers = useSharedValue<{ x: number; y: number }[]>([]);
  useEffect(() => {
    if (
      gameState === null ||
      localHumanPlayerId === undefined ||
      gameState.status !== 'active' ||
      gameState.currentPlayerId !== localHumanPlayerId ||
      !flexibleMovementEnabled(gameState.flexibleMovement, gameState.gameType)
    ) {
      ownFleetDragMarkers.value = [];
      return;
    }
    const markers: { x: number; y: number }[] = [];
    for (const fleet of gameState.fleets) {
      if (fleet.ownerId !== localHumanPlayerId) {
        continue;
      }
      const click = fleetMapPosition(fleet, gameState.map.planets);
      if (click === null) {
        continue;
      }
      markers.push(clickToPixel(click));
    }
    ownFleetDragMarkers.value = markers;
  }, [gameState, localHumanPlayerId, ownFleetDragMarkers]);

  // Box-select shared values (accessible from gesture worklets)
  const isScrollModeSV = useSharedValue(false);
  const isBoxSelectModeSV = useSharedValue(false);
  // true only while the finger is actively drawing the selection rectangle
  const isBoxSelecting = useSharedValue(false);
  // true once the box is released and we're waiting for a destination tap
  const isBoxSelectAwaitingDestSV = useSharedValue(false);
  const boxSelectStartX = useSharedValue(0);
  const boxSelectStartY = useSharedValue(0);

  const measureMapArea = useCallback(() => {
    mapAreaRef.current?.measureInWindow((x, y) => {
      mapAreaWindowRef.current = { x, y };
    });
  }, []);

  const absoluteToMapLocal = useCallback((absoluteX: number, absoluteY: number) => {
    const { x: winX, y: winY } = mapAreaWindowRef.current;
    return { x: absoluteX - winX, y: absoluteY - winY };
  }, []);

  useEffect(() => {
    if (!outOfRangeMessage) {
      return;
    }
    const timer = setTimeout(() => setOutOfRangeMessage(false), 1500);
    return () => clearTimeout(timer);
  }, [outOfRangeMessage]);

  useEffect(() => {
    if (!boxSelectTooFarWarning) {
      return;
    }
    const timer = setTimeout(() => setBoxSelectTooFarWarning(false), 2000);
    return () => clearTimeout(timer);
  }, [boxSelectTooFarWarning]);

  useEffect(() => {
    if (buildError === null) {
      return;
    }
    const timer = setTimeout(() => setBuildError(null), 2000);
    return () => clearTimeout(timer);
  }, [buildError]);

  useEffect(() => {
    if (selectedPlanetId === null) {
      setBuildError(null);
    }
  }, [selectedPlanetId]);

  useLayoutEffect(() => {
    if (Platform.OS !== 'web') {
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) {
        return;
      }
      primaryPointerDownCountRef.current += 1;
    };
    const onPointerUp = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) {
        return;
      }
      primaryPointerDownCountRef.current = Math.max(0, primaryPointerDownCountRef.current - 1);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);
    };
  }, []);

  useLayoutEffect(() => {
    if (Platform.OS !== 'web') {
      return;
    }
    if (selectedPlanetId === null) {
      planetModalPressLockedRef.current = false;
      setPlanetModalArmed(false);
      return;
    }

    // Map taps open this modal from pointerup, and React commits it before the
    // browser dispatches the matching click. Swallow that click so a button
    // mounted under the cursor cannot activate, then accept the next press on
    // the following task — no artificial delay.
    planetModalPressLockedRef.current = true;
    let released = false;
    let releaseTimer: ReturnType<typeof setTimeout> | null = null;
    let removePointerEnd = () => {};

    const swallowOpeningClick = (event: Event) => {
      if (!planetModalPressLockedRef.current) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };

    const release = () => {
      if (released) {
        return;
      }
      released = true;
      if (releaseTimer !== null) {
        clearTimeout(releaseTimer);
      }
      removePointerEnd();
      window.removeEventListener('click', swallowOpeningClick, true);
      planetModalPressLockedRef.current = false;
    };

    window.addEventListener('click', swallowOpeningClick, true);

    const releaseAfterOpeningClick = () => {
      // click is dispatched in this task, after pointerup/mouseup and before timers.
      releaseTimer = setTimeout(() => {
        release();
        setPlanetModalArmed(true);
      }, 0);
    };

    if (primaryPointerDownCountRef.current > 0) {
      const onPointerEnd = () => {
        removePointerEnd();
        releaseAfterOpeningClick();
      };
      window.addEventListener('pointerup', onPointerEnd, true);
      window.addEventListener('mouseup', onPointerEnd, true);
      window.addEventListener('pointercancel', onPointerEnd, true);
      removePointerEnd = () => {
        window.removeEventListener('pointerup', onPointerEnd, true);
        window.removeEventListener('mouseup', onPointerEnd, true);
        window.removeEventListener('pointercancel', onPointerEnd, true);
      };
    } else {
      releaseAfterOpeningClick();
    }

    return release;
  }, [selectedPlanetId]);

  useLayoutEffect(() => {
    if (spaceBuildFleetId === null) {
      spaceBuildModalPressLockedRef.current = false;
      setSpaceBuildModalArmed(Platform.OS !== 'web');
      return;
    }

    spaceBuildModalPressLockedRef.current = true;
    if (Platform.OS !== 'web') {
      const releaseTimer = setTimeout(() => {
        spaceBuildModalPressLockedRef.current = false;
        setSpaceBuildModalArmed(true);
      }, 350);
      return () => clearTimeout(releaseTimer);
    }

    let released = false;
    let releaseTimer: ReturnType<typeof setTimeout> | null = null;
    let removePointerEnd = () => {};

    const swallowOpeningClick = (event: Event) => {
      if (!spaceBuildModalPressLockedRef.current) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };

    const release = () => {
      if (released) {
        return;
      }
      released = true;
      if (releaseTimer !== null) {
        clearTimeout(releaseTimer);
      }
      removePointerEnd();
      window.removeEventListener('click', swallowOpeningClick, true);
      spaceBuildModalPressLockedRef.current = false;
    };

    window.addEventListener('click', swallowOpeningClick, true);

    const releaseAfterOpeningClick = () => {
      releaseTimer = setTimeout(() => {
        release();
        setSpaceBuildModalArmed(true);
      }, 0);
    };

    if (primaryPointerDownCountRef.current > 0) {
      const onPointerEnd = () => {
        removePointerEnd();
        releaseAfterOpeningClick();
      };
      window.addEventListener('pointerup', onPointerEnd, true);
      window.addEventListener('mouseup', onPointerEnd, true);
      window.addEventListener('pointercancel', onPointerEnd, true);
      removePointerEnd = () => {
        window.removeEventListener('pointerup', onPointerEnd, true);
        window.removeEventListener('mouseup', onPointerEnd, true);
        window.removeEventListener('pointercancel', onPointerEnd, true);
      };
    } else {
      releaseAfterOpeningClick();
    }

    return release;
  }, [spaceBuildFleetId]);

  useLayoutEffect(() => {
    if (structureTooltipOpenKey === null) {
      structureTooltipPressLockedRef.current = false;
      setStructureTooltipArmed(Platform.OS !== 'web');
      return;
    }

    structureTooltipPressLockedRef.current = true;
    setStructureTooltipArmed(false);
    if (Platform.OS !== 'web') {
      const releaseTimer = setTimeout(() => {
        structureTooltipPressLockedRef.current = false;
        setStructureTooltipArmed(true);
      }, 350);
      return () => clearTimeout(releaseTimer);
    }

    let released = false;
    let releaseTimer: ReturnType<typeof setTimeout> | null = null;
    let removePointerEnd = () => {};

    const swallowOpeningClick = (event: Event) => {
      if (!structureTooltipPressLockedRef.current) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };

    const release = () => {
      if (released) {
        return;
      }
      released = true;
      if (releaseTimer !== null) {
        clearTimeout(releaseTimer);
      }
      removePointerEnd();
      window.removeEventListener('click', swallowOpeningClick, true);
      structureTooltipPressLockedRef.current = false;
    };

    window.addEventListener('click', swallowOpeningClick, true);

    const releaseAfterOpeningClick = () => {
      releaseTimer = setTimeout(() => {
        release();
        setStructureTooltipArmed(true);
      }, 0);
    };

    if (primaryPointerDownCountRef.current > 0) {
      const onPointerEnd = () => {
        removePointerEnd();
        releaseAfterOpeningClick();
      };
      window.addEventListener('pointerup', onPointerEnd, true);
      window.addEventListener('mouseup', onPointerEnd, true);
      window.addEventListener('pointercancel', onPointerEnd, true);
      removePointerEnd = () => {
        window.removeEventListener('pointerup', onPointerEnd, true);
        window.removeEventListener('mouseup', onPointerEnd, true);
        window.removeEventListener('pointercancel', onPointerEnd, true);
      };
    } else {
      releaseAfterOpeningClick();
    }

    return release;
  }, [structureTooltipOpenKey]);

  useEffect(() => {
    if (gameState === null) {
      return;
    }
    mapWidthSV.value = gameState.map.width * CELL_SIZE;
    mapHeightSV.value = gameState.map.height * CELL_SIZE;
  }, [gameState?.map.width, gameState?.map.height]);

  const applyMapTransform = useCallback(
    (targetScale: number, targetTx: number, targetTy: number) => {
      runOnUI(
        (snapScale: number, snapTx: number, snapTy: number) => {
          'worklet';
          scale.value = snapScale;
          translateX.value = snapTx;
          translateY.value = snapTy;
          savedScale.value = snapScale;
          savedTranslateX.value = snapTx;
          savedTranslateY.value = snapTy;
        },
      )(targetScale, targetTx, targetTy);
    },
    [scale, translateX, translateY, savedScale, savedTranslateX, savedTranslateY],
  );

  const animateMapToSnap = useCallback(
    (homePlanet: Planet) => {
      if (gameState === null) {
        return;
      }
      const viewW = viewportWidth.value;
      const viewH = viewportHeight.value;
      if (viewW <= 0 || viewH <= 0) {
        return;
      }
      const mapPixelWidth = gameState.map.width * CELL_SIZE;
      const mapPixelHeight = gameState.map.height * CELL_SIZE;
      const { scale: targetScale, translateX: targetTx, translateY: targetTy } =
        snapToHomePlanet(homePlanet, viewW, viewH, mapPixelWidth, mapPixelHeight);
      applyMapTransform(targetScale, targetTx, targetTy);
    },
    [applyMapTransform, gameState, viewportWidth, viewportHeight],
  );

  const animateMapToDefaultZoom = useCallback(() => {
    if (gameState === null) {
      return;
    }
    const viewW = viewportWidth.value;
    const viewH = viewportHeight.value;
    if (viewW <= 0 || viewH <= 0) {
      return;
    }
    const mapPixelWidth = gameState.map.width * CELL_SIZE;
    const mapPixelHeight = gameState.map.height * CELL_SIZE;
    const { scale: targetScale, translateX: targetTx, translateY: targetTy } =
      snapToDefaultZoom(viewW, viewH, mapPixelWidth, mapPixelHeight);
    applyMapTransform(targetScale, targetTx, targetTy);
  }, [applyMapTransform, gameState, viewportWidth, viewportHeight]);

  const snapToLocalHumanHomePlanet = useCallback(() => {
    if (gameState === null || localHumanPlayerId === undefined) {
      return;
    }
    const player = gameState.players.find((p) => p.id === localHumanPlayerId);
    if (player === undefined) {
      return;
    }
    const homePlanet = gameState.map.planets.find((p) => p.id === player.homePlanetId);
    if (homePlanet === undefined) {
      return;
    }
    animateMapToSnap(homePlanet);
  }, [animateMapToSnap, gameState, localHumanPlayerId]);

  useEffect(() => {
    if (
      gameState === null ||
      localHumanPlayerId === undefined ||
      activeGameId === null ||
      mapViewportSize.width <= 0 ||
      mapViewportSize.height <= 0
    ) {
      return;
    }
    if (initialSnapGameIdRef.current === activeGameId) {
      return;
    }
    initialSnapGameIdRef.current = activeGameId;
    snapToLocalHumanHomePlanet();
  }, [
    activeGameId,
    gameState,
    localHumanPlayerId,
    mapViewportSize.height,
    mapViewportSize.width,
    snapToLocalHumanHomePlanet,
  ]);

  useEffect(() => {
    const wasShowing = prevShowingLockScreenRef.current;
    prevShowingLockScreenRef.current = showingLockScreen;
    if (!wasShowing || showingLockScreen) {
      return;
    }
    if (mapViewportSize.width <= 0 || mapViewportSize.height <= 0) {
      return;
    }
    snapToLocalHumanHomePlanet();
  }, [
    mapViewportSize.height,
    mapViewportSize.width,
    showingLockScreen,
    snapToLocalHumanHomePlanet,
  ]);

  useEffect(() => {
    if (showConversationModal) {
      animateMapToDefaultZoom();
    }
  }, [showConversationModal, animateMapToDefaultZoom]);

  const pinch = Gesture.Pinch()
    .onStart((event) => {
      isPinching.value = true;
      pinchFocalX.value = event.focalX;
      pinchFocalY.value = event.focalY;
      pinchStartScale.value = scale.value;
      pinchStartTranslateX.value = translateX.value;
      pinchStartTranslateY.value = translateY.value;
    })
    .onUpdate((event) => {
      const newScale = Math.min(4, Math.max(0.4, pinchStartScale.value * event.scale));
      const fx = pinchFocalX.value;
      const fy = pinchFocalY.value;
      // Correct focal-point formula: map point under the focal stays fixed.
      // screen = mapCoord * scale + translate  →  translate = screen - mapCoord * scale
      // mapCoord = (focalX - startTx) / startScale  (focal in map space at gesture start)
      const newTx =
        fx - (fx - pinchStartTranslateX.value) * (newScale / pinchStartScale.value);
      const newTy =
        fy - (fy - pinchStartTranslateY.value) * (newScale / pinchStartScale.value);
      // Do NOT clamp here. Clamping every frame fights the focal-point formula
      // at map edges, creating the "wall" where zooming near an edge jumps the
      // viewport away. Clamp once when the gesture ends instead.
      scale.value = newScale;
      translateX.value = newTx;
      translateY.value = newTy;
    })
    .onEnd(() => {
      isPinching.value = false;
      const clamped = clampTranslation(
        translateX.value,
        translateY.value,
        scale.value,
        mapWidthSV.value,
        mapHeightSV.value,
        viewportWidth.value,
        viewportHeight.value,
      );
      translateX.value = clamped.x;
      translateY.value = clamped.y;
      savedScale.value = scale.value;
      savedTranslateX.value = clamped.x;
      savedTranslateY.value = clamped.y;
    });

  const pointerHitsOwnFleet = (localX: number, localY: number) => {
    'worklet';
    const markers = ownFleetDragMarkers.value;
    if (markers.length === 0) {
      return false;
    }
    const mapX = (localX - translateX.value) / scale.value;
    const mapY = (localY - translateY.value) / scale.value;
    const radiusSq = FLEET_HIT_RADIUS * FLEET_HIT_RADIUS;
    for (let index = 0; index < markers.length; index += 1) {
      const marker = markers[index];
      const dx = mapX - marker.x;
      const dy = mapY - marker.y;
      if (dx * dx + dy * dy <= radiusSq) {
        return true;
      }
    }
    return false;
  };

  const pan = Gesture.Pan()
    .minDistance(8)
    .onStart(() => {
      panPrevTranslationX.value = 0;
      panPrevTranslationY.value = 0;
    })
    .onUpdate((event) => {
      // Compute the delta since the last handled frame so the pan is
      // self-correcting after a pinch changes translateX mid-gesture.
      const dtx = event.translationX - panPrevTranslationX.value;
      const dty = event.translationY - panPrevTranslationY.value;
      panPrevTranslationX.value = event.translationX;
      panPrevTranslationY.value = event.translationY;
      // Bail out without writing translateX while a fleet drag, pinch, or
      // box-select draw is active. Scroll mode always pans, even over fleets.
      if (!isScrollModeSV.value) {
        if (
          isFleetDragging.value ||
          isPathExtending.value ||
          isPinching.value ||
          isBoxSelecting.value ||
          pointerHitsOwnFleet(event.x - event.translationX, event.y - event.translationY)
        ) {
          if (pointerHitsOwnFleet(event.x - event.translationX, event.y - event.translationY)) {
            isFleetDragging.value = true;
          }
          return;
        }
      } else if (isPinching.value) {
        return;
      }
      const clamped = clampTranslation(
        translateX.value + dtx,
        translateY.value + dty,
        scale.value,
        mapWidthSV.value,
        mapHeightSV.value,
        viewportWidth.value,
        viewportHeight.value,
      );
      translateX.value = clamped.x;
      translateY.value = clamped.y;
    })
    .onEnd(() => {
      if (isFleetDragging.value) {
        return;
      }
      savedTranslateX.value = translateX.value;
      savedTranslateY.value = translateY.value;
    });

  const animatedStyle = useAnimatedStyle(() => ({
    // Keep logical map transform as: screen = map * scale + translate.
    // We explicitly compensate for default center-based scaling so this
    // holds regardless of transformOrigin support.
    transform: [
      {
        translateX:
          translateX.value + (mapWidthSV.value * (scale.value - 1)) / 2,
      },
      {
        translateY:
          translateY.value + (mapHeightSV.value * (scale.value - 1)) / 2,
      },
      { scale: scale.value },
    ],
  }), [translateX, translateY, mapWidthSV, mapHeightSV, scale]);

  const starfieldAnimatedStyle = useAnimatedStyle(() => ({
    transform: [
      {
        translateX:
          translateX.value * STAR_PARALLAX_FACTOR +
          (mapWidthSV.value * (scale.value - 1)) / 2,
      },
      {
        translateY:
          translateY.value * STAR_PARALLAX_FACTOR +
          (mapHeightSV.value * (scale.value - 1)) / 2,
      },
      { scale: scale.value },
    ],
  }), [translateX, translateY, mapWidthSV, mapHeightSV, scale]);

  const cancelDrag = useCallback(() => {
    fleetDragActivatedRef.current = false;
    directFleetDragRef.current = false;
    fleetDragOriginPlanetRef.current = null;
    pathExtendFromRef.current = null;
    dragHoverPlanetIdRef.current = null;
    setDragOriginPlanetId(null);
    setPathLineFrom(null);
    setDragHoverPlanetId(null);
    setDragFingerLocal(null);
    setDragDistanceLabel(null);
    runOnUI(() => {
      'worklet';
      isFleetDragging.value = false;
    })();
  }, []);

  const exitBoxSelect = useCallback(() => {
    setBoxSelectMode(false);
    setShowBoxSelectMenu(false);
    setBoxSelectPhase('idle');
    setBoxSelectRect(null);
    setBoxSelectedPlanetIds([]);
    runOnUI(() => {
      'worklet';
      isBoxSelectModeSV.value = false;
      isBoxSelecting.value = false;
      isBoxSelectAwaitingDestSV.value = false;
    })();
  }, [isBoxSelectModeSV, isBoxSelecting, isBoxSelectAwaitingDestSV]);

  const setScrollModeEnabled = useCallback(
    (enabled: boolean) => {
      setScrollMode(enabled);
      runOnUI(() => {
        'worklet';
        isScrollModeSV.value = enabled;
      })();
      if (enabled) {
        exitBoxSelect();
        cancelDrag();
        pathDraftRef.current = null;
        setPathDraft(null);
        setPathLineFrom(null);
        setFleetTooltip(null);
        setStructureTooltip(null);
        dismissPlanetDetail();
      }
    },
    [cancelDrag, dismissPlanetDetail, exitBoxSelect, isScrollModeSV],
  );

  // Game screen is reused across matches (`getId={() => 'game'}`). Clear local
  // gesture/UI state whenever the active match changes so a prior box-select,
  // path draft, or drag cannot swallow taps on the new map.
  const prevInteractionGameIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeGameId === null) {
      prevInteractionGameIdRef.current = null;
      return;
    }
    if (prevInteractionGameIdRef.current === activeGameId) {
      return;
    }
    prevInteractionGameIdRef.current = activeGameId;
    setScrollModeEnabled(false);
    exitBoxSelect();
    cancelDrag();
    pathDraftRef.current = null;
    pathExtendFromRef.current = null;
    setPathDraft(null);
    setPathLineFrom(null);
    setFleetTooltip(null);
    setStructureTooltip(null);
    setPinnedTurretRangeId(null);
    setPlanetBattleReportName(null);
    setSpaceBuildFleetId(null);
    setSpaceBuildError(null);
    setShowHeaderMenu(false);
    setShowQueuedModal(false);
    setShowBoxSelectMenu(false);
    setPendingFleet(null);
    setEditingOrderIndex(null);
    setOutOfRangeMessage(false);
  }, [activeGameId, cancelDrag, exitBoxSelect, setPendingFleet, setScrollModeEnabled]);

  const clearBoxSelection = useCallback(() => {
    setBoxSelectPhase('idle');
    setBoxSelectRect(null);
    setBoxSelectedPlanetIds([]);
    runOnUI(() => {
      'worklet';
      isBoxSelecting.value = false;
      isBoxSelectAwaitingDestSV.value = false;
    })();
  }, [isBoxSelecting, isBoxSelectAwaitingDestSV]);

  const enterBoxSelectAction = useCallback(
    (action: BoxSelectAction) => {
      setBoxSelectAction(action);
      setShowBoxSelectMenu(false);
      setBoxSelectMode(true);
      setBoxSelectPhase('idle');
      setBoxSelectRect(null);
      setBoxSelectedPlanetIds([]);
      runOnUI(() => {
        'worklet';
        isBoxSelectModeSV.value = true;
        isBoxSelecting.value = false;
        isBoxSelectAwaitingDestSV.value = false;
      })();
    },
    [isBoxSelectModeSV, isBoxSelecting, isBoxSelectAwaitingDestSV],
  );

  const handleBoxSelectEnd = useCallback(
    (x1: number, y1: number, x2: number, y2: number, s: number, tx: number, ty: number) => {
      if (isViewingFinishedGame) {
        return;
      }
      if (gameState === null || localHumanPlayerId === undefined) {
        setBoxSelectPhase('idle');
        setBoxSelectRect(null);
        return;
      }

      const mapCorner1 = screenToMapCoords(x1, y1, s, tx, ty);
      const mapCorner2 = screenToMapCoords(x2, y2, s, tx, ty);
      const mapLeft = Math.min(mapCorner1.x, mapCorner2.x);
      const mapRight = Math.max(mapCorner1.x, mapCorner2.x);
      const mapTop = Math.min(mapCorner1.y, mapCorner2.y);
      const mapBottom = Math.max(mapCorner1.y, mapCorner2.y);

      const selectedIds: string[] = [];
      for (const planet of gameState.map.planets) {
        if (planet.owner !== localHumanPlayerId) {
          continue;
        }
        const center = planetCenterPx(planet);
        if (
          center.x >= mapLeft &&
          center.x <= mapRight &&
          center.y >= mapTop &&
          center.y <= mapBottom
        ) {
          // Send still requires troops or a queued outbound. Schedule, cancel, and
          // the slider apply to every owned planet in the box, including empty ones
          // that may still have a standing order or a queued departure.
          if (boxSelectAction === 'send') {
            const hasQueuedOrder = queuedOrders.some(
              (o) => !isBuildOrder(o) && o.fromPlanetId === planet.id,
            );
            if (planet.shipCount <= 0 && (planet.builderCount ?? 0) <= 0 && !hasQueuedOrder) {
              continue;
            }
          }
          selectedIds.push(planet.id);
        }
      }

      setBoxSelectRect(null);

      if (selectedIds.length === 0) {
        setBoxSelectPhase('idle');
        return;
      }

      if (boxSelectAction === 'cancel_schedules') {
        cancelScheduledMovementsFromPlanets(selectedIds);
        clearBoxSelection();
        return;
      }

      if (boxSelectAction === 'cancel_departures') {
        cancelSchedulesAndDeparturesFromPlanets(selectedIds);
        clearBoxSelection();
        return;
      }

      if (boxSelectAction === 'slider') {
        let sum = 0;
        for (const planetId of selectedIds) {
          const planet = gameState.map.planets.find((p) => p.id === planetId);
          if (planet !== undefined) {
            sum += planet.productionSlider;
          }
        }
        setBoxSliderValue(sum / selectedIds.length);
        setBoxSelectedPlanetIds(selectedIds);
        setBoxSelectPhase('adjusting_slider');
        runOnUI(() => {
          'worklet';
          isBoxSelectAwaitingDestSV.value = true;
          isBoxSelecting.value = false;
        })();
        return;
      }

      setBoxSelectedPlanetIds(selectedIds);
      setBoxSelectPhase('awaiting_destination');
      runOnUI(() => {
        'worklet';
        isBoxSelectAwaitingDestSV.value = true;
        isBoxSelecting.value = false;
      })();
    },
    [
      gameState,
      isViewingFinishedGame,
      localHumanPlayerId,
      queuedOrders,
      boxSelectAction,
      cancelScheduledMovementsFromPlanets,
      cancelSchedulesAndDeparturesFromPlanets,
      clearBoxSelection,
      isBoxSelectAwaitingDestSV,
      isBoxSelecting,
    ],
  );

  const handleBoxSelectSend = useCallback(
    (destinationPlanetId: string) => {
      if (isViewingFinishedGame) {
        return;
      }
      if (gameState === null || humanPlayer === undefined || boxSelectedPlanetIds.length === 0) {
        clearBoxSelection();
        return;
      }

      const destPlanet = gameState.map.planets.find((p) => p.id === destinationPlanetId);
      const destStructure = (gameState.spaceStructures ?? []).find(
        (site) => site.id === destinationPlanetId,
      );
      const destPosition = destPlanet?.position ?? destStructure?.position;
      if (destPosition === undefined) {
        clearBoxSelection();
        return;
      }

      const range = effectiveRange(humanPlayer.techLevel);
      let someOutOfRange = false;

      // Collect all order indices to cancel from in-range selected planets
      const allIndicesToCancel: number[] = [];
      const planetsInRange: string[] = [];

      for (const planetId of boxSelectedPlanetIds) {
        if (planetId === destinationPlanetId) {
          continue;
        }
        const planet = gameState.map.planets.find((p) => p.id === planetId);
        if (planet === undefined) {
          continue;
        }
        if (!isInRange(planet.position, destPosition, range)) {
          someOutOfRange = true;
          continue;
        }
        planetsInRange.push(planetId);
        // Redirect any outbound already queued from this planet, including a
        // schedule's seeded send, so this turn moves the full garrison.
        queuedOrders.forEach((o, i) => {
          if (!isBuildOrder(o) && o.fromPlanetId === planetId) {
            allIndicesToCancel.push(i);
          }
        });
      }

      if (
        boxSelectAction === 'schedule' &&
        planetsInRange.length > 0 &&
        destPlanet !== undefined
      ) {
        scheduleSendAll(planetsInRange, destinationPlanetId);
      }

      // Cancel in descending index order so lower indices remain valid
      allIndicesToCancel.sort((a, b) => b - a);
      for (const idx of allIndicesToCancel) {
        cancelQueuedOrder(idx);
      }

      // Queue all available troops from each in-range planet to the destination
      for (const planetId of planetsInRange) {
        const planet = gameState.map.planets.find((p) => p.id === planetId);
        if (planet === undefined || (planet.shipCount <= 0 && (planet.builderCount ?? 0) <= 0)) {
          continue;
        }
        queueOrder({
          fromPlanetId: planetId,
          toPlanetId: destinationPlanetId,
          shipCount: planet.shipCount,
          ...((planet.builderCount ?? 0) > 0 ? { builderCount: planet.builderCount } : {}),
        });
      }

      if (someOutOfRange) {
        setBoxSelectTooFarWarning(true);
      }

      // Reset the selection (keep mode ON so the player can box another group)
      clearBoxSelection();
    },
    [
      gameState,
      humanPlayer,
      isViewingFinishedGame,
      boxSelectAction,
      boxSelectedPlanetIds,
      queuedOrders,
      cancelQueuedOrder,
      queueOrder,
      scheduleSendAll,
      clearBoxSelection,
    ],
  );

  const cancelPathPoint = useCallback(() => {
    const draft = pathDraftRef.current;
    if (draft === null || draft.pending === null) {
      pathDraftRef.current = null;
      setPathDraft(null);
      return;
    }
    if (draft.committed.length === 0) {
      pathDraftRef.current = null;
      setPathDraft(null);
      return;
    }
    const previous = draft.committed[draft.committed.length - 1];
    const restored: PathDraft = {
      ...draft,
      committed: draft.committed.slice(0, -1),
      pending: previous,
      extending: false,
    };
    pathDraftRef.current = restored;
    setPathDraft(restored);
  }, []);

  const handleDragStart = useCallback(
    (localX: number, localY: number, s: number, tx: number, ty: number) => {
      if (
        isReadOnly ||
        isViewingFinishedGame ||
        showingAiObserver ||
        gameState === null ||
        localHumanPlayerId === undefined ||
        boxSelectMode ||
        scrollMode
      ) {
        return;
      }
      let draft = pathDraftRef.current;
      // Path-choice open: a drag on the map counts as Cancel. If the drag
      // starts on owned troops/planet/structure, abandon the draft so this
      // same gesture can begin a new send/redirect immediately.
      if (draft !== null && draft.pending !== null && draft.extending !== true) {
        const peek = screenToMapCoords(localX, localY, s, tx, ty);
        const peekStructures = gameState.spaceStructures ?? [];
        const peekPlanet = findPlanetAtMapCoords(
          peek.x,
          peek.y,
          gameState.map.planets,
          s,
        );
        const peekStructure = findStructureAtMapCoords(
          peek.x,
          peek.y,
          peekStructures,
          s,
        );
        const peekFleet = findFleetAtMapCoords(
          peek.x,
          peek.y,
          gameState.fleets,
          gameState.map.planets,
          s,
        );
        const startsOnOwnSource =
          (peekFleet !== undefined &&
            peekFleet.ownerId === localHumanPlayerId &&
            flexibleMovementEnabled(gameState.flexibleMovement, gameState.gameType)) ||
          (peekStructure !== undefined &&
            peekStructure.ownerId === localHumanPlayerId &&
            peekStructure.awaitingCaptureChoice !== true) ||
          (peekPlanet !== undefined && peekPlanet.owner === localHumanPlayerId);
        if (startsOnOwnSource) {
          pathDraftRef.current = null;
          setPathDraft(null);
          draft = null;
        } else {
          cancelPathPoint();
          fleetDragOriginPlanetRef.current = null;
          return;
        }
      }
      if (draft?.extending === true && humanPlayer !== undefined) {
        const from = pathSourcePosition(
          draft.source,
          gameState.map.planets,
          gameState.fleets,
          gameState.spaceStructures ?? [],
        );
        if (from !== null) {
          const anchor =
            draft.committed.length > 0 ? draft.committed[draft.committed.length - 1] : from;
          pathExtendFromRef.current = anchor;
          fleetDragOriginPlanetRef.current = null;
          measureMapArea();
          setPathLineFrom(anchor);
          setDragOriginPlanetId(null);
          setDragFingerLocal(null);
          runOnUI(() => {
            'worklet';
            isFleetDragging.value = true;
          })();
          return;
        }
      }
      const mapPoint = screenToMapCoords(localX, localY, s, tx, ty);
      const structures = gameState.spaceStructures ?? [];
      const planet = findPlanetAtMapCoords(
        mapPoint.x,
        mapPoint.y,
        gameState.map.planets,
        s,
      );
      const structure = findStructureAtMapCoords(mapPoint.x, mapPoint.y, structures, s);
      const fleet = findFleetAtMapCoords(
        mapPoint.x,
        mapPoint.y,
        gameState.fleets,
        gameState.map.planets,
        s,
      );
      const ownFleet =
        fleet !== undefined &&
        fleet.ownerId === localHumanPlayerId &&
        gameState.status === 'active' &&
        gameState.currentPlayerId === localHumanPlayerId &&
        flexibleMovementEnabled(gameState.flexibleMovement, gameState.gameType)
          ? fleet
          : undefined;
      if (ownFleet !== undefined) {
        const fleetPosition = fleetMapPosition(ownFleet, gameState.map.planets);
        const fleetPixel = fleetPosition !== null ? clickToPixel(fleetPosition) : null;
        const fleetDist =
          fleetPixel === null
            ? Infinity
            : Math.hypot(mapPoint.x - fleetPixel.x, mapPoint.y - fleetPixel.y);
        const planetDist =
          planet !== undefined && planet.owner === localHumanPlayerId
            ? Math.hypot(
                mapPoint.x - planetCenterPx(planet).x,
                mapPoint.y - planetCenterPx(planet).y,
              )
            : Infinity;
        const structureDist =
          structure !== undefined && structure.ownerId === localHumanPlayerId
            ? Math.hypot(
                mapPoint.x - clickToPixel(structure.position).x,
                mapPoint.y - clickToPixel(structure.position).y,
              )
            : Infinity;
        if (fleetPosition !== null && fleetDist <= planetDist && fleetDist <= structureDist) {
          const remaining = fleetRemainingAfterSplits(ownFleet, queuedOrders);
          if (fleetCargoTotal(remaining) < 1) {
            // Everything already peeled off — no remainder left to redirect.
            fleetDragOriginPlanetRef.current = null;
            return;
          }
          const nextDraft: PathDraft = {
            source: { kind: 'fleet', fleetId: ownFleet.id },
            committed: [],
            pending: null,
            extending: true,
          };
          pathDraftRef.current = nextDraft;
          pathExtendFromRef.current = fleetPosition;
          directFleetDragRef.current = true;
          fleetDragOriginPlanetRef.current = null;
          measureMapArea();
          setPathDraft(nextDraft);
          setPathLineFrom(fleetPosition);
          setDragOriginPlanetId(null);
          setDragFingerLocal(null);
          setFleetTooltip(null);
          runOnUI(() => {
            'worklet';
            isFleetDragging.value = true;
          })();
          return;
        }
      }
      const ownStructure =
        structure !== undefined &&
        structure.ownerId === localHumanPlayerId &&
        structure.awaitingCaptureChoice !== true
          ? structure
          : undefined;
      const ownPlanet =
        planet !== undefined && planet.owner === localHumanPlayerId ? planet : undefined;
      if (ownStructure !== undefined) {
        const structureDist = Math.hypot(
          mapPoint.x - clickToPixel(ownStructure.position).x,
          mapPoint.y - clickToPixel(ownStructure.position).y,
        );
        const planetDist =
          ownPlanet !== undefined
            ? Math.hypot(
                mapPoint.x - planetCenterPx(ownPlanet).x,
                mapPoint.y - planetCenterPx(ownPlanet).y,
              )
            : Infinity;
        if (structureDist <= planetDist) {
          if (draft !== null) {
            setPathDraft(null);
          }
          measureMapArea();
          fleetDragOriginPlanetRef.current = fleetDragOriginFromStructure(ownStructure);
          setDragOriginPlanetId(ownStructure.id);
          setDragFingerLocal(null);
          runOnUI(() => {
            'worklet';
            isFleetDragging.value = true;
          })();
          return;
        }
      }
      if (ownPlanet === undefined) {
        fleetDragOriginPlanetRef.current = null;
        return;
      }
      if (draft !== null) {
        setPathDraft(null);
      }
      measureMapArea();
      fleetDragOriginPlanetRef.current = fleetDragOriginFromPlanet(ownPlanet);
      setDragOriginPlanetId(ownPlanet.id);
      setDragFingerLocal(null);
      runOnUI(() => {
        'worklet';
        isFleetDragging.value = true;
      })();
    },
    [
      isReadOnly,
      isViewingFinishedGame,
      showingAiObserver,
      gameState,
      humanPlayer,
      localHumanPlayerId,
      measureMapArea,
      boxSelectMode,
      scrollMode,
      queuedOrders,
      cancelPathPoint,
    ],
  );

  const handleFleetPanUpdate = useCallback(
    (
      startX: number,
      startY: number,
      localX: number,
      localY: number,
      s: number,
      tx: number,
      ty: number,
    ) => {
      if (!fleetDragActivatedRef.current) {
        fleetDragActivatedRef.current = true;
        handleDragStart(startX, startY, s, tx, ty);
      }
      const origin = fleetDragOriginPlanetRef.current;
      const mapPoint = screenToMapCoords(localX, localY, s, tx, ty);
      const movementOn =
        gameState !== null && flexibleMovementEnabled(gameState.flexibleMovement, gameState.gameType);
      const extendFrom = pathExtendFromRef.current;
      const structures = gameState?.spaceStructures ?? [];
      if (
        movementOn &&
        gameState !== null &&
        humanPlayer !== undefined &&
        (extendFrom !== null || origin !== null)
      ) {
        const draft = pathDraftRef.current;
        const anchor = extendFrom ?? origin!.position;
        const source: PathDraft['source'] =
          extendFrom !== null && draft !== null
            ? draft.source
            : origin !== null && origin.id.startsWith('structure-')
              ? { kind: 'structure', structureId: origin.id }
              : { kind: 'planet', planetId: origin!.id };
        const start =
          pathSourcePosition(
            source,
            gameState.map.planets,
            gameState.fleets,
            structures,
          ) ?? anchor;
        const committed = extendFrom !== null && draft !== null ? draft.committed : [];
        const fuelLeft = Math.max(
          0,
          pathFuelBudget(source, gameState.fleets, humanPlayer.techLevel) -
            routeLength([start, ...committed]),
        );
        const raw = clampClickToMap(
          pixelToClick(mapPoint.x, mapPoint.y),
          gameState.map.width,
          gameState.map.height,
        );
        const legal = clampPointToDistance(anchor, raw, fuelLeft);
        const legalPx = clickToPixel(legal);
        const hovered = findSendTargetAtMapCoords(
          legalPx.x,
          legalPx.y,
          gameState.map.planets,
          structures,
          s,
          dragCatchRadius(s),
        );
        const withinFuel =
          hovered !== undefined &&
          computeClickDistance(anchor, sendTargetPosition(hovered)) <= fuelLeft + 1e-6;
        const caught =
          withinFuel && hovered !== undefined && sendTargetId(hovered) !== origin?.id
            ? hovered
            : undefined;
        dragHoverPlanetIdRef.current = caught !== undefined ? sendTargetId(caught) : null;
        setDragHoverPlanetId(caught !== undefined ? sendTargetId(caught) : null);
        const finger = clickToPixel(
          caught !== undefined ? sendTargetPosition(caught) : legal,
        );
        setDragFingerLocal({ x: finger.x * s + tx, y: finger.y * s + ty });
        setDragDistanceLabel(
          `${computeClickDistance(
            anchor,
            caught !== undefined ? sendTargetPosition(caught) : legal,
          ).toFixed(1)} clicks`,
        );
        return;
      }
      const hovered =
        origin !== null && gameState !== null
          ? findSendTargetAtMapCoords(
              mapPoint.x,
              mapPoint.y,
              gameState.map.planets,
              structures,
              s,
              dragCatchRadius(s),
            )
          : undefined;
      const caught =
        hovered !== undefined && origin !== null && sendTargetId(hovered) !== origin.id
          ? hovered
          : undefined;
      dragHoverPlanetIdRef.current = caught !== undefined ? sendTargetId(caught) : null;
      setDragHoverPlanetId(caught !== undefined ? sendTargetId(caught) : null);
      if (caught !== undefined && origin !== null) {
        const center = clickToPixel(sendTargetPosition(caught));
        setDragFingerLocal({ x: center.x * s + tx, y: center.y * s + ty });
        const clicks = computeClickDistance(origin.position, sendTargetPosition(caught));
        setDragDistanceLabel(`${clicks.toFixed(1)} clicks`);
      } else {
        // Gesture-local coordinates match the map area. Window coordinates do not,
        // so the line and the drop used to miss the planet the finger was on.
        setDragFingerLocal({ x: localX, y: localY });
        if (origin !== null) {
          setDragDistanceLabel(formatDragDistanceLabel(origin, mapPoint.x, mapPoint.y));
        }
      }
    },
    [gameState, handleDragStart, humanPlayer],
  );

  const handleMeasureDragStart = useCallback(
    (localX: number, localY: number, s: number, tx: number, ty: number) => {
      if (
        isViewingFinishedGame ||
        showingAiObserver ||
        gameState === null ||
        localHumanPlayerId === undefined ||
        boxSelectMode
      ) {
        return;
      }
      const mapPoint = screenToMapCoords(localX, localY, s, tx, ty);
      const planet = findPlanetAtMapCoords(
        mapPoint.x,
        mapPoint.y,
        gameState.map.planets,
        s,
      );
      if (planet === undefined || planet.owner === localHumanPlayerId) {
        measureOriginPlanetRef.current = null;
        return;
      }
      measureMapArea();
      measureOriginPlanetRef.current = planet;
      setMeasureDragOriginPlanetId(planet.id);
      setDragFingerLocal(null);
      runOnUI(() => {
        'worklet';
        isFleetDragging.value = true;
      })();
    },
    [isViewingFinishedGame, showingAiObserver, gameState, localHumanPlayerId, measureMapArea, boxSelectMode],
  );

  const handleMeasureDragUpdate = useCallback(
    (
      localX: number,
      localY: number,
      absoluteX: number,
      absoluteY: number,
      s: number,
      tx: number,
      ty: number,
    ) => {
      const originPlanet = measureOriginPlanetRef.current;
      if (originPlanet === null) {
        return;
      }
      setDragFingerLocal(absoluteToMapLocal(absoluteX, absoluteY));
      const mapPoint = screenToMapCoords(localX, localY, s, tx, ty);
      setDragDistanceLabel(formatDragDistanceLabel(originPlanet, mapPoint.x, mapPoint.y));
    },
    [absoluteToMapLocal],
  );

  const handleMeasurePanUpdate = useCallback(
    (
      startX: number,
      startY: number,
      localX: number,
      localY: number,
      absoluteX: number,
      absoluteY: number,
      s: number,
      tx: number,
      ty: number,
    ) => {
      if (!measureDragActivatedRef.current) {
        measureDragActivatedRef.current = true;
        handleMeasureDragStart(startX, startY, s, tx, ty);
      }
      handleMeasureDragUpdate(localX, localY, absoluteX, absoluteY, s, tx, ty);
    },
    [handleMeasureDragStart, handleMeasureDragUpdate],
  );

  const handleMeasureDragFinalize = useCallback(() => {
    measureDragActivatedRef.current = false;
    measureOriginPlanetRef.current = null;
    setMeasureDragOriginPlanetId(null);
    if (fleetDragOriginPlanetRef.current === null) {
      setDragFingerLocal(null);
      setDragDistanceLabel(null);
    }
  }, []);

  const handleDragEnd = useCallback(
    (localX: number, localY: number, s: number, tx: number, ty: number) => {
      // The origin is stored on a ref because a short drag can release before
      // React has committed dragOriginPlanetId. Reading that state here dropped
      // the send on nearby planets.
      const origin = fleetDragOriginPlanetRef.current;
      const extendFrom = pathExtendFromRef.current;
      const draft = pathDraftRef.current;
      if (gameState === null || humanPlayer === undefined) {
        cancelDrag();
        return;
      }
      const structures = gameState.spaceStructures ?? [];
      if (extendFrom !== null && draft !== null) {
        const mapPoint = screenToMapCoords(localX, localY, s, tx, ty);
        const start =
          pathSourcePosition(
            draft.source,
            gameState.map.planets,
            gameState.fleets,
            structures,
          ) ?? extendFrom;
        const fuelLeft = Math.max(
          0,
          pathFuelBudget(draft.source, gameState.fleets, humanPlayer.techLevel) -
            routeLength([start, ...draft.committed]),
        );
        const raw = clampClickToMap(
          pixelToClick(mapPoint.x, mapPoint.y),
          gameState.map.width,
          gameState.map.height,
        );
        const legal = clampPointToDistance(extendFrom, raw, fuelLeft);
        const releasedInsideTroopGlow =
          draft.source.kind === 'fleet' &&
          draft.committed.length === 0 &&
          computeClickDistance(extendFrom, legal) < STATIONARY_DRAG_CANCEL_CLICKS;
        if (releasedInsideTroopGlow) {
          cancelDrag();
          pathDraftRef.current = null;
          setPathDraft(null);
          return;
        }
        const hoveredId = dragHoverPlanetIdRef.current;
        const resolvedHover =
          hoveredId !== null
            ? (() => {
                const planet = gameState.map.planets.find((item) => item.id === hoveredId);
                if (planet !== undefined) {
                  return { kind: 'planet' as const, target: planet };
                }
                const site = structures.find((item) => item.id === hoveredId);
                return site !== undefined
                  ? { kind: 'structure' as const, target: site }
                  : undefined;
              })()
            : undefined;
        cancelDrag();
        const hoverOk =
          resolvedHover !== undefined &&
          computeClickDistance(extendFrom, sendTargetPosition(resolvedHover)) <=
            fuelLeft + 1e-6;
        const vertex: RouteVertex = hoverOk
          ? sendTargetVertex(resolvedHover!)
          : legal;
        const destId = pathDestinationId(vertex);
        if (destId.length > 0) {
          const stops = [...draft.committed, vertex];
          if (draft.source.kind === 'fleet') {
            if (draft.split === true) {
              const fleetId = draft.source.fleetId;
              const fleet = gameState.fleets.find(
                (candidate) => candidate.id === fleetId,
              );
              if (fleet === undefined) {
                setPathDraft(null);
                return;
              }
              const remaining = fleetRemainingAfterSplits(fleet, queuedOrders);
              const defaultShips = Math.min(1, remaining.shipCount);
              const defaultBuilders =
                defaultShips < 1 ? Math.min(1, remaining.builderCount ?? 0) : 0;
              setPendingFleet({
                fromPlanetId: '',
                toPlanetId: destId,
                shipCount: defaultShips,
                ...(defaultBuilders > 0 ? { builderCount: defaultBuilders } : {}),
                stops,
                splitFleetId: fleetId,
              });
              setPathDraft(null);
              return;
            }
            queueFleetCourseChange({
              fromPlanetId: '',
              toPlanetId: destId,
              shipCount: 0,
              stops,
              redirectFleetId: draft.source.fleetId,
            });
            setPathDraft(null);
          } else {
            const fromPlanetId =
              draft.source.kind === 'structure'
                ? draft.source.structureId
                : draft.source.planetId;
            const originPlanet = gameState.map.planets.find(
              (planet) => planet.id === fromPlanetId,
            );
            const originStructure = structures.find((site) => site.id === fromPlanetId);
            const originShips =
              originPlanet?.shipCount ?? originStructure?.shipCount ?? 0;
            const shipsAlreadyQueuedFromOrigin = queuedOrders
              .filter(
                (order) =>
                  !isBuildOrder(order) &&
                  isLaunchOrder(order) &&
                  order.fromPlanetId === fromPlanetId,
              )
              .reduce((sum, order) => sum + order.shipCount, 0);
            const maxShips = Math.max(0, originShips - shipsAlreadyQueuedFromOrigin);
            setPendingFleet({
              fromPlanetId,
              toPlanetId: destId,
              shipCount: Math.min(1, maxShips),
              stops,
            });
            setPathDraft(null);
          }
          return;
        }
        if (computeClickDistance(extendFrom, vertex) < PATH_POINT_MIN_CLICKS) {
          if (draft.committed.length === 0) {
            pathDraftRef.current = null;
            setPathDraft(null);
          } else {
            const previous = draft.committed[draft.committed.length - 1];
            const restored = {
              ...draft,
              committed: draft.committed.slice(0, -1),
              pending: previous,
              extending: false,
            };
            pathDraftRef.current = restored;
            setPathDraft(restored);
          }
          return;
        }
        setPathDraft({ ...draft, pending: vertex, extending: false });
        return;
      }
      if (origin === null) {
        cancelDrag();
        return;
      }

      const mapPoint = screenToMapCoords(localX, localY, s, tx, ty);
      const hoveredId = dragHoverPlanetIdRef.current;
      const hoveredTarget =
        hoveredId !== null
          ? (() => {
              const planet = gameState.map.planets.find((item) => item.id === hoveredId);
              if (planet !== undefined) {
                return { kind: 'planet' as const, target: planet };
              }
              const site = structures.find((item) => item.id === hoveredId);
              return site !== undefined
                ? { kind: 'structure' as const, target: site }
                : undefined;
            })()
          : undefined;
      const destTarget =
        hoveredTarget ??
        findSendTargetAtMapCoords(
          mapPoint.x,
          mapPoint.y,
          gameState.map.planets,
          structures,
          s,
          dragCatchRadius(s),
        );

      const fromPlanetId = origin.id;
      const pathSource: PathDraft['source'] = fromPlanetId.startsWith('structure-')
        ? { kind: 'structure', structureId: fromPlanetId }
        : { kind: 'planet', planetId: fromPlanetId };
      cancelDrag();

      if (
        flexibleMovementEnabled(gameState.flexibleMovement, gameState.gameType) &&
        destTarget === undefined
      ) {
        const raw = clampClickToMap(
          pixelToClick(mapPoint.x, mapPoint.y),
          gameState.map.width,
          gameState.map.height,
        );
        const fuelLeft = effectiveRange(humanPlayer.techLevel);
        const legal = clampPointToDistance(origin.position, raw, fuelLeft);
        if (computeClickDistance(origin.position, legal) >= PATH_POINT_MIN_CLICKS) {
          setPathDraft({
            source: pathSource,
            committed: [],
            pending: legal,
            extending: false,
          });
          return;
        }
      }

      if (destTarget === undefined || sendTargetId(destTarget) === fromPlanetId) {
        const ordersFromPlanet = queuedOrders
          .map((o, i) => ({ order: o, index: i }))
          .filter(({ order }) => !isBuildOrder(order) && order.fromPlanetId === fromPlanetId);
        if (ordersFromPlanet.length === 1) {
          const { order: existingOrder, index: orderIdx } = ordersFromPlanet[0];
          setEditingOrderIndex(orderIdx);
          setPendingFleet({
            fromPlanetId: existingOrder.fromPlanetId,
            toPlanetId: existingOrder.toPlanetId,
            shipCount: existingOrder.shipCount,
            ...((existingOrder.builderCount ?? 0) > 0
              ? { builderCount: existingOrder.builderCount }
              : {}),
          });
        } else if (ordersFromPlanet.length > 1) {
          setShowQueuedModal(true);
        } else if (!fromPlanetId.startsWith('structure-')) {
          // Short drag that never left the origin often wins over Tap on web.
          // Treat a release still on/near the origin as a planet select.
          const stillOnOrigin =
            destTarget !== undefined
              ? sendTargetId(destTarget) === fromPlanetId
              : computeClickDistance(
                  origin.position,
                  pixelToClick(mapPoint.x, mapPoint.y),
                ) < 1;
          if (stillOnOrigin) {
            useGameStore.getState().selectPlanet(fromPlanetId);
            setPlanetBattleReportName(null);
          }
        }
        return;
      }

      const destId = sendTargetId(destTarget);
      const destPosition = sendTargetPosition(destTarget);
      const range = effectiveRange(humanPlayer.techLevel);
      if (!isInRange(origin.position, destPosition, range)) {
        if (flexibleMovementEnabled(gameState.flexibleMovement, gameState.gameType)) {
          const legal = clampPointToDistance(origin.position, destPosition, range);
          if (computeClickDistance(origin.position, legal) >= PATH_POINT_MIN_CLICKS) {
            setPathDraft({
              source: pathSource,
              committed: [],
              pending: legal,
              extending: false,
            });
          }
          return;
        }
        setOutOfRangeMessage(true);
        return;
      }

      const existingOrderIdx = queuedOrders.findIndex(
        (o) =>
          !isBuildOrder(o) &&
          o.fromPlanetId === fromPlanetId &&
          o.toPlanetId === destId,
      );
      if (existingOrderIdx !== -1) {
        const existingOrder = queuedOrders[existingOrderIdx];
        setEditingOrderIndex(existingOrderIdx);
        setPendingFleet({
          fromPlanetId,
          toPlanetId: destId,
          shipCount: existingOrder.shipCount,
          ...((existingOrder.builderCount ?? 0) > 0
            ? { builderCount: existingOrder.builderCount }
            : {}),
        });
      } else {
        const shipsAlreadyQueuedFromOrigin = queuedOrders
          .filter((o) => !isBuildOrder(o) && o.fromPlanetId === fromPlanetId)
          .reduce((sum, o) => sum + o.shipCount, 0);
        const maxShips = Math.max(0, origin.shipCount - shipsAlreadyQueuedFromOrigin);
        const scheduled = (gameState.scheduledMovements ?? []).find(
          (movement) =>
            movement.fromPlanetId === fromPlanetId && movement.toPlanetId === destId,
        );
        const shipCount =
          scheduled !== undefined
            ? resolveScheduledShipCount(scheduled.amount, maxShips)
            : Math.min(1, maxShips);
        setPendingFleet({
          fromPlanetId,
          toPlanetId: destId,
          shipCount,
        });
      }
    },
    [
      cancelDrag,
      gameState,
      humanPlayer,
      queuedOrders,
      queueOrder,
      setEditingOrderIndex,
      setPendingFleet,
      setPlanetBattleReportName,
    ],
  );

  const handleMapTap = useCallback(
    (localX: number, localY: number, s: number, tx: number, ty: number, absX: number, absY: number) => {
      if (isViewingFinishedGame) {
        return;
      }
      if (scrollMode) {
        return;
      }
      // Don't process taps while the box is being drawn
      if (boxSelectPhase === 'drawing') {
        return;
      }

      // Path-choice open: any map tap outside the buttons acts as Cancel.
      const pathChoice = pathDraftRef.current;
      if (pathChoice !== null && pathChoice.pending !== null && pathChoice.extending !== true) {
        cancelPathPoint();
        return;
      }

      // When awaiting a destination after box-select, route the tap to box select logic
      if (boxSelectPhase === 'awaiting_destination') {
        const store = useGameStore.getState();
        const record = store.getActiveRecord();
        if (record === null) {
          exitBoxSelect();
          return;
        }
        const mapPoint = screenToMapCoords(localX, localY, s, tx, ty);
        const target = findSendTargetAtMapCoords(
          mapPoint.x,
          mapPoint.y,
          record.state.map.planets,
          record.state.spaceStructures ?? [],
          s,
        );
        if (target === undefined) {
          // Tap on empty space — deselect and exit box select
          exitBoxSelect();
          return;
        }
        handleBoxSelectSend(sendTargetId(target));
        return;
      }

      const store = useGameStore.getState();
      const record = store.getActiveRecord();
      if (record === null) {
        setFleetTooltip(null);
        return;
      }
      const freshHumanId = getLocalHumanPlayerId(record.state);
      const viewingPlayerId = store.showingAiObserver
        ? store.pendingAiPlayerId
        : freshHumanId;
      if (viewingPlayerId === undefined || viewingPlayerId === null) {
        setFleetTooltip(null);
        return;
      }
      const mapPoint = screenToMapCoords(localX, localY, s, tx, ty);
      const battleLossRevealIds = collectBattleLossRevealIds(
        store.playerBattleArchiveByPlayerId[viewingPlayerId] ?? [],
        viewingPlayerId,
        record.state.players,
        record.state,
      );
      const visibleState = applyVisibility(
        record.state,
        viewingPlayerId,
        battleLossRevealIds,
      );
      const fleetOwnerId = record.localPlayerId ?? freshHumanId;
      const structures = record.state.spaceStructures ?? [];
      // Fold any fighters still parked as a separate fleet into the site first.
      absorbHoldingFleetsAtStructures();
      const latestStructures =
        useGameStore.getState().getActiveRecord()?.state.spaceStructures ?? structures;
      const visibleStructureIds = new Set(
        (visibleState.spaceStructures ?? []).map((site) => site.id),
      );
      const structure = findStructureAtMapCoords(
        mapPoint.x,
        mapPoint.y,
        latestStructures.filter(
          (site) =>
            site.ownerId === viewingPlayerId || visibleStructureIds.has(site.id),
        ),
        s,
      );
      if (structure !== undefined) {
        setFleetTooltip(null);
        store.selectPlanet(null);
        setPlanetBattleReportName(null);
        setPinnedTurretRangeId(null);
        setStructureTooltip({ site: structure, absX, absY });
        return;
      }
      const viewerRemnants = (record.state.structureBattleRemnants ?? []).filter(
        (remnant) =>
          remnant.previousOwnerId === viewingPlayerId ||
          (remnant.victorId === viewingPlayerId && remnant.outcome === 'destroyed'),
      );
      const remnant = findStructureRemnantAtMapCoords(
        mapPoint.x,
        mapPoint.y,
        viewerRemnants,
        s,
      );
      if (remnant !== undefined) {
        setFleetTooltip(null);
        store.selectPlanet(null);
        setPlanetBattleReportName(null);
        setPinnedTurretRangeId(null);
        setStructureTooltip({
          site: remnantAsStructureSite(remnant),
          remnant,
          absX,
          absY,
        });
        return;
      }
      const fleet = findFleetAtMapCoords(
        mapPoint.x,
        mapPoint.y,
        visibleState.fleets.filter(
          (candidate) =>
            !latestStructures.some((site) => isFleetParkedOnStructure(candidate, site)),
        ),
        record.state.map.planets,
        s,
      );
      if (
        fleet !== undefined &&
        fleetOwnerId !== undefined &&
        fleet.ownerId === fleetOwnerId
      ) {
        const liveQueued = useGameStore.getState().queuedOrders;
        // Stationary builders: tap opens the build-options modal directly.
        // Include queued Leave-here so stopping mid-flight counts as holding this turn.
        const holdQueued = liveQueued.some((order) => order.holdFleetId === fleet.id);
        const remaining = fleetRemainingAfterSplits(fleet, liveQueued);
        const canBuildHere =
          !isReadOnly &&
          !showingAiObserver &&
          isTotalAnnihilation(record.state.gameType) &&
          record.state.status === 'active' &&
          record.state.currentPlayerId === fleetOwnerId &&
          (fleet.holding === true || holdQueued) &&
          (remaining.builderCount ?? 0) > 0;
        if (canBuildHere) {
          if (fleet.holding !== true) {
            holdFleet(fleet.id);
          }
          setSpaceBuildError(null);
          setSpaceBuildFleetId(fleet.id);
          setFleetTooltip(null);
          setStructureTooltip(null);
          setPinnedTurretRangeId(null);
          return;
        }
        setFleetTooltip({ fleet: remaining, absX, absY });
        setStructureTooltip(null);
        setPinnedTurretRangeId(null);
        return;
      }
      const planet = findPlanetAtMapCoords(
        mapPoint.x,
        mapPoint.y,
        record.state.map.planets,
        s,
      );
      if (planet === undefined) {
        setFleetTooltip(null);
        setStructureTooltip(null);
        setPinnedTurretRangeId(null);
        return;
      }

      setFleetTooltip(null);
      setStructureTooltip(null);
      setPinnedTurretRangeId(null);

      const combat =
        humanCombatByPlanetKey.get(planet.id) ?? humanCombatByPlanetKey.get(planet.name);

      if (combat !== undefined && freshHumanId !== undefined) {
        const outcomeIsVictory = getHumanBattleOutcomeIsVictory(
          combat,
          freshHumanId,
          record.state.players,
        );
        if (outcomeIsVictory === false) {
          store.selectPlanet(null);
          setPlanetBattleReportName(planet.id);
          return;
        }
        if (planet.owner === viewingPlayerId) {
          store.selectPlanet(planet.id);
          setPlanetBattleReportName(planet.id);
          return;
        }
      }

      if (planet.owner !== viewingPlayerId) {
        const sight = classifyPlanetSight(
          record.state,
          viewingPlayerId,
          planet,
          battleLossRevealIds,
        );
        // Classic: class/name are public — allow a read-only inspect modal so
        // taps on the enemy half of the split-map sandbox still do something.
        // Fog: only scouted worlds (hidden stay untappable), including same-turn
        // battle-loss reveals outside normal fog range.
        if (sight === 'scouted' || sight === 'classic') {
          store.selectPlanet(planet.id);
          setPlanetBattleReportName(null);
        }
        return;
      }
      store.selectPlanet(planet.id);
      setPlanetBattleReportName(null);
    },
    [
      humanCombatByPlanetKey,
      isViewingFinishedGame,
      isReadOnly,
      showingAiObserver,
      holdFleet,
      absorbHoldingFleetsAtStructures,
      setPlanetBattleReportName,
      setFleetTooltip,
      boxSelectPhase,
      exitBoxSelect,
      handleBoxSelectSend,
      cancelPathPoint,
      scrollMode,
    ],
  );

  const planetTap = Gesture.Tap()
    .enabled(!scrollMode)
    .maxDuration(300)
    .onEnd((event) => {
      runOnJS(handleMapTap)(
        event.x,
        event.y,
        scale.value,
        translateX.value,
        translateY.value,
        event.absoluteX,
        event.absoluteY,
      );
    });

  const fleetDrag = Gesture.Pan()
    .enabled(!scrollMode)
    // Match map-pan threshold so tiny click jitter does not steal planet taps.
    .minDistance(8)
    .onStart((event) => {
      if (isScrollModeSV.value) {
        return;
      }
      const startX = event.x - event.translationX;
      const startY = event.y - event.translationY;
      if (isPathExtending.value || pointerHitsOwnFleet(startX, startY)) {
        isFleetDragging.value = true;
      }
    })
    .onUpdate((event) => {
      if (isScrollModeSV.value) {
        return;
      }
      runOnJS(handleFleetPanUpdate)(
        event.x - event.translationX,
        event.y - event.translationY,
        event.x,
        event.y,
        scale.value,
        translateX.value,
        translateY.value,
      );
    })
    .onEnd((event) => {
      if (isScrollModeSV.value) {
        return;
      }
      runOnJS(handleDragEnd)(
        event.x,
        event.y,
        scale.value,
        translateX.value,
        translateY.value,
      );
    })
    .onFinalize(() => {
      isFleetDragging.value = false;
    });

  const measureDrag = Gesture.Pan()
    .enabled(!scrollMode)
    .minDistance(10)
    .onUpdate((event) => {
      if (isScrollModeSV.value) {
        return;
      }
      runOnJS(handleMeasurePanUpdate)(
        event.x - event.translationX,
        event.y - event.translationY,
        event.x,
        event.y,
        event.absoluteX,
        event.absoluteY,
        scale.value,
        translateX.value,
        translateY.value,
      );
    })
    .onFinalize(() => {
      isFleetDragging.value = false;
      runOnJS(handleMeasureDragFinalize)();
    });

  // Box-select drag: draws the selection rectangle when box select mode is active.
  // Uses minDistance(5) so it activates before the pan (minDistance 8), ensuring
  // isBoxSelecting is set before pan.onUpdate can run.
  const boxSelectDrag = Gesture.Pan()
    .enabled(!scrollMode)
    .minDistance(5)
    .onStart((event) => {
      // Only activate when mode is on and not already awaiting a destination tap
      if (
        isScrollModeSV.value ||
        !isBoxSelectModeSV.value ||
        isBoxSelectAwaitingDestSV.value
      ) {
        return;
      }
      isBoxSelecting.value = true;
      boxSelectStartX.value = event.x;
      boxSelectStartY.value = event.y;
      runOnJS(setBoxSelectRect)({ x1: event.x, y1: event.y, x2: event.x, y2: event.y });
      runOnJS(setBoxSelectPhase)('drawing');
    })
    .onUpdate((event) => {
      if (!isBoxSelecting.value) {
        return;
      }
      runOnJS(setBoxSelectRect)({
        x1: boxSelectStartX.value,
        y1: boxSelectStartY.value,
        x2: event.x,
        y2: event.y,
      });
    })
    .onEnd((event) => {
      if (!isBoxSelecting.value) {
        return;
      }
      runOnJS(handleBoxSelectEnd)(
        boxSelectStartX.value,
        boxSelectStartY.value,
        event.x,
        event.y,
        scale.value,
        translateX.value,
        translateY.value,
      );
    })
    .onFinalize(() => {
      // Only clear isBoxSelecting; awaiting-dest flag is managed by handleBoxSelectEnd
      if (!isBoxSelectAwaitingDestSV.value) {
        isBoxSelecting.value = false;
      }
    });

  const composed = Gesture.Simultaneous(pinch, pan);
  // Last gesture has highest priority — planetTap must win stationary taps over fleetDrag.
  const planetFleet = Gesture.Exclusive(fleetDrag, planetTap);
  const mapGesture = Gesture.Simultaneous(composed, planetFleet, measureDrag, boxSelectDrag);

  const handleConfirmFleet = () => {
    if (pendingFleet === null) {
      return;
    }

    const rawShipCount = isEditingFleetShipCount
      ? parseFleetShipCountFromDraft(
          fleetShipCountDraft,
          modalMaxShips,
          pendingFleet.shipCount,
        )
      : pendingFleet.shipCount;
    const shipCount = Math.min(modalMaxShips, Math.max(0, rawShipCount));
    const builderCount = Math.min(
      modalMaxBuilders,
      Math.max(0, pendingFleet.builderCount ?? 0),
    );

    setIsEditingFleetShipCount(false);
    setFleetShipCountDraft('');

    if (shipCount === 0 && builderCount === 0) {
      if (editingOrderIndex !== null) {
        cancelQueuedOrder(editingOrderIndex);
      }
      setPendingFleet(null);
      setEditingOrderIndex(null);
      setDragOriginPlanetId(null);
      selectPlanet(null);
      return;
    }

    if (editingOrderIndex !== null) {
      updateQueuedOrder(editingOrderIndex, shipCount, builderCount);
      setPendingFleet(null);
      setEditingOrderIndex(null);
    } else {
      const nextFleet: PendingFleet = { ...pendingFleet, shipCount };
      if (builderCount > 0) {
        nextFleet.builderCount = builderCount;
      } else {
        delete nextFleet.builderCount;
      }
      if (nextFleet.splitFleetId !== undefined) {
        queueFleetCourseChange(nextFleet);
        setPendingFleet(null);
      } else {
        setPendingFleet(nextFleet);
        confirmPendingFleet();
      }
    }
    selectPlanet(null);
  };

  const handleCloseBattleReport = useCallback(() => {
    setBattleReportForcedOpen(false);
    if (isViewingFinishedGame) {
      const asyncGameId = useGameStore.getState().getActiveRecord()?.asyncGameId;
      if (asyncGameId != null) {
        markFinalBattleViewed(String(asyncGameId));
        acknowledgeBattleReport();
        // Navigate home after viewing the final battle report. Show a brief
        // "Game Over" notice so the player knows why they're being sent back.
        Alert.alert('Game Over', 'The game has ended.', [
          { text: 'OK', onPress: () => navigation.navigate('Home') },
        ]);
        return;
      }
    }
    acknowledgeBattleReport();
  }, [
    isViewingFinishedGame,
    markFinalBattleViewed,
    acknowledgeBattleReport,
    navigation,
  ]);

  const handleNewGame = () => {
    resetGame();
    navigation.replace('Home');
  };

  const handleExitToHome = useCallback(() => {
    setShowHeaderMenu(false);
    navigation.navigate('Home');
  }, [navigation]);

  const handleForfeit = useCallback(() => {
    setShowHeaderMenu(false);
    showConfirm(
      'Forfeit this game?',
      isAsyncGame
        ? 'The AI will take over your empire. You leave this game until you tap Rejoin on the Command Center. You will not get turn alerts while sitting out.'
        : 'The AI will take this turn for you. When your turn comes around again you can rejoin or let the AI keep playing.',
      () => {
        forfeitCurrentPlayer();
      },
    );
  }, [forfeitCurrentPlayer, isAsyncGame]);

  const handleEndGame = useCallback(() => {
    setShowHeaderMenu(false);
    showConfirm(
      'End this game?',
      'This will fully end the game for all players.',
      () => {
        void (async () => {
          const { getActiveRecord, resetGame: resetActiveGame } =
            useGameStore.getState();
          const record = getActiveRecord();
          if (record === null) {
            return;
          }

          const asyncId = record.asyncGameId;
          if (asyncId == null) {
            resetActiveGame();
            navigation.navigate('Home');
            return;
          }

          setIsEndingGame(true);
          try {
            await endGame(asyncId);
            resetActiveGame();
            navigation.navigate('Home');
          } catch (err) {
            const message =
              err instanceof ApiError
                ? err.message
                : 'Could not end the game. Check your connection.';
            showAlert('Failed to end game', message);
          } finally {
            setIsEndingGame(false);
          }
        })();
      },
    );
  }, [navigation]);

  const handleExitGame = useCallback(async () => {
    setShowHeaderMenu(false);
    setIsSavingExit(true);

    const { getActiveRecord, queuedOrders: currentQueuedOrders } = useGameStore.getState();
    const record = getActiveRecord();

    if (record === null) {
      setIsSavingExit(false);
      return;
    }

    const asyncGameId = record.asyncGameId;
    if (!asyncGameId) {
      setIsSavingExit(false);
      navigation.navigate('Home');
      return;
    }

    try {
      await saveTurnProgress(asyncGameId, {
        partialStateJson: JSON.stringify(record.state),
        queuedOrders: currentQueuedOrders,
      });
      setIsSavingExit(false);
      navigation.navigate('Home');
    } catch (err) {
      console.error('[Exit Save] Failed:', err);
      showAlert('Failed to save', 'Could not save your progress. Please try again.');
      setIsSavingExit(false);
    }
  }, [navigation]);

  const handleViewRules = useCallback(async () => {
    setShowHeaderMenu(false);
    setIsSavingExit(true);

    const { getActiveRecord, queuedOrders: currentQueuedOrders } = useGameStore.getState();
    const record = getActiveRecord();

    if (record === null) {
      setIsSavingExit(false);
      return;
    }

    const asyncGameId = record.asyncGameId;
    if (!asyncGameId) {
      setIsSavingExit(false);
      navigation.navigate('Rules');
      return;
    }

    try {
      await saveTurnProgress(asyncGameId, {
        partialStateJson: JSON.stringify(record.state),
        queuedOrders: currentQueuedOrders,
      });
      setIsSavingExit(false);
      navigation.navigate('Rules');
    } catch (err) {
      console.error('[Rules Save] Failed:', err);
      showAlert('Failed to save', 'Could not save your progress. Please try again.');
      setIsSavingExit(false);
    }
  }, [navigation]);

  const handleBuildChipPress = (type: 'factory' | 'researchLab') => {
    if (planetModalPressLockedRef.current) {
      return;
    }
    if (selectedPlanet === undefined || noBuildSlotsRemaining) {
      return;
    }
    const result = queueBuildOrder(selectedPlanet.id, type);
    if (result === 'insufficient_gold') {
      setBuildError('Not enough gold');
    }
  };

  const handleFilledBuildingSlotPress = (slotIndex: number) => {
    if (planetModalPressLockedRef.current) {
      return;
    }
    if (selectedPlanet === undefined) {
      return;
    }
    const building = selectedPlanet.buildings[slotIndex];
    if (building === undefined) {
      return;
    }
    if (building.builtOnRound === selectedRoundNumber) {
      cancelBuildOrder(selectedPlanet.id, slotIndex);
      return;
    }
    if (building.builtOnRound < selectedRoundNumber) {
      showConfirm(
        'Demolish building?',
        'This cannot be undone. You will not receive your gold back.',
        () => demolishBuilding(selectedPlanet.id, slotIndex),
      );
    }
  };

  if (gameState === null || humanPlayer === undefined || localHumanPlayerId === undefined) {
    return (
      <View style={styles.root}>
        {(isSubmittingTurn || shouldReturnHome || isEndingGame) && (
          <View style={styles.submittingOverlay}>
            <ActivityIndicator size="large" color={COLORS.accent} />
            <Text style={styles.submittingOverlayText}>
              {isEndingGame ? 'Ending game…' : 'Submitting turn…'}
            </Text>
          </View>
        )}
      </View>
    );
  }

  const {
    map,
    players,
    fleets,
    roundNumber,
    currentPlayerId,
    status,
    winnerId,
  } = gameState;
  const mapPixelWidth = map.width * CELL_SIZE;
  const mapPixelHeight = map.height * CELL_SIZE;
  const isHumanTurn = status === 'active' && currentPlayerId === humanPlayer.id;
  const asyncPlaysAgain =
    isAsyncGame &&
    showingLockScreen &&
    !isViewingFinishedGame &&
    !eliminatedPlayerPendingKnockout;
  const isKnockoutTurn = eliminatedPlayerPendingKnockout && isHumanTurn;
  const playerIsKnockedOut =
    players.find((p) => p.id === currentPlayerId)?.isEliminated === true;
  const showMapKnockoutOverlay =
    playerIsKnockedOut &&
    !showBattleReportOverlay &&
    pendingFleet === null &&
    selectedPlanet === undefined;
  const pendingAiPlayer = players.find((p) => p.id === pendingAiPlayerId) ?? null;
  const currentTurnPlayer = players.find((p) => p.id === currentPlayerId);
  const currentTurnPlayerName = currentTurnPlayer?.name ?? 'another player';
  const humanWon = status === 'finished' && winnerId === humanPlayer.id;
  const winnerPlayer =
    winnerId !== null ? players.find((p) => p.id === winnerId) : undefined;
  const viewerIsWinner =
    !isViewingFinishedGame || winnerId === null || winnerId === localHumanPlayerId;

  const effectiveViewingPlayerId = viewingPlayerId ?? humanPlayer.id;

  const selectedPlanetFillColor =
    selectedPlanet !== undefined
      ? isViewingFinishedGame && !viewerIsWinner && winnerId !== null
        ? getFinishedViewerPlanetColor(
            selectedPlanet,
            winnerId,
            winnerPlayer?.homePlanetId,
            humanPlayer.homePlanetId,
          )
        : planetFillColor(
            selectedPlanet,
            effectiveViewingPlayerId,
            showingAiObserver
              ? (pendingAiPlayer?.homePlanetId ?? humanPlayer.homePlanetId)
              : humanPlayer.homePlanetId,
          )
      : '#2e8a50';

  const dragOriginPlanet =
    dragOriginPlanetId !== null
      ? map.planets.find((p) => p.id === dragOriginPlanetId)
      : undefined;
  const dragOriginStructure =
    dragOriginPlanetId !== null
      ? (gameState.spaceStructures ?? []).find((site) => site.id === dragOriginPlanetId)
      : undefined;

  const measureDragOriginPlanet =
    measureDragOriginPlanetId !== null
      ? map.planets.find((p) => p.id === measureDragOriginPlanetId)
      : undefined;

  const dragLineOriginPlanet = dragOriginPlanet ?? measureDragOriginPlanet;
  const dragLineOriginPosition =
    dragLineOriginPlanet?.position ?? dragOriginStructure?.position ?? null;

  const dragLineStart =
    pathLineFrom !== null
      ? (() => {
          const center = clickToPixel(pathLineFrom);
          const s = scale.value;
          const tx = translateX.value;
          const ty = translateY.value;
          return { x: center.x * s + tx, y: center.y * s + ty };
        })()
      : dragLineOriginPosition !== null
        ? (() => {
            const center = clickToPixel(dragLineOriginPosition);
            const s = scale.value;
            const tx = translateX.value;
            const ty = translateY.value;
            return { x: center.x * s + tx, y: center.y * s + ty };
          })()
        : null;

  const draftPathVertices = (() => {
    if (pathDraft === null) {
      return undefined;
    }
    const start = pathSourcePosition(
      pathDraft.source,
      gameState.map.planets,
      gameState.fleets,
      gameState.spaceStructures ?? [],
    );
    if (start === null) {
      return undefined;
    }
    const vertices: RouteVertex[] = [start, ...pathDraft.committed];
    if (pathDraft.pending !== null) {
      vertices.push(pathDraft.pending);
    }
    return vertices.length > 1 ? vertices : undefined;
  })();

  const pathChoiceWarning =
    pathDraft?.pending !== null &&
    pathDraft?.pending !== undefined &&
    gameState !== null &&
    humanPlayer !== undefined &&
    pathDraft.pending.planetId === undefined &&
    pathDraft.pending.structureId === undefined &&
    stopStrandsFleet(
      pathDraft.pending,
      Math.max(
        0,
        pathFuelBudget(pathDraft.source, gameState.fleets, humanPlayer.techLevel) -
          routeLength([
            pathSourcePosition(
              pathDraft.source,
              gameState.map.planets,
              gameState.fleets,
              gameState.spaceStructures ?? [],
            ) ?? pathDraft.pending,
            ...pathDraft.committed,
            pathDraft.pending,
          ]),
      ),
      gameState.map.planets,
    );

  const canAddNextPath = (() => {
    if (pathDraft?.pending === null || pathDraft?.pending === undefined || humanPlayer === undefined) {
      return false;
    }
    const start = pathSourcePosition(
      pathDraft.source,
      gameState.map.planets,
      gameState.fleets,
      gameState.spaceStructures ?? [],
    );
    if (start === null) {
      return false;
    }
    const spent = routeLength([start, ...pathDraft.committed, pathDraft.pending]);
    return pathFuelBudget(pathDraft.source, gameState.fleets, humanPlayer.techLevel) - spent >= 0.05;
  })();

  const commitDraftStops = (stops: RouteVertex[]) => {
    if (pathDraft === null || gameState === null || humanPlayer === undefined || stops.length === 0) {
      setPathDraft(null);
      return;
    }
    const last = stops[stops.length - 1];
    const toPlanetId = pathDestinationId(last);
    if (pathDraft.source.kind === 'fleet') {
      if (pathDraft.split === true) {
        const fleetId = pathDraft.source.fleetId;
        const fleet = gameState.fleets.find((candidate) => candidate.id === fleetId);
        if (fleet === undefined) {
          setPathDraft(null);
          return;
        }
        const remaining = fleetRemainingAfterSplits(fleet, queuedOrders);
        const defaultShips = Math.min(1, remaining.shipCount);
        const defaultBuilders =
          defaultShips < 1 ? Math.min(1, remaining.builderCount ?? 0) : 0;
        setPendingFleet({
          fromPlanetId: '',
          toPlanetId,
          shipCount: defaultShips,
          ...(defaultBuilders > 0 ? { builderCount: defaultBuilders } : {}),
          stops,
          splitFleetId: fleetId,
        });
        setPathDraft(null);
        return;
      }
      queueFleetCourseChange({
        fromPlanetId: '',
        toPlanetId,
        shipCount: 0,
        stops,
        redirectFleetId: pathDraft.source.fleetId,
      });
      setPathDraft(null);
      return;
    }
    const fromPlanetId =
      pathDraft.source.kind === 'structure'
        ? pathDraft.source.structureId
        : pathDraft.source.planetId;
    const originPlanet = gameState.map.planets.find((planet) => planet.id === fromPlanetId);
    const originStructure = (gameState.spaceStructures ?? []).find(
      (site) => site.id === fromPlanetId,
    );
    const originShips = originPlanet?.shipCount ?? originStructure?.shipCount ?? 0;
    const shipsAlreadyQueuedFromOrigin = queuedOrders
      .filter(
        (order) => !isBuildOrder(order) && isLaunchOrder(order) && order.fromPlanetId === fromPlanetId,
      )
      .reduce((sum, order) => sum + order.shipCount, 0);
    const maxShips = Math.max(0, originShips - shipsAlreadyQueuedFromOrigin);
    setPendingFleet({
      fromPlanetId,
      toPlanetId,
      shipCount: Math.min(1, maxShips),
      stops,
    });
    setPathDraft(null);
  };

  const addNextPathPoint = () => {
    if (pathDraft?.pending === null || pathDraft?.pending === undefined) {
      return;
    }
    setPathDraft({
      ...pathDraft,
      committed: [...pathDraft.committed, pathDraft.pending],
      pending: null,
      extending: true,
    });
  };

  const selectionHint = boxSelectHint(boxSelectAction, boxSelectPhase, boxSelectMode);
  const boxTroopPercent = Math.round(boxSliderValue * 100);

  return (
    <View style={styles.root}>
      <View style={[styles.statusBar, { paddingTop: insets.top + 8 }]}>
        <Text style={styles.statusMain}>
          {isViewingFinishedGame
            ? 'Final State'
            : `Turn ${roundNumber} · ${
                showingAiObserver
                  ? `Watching: ${pendingAiPlayer?.name ?? 'AI'}'s Turn`
                  : isHumanTurn
                    ? 'Your turn'
                    : "AI's turn"
              }`}
        </Text>
        <Text style={styles.statusSub}>
          {isViewingFinishedGame
            ? humanWon
              ? 'You won!'
              : winnerId === null
                ? 'Game ended'
                : `${winnerPlayer?.name ?? 'Your opponent'} won`
            : `Gold ${humanPlayer.gold} · Tech Level ${humanPlayer.techLevel}`}
        </Text>
      </View>

      {isReadOnly && (
        <View style={styles.spectatorBanner}>
          <Text style={styles.spectatorBannerText}>
            It's {currentTurnPlayerName}'s turn
          </Text>
        </View>
      )}

      {(isHumanTurn || showingAiObserver) &&
        status === 'active' &&
        !isKnockoutTurn &&
        !showingForfeitPrompt &&
        !showingCommanderNotice &&
        !isReadOnly &&
        !isViewingFinishedGame && (
        <>
          <Pressable
            style={[styles.headerMenuTrigger, { top: insets.top + 8 }]}
            onPress={() => setShowHeaderMenu((prev) => !prev)}
            hitSlop={8}
          >
            <Text style={styles.headerMenuTriggerText}>⋮</Text>
            {headerMenuBadgeCount > 0 && (
              <View style={styles.headerMenuTriggerBadge}>
                <Text style={styles.headerMenuTriggerBadgeText}>
                  {headerMenuBadgeLabel}
                </Text>
              </View>
            )}
          </Pressable>
          {showHeaderMenu && (
            <>
              <Pressable
                style={styles.headerMenuBackdrop}
                onPress={() => setShowHeaderMenu(false)}
              />
              <View style={[styles.headerMenuPanel, { top: insets.top + 8 + 36 }]}>
                {isAsyncGame ? (
                  <Pressable
                    style={styles.headerMenuRow}
                    disabled={isSavingExit}
                    onPress={handleExitGame}
                  >
                    <Text style={styles.headerMenuRowText}>Exit Game</Text>
                    {isSavingExit && (
                      <ActivityIndicator size="small" color={COLORS.accent} />
                    )}
                  </Pressable>
                ) : (
                  <Pressable style={styles.headerMenuRow} onPress={handleExitToHome}>
                    <Text style={styles.headerMenuRowText}>Exit to Home</Text>
                  </Pressable>
                )}
                {asyncGameId != null && (
                  <Pressable
                    style={styles.headerMenuRow}
                    onPress={() => {
                      setShowHeaderMenu(false);
                      setShowConversationModal(true);
                    }}
                  >
                    <Text style={styles.headerMenuRowText}>💬 Chat</Text>
                    {unreadMessageCount > 0 && (
                      <View style={styles.headerMenuUnreadBadge}>
                        <Text style={styles.headerMenuBadgeText}>
                          {unreadMessageCount > 99 ? '99+' : unreadMessageCount}
                        </Text>
                      </View>
                    )}
                  </Pressable>
                )}
                <Pressable
                  style={styles.headerMenuRow}
                  onPress={() => {
                    setShowHeaderMenu(false);
                    setShowQueuedModal(true);
                  }}
                >
                  <Text style={styles.headerMenuRowText}>Queued</Text>
                  <View style={styles.headerMenuBadge}>
                    <Text style={styles.headerMenuBadgeText}>{queuedOrderCount}</Text>
                  </View>
                </Pressable>
                <Pressable
                  style={styles.headerMenuRow}
                  onPress={() => {
                    setShowHeaderMenu(false);
                    setShowResearchModal(true);
                  }}
                >
                  <Text style={styles.headerMenuRowText}>R&D</Text>
                </Pressable>
                <Pressable
                  style={styles.headerMenuRow}
                  onPress={() => {
                    setShowHeaderMenu(false);
                    setShowPerTurnModal(true);
                  }}
                >
                  <Text style={styles.headerMenuRowText}>Per Turn</Text>
                </Pressable>
                <Pressable
                  style={styles.headerMenuRow}
                  onPress={() => {
                    setShowHeaderMenu(false);
                    setShowStrategicMapModal(true);
                  }}
                >
                  <Text style={styles.headerMenuRowText}>Map</Text>
                </Pressable>
                {humanCombatEvents.length > 0 && (
                  <Pressable
                    style={styles.headerMenuRow}
                    onPress={() => {
                      setShowHeaderMenu(false);
                      setBattleReportForcedOpen(true);
                    }}
                  >
                    <Text style={styles.headerMenuRowText}>Battles</Text>
                  </Pressable>
                )}
                <Pressable
                  style={styles.headerMenuRow}
                  onPress={() => {
                    setShowHeaderMenu(false);
                    setShowReportModal(true);
                  }}
                >
                  <Text style={styles.headerMenuRowText}>Report</Text>
                </Pressable>
                <Pressable
                  style={styles.headerMenuRow}
                  disabled={isSavingExit}
                  onPress={handleViewRules}
                >
                  <Text style={styles.headerMenuRowText}>📖 Rules</Text>
                  {isSavingExit && (
                    <ActivityIndicator size="small" color={COLORS.accent} />
                  )}
                </Pressable>
                <Pressable
                  style={styles.headerMenuRow}
                  disabled={isSubmittingTurn || isResolvingAiTurns || isEndingGame}
                  onPress={handleForfeit}
                >
                  <Text style={[styles.headerMenuRowText, styles.headerMenuRowDanger]}>
                    Forfeit
                  </Text>
                </Pressable>
                <Pressable
                  style={styles.headerMenuRow}
                  disabled={isSubmittingTurn || isResolvingAiTurns || isEndingGame}
                  onPress={handleEndGame}
                >
                  <Text style={[styles.headerMenuRowText, styles.headerMenuRowDanger]}>
                    End Game
                  </Text>
                  {isEndingGame && (
                    <ActivityIndicator size="small" color={COLORS.defeat} />
                  )}
                </Pressable>
              </View>
            </>
          )}
        </>
      )}

      <View
        ref={mapAreaRef}
        style={[
          styles.mapArea,
          showMapKnockoutOverlay && { backgroundColor: KNOCKOUT_MAP_BG_COLOR },
        ]}
        onLayout={(e) => {
          const { width, height } = e.nativeEvent.layout;
          viewportWidth.value = width;
          viewportHeight.value = height;
          setMapViewportSize((prev) =>
            prev.width === width && prev.height === height ? prev : { width, height },
          );
          measureMapArea();
        }}
      >
        {dragLineStart !== null && dragFingerLocal !== null && (
          <DragLine
            startX={dragLineStart.x}
            startY={dragLineStart.y}
            endX={dragFingerLocal.x}
            endY={dragFingerLocal.y}
          />
        )}
        {outOfRangeMessage && (
          <View style={styles.outOfRangeOverlay} pointerEvents="none">
            <Text style={styles.outOfRangeText}>Out of range</Text>
          </View>
        )}
        {boxSelectTooFarWarning && (
          <View style={styles.outOfRangeOverlay} pointerEvents="none">
            <Text style={styles.outOfRangeText}>Too far for some troops</Text>
          </View>
        )}
        {boxSelectRect !== null && boxSelectPhase === 'drawing' && (
          <View
            style={[
              styles.boxSelectRect,
              {
                left: Math.min(boxSelectRect.x1, boxSelectRect.x2),
                top: Math.min(boxSelectRect.y1, boxSelectRect.y2),
                width: Math.abs(boxSelectRect.x2 - boxSelectRect.x1),
                height: Math.abs(boxSelectRect.y2 - boxSelectRect.y1),
              },
            ]}
            pointerEvents="none"
          />
        )}
        {selectionHint !== null && (
          <View style={styles.boxSelectHintOverlay} pointerEvents="none">
            <Text style={styles.boxSelectHintText}>{selectionHint}</Text>
          </View>
        )}
        <Animated.View
          style={[
            {
              position: 'absolute',
              width: mapPixelWidth,
              height: mapPixelHeight,
              overflow: 'visible',
            },
            starfieldAnimatedStyle,
          ]}
          pointerEvents="none"
        >
          <StarfieldLayer
            stars={stars}
            mapPixelWidth={mapPixelWidth}
            mapPixelHeight={mapPixelHeight}
          />
        </Animated.View>
        <GestureDetector gesture={mapGesture}>
          <View style={styles.mapGestureHost}>
            <Animated.View
              style={[
                {
                  width: mapPixelWidth,
                  height: mapPixelHeight,
                  overflow: 'visible',
                },
                animatedStyle,
              ]}
            >
              {map.planets.map((planet) => (
                <PlanetNode
                  key={planet.id}
                  planet={planet}
                  color={
                    isViewingFinishedGame && !viewerIsWinner && winnerId !== null
                      ? getFinishedViewerPlanetColor(
                          planet,
                          winnerId,
                          winnerPlayer?.homePlanetId,
                          humanPlayer.homePlanetId,
                        )
                      : planetFillColor(
                          planet,
                          effectiveViewingPlayerId,
                          showingAiObserver
                            ? (pendingAiPlayer?.homePlanetId ?? humanPlayer.homePlanetId)
                            : humanPlayer.homePlanetId,
                        )
                  }
                  isOwned={planet.owner === effectiveViewingPlayerId}
                  isSelected={planet.id === selectedPlanetId}
                  isDragOrigin={
                    planet.id === dragOriginPlanetId || planet.id === dragHoverPlanetId
                  }
                  isBoxSelected={boxSelectedPlanetIds.includes(planet.id)}
                  adjustedShipCount={Math.max(
                    0,
                    planet.shipCount - (queuedShipsPerPlanet[planet.id] ?? 0),
                  )}
                  builderCount={Math.max(
                    0,
                    (planet.builderCount ?? 0) - (queuedBuildersPerPlanet[planet.id] ?? 0),
                  )}
                  splitGarrison={totalAnnihilation}
                  hadBattleThisTurn={
                    battlePlanetKeys.has(planet.id) || battlePlanetKeys.has(planet.name)
                  }
                  hasQueuedBuildThisTurn={planet.buildings.some(
                    (building) => building.builtOnRound === currentRound,
                  )}
                />
              ))}
              {(() => {
                const tooltipRangeSite =
                  structureTooltip !== null &&
                  structureTooltip.remnant === undefined &&
                  structureTooltip.site.complete &&
                  structureTooltip.site.kind === 'turret' &&
                  structureTooltip.site.ownerId === effectiveViewingPlayerId
                    ? structureTooltip.site
                    : null;
                const pinnedSite =
                  pinnedTurretRangeId !== null
                    ? (gameState.spaceStructures ?? []).find(
                        (candidate) =>
                          candidate.id === pinnedTurretRangeId &&
                          candidate.complete &&
                          candidate.kind === 'turret' &&
                          candidate.ownerId === effectiveViewingPlayerId,
                      )
                    : undefined;
                const site = tooltipRangeSite ?? pinnedSite;
                if (site === null || site === undefined) {
                  return null;
                }
                const liveSite =
                  (gameState.spaceStructures ?? []).find(
                    (candidate) => candidate.id === site.id,
                  ) ?? site;
                const ownerTech =
                  players.find((player) => player.id === liveSite.ownerId)?.techLevel ?? 0;
                const rangePx = turretRangeClicks(ownerTech) * CELL_SIZE;
                const center = clickToPixel(liveSite.position);
                return (
                  <Svg
                    key={`turret-range-${liveSite.id}`}
                    width={mapPixelWidth}
                    height={mapPixelHeight}
                    style={StyleSheet.absoluteFill}
                    pointerEvents="none"
                  >
                    <Circle
                      cx={center.x}
                      cy={center.y}
                      r={rangePx}
                      fill="rgba(120, 160, 220, 0.12)"
                      stroke="rgba(160, 190, 240, 0.75)"
                      strokeWidth={2}
                      strokeDasharray="6 4"
                    />
                  </Svg>
                );
              })()}
              {(gameState.spaceStructures ?? []).map((site) => {
                const color =
                  site.ownerId === humanPlayer.id
                    ? FLEET_MOTION_COLOR
                    : site.ownerId === 'neutral'
                      ? NEUTRAL_COLOR
                      : ENEMY_PLANET_COLOR;
                const parked = fleets.filter((fleet) => isFleetParkedOnStructure(fleet, site));
                const fighterCount =
                  site.shipCount + parked.reduce((sum, fleet) => sum + fleet.shipCount, 0);
                const builderCount =
                  site.builderCount +
                  parked.reduce((sum, fleet) => sum + (fleet.builderCount ?? 0), 0);
                const remnantHit = (gameState.structureBattleRemnants ?? []).some(
                  (remnant) => remnant.id === site.id,
                );
                return (
                  <SpaceStructureMarker
                    key={site.id}
                    site={site}
                    color={color}
                    highlighted={
                      site.id === dragOriginPlanetId ||
                      site.id === dragHoverPlanetId ||
                      site.id === structureTooltip?.site.id
                    }
                    fighterCount={fighterCount}
                    builderCount={builderCount}
                    hadBattleThisTurn={
                      remnantHit ||
                      humanCombatEvents.some((event) => event.planetId === site.id)
                    }
                    showCaptureChoiceCue={
                      site.awaitingCaptureChoice === true &&
                      site.ownerId === effectiveViewingPlayerId
                    }
                  />
                );
              })}
              {(gameState.structureBattleRemnants ?? [])
                .filter((remnant) => {
                  const live = (gameState.spaceStructures ?? []).some(
                    (site) => site.id === remnant.id,
                  );
                  if (live) {
                    return false;
                  }
                  if (remnant.previousOwnerId === effectiveViewingPlayerId) {
                    return true;
                  }
                  return (
                    remnant.victorId === effectiveViewingPlayerId &&
                    remnant.outcome === 'destroyed'
                  );
                })
                .map((remnant) => {
                  // Destroyed sites show an X for both the former owner and the
                  // destroyer so either can reopen the fight from the map ghost.
                  const variant =
                    remnant.outcome === 'destroyed'
                      ? ('destroyed' as const)
                      : ('lost' as const);
                  return (
                    <SpaceStructureRemnantMarker
                      key={`remnant-${remnant.id}-${variant}`}
                      remnant={remnant}
                      variant={variant}
                      highlighted={structureTooltip?.remnant?.id === remnant.id}
                    />
                  );
                })}
              <FleetLayer
                fleets={fleets}
                planets={map.planets}
                spaceStructures={gameState.spaceStructures ?? []}
                queuedOrders={queuedOrders}
                scheduledMovements={scheduledMovements}
                humanPlayerId={humanPlayer.id}
                viewingPlayerId={effectiveViewingPlayerId}
                players={players}
                mapPixelWidth={mapPixelWidth}
                mapPixelHeight={mapPixelHeight}
                pathVertices={draftPathVertices}
                dragHighlightFleetId={
                  pathDraft?.extending === true && pathDraft.source.kind === 'fleet'
                    ? pathDraft.source.fleetId
                    : undefined
                }
                dragOriginId={dragOriginPlanetId}
                dragHoverId={dragHoverPlanetId}
              />
            </Animated.View>
          </View>
        </GestureDetector>
      </View>

      <Modal
        visible={pendingFleet !== null && !showingAiObserver}
        transparent
        animationType="fade"
        onRequestClose={() => {
          setIsEditingFleetShipCount(false);
          setFleetShipCountDraft('');
          setPendingFleet(null);
          setEditingOrderIndex(null);
        }}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            {pendingFleet?.splitFleetId === undefined && (
              <Pressable
                onPress={toggleSchedulePanel}
                hitSlop={8}
                style={[
                  styles.scheduleToggleBtn,
                  styles.scheduleToggleBtnCorner,
                  schedulePanelOpen && styles.scheduleToggleBtnActive,
                ]}
                accessibilityRole="button"
                accessibilityLabel="Schedule this movement every turn"
              >
                <RepeatIcon
                  color={schedulePanelOpen ? '#ffffff' : SCHEDULE_BADGE_COLOR}
                  size={18}
                />
              </Pressable>
            )}
            <Text style={styles.modalTitle}>
              {editingOrderIndex !== null
                ? 'Edit Fleet'
                : pendingFleet?.splitFleetId !== undefined
                  ? 'Split Fleet'
                  : 'Send Fleet'}
            </Text>
            {pendingOriginPlanet !== undefined && (
              <Text style={styles.modalRoute}>
                {pendingOriginPlanet.name} → {pendingDestPlanet?.name ?? 'space'}
              </Text>
            )}
            {pendingFleet?.stops !== undefined &&
              pendingFleet.stops.length > 0 &&
              pendingDestPlanet === undefined &&
              pendingOriginPlanet !== undefined &&
              humanPlayer !== undefined &&
              stopStrandsFleet(
                pendingFleet.stops[pendingFleet.stops.length - 1],
                effectiveRange(humanPlayer.techLevel) -
                  routeLength([
                    { ...pendingOriginPlanet.position, planetId: pendingOriginPlanet.id },
                    ...pendingFleet.stops,
                  ]),
                map.planets,
              ) && (
                <Text style={styles.pathWarning}>
                  These troops will not be able to reach a planet from here.
                </Text>
              )}
            {pendingTransitInfo !== null && (
              <Text style={styles.modalRouteInfo}>
                Distance: {pendingTransitInfo.clickDistLabel} clicks · ETA:{' '}
                {pendingTransitInfo.turnsInTransit} turn
                {pendingTransitInfo.turnsInTransit === 1 ? '' : 's'}
              </Text>
            )}
            <View style={styles.stepperRow}>
              <Text style={styles.sectionHint}>{totalAnnihilation ? 'Fighters' : 'Ships'}</Text>
              <View style={styles.stepperControls}>
                {totalAnnihilation && <ShipIcon size={18} />}
                <Pressable
                  style={styles.stepperBtn}
                  onPress={() => {
                    setIsEditingFleetShipCount(false);
                    setFleetShipCountDraft('');
                    if (pendingFleet !== null) {
                      setHasTouchedCurrentShipCount(true);
                      setPendingFleet({
                        ...pendingFleet,
                        shipCount: Math.max(0, pendingFleet.shipCount - 1),
                      });
                    }
                  }}
                  disabled={pendingFleet === null || pendingFleet.shipCount <= 0}
                >
                  <Text style={styles.stepperBtnText}>−</Text>
                </Pressable>
                {isEditingFleetShipCount ? (
                  <TextInput
                    ref={fleetShipCountInputRef}
                    style={styles.stepperValueInput}
                    value={fleetShipCountDraft}
                    onChangeText={(text) =>
                      setFleetShipCountDraft(text.replace(/[^0-9]/g, ''))
                    }
                    onBlur={applyFleetShipCountFromDraft}
                    onSubmitEditing={applyFleetShipCountFromDraft}
                    keyboardType="number-pad"
                    selectTextOnFocus
                    maxLength={String(modalMaxShips).length || 1}
                  />
                ) : (
                  <Pressable
                    style={styles.stepperValuePressable}
                    onPress={() => {
                      if (pendingFleet === null) {
                        return;
                      }
                      setHasTouchedCurrentShipCount(true);
                      setFleetShipCountDraft(String(pendingFleet.shipCount));
                      setIsEditingFleetShipCount(true);
                    }}
                    disabled={pendingFleet === null}
                  >
                    <Text style={styles.stepperValue}>{pendingFleet?.shipCount ?? 0}</Text>
                  </Pressable>
                )}
                <Pressable
                  style={styles.stepperBtn}
                  onPress={() => {
                    setIsEditingFleetShipCount(false);
                    setFleetShipCountDraft('');
                    if (pendingFleet !== null) {
                      setHasTouchedCurrentShipCount(true);
                      setPendingFleet({
                        ...pendingFleet,
                        shipCount: Math.min(modalMaxShips, pendingFleet.shipCount + 1),
                      });
                    }
                  }}
                  disabled={
                    pendingFleet === null || pendingFleet.shipCount >= modalMaxShips
                  }
                >
                  <Text style={styles.stepperBtnText}>+</Text>
                </Pressable>
                <Pressable
                  style={[
                    styles.stepperAllBtn,
                    (pendingFleet === null ||
                      modalMaxShips === 0 ||
                      pendingFleet.shipCount >= modalMaxShips) &&
                      styles.stepperAllBtnDisabled,
                  ]}
                  onPress={() => {
                    setIsEditingFleetShipCount(false);
                    setFleetShipCountDraft('');
                    if (pendingFleet !== null) {
                      setHasTouchedCurrentShipCount(true);
                      setPendingFleet({
                        ...pendingFleet,
                        shipCount: modalMaxShips,
                      });
                    }
                  }}
                  disabled={
                    pendingFleet === null ||
                    modalMaxShips === 0 ||
                    pendingFleet.shipCount >= modalMaxShips
                  }
                >
                  <Text
                    style={[
                      styles.stepperAllBtnText,
                      (pendingFleet === null ||
                        modalMaxShips === 0 ||
                        pendingFleet.shipCount >= modalMaxShips) &&
                        styles.stepperAllBtnTextDisabled,
                    ]}
                  >
                    All
                  </Text>
                </Pressable>
                <Text style={styles.stepperMax}>max {modalMaxShips}</Text>
              </View>
            </View>
            {totalAnnihilation &&
              (modalMaxBuilders > 0 || (pendingFleet?.builderCount ?? 0) > 0) && (
              <View style={styles.stepperRow}>
                <Text style={styles.sectionHint}>Builders</Text>
                <View style={styles.stepperControls}>
                  <BuilderIcon size={18} />
                  <Pressable
                    style={styles.stepperBtn}
                    onPress={() => {
                      if (pendingFleet !== null) {
                        setPendingFleet({
                          ...pendingFleet,
                          builderCount: Math.max(0, (pendingFleet.builderCount ?? 0) - 1),
                        });
                      }
                    }}
                    disabled={pendingFleet === null || (pendingFleet.builderCount ?? 0) <= 0}
                  >
                    <Text style={styles.stepperBtnText}>−</Text>
                  </Pressable>
                  <Pressable style={styles.stepperValuePressable} disabled>
                    <Text style={styles.stepperValue}>{pendingFleet?.builderCount ?? 0}</Text>
                  </Pressable>
                  <Pressable
                    style={styles.stepperBtn}
                    onPress={() => {
                      if (pendingFleet !== null) {
                        setPendingFleet({
                          ...pendingFleet,
                          builderCount: Math.min(
                            modalMaxBuilders,
                            (pendingFleet.builderCount ?? 0) + 1,
                          ),
                        });
                      }
                    }}
                    disabled={
                      pendingFleet === null ||
                      (pendingFleet.builderCount ?? 0) >= modalMaxBuilders
                    }
                  >
                    <Text style={styles.stepperBtnText}>+</Text>
                  </Pressable>
                  <Pressable
                    style={[
                      styles.stepperAllBtn,
                      (pendingFleet === null ||
                        modalMaxBuilders === 0 ||
                        (pendingFleet.builderCount ?? 0) >= modalMaxBuilders) &&
                        styles.stepperAllBtnDisabled,
                    ]}
                    onPress={() => {
                      if (pendingFleet !== null) {
                        setPendingFleet({
                          ...pendingFleet,
                          builderCount: modalMaxBuilders,
                        });
                      }
                    }}
                    disabled={
                      pendingFleet === null ||
                      modalMaxBuilders === 0 ||
                      (pendingFleet.builderCount ?? 0) >= modalMaxBuilders
                    }
                  >
                    <Text
                      style={[
                        styles.stepperAllBtnText,
                        (pendingFleet === null ||
                          modalMaxBuilders === 0 ||
                          (pendingFleet.builderCount ?? 0) >= modalMaxBuilders) &&
                          styles.stepperAllBtnTextDisabled,
                      ]}
                    >
                      All
                    </Text>
                  </Pressable>
                  <Text style={styles.stepperMax}>max {modalMaxBuilders}</Text>
                </View>
              </View>
            )}
            {existingScheduleForPending !== undefined && !schedulePanelOpen && (
              <View style={styles.scheduleSummaryRow}>
                <Pressable
                  onPress={toggleSchedulePanel}
                  style={styles.scheduleSummaryOpen}
                  accessibilityRole="button"
                  accessibilityLabel="Open scheduled movement settings"
                >
                  <View style={styles.scheduleToggleBtnCompact}>
                    <RepeatIcon color={SCHEDULE_BADGE_COLOR} size={11} />
                  </View>
                  <Text style={styles.scheduleSummaryText}>
                    Scheduled Troop Movements (will send every turn)
                    {' · '}
                    {existingScheduleForPending.amount === 'all'
                      ? 'All'
                      : existingScheduleForPending.amount}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => cancelScheduledMovement(existingScheduleForPending.id)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Delete scheduled movement"
                >
                  <Text style={styles.scheduleCancelIcon}>✕</Text>
                </Pressable>
              </View>
            )}
            {schedulePanelOpen && (
              <View style={styles.scheduleSettings}>
                <Text style={styles.scheduleSettingsTitle}>
                  Scheduled Troop Movements (will send every turn)
                </Text>
                <View style={styles.stepperControls}>
                  <Pressable
                    style={styles.stepperBtn}
                    onPress={() => {
                      setIsEditingScheduleAmount(false);
                      setScheduleAmountDraft('');
                      if (scheduleAmount === 'all') {
                        const fallback =
                          pendingFleet !== null && pendingFleet.shipCount > 0
                            ? pendingFleet.shipCount
                            : 1;
                        applyScheduleAmountChange(fallback);
                        return;
                      }
                      applyScheduleAmountChange(Math.max(1, scheduleAmount - 1));
                    }}
                  >
                    <Text style={styles.stepperBtnText}>−</Text>
                  </Pressable>
                  {isEditingScheduleAmount ? (
                    <TextInput
                      ref={scheduleAmountInputRef}
                      style={styles.stepperValueInput}
                      value={scheduleAmountDraft}
                      onChangeText={(text) =>
                        setScheduleAmountDraft(text.replace(/[^0-9]/g, ''))
                      }
                      onBlur={applyScheduleAmountFromDraft}
                      onSubmitEditing={applyScheduleAmountFromDraft}
                      keyboardType="number-pad"
                      selectTextOnFocus
                      maxLength={String(SCHEDULE_AMOUNT_MAX).length}
                    />
                  ) : (
                    <Pressable
                      style={styles.stepperValuePressable}
                      onPress={() => {
                        if (scheduleAmount === 'all') {
                          return;
                        }
                        setScheduleAmountDraft(String(scheduleAmount));
                        setIsEditingScheduleAmount(true);
                      }}
                      disabled={scheduleAmount === 'all'}
                    >
                      <Text style={styles.stepperValue}>
                        {scheduleAmount === 'all' ? 'All' : scheduleAmount}
                      </Text>
                    </Pressable>
                  )}
                  <Pressable
                    style={styles.stepperBtn}
                    onPress={() => {
                      setIsEditingScheduleAmount(false);
                      setScheduleAmountDraft('');
                      if (scheduleAmount === 'all') {
                        return;
                      }
                      applyScheduleAmountChange(
                        Math.min(SCHEDULE_AMOUNT_MAX, scheduleAmount + 1),
                      );
                    }}
                    disabled={scheduleAmount === 'all'}
                  >
                    <Text style={styles.stepperBtnText}>+</Text>
                  </Pressable>
                  <Pressable
                    style={[
                      styles.stepperAllBtn,
                      scheduleAmount === 'all' && styles.scheduleAllBtnActive,
                    ]}
                    onPress={() => {
                      setIsEditingScheduleAmount(false);
                      setScheduleAmountDraft('');
                      applyScheduleAmountChange('all');
                    }}
                  >
                    <Text
                      style={[
                        styles.stepperAllBtnText,
                        scheduleAmount === 'all' && styles.scheduleAllBtnTextActive,
                      ]}
                    >
                      All
                    </Text>
                  </Pressable>
                  <Text style={[styles.stepperMax, styles.scheduleStepperMaxSpacer]}>
                    max {modalMaxShips}
                  </Text>
                </View>
                <Pressable
                  style={styles.saveScheduleBtn}
                  onPress={handleSaveSchedule}
                >
                  <Text style={styles.saveScheduleBtnText}>Save Schedule</Text>
                </Pressable>
              </View>
            )}
            <View style={styles.modalActions}>
              <Pressable
                style={[styles.modalBtn, styles.modalBtnSecondary]}
                onPress={() => { setPendingFleet(null); setEditingOrderIndex(null); }}
              >
                <Text style={styles.modalBtnSecondaryText}>Cancel</Text>
              </Pressable>
              <Pressable style={[styles.modalBtn, styles.modalBtnPrimary]} onPress={handleConfirmFleet}>
                <Text style={styles.primaryButtonText}>
                  {(resolvedFleetShipCount === 0 && (pendingFleet?.builderCount ?? 0) === 0)
                    ? 'Cancel Order'
                    : 'Confirm'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={
          selectedPlanet !== undefined &&
          selectedPlanet.owner === viewingPlayerId
        }
        transparent
        animationType="fade"
        onRequestClose={dismissPlanetDetail}
      >
        <Pressable style={styles.modalBackdrop} onPress={dismissPlanetDetail}>
          <Pressable style={styles.planetModalStack} onPress={() => {}}>
            {showPlanetBattleAboveModal &&
              activePlanetBattleEvent !== undefined &&
              gameState !== null && (
                <View style={styles.planetBattleReportAbove}>
                  {activePlanetBattleEvent.kind === 'combat' ? (
                    <BattleReportCard
                      event={activePlanetBattleEvent}
                      localHumanPlayerId={localHumanPlayerId}
                      players={gameState.players}
                      turnEvents={turnReport}
                      planetClass={
                        classLabelForPlanet(
                          gameState.map.planets.find(
                            (p) => p.name === activePlanetBattleEvent.planetName,
                          ),
                        )
                      }
                    />
                  ) : (
                    <MultiwayBattleReportCard
                      event={activePlanetBattleEvent}
                      localHumanPlayerId={localHumanPlayerId}
                      players={gameState.players}
                      planetClass={
                        classLabelForPlanet(
                          gameState.map.planets.find(
                            (p) => p.name === activePlanetBattleEvent.planetName,
                          ),
                        )
                      }
                    />
                  )}
                </View>
              )}
            <View style={showBuildOrder ? styles.planetModalPair : styles.planetModalSingle}>
            <Pressable
              style={[styles.planetDetailCard, showBuildOrder && styles.planetDetailCardPaired]}
              onPress={() => {}}
            >
            <View style={styles.planetDetailHeader}>
              <View style={styles.planetDetailHeaderSpacer} />
              {selectedPlanet !== undefined && planetOutputMultiplier(selectedPlanet) > 1 && (
                <View style={styles.planetHeaderMultiplier} pointerEvents="none">
                  <Text style={styles.planetClassMultiplier}>
                    {formatOutputMultiplier(planetOutputMultiplier(selectedPlanet))}
                  </Text>
                </View>
              )}
              <Text style={styles.planetDetailName}>{selectedPlanet?.name}</Text>
              <Pressable
                onPress={dismissPlanetDetail}
                hitSlop={12}
                style={styles.planetDetailHeaderClose}
              >
                <Text style={styles.planetDetailClose}>✕</Text>
              </Pressable>
            </View>
            <View style={styles.planetInfoRow}>
              <View
                style={[styles.planetClassTile, { backgroundColor: selectedPlanetFillColor }]}
              >
                  <Text
                    style={[
                      styles.planetClassTileText,
                      {
                        transform: [
                          {
                            translateY: planetClassOpticalOffsetY(
                              selectedPlanet?.class ?? '',
                              24,
                            ),
                          },
                        ],
                      },
                    ]}
                  >
                    {displayPlanetClass(selectedPlanet?.class ?? '')}
                  </Text>
                </View>
              <View style={styles.troopsSummary}>
                <Text style={styles.troopsSummaryValue}>{selectedPlanet?.shipCount ?? 0}</Text>
                <Text style={styles.troopsSummaryLabel}>
                  {totalAnnihilation ? 'fighters' : 'troops'}
                </Text>
              </View>
              {totalAnnihilation && (
                <View style={styles.troopsSummary}>
                  <Text style={styles.troopsSummaryValue}>
                    {selectedPlanet?.builderCount ?? 0}
                  </Text>
                  <Text style={styles.troopsSummaryLabel}>builders</Text>
                </View>
              )}
            </View>

            {!showingAiObserver && selectedPlanetSchedules.length > 0 && (
              <View style={styles.planetScheduleList}>
                {selectedPlanetSchedules.map((movement) => {
                  const destName =
                    gameState?.map.planets.find((p) => p.id === movement.toPlanetId)?.name ??
                    movement.toPlanetId;
                  const amountLabel =
                    movement.amount === 'all' ? 'all' : String(movement.amount);
                  return (
                    <View key={movement.id} style={styles.planetScheduleRow}>
                      <Text style={styles.planetScheduleRowText}>
                        ⟳ every turn → {destName} ({amountLabel})
                      </Text>
                      <Pressable
                        onPress={() => {
                          if (planetModalPressLockedRef.current) {
                            return;
                          }
                          cancelScheduledMovement(movement.id);
                        }}
                        hitSlop={8}
                        accessibilityRole="button"
                        accessibilityLabel="Cancel scheduled movement"
                      >
                        <Text style={styles.scheduleCancelIcon}>✕</Text>
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            )}

            {!showingAiObserver && (
              <View style={styles.buildChipRow}>
                <Pressable
                  style={[
                    styles.buildChip,
                    noBuildSlotsRemaining && styles.buildChipDisabled,
                  ]}
                  onPress={() => handleBuildChipPress('factory')}
                  disabled={noBuildSlotsRemaining}
                >
                    <Text
                    style={[
                      styles.buildChipText,
                      noBuildSlotsRemaining && styles.buildChipTextDisabled,
                    ]}
                  >
                    Factory
                  </Text>
                  {selectedPlanet !== undefined && (
                    <Text
                      style={[
                        styles.buildChipCost,
                        noBuildSlotsRemaining && styles.buildChipTextDisabled,
                      ]}
                    >
                      {scaledBuildingCost('factory', selectedPlanet)}
                    </Text>
                  )}
                </Pressable>
                <Pressable
                  style={[
                    styles.buildChip,
                    noBuildSlotsRemaining && styles.buildChipDisabled,
                  ]}
                  onPress={() => handleBuildChipPress('researchLab')}
                  disabled={noBuildSlotsRemaining}
                >
                    <Text
                    style={[
                      styles.buildChipText,
                      noBuildSlotsRemaining && styles.buildChipTextDisabled,
                    ]}
                  >
                    Research Lab
                  </Text>
                  {selectedPlanet !== undefined && (
                    <Text
                      style={[
                        styles.buildChipCost,
                        noBuildSlotsRemaining && styles.buildChipTextDisabled,
                      ]}
                    >
                      {scaledBuildingCost('researchLab', selectedPlanet)}
                    </Text>
                  )}
                </Pressable>
              </View>
            )}

            {buildError !== null && (
              <Text style={styles.buildErrorLabel}>{buildError}</Text>
            )}

            <View style={styles.buildingSlotsGrid}>
              {Array.from({ length: selectedPlanet?.buildingSlots ?? 0 }).map((_, slotIndex) => {
                const building = selectedPlanet?.buildings[slotIndex];
                const slotFilled = building !== undefined;
                const slotStyle = [
                  styles.buildingSlotTile,
                  slotFilled ? styles.buildingSlotFilled : styles.buildingSlotEmpty,
                  slotFilled &&
                    building.builtOnRound === gameState.roundNumber &&
                    styles.buildingSlotUnderConstruction,
                ];
                if (!slotFilled) {
                  return <View key={`building-slot-${slotIndex}`} style={slotStyle} />;
                }
                if (showingAiObserver) {
                  return (
                    <View key={`building-slot-${slotIndex}`} style={slotStyle}>
                      <Text style={styles.buildingSlotLabel}>
                        {building.type === 'factory' ? '🏭' : '🔬'}
                      </Text>
                    </View>
                  );
                }
                return (
                  <Pressable
                    key={`building-slot-${slotIndex}`}
                    style={slotStyle}
                    onPress={() => handleFilledBuildingSlotPress(slotIndex)}
                  >
                    <Text style={styles.buildingSlotLabel}>
                      {building.type === 'factory' ? '🏭' : '🔬'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {!showingAiObserver && selectedPlanetFactories > 0 && (
              <View style={styles.productionSliderSection}>
                <PlatformSlider
                  minimumValue={0}
                  maximumValue={1}
                  value={selectedPlanet?.productionSlider ?? 0.5}
                  onSlidingStart={() => {
                    if ((selectedPlanet?.productionSlider ?? 0) <= 0) {
                      setDeferBuildOrder(true);
                    }
                  }}
                  onSlidingComplete={() => {
                    setDeferBuildOrder(false);
                  }}
                  onValueChange={(value) => {
                    if (planetModalPressLockedRef.current || selectedPlanet === undefined) {
                      return;
                    }
                    setProductionSlider(selectedPlanet.id, value);
                  }}
                  minimumTrackTintColor={COLORS.accent}
                  maximumTrackTintColor={COLORS.border}
                  thumbTintColor={COLORS.accent}
                />
                <Text style={styles.productionSplitLabel}>
                  {Math.round((selectedPlanet?.productionSlider ?? 0.5) * 100)}%{' '}
                  {totalAnnihilation ? 'build time' : 'troops'} /{' '}
                  {100 - Math.round((selectedPlanet?.productionSlider ?? 0.5) * 100)}% gold
                </Text>
                <Text style={styles.productionOutputLabel}>
                  {totalAnnihilation
                    ? `${formatProductionAmount(selectedPlanetLiveOutput.troops)} build time/turn`
                    : `⚔ ${formatProductionAmount(selectedPlanetLiveOutput.troops)} troops/turn`}
                  {' · 💰 '}
                  {formatProductionAmount(selectedPlanetLiveOutput.gold)} gold/turn
                </Text>
              </View>
            )}
          </Pressable>
          {showBuildOrder && selectedPlanet !== undefined && (
            <Pressable style={styles.buildOrderWrap} onPress={() => {}}>
              <BuildOrderPanel
                buildTimePerTurn={selectedPlanetLiveOutput.troops}
                wholeBuildTime={wholeBuildTime}
                plan={selectedPlanet.buildPlan}
                onChangePlan={(plan) => setPlanetBuildPlan(selectedPlanet.id, plan)}
              />
            </Pressable>
          )}
            </View>
          {Platform.OS === 'web' && !planetModalArmed && (
            <View pointerEvents="auto" style={styles.planetModalOpeningShield} />
          )}
          </Pressable>
        </Pressable>
      </Modal>

      <Modal
        visible={
          selectedPlanet !== undefined &&
          selectedPlanet.owner !== viewingPlayerId &&
          (selectedPlanet.fogSight === 'scouted' ||
            normalizeVisibility(gameState.visibility) === 'classic')
        }
        transparent
        animationType="fade"
        onRequestClose={dismissPlanetDetail}
      >
        <Pressable style={styles.modalBackdrop} onPress={dismissPlanetDetail}>
          <Pressable style={styles.planetDetailCard} onPress={() => {}}>
            <View style={styles.planetDetailHeader}>
              <View style={styles.planetDetailHeaderSpacer} />
              <Text style={styles.planetDetailName}>{selectedPlanet?.name}</Text>
              <Pressable
                onPress={dismissPlanetDetail}
                hitSlop={12}
                style={styles.planetDetailHeaderClose}
              >
                <Text style={styles.planetDetailClose}>✕</Text>
              </Pressable>
            </View>
            <View style={styles.planetInfoRow}>
              <View
                style={[styles.planetClassTile, { backgroundColor: selectedPlanetFillColor }]}
              >
                <Text
                  style={[
                    styles.planetClassTileText,
                    {
                      transform: [
                        {
                          translateY: planetClassOpticalOffsetY(selectedPlanet?.class ?? '', 24),
                        },
                      ],
                    },
                  ]}
                >
                  {displayPlanetClass(selectedPlanet?.class ?? '')}
                </Text>
              </View>
              {selectedPlanet?.fogSight === 'scouted' && (
                <View style={styles.troopsSummary}>
                  <Text style={styles.troopsSummaryValue}>{selectedPlanet?.shipCount ?? 0}</Text>
                  <Text style={styles.troopsSummaryLabel}>troops</Text>
                </View>
              )}
            </View>
            {selectedPlanet?.fogSight === 'scouted' ? (
              <Text style={styles.researchLine}>
                {getOwnerName(selectedPlanet.owner, players)}
              </Text>
            ) : (
              <Text style={styles.researchLine}>Owner and garrison unknown</Text>
            )}
          </Pressable>
          {Platform.OS === 'web' && !planetModalArmed && (
            <View pointerEvents="auto" style={styles.planetModalOpeningShield} />
          )}
        </Pressable>
      </Modal>

      <Modal
        visible={showPlanetBattleOnly}
        transparent
        animationType="fade"
        onRequestClose={dismissPlanetBattleReport}
      >
        <Pressable style={styles.modalBackdrop} onPress={dismissPlanetBattleReport}>
          <Pressable style={styles.planetBattleOnlyCard} onPress={() => {}}>
            {activePlanetBattleEvent !== undefined && gameState !== null && (
              activePlanetBattleEvent.kind === 'combat' ? (
                <BattleReportCard
                  event={activePlanetBattleEvent}
                  localHumanPlayerId={localHumanPlayerId}
                  players={gameState.players}
                  turnEvents={turnReport}
                  planetClass={
                    classLabelForPlanet(
                      gameState.map.planets.find(
                        (p) => p.name === activePlanetBattleEvent.planetName,
                      ),
                    )
                  }
                />
              ) : activePlanetBattleEvent.kind === 'turret_defense' ? (
                <TurretDefenseReportCard
                  event={activePlanetBattleEvent}
                  localHumanPlayerId={localHumanPlayerId}
                  players={gameState.players}
                />
              ) : (
                <MultiwayBattleReportCard
                  event={activePlanetBattleEvent}
                  localHumanPlayerId={localHumanPlayerId}
                  players={gameState.players}
                  planetClass={
                    classLabelForPlanet(
                      gameState.map.planets.find(
                        (p) => p.name === activePlanetBattleEvent.planetName,
                      ),
                    )
                  }
                />
              )
            )}
            <Pressable
              style={[styles.primaryButton, styles.battleReportCloseButton]}
              onPress={dismissPlanetBattleReport}
            >
              <Text style={styles.primaryButtonText}>Close</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>

      <Modal
        visible={showResearchModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowResearchModal(false)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setShowResearchModal(false)}>
          <Pressable style={styles.modalCard} onPress={() => {}}>
            <View style={styles.researchHeader}>
              <Text style={styles.modalTitle}>Research Status</Text>
              <Pressable
                onPress={() => setShowResearchModal(false)}
                hitSlop={12}
                style={styles.researchCloseButton}
              >
                <Text style={styles.planetDetailClose}>✕</Text>
              </Pressable>
            </View>
            <Text style={styles.researchLine}>Tech Level {humanPlayer.techLevel}</Text>
            <Text style={styles.researchLine}>
              {formatResearchAmount(humanPlayer.researchPoints)} / {currentResearchThreshold}{' '}
              research points
            </Text>
            <Text style={styles.researchLine}>Active research labs: {activeResearchLabCount}</Text>
            <Text style={styles.researchLine}>
              Research per turn: {formatResearchAmount(researchPointsPerTurn)}
            </Text>
            {humanPlayer.techLevel >= MAX_TECH_LEVEL ? (
              <Text style={styles.researchProjection}>Maximum tech level reached</Text>
            ) : (
              <Text style={styles.researchProjection}>
                Turns to next level: {projectedTurnsToNextLevel}
              </Text>
            )}
          </Pressable>
        </Pressable>
      </Modal>

      <Modal
        visible={showPerTurnModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowPerTurnModal(false)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setShowPerTurnModal(false)}>
          <Pressable style={styles.modalCard} onPress={() => {}}>
            <View style={styles.researchHeader}>
              <Text style={styles.modalTitle}>Per Turn</Text>
              <Pressable
                onPress={() => setShowPerTurnModal(false)}
                hitSlop={12}
                style={styles.researchCloseButton}
              >
                <Text style={styles.planetDetailClose}>✕</Text>
              </Pressable>
            </View>
            <Text style={styles.researchLine}>Gold: {perTurnPreview.gold}</Text>
            <Text style={styles.researchLine}>Troops: {perTurnPreview.troops}</Text>
            {totalAnnihilation && (
              <Text style={styles.researchLine}>Builders: {perTurnPreview.builders}</Text>
            )}
            <Text style={styles.researchLine}>
              Research: {formatResearchAmount(perTurnPreview.research)}
            </Text>
          </Pressable>
        </Pressable>
      </Modal>

      <StrategicMapModal
        visible={showStrategicMapModal}
        onClose={() => setShowStrategicMapModal(false)}
        map={map}
        humanPlayerId={effectiveViewingPlayerId}
        colorForPlanet={(planet) =>
          planet.fogSight === 'scouted' ? scoutedPlanetColor(planet) : undefined
        }
      />

      {asyncGameId != null ? (
        <ConversationModal
          visible={showConversationModal}
          onClose={() => setShowConversationModal(false)}
          onMessagesRead={handleMessagesRead}
          gameId={asyncGameId}
          gameName={activeRecord?.name ?? ''}
          myUserId={currentUser?.id ?? 0}
        />
      ) : null}

      <Modal
        visible={showQueuedModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowQueuedModal(false)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setShowQueuedModal(false)}>
          <Pressable style={styles.modalCard} onPress={() => {}}>
            <View style={styles.researchHeader}>
              <Text style={styles.modalTitle}>Queued Orders</Text>
              <Pressable
                onPress={() => setShowQueuedModal(false)}
                hitSlop={12}
                style={styles.researchCloseButton}
              >
                <Text style={styles.planetDetailClose}>✕</Text>
              </Pressable>
            </View>
            {queuedModalItems.length === 0 && observerEconomyModalRows.length === 0 ? (
              <Text style={styles.queuedEmptyText}>No orders queued</Text>
            ) : (
              <>
              {queuedModalItems.map((item, index) => {
                if (item.kind === 'fleet') {
                  const { order, queueIndex } = item;
                  const originPlanet = map.planets.find((p) => p.id === order.fromPlanetId);
                  const destPlanet = map.planets.find((p) => p.id === order.toPlanetId);
                  const originLabel = order.holdFleetId
                    ? 'Hold fleet'
                    : order.redirectFleetId
                      ? 'Redirect fleet'
                      : order.splitFleetId
                        ? 'Split fleet'
                        : (originPlanet?.name ?? formatPlanetId(order.fromPlanetId));
                  const destLabel =
                    order.holdFleetId || order.redirectFleetId
                      ? ''
                      : (destPlanet?.name ??
                        (order.stops !== undefined
                          ? 'space'
                          : formatPlanetId(order.toPlanetId)));
                  return (
                    <View
                      key={`fleet-${order.fromPlanetId}-${order.toPlanetId}-${queueIndex}`}
                      style={styles.queuedModalRow}
                    >
                      <Text style={styles.queuedModalText} numberOfLines={1}>
                        {order.holdFleetId || order.redirectFleetId
                          ? originLabel
                          : `${originLabel} → ${destLabel} · ${cargoLabel(order.shipCount, order.builderCount)}`}
                      </Text>
                      {!showingAiObserver && (
                        <Pressable onPress={() => cancelQueuedOrder(queueIndex)} hitSlop={8}>
                          <Text style={styles.queueOverlayCancelText}>✕</Text>
                        </Pressable>
                      )}
                    </View>
                  );
                }

                const { group } = item;
                const planet = map.planets.find((p) => p.id === group.planetId);
                const planetLabel = planet?.name ?? formatPlanetId(group.planetId);
                const typeLabel = buildTypeLabel(group.buildingType);
                const count = group.buildingIndices.length;
                const buildLabel =
                  count > 1
                    ? `${buildTypePrefix(group.buildingType)} ${planetLabel} — ${count}× ${typeLabel}`
                    : `${buildTypePrefix(group.buildingType)} ${planetLabel} — ${typeLabel}`;
                return (
                  <View
                    key={`build-${group.planetId}-${group.buildingType}-${index}`}
                    style={styles.queuedModalRow}
                  >
                    <Text style={styles.queuedModalText} numberOfLines={1}>
                      {buildLabel}
                    </Text>
                    {!showingAiObserver && (
                      <Pressable
                        onPress={() => {
                          [...group.buildingIndices]
                            .sort((a, b) => b - a)
                            .forEach((idx) => cancelBuildOrder(group.planetId, idx));
                        }}
                        hitSlop={8}
                      >
                        <Text style={styles.queueOverlayCancelText}>✕</Text>
                      </Pressable>
                    )}
                  </View>
                );
              })}
              {observerEconomyModalRows.map((row) => (
                <View key={row.key} style={styles.queuedModalRow}>
                  <Text style={styles.queuedModalText} numberOfLines={1}>
                    {row.label}
                  </Text>
                </View>
              ))}
              </>
            )}
          </Pressable>
        </Pressable>
      </Modal>

      <Modal
        visible={showReportModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowReportModal(false)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setShowReportModal(false)}>
          <Pressable style={styles.modalCard} onPress={() => {}}>
            <View style={styles.researchHeader}>
              <Text style={styles.modalTitle}>Turn Report</Text>
              <Pressable
                onPress={() => setShowReportModal(false)}
                hitSlop={12}
                style={styles.researchCloseButton}
              >
                <Text style={styles.planetDetailClose}>✕</Text>
              </Pressable>
            </View>
            {reportSections.length === 0 ? (
              <Text style={styles.queuedEmptyText}>Nothing to report this turn.</Text>
            ) : (
              <ScrollView style={styles.reportModalScroll} nestedScrollEnabled>
                {reportSections.map((section, sectionIndex) => (
                  <View key={section.label}>
                    {sectionIndex > 0 && <View style={styles.reportSectionDivider} />}
                    <Text
                      style={[
                        styles.reportSectionHeader,
                        sectionIndex === 0 && styles.reportSectionHeaderFirst,
                      ]}
                    >
                      {section.label}
                    </Text>
                    {section.label === 'Built'
                      ? groupBuildCompleteEvents(
                          section.events.filter(
                            (event): event is BuildCompleteTurnEvent =>
                              event.kind === 'build_complete',
                          ),
                        ).map((item, index) => (
                          <Text
                            key={`${section.label}-${item.planetName}-${item.buildingType}-${index}`}
                            style={styles.reportModalLine}
                          >
                            {formatGroupedBuildComplete(item)}
                          </Text>
                        ))
                      : section.events.map((event, index) =>
                          event.kind === 'fleet_arrived' ? (
                            <FleetArrivedReportCard
                              key={`${section.label}-${event.kind}-${index}`}
                              event={event}
                            />
                          ) : (
                            <Text
                              key={`${section.label}-${event.kind}-${index}`}
                              style={styles.reportModalLine}
                            >
                              {formatTurnEvent(
                                event,
                                localHumanPlayerId,
                                gameState?.players,
                                turnReport,
                              )}
                            </Text>
                          ),
                        )}
                  </View>
                ))}
              </ScrollView>
            )}
          </Pressable>
        </Pressable>
      </Modal>

      <Modal
        visible={status === 'finished' && humanWon && !showingLockScreen && !showingForfeitPrompt && !showingCommanderNotice && !isViewingFinishedGame}
        transparent
        animationType="fade"
        onRequestClose={handleNewGame}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.victoryModalTitle}>Victory</Text>
            <Text style={styles.victoryModalMessage}>
              You are the last player standing! The galaxy is yours.
            </Text>
            <Pressable style={styles.primaryButton} onPress={handleNewGame}>
              <Text style={styles.primaryButtonText}>Return to Home</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal
        visible={status === 'finished' && !humanWon && winnerId !== null && !showingLockScreen && !showingForfeitPrompt && !showingCommanderNotice && !isViewingFinishedGame}
        transparent
        animationType="fade"
        onRequestClose={handleNewGame}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Game Over</Text>
            <Text style={styles.victoryModalMessage}>
              {winnerPlayer !== undefined
                ? `${winnerPlayer.name} is the last player standing.`
                : 'The galaxy has a new ruler.'}
            </Text>
            <Pressable style={styles.primaryButton} onPress={handleNewGame}>
              <Text style={styles.primaryButtonText}>Return to Home</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      {!isViewingFinishedGame &&
        isHumanTurn &&
        !showingAiObserver &&
        !showingForfeitPrompt &&
        !showingCommanderNotice &&
        status === 'active' &&
        !isReadOnly && (
        <>
          <Pressable
            style={[
              styles.endTurnButton,
              { bottom: insets.bottom + 16 },
              showBoxSelectMenu && styles.boxSelectAboveMenu,
              isSubmittingTurn && styles.endTurnButtonDisabled,
            ]}
            disabled={isSubmittingTurn}
            onPress={() => {
              cancelDrag();
              exitBoxSelect();
              if (isKnockoutTurn) {
                acknowledgeKnockout();
              } else {
                endTurn();
              }
              dismissPlanetDetail();
            }}
          >
            <Text style={styles.endTurnButtonText}>End Turn</Text>
          </Pressable>
          {!isKnockoutTurn && (
          <>
          {showBoxSelectMenu && (
            <Pressable
              style={styles.boxSelectMenuBackdrop}
              accessibilityLabel="Close planet actions"
              onPress={() => setShowBoxSelectMenu(false)}
            />
          )}
          {showBoxSelectMenu && (
            <View style={[styles.boxSelectMenu, { bottom: insets.bottom + 16 + 52 }]}>
              {BOX_SELECT_ACTIONS.map((action) => (
                <Pressable
                  key={action.id}
                  style={styles.headerMenuRow}
                  accessibilityRole="button"
                  onPress={() => enterBoxSelectAction(action.id)}
                >
                  <Text style={styles.headerMenuRowText}>{action.label}</Text>
                </Pressable>
              ))}
            </View>
          )}
          <Pressable
            style={[
              styles.scrollModeToggle,
              { bottom: insets.bottom + 16 + 52 },
              scrollMode && styles.scrollModeToggleActive,
            ]}
            accessibilityLabel={scrollMode ? 'Turn off scroll mode' : 'Turn on scroll mode'}
            accessibilityRole="button"
            accessibilityState={{ selected: scrollMode }}
            onPress={() => {
              setScrollModeEnabled(!scrollMode);
            }}
          >
            <ScrollModeToggleIcon color={scrollMode ? '#00c9d4' : COLORS.text} />
          </Pressable>
          <Pressable
            style={[
              styles.boxSelectToggle,
              { bottom: insets.bottom + 16 },
              (boxSelectMode || showBoxSelectMenu) && styles.boxSelectToggleActive,
            ]}
            accessibilityLabel={
              boxSelectMode
                ? 'Turn off planet actions'
                : showBoxSelectMenu
                  ? 'Close planet actions'
                  : 'Open planet actions'
            }
            accessibilityRole="button"
            onPress={() => {
              if (scrollMode) {
                setScrollModeEnabled(false);
              }
              if (boxSelectMode) {
                exitBoxSelect();
              } else {
                setShowBoxSelectMenu((open) => !open);
              }
            }}
          >
            <BoxSelectToggleIcon
              variant={boxSelectPhase === 'awaiting_destination' ? 'target' : 'select'}
              color={boxSelectMode || showBoxSelectMenu ? '#e0f7f9' : COLORS.text}
            />
          </Pressable>
          </>
          )}
        </>
      )}

      <Modal
        visible={boxSelectPhase === 'adjusting_slider' && boxSelectedPlanetIds.length > 0}
        transparent
        animationType="fade"
        onRequestClose={clearBoxSelection}
      >
        <Pressable style={styles.modalBackdrop} onPress={clearBoxSelection}>
          <Pressable style={styles.modalCard} onPress={() => {}}>
            <Text style={styles.modalTitle}>Production split</Text>
            <Text style={styles.productionOutputLabel}>
              {boxSelectedPlanetIds.length === 1
                ? '1 planet'
                : `${boxSelectedPlanetIds.length} planets`}
            </Text>
            <PlatformSlider
              minimumValue={0}
              maximumValue={1}
              value={boxSliderValue}
              onValueChange={setBoxSliderValue}
              minimumTrackTintColor={COLORS.accent}
              maximumTrackTintColor={COLORS.border}
              thumbTintColor={COLORS.accent}
            />
            <Text style={styles.productionSplitLabel}>
              {boxTroopPercent}% troops / {100 - boxTroopPercent}% gold
            </Text>
            <View style={styles.modalActions}>
              <Pressable
                style={[styles.modalBtn, styles.modalBtnSecondary]}
                onPress={clearBoxSelection}
              >
                <Text style={styles.modalBtnSecondaryText}>Cancel</Text>
              </Pressable>
              <Pressable
                style={[styles.modalBtn, styles.modalBtnPrimary]}
                onPress={() => {
                  setProductionSliders(boxSelectedPlanetIds, boxSliderValue);
                  clearBoxSelection();
                }}
              >
                <Text style={styles.primaryButtonText}>Apply</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {showingAiObserver && (
        <Pressable
          style={[
            styles.endTurnButton,
            { bottom: insets.bottom + 16 },
            !canAdvanceAi && styles.endTurnButtonDisabled,
          ]}
          disabled={!canAdvanceAi}
          onPress={() => {
            cancelDrag();
            advanceStagedAiTurn();
            dismissPlanetDetail();
          }}
        >
          <Text style={styles.endTurnButtonText}>End Turn</Text>
        </Pressable>
      )}

      {pathDraft?.extending === true && pathDraft.pending === null && (
        <View style={[styles.pathChoiceCard, { bottom: insets.bottom + 88 }]} pointerEvents="none">
          <Text style={styles.pathChoiceHint}>Drag the next point</Text>
        </View>
      )}

      {pathDraft?.pending !== null && pathDraft?.pending !== undefined && (
        <View
          style={[styles.pathChoiceCard, { bottom: insets.bottom + 88 }]}
          pointerEvents="box-none"
        >
          <View pointerEvents="auto">
            {pathChoiceWarning && (
              <Text style={styles.pathWarning}>
                These troops will not be able to reach a planet from here.
              </Text>
            )}
            <View style={styles.pathChoiceRow}>
              <Pressable style={styles.pathChoiceButton} onPress={cancelPathPoint}>
                <Text style={styles.pathChoiceButtonText}>Cancel</Text>
              </Pressable>
              <Pressable
                style={[
                  styles.pathChoiceButton,
                  !canAddNextPath && styles.pathChoiceButtonDisabled,
                ]}
                onPress={addNextPathPoint}
                disabled={!canAddNextPath}
              >
                <Text style={styles.pathChoiceButtonText}>Add next path</Text>
              </Pressable>
              <Pressable
                style={[styles.pathChoiceButton, styles.pathChoiceButtonPrimary]}
                onPress={() => {
                  if (pathDraft.pending === null) {
                    return;
                  }
                  commitDraftStops([...pathDraft.committed, pathDraft.pending]);
                }}
              >
                <Text style={styles.pathChoiceButtonPrimaryText}>Confirm</Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}

      {structureTooltip !== null && (() => {
        const liveSite =
          (gameState?.spaceStructures ?? []).find(
            (site) => site.id === structureTooltip.site.id,
          ) ?? structureTooltip.site;
        const parked = (gameState?.fleets ?? []).filter((fleet) =>
          isFleetParkedOnStructure(fleet, liveSite),
        );
        const fighterCount =
          liveSite.shipCount + parked.reduce((sum, fleet) => sum + fleet.shipCount, 0);
        const builderCount =
          liveSite.builderCount +
          parked.reduce((sum, fleet) => sum + (fleet.builderCount ?? 0), 0);
        const ownerTech =
          gameState?.players.find((player) => player.id === liveSite.ownerId)?.techLevel ??
          0;
        const remnant = structureTooltip.remnant;
        const canChooseCapture =
          remnant === undefined &&
          liveSite.awaitingCaptureChoice === true &&
          localHumanPlayerId !== undefined &&
          liveSite.ownerId === localHumanPlayerId &&
          isHumanTurn &&
          !isReadOnly;
        const relatedBattle = humanCombatEvents.find(
          (event) => event.planetId === liveSite.id,
        );
        // Show the full battle card above the build popup when this viewer fought here
        // (especially losses on a turret they no longer hold).
        const showBattleAbove =
          relatedBattle !== undefined &&
          localHumanPlayerId !== undefined &&
          gameState !== null &&
          getHumanBattleOutcomeIsVictory(
            relatedBattle,
            localHumanPlayerId,
            gameState.players,
          ) !== null;
        const viewerOwnsSite =
          remnant !== undefined
            ? remnant.outcome === 'destroyed' &&
              remnant.victorId === localHumanPlayerId
            : localHumanPlayerId !== undefined && liveSite.ownerId === localHumanPlayerId;
        return (
          <StructureBuildTooltipOverlay
            tooltip={{
              ...structureTooltip,
              site: liveSite,
              remnant,
            }}
            techLevel={ownerTech}
            fighterCount={fighterCount}
            builderCount={builderCount}
            isOwned={viewerOwnsSite}
            battleEvent={showBattleAbove ? relatedBattle : undefined}
            localHumanPlayerId={localHumanPlayerId}
            players={gameState?.players}
            turnEvents={turnReport}
            actionsArmed={structureTooltipArmed}
            onKeepCapture={
              canChooseCapture
                ? () => {
                    if (structureTooltipPressLockedRef.current) {
                      return;
                    }
                    keepSpaceStructure(liveSite.id);
                    setStructureTooltip(null);
                  }
                : undefined
            }
            onScrapCapture={
              canChooseCapture
                ? () => {
                    if (structureTooltipPressLockedRef.current) {
                      return;
                    }
                    scrapSpaceStructure(liveSite.id);
                    setStructureTooltip(null);
                  }
                : undefined
            }
            onShowRange={
              viewerOwnsSite &&
              remnant === undefined &&
              liveSite.complete &&
              liveSite.kind === 'turret'
                ? () => {
                    if (structureTooltipPressLockedRef.current) {
                      return;
                    }
                    setPinnedTurretRangeId(liveSite.id);
                    setStructureTooltip(null);
                  }
                : undefined
            }
            onDismiss={() => {
              if (structureTooltipPressLockedRef.current) {
                return;
              }
              setStructureTooltip(null);
            }}
          />
        );
      })()}

      {fleetTooltip !== null && gameState !== null && localHumanPlayerId !== undefined && (
        <FleetTooltipOverlay
          tooltip={{
            ...fleetTooltip,
            fleet: (() => {
              const live =
                gameState.fleets.find((item) => item.id === fleetTooltip.fleet.id) ??
                fleetTooltip.fleet;
              const remaining = fleetRemainingAfterSplits(live, queuedOrders);
              const holdQueued = queuedOrders.some(
                (order) => order.holdFleetId === remaining.id,
              );
              if (remaining.holding === true || !holdQueued) {
                return remaining;
              }
              // Queued Leave-here: show as holding until end-turn applies (or immediate hold).
              return { ...remaining, holding: true, destinationPlanetId: '' };
            })(),
          }}
          players={gameState.players}
          localHumanPlayerId={localHumanPlayerId}
          onDismiss={dismissFleetTooltip}
          onLeave={
            flexibleMovementEnabled(gameState.flexibleMovement, gameState.gameType) &&
            isHumanTurn &&
            !isReadOnly &&
            (() => {
              const live =
                gameState.fleets.find((item) => item.id === fleetTooltip.fleet.id) ??
                fleetTooltip.fleet;
              const remaining = fleetRemainingAfterSplits(live, queuedOrders);
              return (
                remaining.holding !== true &&
                !queuedOrders.some((order) => order.holdFleetId === remaining.id) &&
                fleetCargoTotal(remaining) > 0
              );
            })()
              ? () => {
                  const fleetId = fleetTooltip.fleet.id;
                  const hasPeels = queuedOrders.some(
                    (order) => order.splitFleetId === fleetId,
                  );
                  if (hasPeels) {
                    // Keep peels; remainder stops in place at end of turn.
                    queueFleetCourseChange({
                      fromPlanetId: '',
                      toPlanetId: '',
                      shipCount: 0,
                      holdFleetId: fleetId,
                    });
                  } else {
                    holdFleet(fleetId);
                  }
                  setFleetTooltip(null);
                }
              : undefined
          }
          onSplit={
            flexibleMovementEnabled(gameState.flexibleMovement, gameState.gameType) &&
            isHumanTurn &&
            !isReadOnly &&
            fleetCargoTotal(
              fleetRemainingAfterSplits(
                gameState.fleets.find((item) => item.id === fleetTooltip.fleet.id) ??
                  fleetTooltip.fleet,
                queuedOrders,
              ),
            ) > 1
              ? () => {
                  setPathDraft({
                    source: { kind: 'fleet', fleetId: fleetTooltip.fleet.id },
                    committed: [],
                    pending: null,
                    extending: true,
                    split: true,
                  });
                  setFleetTooltip(null);
                }
              : undefined
          }
          onCancelSplit={
            isHumanTurn &&
            !isReadOnly &&
            queuedOrders.some((order) => order.splitFleetId === fleetTooltip.fleet.id)
              ? () => {
                  const fleetId = fleetTooltip.fleet.id;
                  useGameStore.setState({
                    queuedOrders: useGameStore
                      .getState()
                      .queuedOrders.filter((order) => order.splitFleetId !== fleetId),
                  });
                  setFleetTooltip(null);
                }
              : undefined
          }
          onBuild={
            totalAnnihilation &&
            isHumanTurn &&
            !isReadOnly &&
            (() => {
              const live =
                gameState.fleets.find((item) => item.id === fleetTooltip.fleet.id) ??
                fleetTooltip.fleet;
              const remaining = fleetRemainingAfterSplits(live, queuedOrders);
              return (
                (remaining.holding === true ||
                  queuedOrders.some((order) => order.holdFleetId === remaining.id)) &&
                remaining.ownerId === localHumanPlayerId &&
                (remaining.builderCount ?? 0) > 0
              );
            })()
              ? () => {
                  const fleetId = fleetTooltip.fleet.id;
                  const live = gameState.fleets.find((item) => item.id === fleetId);
                  if (live !== undefined && live.holding !== true) {
                    const hasPeels = queuedOrders.some(
                      (order) => order.splitFleetId === fleetId,
                    );
                    if (hasPeels) {
                      queueFleetCourseChange({
                        fromPlanetId: '',
                        toPlanetId: '',
                        shipCount: 0,
                        holdFleetId: fleetId,
                      });
                    } else {
                      holdFleet(fleetId);
                    }
                  }
                  setSpaceBuildError(null);
                  setSpaceBuildFleetId(fleetId);
                  setFleetTooltip(null);
                }
              : undefined
          }
        />
      )}

      <Modal
        visible={spaceBuildFleetId !== null}
        transparent
        animationType="fade"
        onRequestClose={dismissSpaceBuildModal}
      >
        <Pressable style={styles.modalBackdrop} onPress={dismissSpaceBuildModal}>
          <Pressable style={styles.modalCard} onPress={() => {}}>
            <Text style={styles.modalTitle}>Build in space</Text>
            <Text style={styles.modalRoute}>
              Choose a project for the builders holding here.
            </Text>
            {(() => {
              const fleet = gameState?.fleets.find((item) => item.id === spaceBuildFleetId);
              const builders = fleet?.builderCount ?? 0;
              const turns = spaceStructureTurnsRemaining(
                {
                  id: 'preview',
                  kind: 'turret',
                  position: { x: 0, y: 0 },
                  ownerId: localHumanPlayerId ?? '',
                  shipCount: 0,
                  builderCount: builders,
                  workDone: 0,
                  workRequired: TURRET_BUILDER_TURNS,
                  complete: false,
                },
                builders,
              );
              const gold = gameState?.players.find((p) => p.id === localHumanPlayerId)?.gold ?? 0;
              const canAfford = gold >= TURRET_GOLD_COST;
              return (
                <View style={styles.spaceBuildOptionRow}>
                  <Pressable
                    style={[
                      styles.spaceBuildOptionCard,
                      canAfford && styles.spaceBuildOptionCardSelected,
                      !canAfford && styles.spaceBuildOptionCardDisabled,
                    ]}
                    disabled={!canAfford}
                    onPress={() => {
                      if (spaceBuildFleetId === null) {
                        return;
                      }
                      const error = startSpaceBuild(spaceBuildFleetId, 'turret');
                      if (error !== null) {
                        setSpaceBuildError(error);
                        return;
                      }
                      setSpaceBuildFleetId(null);
                      setSpaceBuildError(null);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`Build ${spaceStructureLabel('turret')}`}
                  >
                    <View style={styles.spaceBuildOptionHeader}>
                      <View style={styles.spaceBuildOptionIconBox}>
                        <TurretIcon size={28} />
                      </View>
                      <View style={styles.spaceBuildOptionTitle}>
                        <Text style={styles.spaceBuildOptionName}>
                          {spaceStructureLabel('turret')}
                        </Text>
                        <Text style={styles.spaceBuildOptionCost}>
                          Costs {spaceStructureGoldCost('turret')} gold
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.spaceBuildOptionMeta}>
                      {builders} builder{builders === 1 ? '' : 's'} · {turns} round
                      {turns === 1 ? '' : 's'}
                    </Text>
                    {!canAfford && (
                      <Text style={styles.spaceBuildOptionHint}>Not enough gold</Text>
                    )}
                  </Pressable>
                </View>
              );
            })()}
            {spaceBuildError !== null && (
              <Text style={styles.pathWarning}>{spaceBuildError}</Text>
            )}
            <Pressable
              style={[styles.modalBtn, styles.modalBtnSecondary, { marginTop: 12 }]}
              onPress={dismissSpaceBuildModal}
            >
              <Text style={styles.modalBtnSecondaryText}>Cancel</Text>
            </Pressable>
            {Platform.OS === 'web' && !spaceBuildModalArmed && (
              <View pointerEvents="auto" style={styles.planetModalOpeningShield} />
            )}
          </Pressable>
        </Pressable>
      </Modal>

      {dragDistanceLabel !== null && (
        <View
          style={[styles.dragDistancePill, { bottom: insets.bottom + 120 }]}
          pointerEvents="none"
        >
          <Text style={styles.dragDistancePillText}>{dragDistanceLabel}</Text>
        </View>
      )}

      {showingForfeitPrompt && !showingCommanderNotice && (
        <View
          style={[styles.lockScreen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}
        >
          <Text style={styles.lockTitle}>Sitting out</Text>
          <Text style={styles.lockTurnNumber}>Turn {roundNumber}</Text>
          <Text style={styles.lockPlayerName}>{currentTurnPlayerName}'s turn</Text>
          <Text style={styles.forfeitPromptBody}>
            Rejoin to take command, or let the AI play this turn.
          </Text>
          <Pressable
            style={styles.lockStartButton}
            onPress={() => {
              setDontAskAgainForfeit(false);
              rejoinFromForfeit();
            }}
          >
            <Text style={styles.lockStartButtonText}>Rejoin</Text>
          </Pressable>
          <Pressable
            style={styles.forfeitAiButton}
            onPress={() => {
              letAiTakeForfeitTurn(dontAskAgainForfeit);
            }}
          >
            <Text style={styles.forfeitAiButtonText}>Let the AI take this turn</Text>
          </Pressable>
          <Pressable
            style={styles.forfeitCheckboxRow}
            onPress={() => setDontAskAgainForfeit((prev) => !prev)}
          >
            <View
              style={[
                styles.forfeitCheckbox,
                dontAskAgainForfeit && styles.forfeitCheckboxChecked,
              ]}
            >
              {dontAskAgainForfeit && <Text style={styles.forfeitCheckboxMark}>✓</Text>}
            </View>
            <Text style={styles.forfeitCheckboxLabel}>
              Don't ask again — AI takes my remaining turns
            </Text>
          </Pressable>
          <Pressable style={styles.lockExitButton} onPress={handleExitToHome}>
            <Text style={styles.lockExitButtonText}>Exit</Text>
          </Pressable>
        </View>
      )}
      {showingCommanderNotice && pendingCommanderNotice !== null && (
        <View style={styles.battleReportOverlay} pointerEvents="auto">
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Player update</Text>
            <Text style={styles.victoryModalMessage}>
              {pendingCommanderNotice.kind === 'forfeit'
                ? `${pendingCommanderNotice.playerName} has forfeited. The AI is taking their turns.`
                : `${pendingCommanderNotice.playerName} has rejoined.`}
            </Text>
            <View style={styles.commanderNoticeActions}>
              <Pressable
                style={styles.lockStartButton}
                onPress={dismissCommanderStatusNotice}
              >
                <Text style={styles.lockStartButtonText}>OK</Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}
      {showingLockScreen &&
        !showingForfeitPrompt &&
        (!isAsyncGame || isViewingFinishedGame || asyncPlaysAgain) && (
        <View style={[styles.lockScreen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
          <Text style={styles.lockTitle}>
            {asyncPlaysAgain ? 'Your turn again' : 'Pass the device'}
          </Text>
          <Text style={styles.lockTurnNumber}>Turn {roundNumber}</Text>
          <Text style={styles.lockPlayerName}>
            {isViewingFinishedGame
              ? 'See what happened in the last round'
              : `${currentTurnPlayerName}'s turn`}
          </Text>
          <Pressable
            style={styles.lockExitButton}
            onPress={asyncPlaysAgain ? () => resetGame() : handleExitToHome}
          >
            <Text style={styles.lockExitButtonText}>Exit</Text>
          </Pressable>
          <Pressable
            style={[
              styles.lockStartButton,
              asyncPlaysAgain && isSubmittingTurn && styles.endTurnButtonDisabled,
            ]}
            disabled={asyncPlaysAgain && isSubmittingTurn}
            onPress={dismissLockScreen}
          >
            <Text style={styles.lockStartButtonText}>
              {isViewingFinishedGame
                ? 'View Final Battle'
                : asyncPlaysAgain && isSubmittingTurn
                  ? 'Saving turn…'
                  : 'Start Turn'}
            </Text>
          </Pressable>
        </View>
      )}

      {showBattleReportOverlay && (
        <View style={styles.battleReportOverlay} pointerEvents="auto">
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Battle Report</Text>
            {isKnockoutTurn && (
              <Text style={styles.knockoutBanner}>You have been knocked out of the game!</Text>
            )}
            {localHumanPlayerId !== undefined && sortedBattleReportEvents.length > 0 && (
              <BattleReportSummaryBar
                wins={battleReportOutcomeCounts.wins}
                losses={battleReportOutcomeCounts.losses}
              />
            )}
            <BattleReportScrollArea visible>
              <View style={{ position: 'relative' }}>
                {playerIsKnockedOut && (
                  <View
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      right: 0,
                      bottom: 0,
                      alignItems: 'center',
                      justifyContent: 'center',
                      pointerEvents: 'none',
                      zIndex: 0,
                    }}
                    pointerEvents="none"
                  >
                    <Text style={{ fontSize: 220, opacity: 0.2, lineHeight: 260 }}>💀</Text>
                  </View>
                )}
                {pendingCaptureSites.map((site) => {
                  const captureEvent = sortedBattleReportEvents.find(
                    (event) => event.planetId === site.id,
                  );
                  const planetClass = classLabelForPlanet(
                    gameState?.map.planets.find((p) => p.name === captureEvent?.planetName),
                  );
                  return (
                    <View key={`capture-${site.id}`} style={styles.structureCaptureReportBlock}>
                      {captureEvent?.kind === 'combat' ? (
                        <BattleReportCard
                          event={captureEvent}
                          localHumanPlayerId={localHumanPlayerId}
                          players={players}
                          turnEvents={turnReport}
                          homePlanetConquestHighlight={isHumanHomePlanetConquestVictory(
                            captureEvent,
                            localHumanPlayerId,
                            players,
                          )}
                          planetClass={planetClass}
                        />
                      ) : captureEvent?.kind === 'multiway_combat' ? (
                        <MultiwayBattleReportCard
                          event={captureEvent}
                          localHumanPlayerId={localHumanPlayerId}
                          players={players}
                          planetClass={planetClass}
                        />
                      ) : (
                        <Text style={styles.structureCaptureReportLead}>
                          You took an unfinished {spaceStructureLabel(site.kind)}.
                        </Text>
                      )}
                      <StructureCaptureChoiceActions
                        site={site}
                        onKeep={() => keepSpaceStructure(site.id)}
                        onScrap={() => scrapSpaceStructure(site.id)}
                      />
                    </View>
                  );
                })}
                {sortedBattleReportEvents.map((event, index) => {
                  if (
                    event.planetId !== undefined &&
                    pendingCaptureSiteIds.has(event.planetId)
                  ) {
                    return null;
                  }
                  const planetClass = classLabelForPlanet(
                    gameState.map.planets.find((p) => p.name === event.planetName),
                  );
                  const homePlanetCaptureDanger = isHumanHomePlanetCapturedByEnemy(
                    event,
                    localHumanPlayerId,
                    players,
                  );

                  if (event.kind === 'combat') {
                    return (
                      <BattleReportCard
                        key={`combat-${event.planetName}-${index}`}
                        event={event}
                        localHumanPlayerId={localHumanPlayerId}
                        players={players}
                        turnEvents={turnReport}
                        homePlanetCaptureDanger={homePlanetCaptureDanger}
                        homePlanetConquestHighlight={isHumanHomePlanetConquestVictory(
                          event,
                          localHumanPlayerId,
                          players,
                        )}
                        planetClass={planetClass}
                      />
                    );
                  }

                  if (event.kind === 'turret_defense') {
                    return (
                      <TurretDefenseReportCard
                        key={`turret-${event.planetId}-${index}`}
                        event={event}
                        localHumanPlayerId={localHumanPlayerId}
                        players={players}
                      />
                    );
                  }

                  return (
                    <MultiwayBattleReportCard
                      key={`multiway-${event.planetName}-${index}`}
                      event={event}
                      localHumanPlayerId={localHumanPlayerId}
                      players={players}
                      homePlanetCaptureDanger={homePlanetCaptureDanger}
                      planetClass={planetClass}
                    />
                  );
                })}
              </View>
            </BattleReportScrollArea>
            <Pressable
              style={[styles.primaryButton, styles.battleReportCloseButton]}
              onPress={handleCloseBattleReport}
            >
              <Text style={styles.primaryButtonText}>Close</Text>
            </Pressable>
          </View>
        </View>
      )}

      {isSubmittingTurn && !asyncPlaysAgain && (
        <View style={styles.submittingOverlay} pointerEvents="auto">
          <ActivityIndicator size="large" color={COLORS.accent} />
          <Text style={styles.submittingOverlayText}>Submitting turn…</Text>
        </View>
      )}

      {isEndingGame && (
        <View style={styles.submittingOverlay} pointerEvents="auto">
          <ActivityIndicator size="large" color={COLORS.accent} />
          <Text style={styles.submittingOverlayText}>Ending game…</Text>
        </View>
      )}

      {isResolvingAiTurns && (
        <View style={styles.submittingOverlay} pointerEvents="auto">
          <ActivityIndicator size="large" color={COLORS.accent} />
          <Text style={styles.submittingOverlayText}>The AI is taking over…</Text>
        </View>
      )}

      {showMapKnockoutOverlay && (
          <View
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              alignItems: 'center',
              justifyContent: 'center',
              zIndex: 1,
            }}
            pointerEvents="none"
          >
            <Text style={{ fontSize: 200, opacity: 0.32, lineHeight: 240 }}>💀</Text>
          </View>
        )}
      {isViewingFinishedGame && (
        <Pressable
          style={[styles.endTurnButton, { bottom: insets.bottom + 16 }]}
          onPress={() => {
            resetGame();
            navigation.navigate('Rules');
          }}
        >
          <Text style={styles.endTurnButtonText}>Close</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: BG_COLOR,
  },
  statusBar: {
    paddingHorizontal: 16,
    paddingBottom: 10,
    backgroundColor: COLORS.panel,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
    zIndex: 2,
  },
  statusMain: {
    color: COLORS.text,
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  statusSub: {
    color: COLORS.textMuted,
    fontSize: 13,
    marginTop: 4,
  },
  spectatorBanner: {
    backgroundColor: '#f0a500',
    paddingVertical: 10,
    paddingHorizontal: 16,
    width: '100%',
  },
  spectatorBannerText: {
    color: '#1c1c2e',
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
  },
  mapArea: {
    flex: 1,
    backgroundColor: BG_COLOR,
    overflow: 'hidden',
  },
  mapGestureHost: {
    flex: 1,
    overflow: 'visible',
  },
  dragLine: {
    position: 'absolute',
    height: 3,
    backgroundColor: COLORS.accent,
    opacity: 1,
    zIndex: 10,
    transformOrigin: 'left center',
  },
  outOfRangeOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 20,
  },
  outOfRangeText: {
    color: COLORS.defeat,
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: 1,
    backgroundColor: 'rgba(20, 18, 40, 0.55)',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 8,
    overflow: 'hidden',
  },
  planetTouchTarget: {
    position: 'absolute',
    width: PLANET_SIZE_SELECTED,
    height: PLANET_SIZE_SELECTED,
  },
  planetCircle: {
    zIndex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  planetNameLabel: {
    position: 'absolute',
    width: PLANET_NAME_LABEL_WIDTH,
    left: '50%',
    marginLeft: -PLANET_NAME_LABEL_WIDTH / 2,
    textAlign: 'center',
    color: '#ffffff',
    fontSize: PLANET_LABEL_FONT_SIZE,
    lineHeight: PLANET_LABEL_FONT_SIZE + 1,
    fontWeight: '600',
  },
  planetMultiplierLabel: {
    position: 'absolute',
    textAlign: 'left',
    color: '#f0c14a',
    fontSize: Math.max(2, PLANET_LABEL_FONT_SIZE - 1),
    lineHeight: PLANET_LABEL_FONT_SIZE + 1,
    fontWeight: '700',
  },
  planetNameLabelFogged: {
    color: '#ffffff',
  },
  planetClassLabel: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: PLANET_CLASS_FONT_SIZE,
    fontWeight: '600',
    letterSpacing: 0,
    includeFontPadding: false,
  },
  planetClassLabelFogged: {
    color: '#ffffff',
  },
  shipCountLabel: {
    position: 'absolute',
    color: '#ffffff',
    fontSize: SHIP_COUNT_FONT_SIZE,
    lineHeight: SHIP_COUNT_FONT_SIZE + 1,
    fontWeight: '700',
  },
  garrisonStack: {
    position: 'absolute',
  },
  garrisonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 1,
  },
  garrisonRowBelow: {
    marginLeft: SHIP_COUNT_RIGHT_INSET + 1,
  },
  garrisonCount: {
    color: '#ffffff',
    fontSize: SHIP_COUNT_FONT_SIZE,
    lineHeight: SHIP_COUNT_FONT_SIZE + 1,
    fontWeight: '700',
  },
  fleetLayer: {
    position: 'absolute',
    top: 0,
    left: 0,
  },
  planetTitle: {
    color: COLORS.text,
    fontSize: 18,
    fontWeight: '600',
    letterSpacing: 1,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 6,
    marginBottom: 8,
  },
  classBadge: {
    color: COLORS.accent,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 1,
    borderWidth: 1,
    borderColor: COLORS.accent,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  metaText: {
    color: COLORS.textMuted,
    fontSize: 13,
  },
  dragHint: {
    color: COLORS.textMuted,
    fontSize: 12,
    fontStyle: 'italic',
    marginTop: 4,
  },
  gameOverOverlay: {
    position: 'absolute',
    left: 24,
    right: 24,
    bottom: 80,
    backgroundColor: COLORS.panel,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 20,
    zIndex: 10,
    alignItems: 'center',
  },
  queuedEmptyText: {
    color: COLORS.textMuted,
    fontSize: 14,
    textAlign: 'center',
    marginTop: 8,
  },
  queuedModalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 10,
  },
  queuedModalText: {
    color: COLORS.text,
    fontSize: 13,
    flex: 1,
  },
  reportModalScroll: {
    maxHeight: 280,
    marginTop: 4,
  },
  reportModalLine: {
    color: COLORS.text,
    fontSize: 13,
    marginTop: 10,
  },
  reportSectionHeader: {
    fontWeight: 'bold',
    fontSize: 15,
    color: COLORS.text,
    marginTop: 12,
    marginBottom: 4,
  },
  reportSectionHeaderFirst: {
    marginTop: 0,
  },
  reportSectionDivider: {
    height: 1,
    backgroundColor: COLORS.border,
    marginTop: 10,
    marginBottom: 2,
  },
  battleReportScrollContainer: {
    position: 'relative',
    maxHeight: 360,
    marginTop: 8,
    marginBottom: 12,
  },
  battleReportScroll: {
    maxHeight: 360,
  },
  battleReportScrollHint: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingTop: 28,
    paddingBottom: 8,
    alignItems: 'center',
    backgroundColor: 'rgba(250, 247, 244, 0.94)',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.border,
  },
  battleReportScrollHintText: {
    color: COLORS.textMuted,
    fontSize: 12,
    fontWeight: '600',
  },
  battleReportSummaryBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginBottom: 4,
  },
  battleReportSummaryWin: {
    color: COLORS.victory,
    fontSize: 14,
    fontWeight: '700',
  },
  battleReportSummaryDivider: {
    color: COLORS.textMuted,
    fontSize: 14,
    fontWeight: '600',
  },
  battleReportSummaryLoss: {
    color: COLORS.defeat,
    fontSize: 14,
    fontWeight: '700',
  },
  battleReportCard: {
    backgroundColor: COLORS.background,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    paddingTop: 8,
    paddingHorizontal: 12,
    paddingBottom: 12,
    marginBottom: 10,
  },
  battleReportRoundLabel: {
    color: COLORS.textMuted,
    fontSize: 11,
    marginBottom: 4,
  },
  fleetArrivedReportCard: {
    marginTop: 4,
  },
  fleetArrivedPlanetName: {
    fontWeight: '600',
  },
  fleetArrivedAttackerName: {
    color: COLORS.textMuted,
    fontSize: 12,
    marginTop: 2,
  },
  battleReportCardWrapper: {
    marginBottom: 0,
  },
  homePlanetConquestBanner: {
    color: '#2255cc',
    fontSize: 14,
    fontWeight: '700',
    marginBottom: 4,
  },
  homePlanetTakenDangerBanner: {
    backgroundColor: '#8B0000',
  },
  homePlanetTakenDangerBannerText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  battleReportCardHomeCaptureDanger: {
    borderColor: '#b00020',
    borderWidth: 2,
    backgroundColor: 'rgba(176, 0, 32, 0.08)',
  },
  battleReportPlanetNameHomeCaptureDanger: {
    fontWeight: '700',
  },
  battleReportCardVictory: {
    backgroundColor: 'rgba(39, 107, 64, 0.12)',
  },
  battleReportCardHomeConquest: {
    backgroundColor: '#e8eeff',
    borderLeftColor: '#2255cc',
    borderLeftWidth: 4,
  },
  battleReportCardDefeat: {
    backgroundColor: 'rgba(184, 48, 48, 0.12)',
  },
  battleReportHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  battleReportPlanetCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: NEUTRAL_COLOR,
    alignItems: 'center',
    justifyContent: 'center',
  },
  battleReportPlanetCircleText: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '700',
    width: 34,
    height: 34,
    lineHeight: 34,
    textAlign: 'center',
    includeFontPadding: false,
  },
  battleReportHeaderCenter: {
    flex: 1,
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  battleReportPlanetName: {
    fontSize: 13,
    fontWeight: '600',
    color: COLORS.text,
    textAlign: 'center',
  },
  battleReportHeaderEnd: {
    width: 34,
    alignItems: 'flex-end',
  },
  battleReportOutcomeBadge: {
    fontSize: 28,
    fontWeight: '800',
    lineHeight: 30,
  },
  battleReportOutcomeWin: {
    color: COLORS.victory,
  },
  battleReportOutcomeLoss: {
    color: COLORS.defeat,
  },
  battleReportTroopColumn: {
    alignItems: 'center',
    flex: 1,
  },
  battleReportTroopCountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  battleReportTroopCount: {
    fontSize: 28,
    fontWeight: '800',
    color: COLORS.text,
  },
  fleetArrivedCountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  battleReportTroopLabelYou: {
    fontSize: 12,
    fontWeight: '600',
    color: COLORS.victory,
    marginTop: 4,
  },
  battleReportTroopLabelOpponent: {
    fontSize: 12,
    color: COLORS.textMuted,
    marginTop: 4,
    textAlign: 'center',
  },
  battleReportTroopsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 12,
  },
  battleReportVsColumn: {
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  battleReportVsText: {
    fontSize: 14,
    fontWeight: '600',
    color: COLORS.textMuted,
  },
  battleReportTurretPlus: {
    fontSize: 22,
    fontWeight: '700',
    color: COLORS.textMuted,
    marginHorizontal: 2,
  },
  battleReportRemainingRow: {
    marginTop: 12,
    alignItems: 'center',
  },
  battleReportRemainingText: {
    fontSize: 15,
    fontWeight: '700',
  },
  battleReportRemainingVictory: {
    color: COLORS.victory,
  },
  battleReportRemainingDefeat: {
    color: COLORS.defeat,
  },
  battleReportRemainingNeutral: {
    color: COLORS.textMuted,
  },
  battleReportMultiwayParticipantRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginVertical: 4,
    gap: 8,
  },
  battleReportMultiwayParticipantName: {
    flex: 1,
    fontSize: 13,
    color: COLORS.text,
  },
  battleReportMultiwayParticipantNameWinner: {
    fontWeight: '600',
  },
  battleReportMultiwayParticipantShips: {
    fontSize: 12,
    color: COLORS.textMuted,
  },
  battleReportMultiwayEliminated: {
    fontSize: 14,
    color: COLORS.textMuted,
  },
  planetBattleIcon: {
    position: 'absolute',
    fontSize: PLANET_BATTLE_ICON_FONT_SIZE,
    lineHeight: PLANET_BATTLE_ICON_FONT_SIZE + 2,
  },
  planetBuildBadge: {
    position: 'absolute',
    backgroundColor: BUILD_BADGE_COLOR,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
  },
  planetModalStack: {
    width: '90%',
    maxWidth: 360,
    alignItems: 'center',
  },
  planetModalSingle: {
    width: '100%',
    alignItems: 'center',
  },
  planetModalPair: {
    width: '100%',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 12,
  },
  planetDetailCardPaired: {
    width: '100%',
    maxWidth: 360,
  },
  buildOrderWrap: {
    width: '100%',
  },
  planetModalOpeningShield: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 30,
  },
  planetBattleReportAbove: {
    width: '100%',
    marginBottom: 12,
    backgroundColor: '#ffffff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 10,
  },
  planetBattleOnlyCard: {
    width: '100%',
    maxWidth: 340,
    backgroundColor: COLORS.panel,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 20,
  },
  battleReportLine: {
    color: COLORS.text,
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 4,
  },
  battleReportOutcomeNeutral: {
    color: COLORS.textMuted,
  },
  battleReportCloseButton: {
    marginTop: 4,
  },
  queueOverlayCancelText: {
    color: COLORS.defeat,
    fontSize: 13,
    fontWeight: '700',
  },
  endTurnButton: {
    position: 'absolute',
    right: 16,
    backgroundColor: COLORS.accent,
    borderRadius: 8,
    paddingVertical: 10,
    paddingHorizontal: 16,
    zIndex: 10,
  },
  endTurnButtonText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: 1.5,
    textTransform: 'uppercase',
  },
  endTurnButtonDisabled: {
    opacity: 0.5,
  },
  boxSelectToggle: {
    position: 'absolute',
    left: 16,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 42,
  },
  scrollModeToggle: {
    position: 'absolute',
    left: 16,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 42,
  },
  scrollModeToggleActive: {
    backgroundColor: '#007a84',
    borderColor: '#00c9d4',
  },
  boxSelectAboveMenu: {
    zIndex: 42,
  },
  boxSelectMenuBackdrop: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 40,
  },
  boxSelectMenu: {
    position: 'absolute',
    left: 16,
    minWidth: 220,
    backgroundColor: COLORS.panel,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    paddingVertical: 4,
    zIndex: 41,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 4,
    elevation: 4,
  },
  boxSelectToggleActive: {
    backgroundColor: '#007a84',
    borderColor: '#00c9d4',
  },
  boxSelectRect: {
    position: 'absolute',
    borderWidth: 2,
    borderColor: '#00c9d4',
    backgroundColor: 'rgba(0, 201, 212, 0.08)',
    zIndex: 20,
  },
  boxSelectHintOverlay: {
    position: 'absolute',
    bottom: 80,
    alignSelf: 'center',
    left: 16,
    right: 16,
    alignItems: 'center',
    zIndex: 20,
    pointerEvents: 'none',
  } as const,
  boxSelectHintText: {
    color: '#00c9d4',
    fontSize: 14,
    fontWeight: '600',
    backgroundColor: 'rgba(20, 18, 40, 0.65)',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 8,
    overflow: 'hidden',
  },
  headerMenuTrigger: {
    position: 'absolute',
    right: 16,
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 50,
  },
  headerMenuTriggerBadge: {
    position: 'absolute',
    top: -4,
    right: -4,
    backgroundColor: COLORS.accent,
    borderRadius: 10,
    minWidth: 20,
    paddingHorizontal: 4,
    paddingVertical: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerMenuTriggerBadgeText: {
    color: COLORS.background,
    fontSize: 10,
    fontWeight: '700',
  },
  headerMenuTriggerText: {
    color: COLORS.text,
    fontSize: 18,
    fontWeight: '700',
    lineHeight: 20,
    marginTop: -2,
  },
  headerMenuBackdrop: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 49,
  },
  headerMenuPanel: {
    position: 'absolute',
    right: 16,
    minWidth: 160,
    backgroundColor: COLORS.panel,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    paddingVertical: 4,
    zIndex: 50,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 4,
    elevation: 4,
  },
  headerMenuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    paddingHorizontal: 14,
    gap: 12,
  },
  headerMenuRowText: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: '600',
  },
  headerMenuRowDanger: {
    color: COLORS.defeat,
  },
  headerMenuBadge: {
    backgroundColor: COLORS.accent,
    borderRadius: 10,
    minWidth: 22,
    paddingHorizontal: 6,
    paddingVertical: 2,
    alignItems: 'center',
  },
  headerMenuBadgeText: {
    color: COLORS.background,
    fontSize: 11,
    fontWeight: '700',
  },
  headerMenuUnreadBadge: {
    backgroundColor: '#e53935',
    borderRadius: 10,
    minWidth: 22,
    paddingHorizontal: 6,
    paddingVertical: 2,
    alignItems: 'center',
  },
  planetSection: {
    marginBottom: 12,
  },
  sectionHint: {
    color: COLORS.textMuted,
    fontSize: 11,
    marginBottom: 4,
    letterSpacing: 0.5,
  },
  stepperRow: {
    marginBottom: 10,
  },
  stepperControls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    width: '100%',
  },
  stepperBtn: {
    width: 36,
    height: 36,
    borderRadius: 6,
    backgroundColor: MODAL_BUTTON_BG,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepperBtnText: {
    color: '#ffffff',
    fontSize: 20,
  },
  stepperValue: {
    color: COLORS.text,
    fontSize: 18,
    minWidth: 28,
    textAlign: 'center',
  },
  stepperValuePressable: {
    minWidth: 28,
    paddingHorizontal: 4,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  stepperValueInput: {
    color: COLORS.text,
    fontSize: 18,
    minWidth: 40,
    textAlign: 'center',
    paddingHorizontal: 4,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: COLORS.accent,
    backgroundColor: MODAL_BUTTON_BG,
  },
  stepperMax: {
    color: COLORS.textMuted,
    fontSize: 12,
  },
  stepperAllBtn: {
    height: 36,
    paddingHorizontal: 12,
    borderRadius: 6,
    backgroundColor: MODAL_BUTTON_BG,
    borderWidth: 1,
    borderColor: COLORS.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepperAllBtnDisabled: {
    borderColor: COLORS.border,
    opacity: 0.5,
  },
  stepperAllBtnText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '600',
  },
  stepperAllBtnTextDisabled: {
    color: 'rgba(255,255,255,0.45)',
  },
  primaryButton: {
    backgroundColor: COLORS.accent,
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 4,
  },
  primaryButtonText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 2,
    textTransform: 'uppercase',
  },
  banner: {
    fontSize: 22,
    fontWeight: '700',
    textAlign: 'center',
    letterSpacing: 2,
    marginBottom: 12,
    textTransform: 'uppercase',
  },
  bannerVictory: {
    color: COLORS.victory,
  },
  bannerDefeat: {
    color: COLORS.defeat,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.6)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  modalCard: {
    width: '100%',
    maxWidth: 340,
    backgroundColor: COLORS.panel,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 20,
    position: 'relative',
  },
  spaceStructureMarkerWrap: {
    position: 'absolute',
  },
  spaceStructureMarker: {
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  structureTooltipStack: {
    position: 'absolute',
    zIndex: 20,
    alignItems: 'stretch',
    gap: 10,
  },
  structureTooltipCard: {
    zIndex: 1,
  },
  structureBattleReportAbove: {
    width: '100%',
    backgroundColor: '#ffffff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 10,
  },
  structureTooltipTitleRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
  },
  structureTooltipProgress: {
    color: COLORS.textMuted,
    fontSize: 12,
    marginTop: 4,
  },
  structureOverwhelmRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 4,
  },
  structureOverwhelmText: {
    marginTop: 0,
  },
  structureTooltipBattle: {
    color: COLORS.text,
    fontSize: 12,
    marginTop: 4,
    marginBottom: 2,
    lineHeight: 16,
  },
  structureCaptureBang: {
    position: 'absolute',
    color: '#e6b422',
    fontWeight: '800',
    textAlign: 'center',
    width: 12,
    zIndex: 2,
  },
  structureRemnantXOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
  },
  structureRemnantX: {
    color: '#e74c3c',
    fontSize: 22,
    fontWeight: '900',
    textShadowColor: 'rgba(0,0,0,0.85)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 2,
  },
  structureCaptureReportBlock: {
    marginBottom: 12,
  },
  structureCaptureReportLead: {
    color: COLORS.text,
    fontSize: 14,
    marginBottom: 8,
    fontWeight: '600',
  },
  structureCaptureChoice: {
    marginTop: 8,
    marginBottom: 8,
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(230, 180, 34, 0.55)',
    backgroundColor: 'rgba(230, 180, 34, 0.08)',
  },
  structureCaptureChoiceCompact: {
    marginTop: 8,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.15)',
  },
  structureCaptureChoiceTitle: {
    color: COLORS.text,
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 4,
  },
  structureCaptureChoiceBody: {
    color: COLORS.textMuted,
    fontSize: 12,
    marginBottom: 4,
  },
  structureCaptureChoiceHint: {
    color: COLORS.textMuted,
    fontSize: 11,
    marginBottom: 10,
    lineHeight: 15,
  },
  structureCaptureChoiceActions: {
    flexDirection: 'row',
    gap: 10,
  },
  structureCaptureChoiceBtn: {
    flex: 1,
  },
  structureRangeBtn: {
    marginTop: 10,
    alignSelf: 'stretch',
  },
  spaceBuildOptionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 12,
  },
  spaceBuildOptionCard: {
    // Half-width slot so a second option can sit to the right.
    width: '48%',
    maxWidth: '48%',
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 10,
    backgroundColor: '#ffffff',
    padding: 10,
  },
  spaceBuildOptionCardSelected: {
    borderColor: COLORS.accent,
    backgroundColor: COLORS.accentDim,
  },
  spaceBuildOptionCardDisabled: {
    opacity: 0.55,
  },
  spaceBuildOptionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  spaceBuildOptionIconBox: {
    width: 36,
    height: 36,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  spaceBuildOptionTitle: {
    flex: 1,
  },
  spaceBuildOptionName: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: '700',
  },
  spaceBuildOptionCost: {
    color: COLORS.textMuted,
    fontSize: 12,
    marginTop: 1,
  },
  spaceBuildOptionMeta: {
    color: COLORS.text,
    fontSize: 12,
    fontWeight: '600',
    marginTop: 10,
    textAlign: 'center',
  },
  spaceBuildOptionHint: {
    color: COLORS.defeat,
    fontSize: 11,
    textAlign: 'center',
    marginTop: 4,
  },
  modalTitle: {
    color: COLORS.text,
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: 1,
    textAlign: 'center',
    marginBottom: 8,
  },
  scheduleToggleBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 1.5,
    borderColor: SCHEDULE_BADGE_COLOR,
    backgroundColor: '#fff4ea',
    alignItems: 'center',
    justifyContent: 'center',
  },
  scheduleToggleBtnCorner: {
    position: 'absolute',
    top: 12,
    right: 12,
    zIndex: 2,
  },
  scheduleToggleBtnActive: {
    backgroundColor: SCHEDULE_BADGE_COLOR,
    borderColor: SCHEDULE_BADGE_COLOR,
  },
  scheduleToggleBtnCompact: {
    width: 19,
    height: 19,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: SCHEDULE_BADGE_COLOR,
    backgroundColor: '#fff4ea',
    alignItems: 'center',
    justifyContent: 'center',
  },
  scheduleSettings: {
    marginTop: 4,
    marginBottom: 10,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
  },
  scheduleSettingsTitle: {
    color: COLORS.textMuted,
    fontSize: 11,
    letterSpacing: 0.5,
    marginBottom: 8,
    textAlign: 'center',
  },
  scheduleSummaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 2,
    marginBottom: 10,
  },
  scheduleSummaryOpen: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  scheduleSummaryText: {
    flex: 1,
    color: COLORS.text,
    fontSize: 12,
    lineHeight: 16,
  },
  scheduleStepperMaxSpacer: {
    opacity: 0,
  },
  saveScheduleBtn: {
    marginTop: 12,
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
    backgroundColor: SCHEDULE_BADGE_COLOR,
  },
  saveScheduleBtnText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 1,
    textTransform: 'uppercase',
  },
  scheduleCancelIcon: {
    color: COLORS.defeat,
    fontSize: 16,
    fontWeight: '700',
    paddingHorizontal: 4,
  },
  scheduleAllBtnActive: {
    backgroundColor: SCHEDULE_BADGE_COLOR,
    borderColor: SCHEDULE_BADGE_COLOR,
    opacity: 1,
  },
  scheduleAllBtnTextActive: {
    color: '#ffffff',
  },
  planetScheduleList: {
    width: '100%',
    marginBottom: 10,
    gap: 6,
  },
  planetScheduleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  planetScheduleRowText: {
    color: COLORS.text,
    fontSize: 12,
    flex: 1,
  },
  knockoutBanner: {
    color: '#cc3300',
    fontSize: 18,
    fontWeight: '800',
    textAlign: 'center',
    marginBottom: 12,
  },
  victoryModalTitle: {
    color: COLORS.victory,
    fontSize: 22,
    fontWeight: '800',
    textAlign: 'center',
    marginBottom: 12,
  },
  victoryModalMessage: {
    color: COLORS.text,
    fontSize: 16,
    lineHeight: 24,
    textAlign: 'center',
    marginBottom: 20,
  },
  researchHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  researchCloseButton: {
    position: 'absolute',
    right: 0,
    top: 0,
    width: 28,
    alignItems: 'flex-end',
  },
  researchLine: {
    color: COLORS.text,
    fontSize: 14,
    marginTop: 8,
    textAlign: 'center',
  },
  researchProjection: {
    color: COLORS.textMuted,
    fontSize: 14,
    marginTop: 12,
    textAlign: 'center',
  },
  modalRoute: {
    color: COLORS.textMuted,
    fontSize: 14,
    textAlign: 'center',
    marginBottom: 6,
  },
  modalRouteInfo: {
    color: COLORS.textMuted,
    fontSize: 13,
    textAlign: 'center',
    marginBottom: 16,
  },
  modalActions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 8,
  },
  modalBtn: {
    flex: 1,
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
  },
  modalBtnPrimary: {
    backgroundColor: COLORS.accent,
  },
  modalBtnSecondary: {
    backgroundColor: MODAL_BUTTON_BG,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  modalBtnSecondaryText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '600',
  },
  planetDetailCard: {
    width: '90%',
    maxWidth: 360,
    backgroundColor: COLORS.panel,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 20,
  },
  planetDetailHeader: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
    minHeight: 24,
  },
  planetDetailHeaderSpacer: {
    width: 28,
  },
  planetDetailHeaderClose: {
    width: 28,
    alignItems: 'flex-end',
  },
  planetDetailName: {
    color: COLORS.text,
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: 0.5,
    flex: 1,
    textAlign: 'center',
  },
  planetHeaderMultiplier: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    justifyContent: 'center',
  },
  planetClassMultiplier: {
    color: '#b8860b',
    fontSize: 13,
    fontWeight: '700',
  },
  planetDetailClose: {
    color: COLORS.textMuted,
    fontSize: 20,
    fontWeight: '600',
  },
  planetInfoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: 14,
  },
  planetClassTile: {
    width: 48,
    height: 48,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  planetClassTileText: {
    color: '#ffffff',
    fontSize: 24,
    fontWeight: '700',
    width: 48,
    height: 48,
    lineHeight: 48,
    textAlign: 'center',
    includeFontPadding: false,
  },
  troopsSummary: {
    flex: 1,
    alignItems: 'center',
  },
  troopsSummaryValue: {
    color: COLORS.text,
    fontSize: 28,
    fontWeight: '800',
    lineHeight: 32,
  },
  troopsSummaryLabel: {
    color: COLORS.textMuted,
    fontSize: 12,
    textTransform: 'lowercase',
  },
  buildChipRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 12,
  },
  buildChip: {
    flex: 1,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 18,
    paddingVertical: 8,
    alignItems: 'center',
    backgroundColor: MODAL_BUTTON_BG,
  },
  buildChipDisabled: {
    opacity: 0.45,
  },
  buildChipActive: {
    borderColor: COLORS.accent,
    backgroundColor: MODAL_BUTTON_BG_ACTIVE,
  },
  buildChipCost: {
    color: '#f0c14a',
    fontSize: 11,
    fontWeight: '700',
    textAlign: 'center',
    marginTop: 1,
  },
  buildChipText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '600',
  },
  buildChipTextDisabled: {
    color: 'rgba(255,255,255,0.45)',
  },
  buildChipTextActive: {
    color: '#ffffff',
  },
  buildErrorLabel: {
    color: COLORS.defeat,
    fontSize: 12,
    textAlign: 'center',
    marginBottom: 8,
  },
  buildingSlotsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 14,
  },
  buildingSlotTile: {
    width: 40,
    height: 40,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buildingSlotEmpty: {
    borderColor: COLORS.border,
    backgroundColor: 'transparent',
  },
  buildingSlotFilled: {
    borderColor: '#2d4e7c',
    backgroundColor: '#243c5f',
  },
  buildingSlotUnderConstruction: {
    opacity: 0.35,
  },
  buildingSlotLabel: {
    color: COLORS.text,
    fontSize: 22,
    fontWeight: '700',
  },
  productionSliderSection: {
    marginTop: 4,
  },
  productionSplitLabel: {
    color: COLORS.text,
    fontSize: 12,
    textAlign: 'center',
    marginTop: 2,
  },
  productionOutputLabel: {
    color: COLORS.textMuted,
    fontSize: 12,
    textAlign: 'center',
    marginTop: 2,
  },
  lockScreen: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 100,
    backgroundColor: BG_COLOR,
    alignItems: 'center',
    justifyContent: 'center',
  },
  battleReportOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 200,
    backgroundColor: 'rgba(0, 0, 0, 0.6)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  lockTitle: {
    fontSize: 28,
    fontWeight: '700',
    color: '#ffffff',
    letterSpacing: 2,
    marginBottom: 16,
  },
  lockTurnNumber: {
    fontSize: 18,
    fontWeight: '600',
    color: '#d4d7e6',
    letterSpacing: 1,
    marginBottom: 8,
  },
  lockPlayerName: {
    fontSize: 22,
    fontWeight: '700',
    color: '#ffffff',
    letterSpacing: 0.5,
    marginBottom: 32,
  },
  lockExitButton: {
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: 8,
    paddingVertical: 10,
    paddingHorizontal: 32,
    minWidth: 200,
    alignItems: 'center',
    marginBottom: 12,
  },
  lockExitButtonText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: 1,
  },
  lockStartButton: {
    backgroundColor: COLORS.accent,
    borderRadius: 8,
    paddingVertical: 14,
    paddingHorizontal: 32,
    minWidth: 200,
    alignItems: 'center',
  },
  lockStartButtonText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 2,
    textTransform: 'uppercase',
  },
  forfeitPromptBody: {
    fontSize: 15,
    color: '#d4d7e6',
    textAlign: 'center',
    paddingHorizontal: 32,
    marginBottom: 24,
    lineHeight: 22,
  },
  commanderNoticeActions: {
    alignItems: 'center',
  },
  forfeitAiButton: {
    backgroundColor: '#3a3a58',
    borderRadius: 8,
    paddingVertical: 14,
    paddingHorizontal: 24,
    minWidth: 200,
    alignItems: 'center',
    marginTop: 12,
  },
  forfeitAiButtonText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 0.5,
    textAlign: 'center',
  },
  forfeitCheckboxRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 16,
    marginBottom: 24,
    paddingHorizontal: 32,
    gap: 10,
    maxWidth: 320,
  },
  forfeitCheckbox: {
    width: 22,
    height: 22,
    borderRadius: 4,
    borderWidth: 2,
    borderColor: '#d4d7e6',
    alignItems: 'center',
    justifyContent: 'center',
  },
  forfeitCheckboxChecked: {
    backgroundColor: COLORS.accent,
    borderColor: COLORS.accent,
  },
  forfeitCheckboxMark: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
    lineHeight: 16,
  },
  forfeitCheckboxLabel: {
    flex: 1,
    color: '#d4d7e6',
    fontSize: 13,
    lineHeight: 18,
  },
  submittingOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 999,
    backgroundColor: BG_COLOR,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 16,
  },
  submittingOverlayText: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '600',
  },
  dragDistancePill: {
    position: 'absolute',
    alignSelf: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 12,
    zIndex: 15,
  },
  dragDistancePillText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '600',
  },
  fleetTooltip: {
    position: 'absolute',
    flexDirection: 'row',
    backgroundColor: COLORS.panel,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    overflow: 'hidden',
    zIndex: 20,
  },
  fleetTooltipAccent: {
    width: 6,
  },
  fleetTooltipBody: {
    flex: 1,
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 6,
  },
  fleetTooltipHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  fleetTooltipClose: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  fleetTooltipCloseText: {
    color: COLORS.textMuted,
    fontSize: 16,
    fontWeight: '600',
  },
  fleetTooltipShips: {
    flex: 1,
    color: COLORS.text,
    fontSize: 16,
    fontWeight: '700',
  },
  pathChoiceCard: {
    position: 'absolute',
    left: 16,
    right: 16,
    zIndex: 31,
    backgroundColor: COLORS.panel,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: 12,
    gap: 8,
  },
  pathChoiceHint: {
    color: COLORS.text,
    textAlign: 'center',
    fontSize: 14,
  },
  pathChoiceRow: {
    flexDirection: 'row',
    gap: 8,
  },
  pathChoiceButton: {
    flex: 1,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    paddingVertical: 10,
    alignItems: 'center',
  },
  pathChoiceButtonDisabled: {
    opacity: 0.4,
  },
  pathChoiceButtonPrimary: {
    backgroundColor: COLORS.accent,
    borderColor: COLORS.accent,
  },
  pathChoiceButtonText: {
    color: COLORS.text,
    fontSize: 13,
    fontWeight: '600',
  },
  pathChoiceButtonPrimaryText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '700',
  },
  pathWarning: {
    color: '#e0a040',
    fontSize: 13,
    textAlign: 'center',
  },
  fleetTooltipActions: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 6,
  },
  fleetTooltipAction: {
    flex: 1,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: '#ffffff',
    paddingVertical: 10,
    alignItems: 'center',
  },
  fleetTooltipActionPrimary: {
    backgroundColor: COLORS.accent,
    borderColor: COLORS.accent,
  },
  fleetTooltipActionText: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: '600',
  },
  fleetTooltipActionPrimaryText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
  },
  fleetTooltipInfoRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  fleetTooltipInfoCopy: {
    flex: 1,
    gap: 4,
    minWidth: 0,
  },
  fleetTooltipCancelSplit: {
    marginTop: 1,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: COLORS.defeat,
    backgroundColor: 'rgba(184, 48, 48, 0.08)',
  },
  fleetTooltipCancelSplitText: {
    color: COLORS.defeat,
    fontSize: 11,
    fontWeight: '700',
  },
  fleetTooltipTurns: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: '500',
  },
  fleetTooltipFuel: {
    gap: 2,
  },
  fleetTooltipFuelText: {
    color: COLORS.textMuted,
    fontSize: 14,
    fontWeight: '500',
  },
});
