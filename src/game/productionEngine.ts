import { planetOutputMultiplier } from './planetMultipliers';
import {
  isTotalAnnihilation,
  type GameMap,
  type GameType,
  type Planet,
  type PlanetBuildPlan,
  type PlanetClass,
  type Player,
  type TurnEvent,
  type UnitKind,
} from './types';

export const FACTORY_GOLD_COST = 200;
export const RESEARCH_LAB_GOLD_COST = 250;
export const STARTING_GOLD = 500;
export const RESEARCH_LAB_POINTS_PER_TURN = 1;
export const MAX_TECH_LEVEL = 15;

export const RESEARCH_THRESHOLDS: readonly number[] = [
  10, 23, 38, 58, 82, 113, 151, 198, 258, 333, 426, 542, 688, 869, 1097,
];

/**
 * Research points required to advance from `level` to `level + 1`.
 */
export function researchThreshold(level: number): number {
  return RESEARCH_THRESHOLDS[level] ?? Infinity;
}

export const FACTORY_TROOP_OUTPUT: Record<PlanetClass, number> = {
  A: 1.0,
  B: 0.9375,
  C: 0.875,
  D: 0.8125,
  E: 0.75,
  F: 0.6875,
  G: 0.625,
  H: 0.5625,
  I: 0.5,
  J: 0.4375,
  K: 0.375,
  L: 0.3125,
  M: 0.25,
  N: 0.1875,
  O: 0.125,
  P: 0.0625,
};

export const FACTORY_GOLD_OUTPUT: Record<PlanetClass, number> = {
  A: 50.0,
  B: 46.875,
  C: 43.75,
  D: 40.625,
  E: 37.5,
  F: 34.375,
  G: 31.25,
  H: 28.125,
  I: 25.0,
  J: 21.875,
  K: 18.75,
  L: 15.625,
  M: 12.5,
  N: 9.375,
  O: 6.25,
  P: 3.125,
};

/** Round to one decimal so slider labels and production credit the same value. */
export function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundToHundredth(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Factory and lab price on this planet. A ×1.25 lab is 313 gold (250 × 1.25).
 * Planets with no multiplier keep the base price.
 */
export function scaledBuildingCost(
  buildingType: 'factory' | 'researchLab',
  planet: { outputMultiplier?: number },
): number {
  const base = buildingType === 'factory' ? FACTORY_GOLD_COST : RESEARCH_LAB_GOLD_COST;
  return Math.round(base * planetOutputMultiplier(planet));
}

/** Build time spent to finish one unit. A fighter costs the same as one classic troop. */
export const UNIT_BUILD_TIME: Record<UnitKind, number> = {
  fighter: 1,
  builder: 5,
};

export const UNIT_LABEL: Record<UnitKind, string> = {
  fighter: 'Fighter',
  builder: 'Builder',
};

const UNIT_KINDS: readonly UnitKind[] = ['fighter', 'builder'];

function wholeCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}

/** Absent plans spend every whole point of build time on fighters. */
export function normalizeBuildPlan(plan: PlanetBuildPlan | undefined): PlanetBuildPlan {
  const remainder = plan?.remainder === 'builder' ? 'builder' : 'fighter';
  const counts: Partial<Record<UnitKind, number>> = {};
  for (const kind of UNIT_KINDS) {
    if (kind === remainder) {
      continue;
    }
    const count = wholeCount(plan?.counts?.[kind]);
    if (count > 0) {
      counts[kind] = count;
    }
  }
  return { remainder, counts };
}

/**
 * Spends whole build time on fixed counts first, then on the remainder unit.
 * Time that cannot buy another remainder unit is returned as `unspent`.
 */
export function allocateBuildTime(
  wholeTime: number,
  plan: PlanetBuildPlan | undefined,
): { fighter: number; builder: number; unspent: number } {
  const resolved = normalizeBuildPlan(plan);
  let left = wholeCount(wholeTime);
  const built: Record<UnitKind, number> = { fighter: 0, builder: 0 };
  for (const kind of UNIT_KINDS) {
    if (kind === resolved.remainder) {
      continue;
    }
    const cost = UNIT_BUILD_TIME[kind];
    const count = Math.min(resolved.counts?.[kind] ?? 0, Math.floor(left / cost));
    built[kind] = count;
    left -= count * cost;
  }
  const remainderCost = UNIT_BUILD_TIME[resolved.remainder];
  const extra = Math.floor(left / remainderCost);
  built[resolved.remainder] += extra;
  left -= extra * remainderCost;
  return { fighter: built.fighter, builder: built.builder, unspent: left };
}

export function planWithRemainder(
  plan: PlanetBuildPlan | undefined,
  remainder: UnitKind,
): PlanetBuildPlan {
  const resolved = normalizeBuildPlan(plan);
  return normalizeBuildPlan({
    remainder,
    counts: resolved.counts,
  });
}

export function planWithCount(
  plan: PlanetBuildPlan | undefined,
  kind: UnitKind,
  count: number,
): PlanetBuildPlan {
  const resolved = normalizeBuildPlan(plan);
  if (resolved.remainder === kind) {
    return resolved;
  }
  return normalizeBuildPlan({
    remainder: resolved.remainder,
    counts: {
      ...resolved.counts,
      [kind]: wholeCount(count),
    },
  });
}

export function computeFactoryOutputs(
  factories: number,
  planetClass: PlanetClass,
  productionSlider: number,
  outputMultiplier = 1,
): { troops: number; gold: number } {
  // Round after the multiplier so the slider label and credit stay on tenths
  // (e.g. 1 × A × 1 × 1.25 → 1.3), not hundredths of a pre-boosted product.
  return {
    troops: roundToTenth(
      factories * FACTORY_TROOP_OUTPUT[planetClass] * productionSlider * outputMultiplier,
    ),
    gold: roundToTenth(
      factories * FACTORY_GOLD_OUTPUT[planetClass] * (1 - productionSlider) * outputMultiplier,
    ),
  };
}

function countActiveBuildings(
  planet: Planet,
  type: Planet['buildings'][number]['type'],
  currentRound: number,
): number {
  return planet.buildings.filter(
    (building) => building.type === type && building.builtOnRound < currentRound,
  ).length;
}

/** Projected income for one player on the next production tick (same math as `runProduction`). */
export function previewPlayerProduction(
  map: GameMap,
  playerId: string,
  currentRound: number,
  gameType?: GameType,
): { troops: number; builders: number; gold: number; research: number } {
  let troops = 0;
  let builders = 0;
  let gold = 0;
  let research = 0;

  for (const planet of map.planets) {
    if (planet.owner !== playerId) {
      continue;
    }
    const factories = countActiveBuildings(planet, 'factory', currentRound);
    const labs = countActiveBuildings(planet, 'researchLab', currentRound);
    const outputMultiplier = planetOutputMultiplier(planet);
    const { troops: rawTroopOutput, gold: rawGoldOutput } = computeFactoryOutputs(
      factories,
      planet.class,
      planet.productionSlider,
      outputMultiplier,
    );

    const troopAccumulator = planet.troopAccumulator + rawTroopOutput;
    const wholeTime = Math.floor(troopAccumulator);
    let fightersAdded = wholeTime;
    let buildersAdded = 0;
    if (isTotalAnnihilation(gameType)) {
      const allocation = allocateBuildTime(wholeTime, planet.buildPlan);
      fightersAdded = allocation.fighter;
      buildersAdded = allocation.builder;
    }
    troops += fightersAdded;
    builders += buildersAdded;
    gold += Math.floor(rawGoldOutput);
    research = roundToHundredth(
      research + labs * RESEARCH_LAB_POINTS_PER_TURN * outputMultiplier,
    );
  }

  return { troops, builders, gold, research };
}

export function runProduction(
  map: GameMap,
  players: Player[],
  currentRound: number,
  events?: TurnEvent[],
  gameType?: GameType,
): { map: GameMap; players: Player[] } {
  const playerById = new Map(players.map((player) => [player.id, player]));
  const goldTotals = new Map(players.map((player) => [player.id, player.gold]));
  const researchTotals = new Map(players.map((player) => [player.id, player.researchPoints]));

  if (events !== undefined) {
    for (const planet of map.planets) {
      for (const building of planet.buildings) {
        if (building.builtOnRound === currentRound) {
          events.push({
            kind: 'build_complete',
            planetName: planet.name,
            planetId: planet.id,
            buildingType: building.type,
          });
        }
      }
    }
  }

  const planets = map.planets.map((planet) => {
    if (planet.owner === 'neutral') {
      return planet;
    }

    const owner = playerById.get(planet.owner);
    // Defensive guard: skip production for planets whose owner is no longer in
    // the player list or has already been eliminated. Normally, eliminated
    // players' planets are forfeited (set to neutral) by applyHomePlanetElimination
    // before production runs, so this branch should never fire in practice —
    // but it prevents any stale state from silently accumulating troops.
    if (owner === undefined || owner.isEliminated) {
      return planet;
    }

    const factories = countActiveBuildings(planet, 'factory', currentRound);
    const labs = countActiveBuildings(planet, 'researchLab', currentRound);

    const outputMultiplier = planetOutputMultiplier(planet);
    const { troops: rawTroopOutput, gold: rawGoldOutput } = computeFactoryOutputs(
      factories,
      planet.class,
      planet.productionSlider,
      outputMultiplier,
    );

    let troopAccumulator = planet.troopAccumulator + rawTroopOutput;
    const wholeTime = Math.floor(troopAccumulator);
    let banked = troopAccumulator - wholeTime;
    let fightersAdded = wholeTime;
    let buildersAdded = 0;
    if (isTotalAnnihilation(gameType)) {
      const allocation = allocateBuildTime(wholeTime, planet.buildPlan);
      fightersAdded = allocation.fighter;
      buildersAdded = allocation.builder;
      banked += allocation.unspent;
    }

    if ((fightersAdded > 0 || buildersAdded > 0) && events !== undefined) {
      events.push({
        kind: 'troop_produced',
        planetName: planet.name,
        planetId: planet.id,
        ownerName: owner.name,
        troopsAdded: fightersAdded,
        ...(buildersAdded > 0 ? { buildersAdded } : {}),
      });
    }

    goldTotals.set(planet.owner, (goldTotals.get(planet.owner) ?? 0) + Math.floor(rawGoldOutput));
    const researchGained = roundToHundredth(
      labs * RESEARCH_LAB_POINTS_PER_TURN * outputMultiplier,
    );
    researchTotals.set(
      planet.owner,
      roundToHundredth((researchTotals.get(planet.owner) ?? 0) + researchGained),
    );

    const nextBuilderCount = (planet.builderCount ?? 0) + buildersAdded;
    return {
      ...planet,
      troopAccumulator: banked,
      shipCount: planet.shipCount + fightersAdded,
      ...(isTotalAnnihilation(gameType) &&
      (planet.builderCount !== undefined || buildersAdded > 0)
        ? { builderCount: nextBuilderCount }
        : {}),
    };
  });

  const updatedPlayers = players.map((player) => {
    const updatedPlayer = {
      ...player,
      gold: goldTotals.get(player.id) ?? player.gold,
      researchPoints: researchTotals.get(player.id) ?? player.researchPoints,
    };

    while (
      updatedPlayer.researchPoints >= researchThreshold(updatedPlayer.techLevel) &&
      updatedPlayer.techLevel < MAX_TECH_LEVEL
    ) {
      updatedPlayer.techLevel += 1;
      events?.push({
        kind: 'research_levelup',
        playerName: player.name,
        newLevel: updatedPlayer.techLevel,
      });
    }

    return updatedPlayer;
  });

  return {
    map: { ...map, planets },
    players: updatedPlayers,
  };
}
