import {
  computeClickDistance,
  type FleetMovement,
  positionAlongRoute,
} from './movementEngine';
import type {
  Fleet,
  OwnerId,
  Player,
  Position,
  SpaceStructure,
  SpaceStructureKind,
  StructureBattleRemnant,
  TurnEvent,
} from './types';

const STRUCTURE_HOLD_MERGE_CLICKS = 0.15;

/** Research 0 turrets cover this many clicks from their center. */
export const TURRET_BASE_RANGE_CLICKS = 2;
/** Extra clicks of range per research level. */
export const TURRET_RANGE_PER_TECH_LEVEL = 0.5;
/** Research 0 turrets destroy this many enemy fighters per round before overflowing. */
export const TURRET_BASE_KILL_CAPACITY = 30;
/** Extra fighters the turret can destroy per research level. */
export const TURRET_KILL_CAPACITY_PER_TECH_LEVEL = 10;

export function turretRangeClicks(techLevel: number): number {
  return TURRET_BASE_RANGE_CLICKS + Math.max(0, techLevel) * TURRET_RANGE_PER_TECH_LEVEL;
}

export function turretKillCapacity(techLevel: number): number {
  return (
    TURRET_BASE_KILL_CAPACITY +
    Math.max(0, techLevel) * TURRET_KILL_CAPACITY_PER_TECH_LEVEL
  );
}

/** True when the movement segment passes through or ends inside the circle. */
export function segmentEntersRange(
  from: Position,
  to: Position,
  center: Position,
  rangeClicks: number,
): boolean {
  if (computeClickDistance(center, from) <= rangeClicks) {
    return true;
  }
  if (computeClickDistance(center, to) <= rangeClicks) {
    return true;
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq <= 1e-12) {
    return false;
  }
  let t = ((center.x - from.x) * dx + (center.y - from.y) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  const closest = { x: from.x + t * dx, y: from.y + t * dy };
  return computeClickDistance(center, closest) <= rangeClicks;
}

/** Current map position of a fleet when it has a course (holding or in transit). */
export function fleetCoursePosition(fleet: Fleet): Position | null {
  if (fleet.course === undefined || fleet.course.vertices.length === 0) {
    return null;
  }
  return positionAlongRoute(fleet.course.vertices, fleet.course.distanceTraveled);
}

/** True when this fleet is the garrison of `site`, not a separate in-space stack. */
export function isFleetParkedOnStructure(fleet: Fleet, site: SpaceStructure): boolean {
  if (fleet.ownerId !== site.ownerId) {
    return false;
  }
  if (fleet.destinationPlanetId === site.id) {
    return true;
  }
  const position = fleetCoursePosition(fleet);
  if (position === null) {
    return false;
  }
  return computeClickDistance(site.position, position) <= STRUCTURE_HOLD_MERGE_CLICKS;
}

export const TURRET_GOLD_COST = 4000;
/** One builder alone finishes a turret in this many rounds. */
export const TURRET_BUILDER_TURNS = 8;

export function isSpaceStructureId(id: string): boolean {
  return id.startsWith('structure-');
}

export function spaceStructureGoldCost(kind: SpaceStructureKind): number {
  if (kind === 'turret') {
    return TURRET_GOLD_COST;
  }
  return TURRET_GOLD_COST;
}

export function spaceStructureWorkRequired(kind: SpaceStructureKind): number {
  if (kind === 'turret') {
    return TURRET_BUILDER_TURNS;
  }
  return TURRET_BUILDER_TURNS;
}

export function spaceStructureLabel(kind: SpaceStructureKind): string {
  if (kind === 'turret') {
    return 'Turret';
  }
  return 'Structure';
}

/** Builders that contribute on the next work tick (excludes newly landed idle ones). */
export function workingBuilderCount(structure: SpaceStructure): number {
  return Math.max(0, structure.builderCount - (structure.idleBuilderCount ?? 0));
}

/** Rounds left if current workers finish this tick, then all on-site builders continue. */
export function spaceStructureTurnsRemaining(
  structure: SpaceStructure,
  builderCount = structure.builderCount,
): number {
  if (structure.complete) {
    return 0;
  }
  const remaining = Math.max(0, structure.workRequired - structure.workDone);
  if (builderCount <= 0) {
    return remaining;
  }
  const active = Math.min(workingBuilderCount(structure), builderCount);
  if (active <= 0) {
    return Math.ceil(remaining / builderCount);
  }
  const afterThisTick = remaining - active;
  if (afterThisTick <= 0) {
    return 1;
  }
  return 1 + Math.ceil(afterThisTick / builderCount);
}

export function findSpaceStructure(
  structures: SpaceStructure[] | undefined,
  structureId: string,
): SpaceStructure | undefined {
  return structures?.find((structure) => structure.id === structureId);
}

export function createSpaceStructure(params: {
  kind: SpaceStructureKind;
  position: Position;
  ownerId: OwnerId;
  shipCount: number;
  builderCount: number;
  turnNumber: number;
  index: number;
}): SpaceStructure {
  return {
    id: `structure-${params.turnNumber}-${params.index}`,
    kind: params.kind,
    position: { x: params.position.x, y: params.position.y },
    ownerId: params.ownerId,
    shipCount: params.shipCount,
    builderCount: params.builderCount,
    workDone: 0,
    workRequired: spaceStructureWorkRequired(params.kind),
    complete: false,
  };
}

/**
 * Each already-present builder on an incomplete, unpaused site contributes one
 * work unit. Newly landed builders (idleBuilderCount) start on the next tick.
 */
export function advanceSpaceStructureWork(
  structures: SpaceStructure[],
): SpaceStructure[] {
  return structures.map((structure) => {
    if (
      structure.complete ||
      structure.awaitingCaptureChoice === true ||
      structure.ownerId === 'neutral'
    ) {
      return structure.idleBuilderCount
        ? { ...structure, idleBuilderCount: undefined }
        : structure;
    }
    const active = workingBuilderCount(structure);
    if (active <= 0) {
      return structure.idleBuilderCount
        ? { ...structure, idleBuilderCount: undefined }
        : structure;
    }
    const workDone = structure.workDone + active;
    if (workDone >= structure.workRequired) {
      return {
        ...structure,
        workDone: structure.workRequired,
        complete: true,
        idleBuilderCount: undefined,
      };
    }
    return {
      ...structure,
      workDone,
      idleBuilderCount: undefined,
    };
  });
}

export function mergeIntoSpaceStructure(
  structure: SpaceStructure,
  shipCount: number,
  builderCount: number,
  ownerId: OwnerId,
): SpaceStructure {
  const arrivingBuilders = Math.max(0, builderCount);
  return {
    ...structure,
    ownerId,
    shipCount: structure.shipCount + shipCount,
    builderCount: structure.builderCount + arrivingBuilders,
    // Arrivals do not work until the following construction tick.
    idleBuilderCount: (structure.idleBuilderCount ?? 0) + arrivingBuilders,
    awaitingCaptureChoice: undefined,
  };
}

/**
 * Fleets parked on a friendly build site (holding there, or finished with that
 * site as destination) fold into its garrison so only the corner counts show.
 */
export function absorbHoldingFleetsAtStructures(
  fleets: Fleet[],
  structures: SpaceStructure[],
): { fleets: Fleet[]; spaceStructures: SpaceStructure[] } {
  if (structures.length === 0) {
    return { fleets, spaceStructures: structures };
  }
  let nextStructures = structures;
  const remaining: Fleet[] = [];
  for (const fleet of fleets) {
    const siteIndex = nextStructures.findIndex((site) => {
      if (!isFleetParkedOnStructure(fleet, site)) {
        return false;
      }
      // Still flying toward the site — leave it alone until it arrives.
      if (
        fleet.holding !== true &&
        fleet.destinationPlanetId === site.id &&
        fleet.turnsRemaining > 0
      ) {
        return false;
      }
      return fleet.holding === true || fleet.turnsRemaining <= 0;
    });
    if (siteIndex < 0) {
      remaining.push(fleet);
      continue;
    }
    const site = nextStructures[siteIndex];
    nextStructures = nextStructures.map((candidate, index) =>
      index === siteIndex
        ? mergeIntoSpaceStructure(
            candidate,
            fleet.shipCount,
            fleet.builderCount ?? 0,
            site.ownerId,
          )
        : candidate,
    );
  }
  return { fleets: remaining, spaceStructures: nextStructures };
}

export function updateSpaceStructure(
  structures: SpaceStructure[],
  structureId: string,
  updater: (structure: SpaceStructure) => SpaceStructure,
): SpaceStructure[] {
  return structures.map((structure) =>
    structure.id === structureId ? updater(structure) : structure,
  );
}

export function scrapSpaceStructureToFleet(
  structure: SpaceStructure,
  fleets: Fleet[],
  turnNumber: number,
  fleetIndex: number,
): { structures: SpaceStructure[]; fleets: Fleet[] } {
  const nextFleets = [...fleets];
  if (structure.shipCount > 0 || structure.builderCount > 0) {
    const fleet: Fleet = {
      id: `fleet-${turnNumber}-scrap-${fleetIndex}`,
      ownerId: structure.ownerId,
      shipCount: structure.shipCount,
      ...(structure.builderCount > 0 ? { builderCount: structure.builderCount } : {}),
      originPlanetId: '',
      destinationPlanetId: '',
      turnsRemaining: 1,
      totalTurns: 1,
      dispatchedInRound: turnNumber,
      holding: true,
      course: {
        vertices: [{ x: structure.position.x, y: structure.position.y }],
        distanceTraveled: 0,
      },
      fuelFraction: 1,
    };
    nextFleets.push(fleet);
  }
  return {
    structures: [], // caller filters
    fleets: nextFleets,
  };
}

export interface StructureCombatResult {
  structures: SpaceStructure[];
  players?: Player[];
  fleets?: Fleet[];
  /** Incomplete site taken by an enemy; that player must keep or scrap. */
  captureChoiceStructureId?: string;
  /** Ownership changed or site wiped — one-turn map memory for both sides. */
  battleRemnant?: StructureBattleRemnant;
}

export function createStructureBattleRemnant(params: {
  structure: Pick<
    SpaceStructure,
    'id' | 'kind' | 'position' | 'workDone' | 'workRequired' | 'complete'
  >;
  previousOwnerId: OwnerId;
  victorId: OwnerId;
  outcome: StructureBattleRemnant['outcome'];
  roundNumber: number;
}): StructureBattleRemnant | undefined {
  if (
    params.previousOwnerId === 'neutral' ||
    params.previousOwnerId === params.victorId
  ) {
    return undefined;
  }
  return {
    id: params.structure.id,
    kind: params.structure.kind,
    position: { x: params.structure.position.x, y: params.structure.position.y },
    workDone: params.structure.workDone,
    workRequired: params.structure.workRequired,
    complete: params.structure.complete,
    previousOwnerId: params.previousOwnerId,
    victorId: params.victorId,
    outcome: params.outcome,
    createdRound: params.roundNumber,
    // Visible through the rest of this round (both seats), then gone on round wrap.
    expiresAfterRound: params.roundNumber,
  };
}

export function upsertStructureBattleRemnant(
  remnants: StructureBattleRemnant[] | undefined,
  remnant: StructureBattleRemnant | undefined,
): StructureBattleRemnant[] | undefined {
  if (remnant === undefined) {
    return remnants !== undefined && remnants.length > 0 ? remnants : undefined;
  }
  const existing = remnants ?? [];
  const without = existing.filter((item) => item.id !== remnant.id);
  return [...without, remnant];
}

export function pruneStructureBattleRemnants(
  remnants: StructureBattleRemnant[] | undefined,
  roundNumber: number,
): StructureBattleRemnant[] | undefined {
  if (remnants === undefined || remnants.length === 0) {
    return undefined;
  }
  const kept = remnants.filter((item) => item.expiresAfterRound >= roundNumber);
  return kept.length > 0 ? kept : undefined;
}

/**
 * Friendly arrivals merge. Neutral/unowned incomplete sites are claimed.
 * Combat uses fighters only; builders die with their side's last fighter.
 */
export function resolveStructureArrival(
  rng: () => number,
  fleet: Fleet,
  structures: SpaceStructure[],
  structureId: string,
  roundNumber: number,
  events?: TurnEvent[],
  players?: Player[],
): StructureCombatResult {
  const structure = findSpaceStructure(structures, structureId);
  if (structure === undefined) {
    return { structures };
  }

  if (fleet.ownerId === structure.ownerId) {
    return {
      structures: updateSpaceStructure(structures, structureId, (site) =>
        mergeIntoSpaceStructure(site, fleet.shipCount, fleet.builderCount ?? 0, fleet.ownerId),
      ),
    };
  }

  if (structure.ownerId === 'neutral' || structure.shipCount <= 0) {
    // Undefended site: any garrison builders are lost; capturer may keep or scrap
    // an incomplete project the same way as after winning a fight.
    const incomplete = !structure.complete;
    const landedBuilders = fleet.builderCount ?? 0;
    const previousOwnerId = structure.ownerId;
    const claimed: SpaceStructure = {
      ...structure,
      ownerId: fleet.ownerId,
      shipCount: fleet.shipCount,
      builderCount: landedBuilders,
      idleBuilderCount: incomplete && landedBuilders > 0 ? landedBuilders : undefined,
      awaitingCaptureChoice: incomplete ? true : undefined,
      ...(previousOwnerId !== 'neutral' && previousOwnerId !== fleet.ownerId
        ? { capturedFromOwnerId: previousOwnerId }
        : {}),
    };
    events?.push({
      kind: 'fleet_arrived',
      planetName: spaceStructureLabel(structure.kind),
      planetId: structure.id,
      attackerName: players?.find((player) => player.id === fleet.ownerId)?.name ?? 'Unknown',
      shipCount: fleet.shipCount,
      roundNumber,
    });
    return {
      structures: updateSpaceStructure(structures, structureId, () => claimed),
      ...(incomplete ? { captureChoiceStructureId: structure.id } : {}),
      battleRemnant: createStructureBattleRemnant({
        structure,
        previousOwnerId,
        victorId: fleet.ownerId,
        outcome: 'captured',
        roundNumber,
      }),
    };
  }

  const attackerShipsBefore = fleet.shipCount;
  const defenderShipsBefore = structure.shipCount;
  const attackerTech = players?.find((player) => player.id === fleet.ownerId)?.techLevel ?? 0;
  const defenderTech = players?.find((player) => player.id === structure.ownerId)?.techLevel ?? 0;
  const techDiff = attackerTech - defenderTech;
  const pAttackerWins = (7 + Math.max(0, techDiff)) / (14 + Math.abs(techDiff));
  let attackerShips = fleet.shipCount;
  let defenderShips = structure.shipCount;
  while (attackerShips > 0 && defenderShips > 0) {
    if (rng() < pAttackerWins) {
      defenderShips -= 1;
    } else {
      attackerShips -= 1;
    }
  }
  const attackerWon = attackerShips > 0;
  const remainingShips = attackerWon ? attackerShips : defenderShips;
  const attackerName = players?.find((player) => player.id === fleet.ownerId)?.name ?? 'Unknown';
  const defenderName =
    players?.find((player) => player.id === structure.ownerId)?.name ?? 'Unknown';

  events?.push({
    kind: 'combat',
    planetName: spaceStructureLabel(structure.kind),
    planetId: structure.id,
    attackerName,
    defenderName,
    attackerWon,
    attackerLost: attackerWon ? attackerShipsBefore - remainingShips : attackerShipsBefore,
    defenderLost: attackerWon ? defenderShipsBefore : defenderShipsBefore - remainingShips,
    attackerShipsBefore,
    defenderShipsBefore,
    remainingShips,
    roundNumber,
  });

  if (attackerWon) {
    const landedBuilders = fleet.builderCount ?? 0;
    const previousOwnerId = structure.ownerId;
    const taken: SpaceStructure = {
      ...structure,
      ownerId: fleet.ownerId,
      shipCount: remainingShips,
      // Defenders' builders die with their fighters. Attackers land theirs.
      builderCount: landedBuilders,
      idleBuilderCount:
        !structure.complete && landedBuilders > 0 ? landedBuilders : undefined,
      awaitingCaptureChoice: structure.complete ? undefined : true,
      capturedFromOwnerId: previousOwnerId,
    };
    return {
      structures: updateSpaceStructure(structures, structureId, () => taken),
      ...(structure.complete ? {} : { captureChoiceStructureId: structure.id }),
      battleRemnant: createStructureBattleRemnant({
        structure,
        previousOwnerId,
        victorId: fleet.ownerId,
        outcome: 'captured',
        roundNumber,
      }),
    };
  }

  return {
    structures: updateSpaceStructure(structures, structureId, (site) => ({
      ...site,
      shipCount: remainingShips,
      // Defenders keep builders only while fighters remain.
      builderCount: remainingShips > 0 ? site.builderCount : 0,
    })),
  };
}

function playerName(players: Player[], ownerId: OwnerId): string {
  if (ownerId === 'neutral') {
    return 'Neutral';
  }
  return players.find((player) => player.id === ownerId)?.name ?? 'Unknown';
}

function reduceFleetShips(fleet: Fleet, shipsToRemove: number): Fleet | null {
  const nextShips = Math.max(0, fleet.shipCount - shipsToRemove);
  if (nextShips <= 0) {
    return null;
  }
  return {
    ...fleet,
    shipCount: nextShips,
    ...(fleet.builderCount !== undefined ? { builderCount: fleet.builderCount } : {}),
  };
}

function fightFighters(
  rng: () => number,
  attackerShips: number,
  defenderShips: number,
  attackerTech: number,
  defenderTech: number,
): { attackerRemaining: number; defenderRemaining: number } {
  const techDiff = attackerTech - defenderTech;
  const pAttackerWins = (7 + Math.max(0, techDiff)) / (14 + Math.abs(techDiff));
  let attackers = attackerShips;
  let defenders = defenderShips;
  while (attackers > 0 && defenders > 0) {
    if (rng() < pAttackerWins) {
      defenders -= 1;
    } else {
      attackers -= 1;
    }
  }
  return { attackerRemaining: attackers, defenderRemaining: defenders };
}

export interface TurretInterceptionResult {
  inTransit: Fleet[];
  arrived: Fleet[];
  spaceStructures: SpaceStructure[];
  /** @deprecated Survivors now stay on their original course; always empty. */
  survivorFleets: Fleet[];
  battleRemnants: StructureBattleRemnant[];
}

/**
 * Complete turrets fire on enemy fleets whose movement entered range this round.
 * Kill capacity is applied first; leftover ships fight any garrison fighters.
 * Overflow winners destroy the turret and keep flying on their original course;
 * garrison winners keep the turret.
 */
export function applyTurretInterceptions(params: {
  inTransit: Fleet[];
  arrived: Fleet[];
  movements: FleetMovement[];
  structures: SpaceStructure[];
  players: Player[];
  roundNumber: number;
  turnNumber: number;
  events: TurnEvent[];
  rng: () => number;
}): TurretInterceptionResult {
  const {
    movements,
    players,
    roundNumber,
    events,
    rng,
  } = params;

  const fleetById = new Map<string, Fleet>();
  for (const fleet of params.inTransit) {
    fleetById.set(fleet.id, fleet);
  }
  for (const fleet of params.arrived) {
    fleetById.set(fleet.id, fleet);
  }
  const arrivedIds = new Set(params.arrived.map((fleet) => fleet.id));
  const movementByFleetId = new Map(movements.map((move) => [move.fleetId, move]));

  let structures = [...params.structures];
  const survivorFleets: Fleet[] = [];
  const battleRemnants: StructureBattleRemnant[] = [];

  const completeTurrets = structures
    .filter((site) => site.complete && site.kind === 'turret' && site.ownerId !== 'neutral')
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id));

  for (const turret of completeTurrets) {
    if (!structures.some((site) => site.id === turret.id)) {
      continue;
    }
    const liveTurret = structures.find((site) => site.id === turret.id)!;
    const ownerTech =
      players.find((player) => player.id === liveTurret.ownerId)?.techLevel ?? 0;
    const range = turretRangeClicks(ownerTech);
    const killCap = turretKillCapacity(ownerTech);

    const hittingIds = [...fleetById.keys()]
      .filter((fleetId) => {
        const fleet = fleetById.get(fleetId);
        if (fleet === undefined || fleet.ownerId === liveTurret.ownerId) {
          return false;
        }
        if (fleet.shipCount <= 0) {
          return false;
        }
        const move = movementByFleetId.get(fleetId);
        if (move === undefined) {
          return false;
        }
        return segmentEntersRange(move.from, move.to, liveTurret.position, range);
      })
      .sort((a, b) => a.localeCompare(b));

    if (hittingIds.length === 0) {
      continue;
    }

    const hittingFleets = hittingIds.map((id) => fleetById.get(id)!);
    const shipsHit = hittingFleets.reduce((sum, fleet) => sum + fleet.shipCount, 0);
    let killsLeft = Math.min(killCap, shipsHit);
    const shipsDestroyedByTurret = killsLeft;

    const afterTurret: Fleet[] = [];
    for (const fleet of hittingFleets) {
      if (killsLeft <= 0) {
        afterTurret.push(fleet);
        continue;
      }
      const take = Math.min(killsLeft, fleet.shipCount);
      killsLeft -= take;
      const reduced = reduceFleetShips(fleet, take);
      if (reduced !== null) {
        afterTurret.push(reduced);
      } else {
        fleetById.delete(fleet.id);
        arrivedIds.delete(fleet.id);
      }
    }

    for (const fleet of afterTurret) {
      fleetById.set(fleet.id, fleet);
    }

    const remainingShips = afterTurret.reduce((sum, fleet) => sum + fleet.shipCount, 0);
    const garrisonBefore = liveTurret.shipCount;
    let garrisonLost = 0;
    let turretDestroyed = false;
    let overflowCombat = false;
    let attackerWonOverflow = false;
    let remainingAfter = 0;

    const victimsByOwner = new Map<string, { name: string; hit: number; turretKills: number }>();
    for (const fleet of hittingFleets) {
      const name = playerName(players, fleet.ownerId);
      const entry = victimsByOwner.get(fleet.ownerId) ?? {
        name,
        hit: 0,
        turretKills: 0,
      };
      entry.hit += fleet.shipCount;
      victimsByOwner.set(fleet.ownerId, entry);
    }
    // Attribute turret kills in the same fleet order used above.
    let attributeLeft = shipsDestroyedByTurret;
    for (const fleet of hittingFleets) {
      if (attributeLeft <= 0) {
        break;
      }
      const take = Math.min(attributeLeft, fleet.shipCount);
      attributeLeft -= take;
      const entry = victimsByOwner.get(fleet.ownerId)!;
      entry.turretKills += take;
    }

    if (remainingShips > 0) {
      overflowCombat = true;
      if (garrisonBefore <= 0) {
        attackerWonOverflow = true;
        turretDestroyed = true;
        remainingAfter = remainingShips;
        garrisonLost = 0;
      } else {
        const leadFleet = afterTurret.reduce((best, fleet) =>
          fleet.shipCount > best.shipCount ? fleet : best,
        );
        const attackerTech =
          players.find((player) => player.id === leadFleet.ownerId)?.techLevel ?? 0;
        const fight = fightFighters(
          rng,
          remainingShips,
          garrisonBefore,
          attackerTech,
          ownerTech,
        );
        garrisonLost = garrisonBefore - fight.defenderRemaining;
        if (fight.attackerRemaining > 0) {
          attackerWonOverflow = true;
          turretDestroyed = true;
          remainingAfter = fight.attackerRemaining;
        } else {
          attackerWonOverflow = false;
          turretDestroyed = false;
          remainingAfter = fight.defenderRemaining;
          structures = updateSpaceStructure(structures, liveTurret.id, (site) => ({
            ...site,
            shipCount: fight.defenderRemaining,
            builderCount: fight.defenderRemaining > 0 ? site.builderCount : 0,
          }));
          for (const fleet of afterTurret) {
            fleetById.delete(fleet.id);
            arrivedIds.delete(fleet.id);
          }
        }
      }

      if (turretDestroyed) {
        structures = structures.filter((site) => site.id !== liveTurret.id);
        const leadOwnerId = afterTurret.reduce((best, fleet) =>
          fleet.shipCount > best.shipCount ? fleet : best,
        ).ownerId;
        const destroyedRemnant = createStructureBattleRemnant({
          structure: liveTurret,
          previousOwnerId: liveTurret.ownerId,
          victorId: leadOwnerId,
          outcome: 'destroyed',
          roundNumber,
        });
        if (destroyedRemnant !== undefined) {
          battleRemnants.push(destroyedRemnant);
        }
        // Distribute remaining fighters across surviving fleets (fleet id order).
        // Fleets headed elsewhere keep their course. Fleets that were arriving at
        // this turret hold in place — the site is gone, so they must not resolve
        // as a planet/structure arrival.
        let survivorsLeft = remainingAfter;
        for (const fleet of afterTurret.sort((a, b) => a.id.localeCompare(b.id))) {
          if (survivorsLeft <= 0) {
            fleetById.delete(fleet.id);
            arrivedIds.delete(fleet.id);
            continue;
          }
          const take = Math.min(survivorsLeft, fleet.shipCount);
          survivorsLeft -= take;
          if (take <= 0) {
            fleetById.delete(fleet.id);
            arrivedIds.delete(fleet.id);
            continue;
          }
          const wasBoundHere = fleet.destinationPlanetId === liveTurret.id;
          if (wasBoundHere) {
            arrivedIds.delete(fleet.id);
            fleetById.set(fleet.id, {
              ...fleet,
              shipCount: take,
              ...(fleet.builderCount !== undefined
                ? { builderCount: fleet.builderCount }
                : {}),
              destinationPlanetId: '',
              holding: true,
              turnsRemaining: 1,
              course: {
                vertices: [
                  { x: liveTurret.position.x, y: liveTurret.position.y },
                ],
                distanceTraveled: 0,
              },
            });
          } else {
            fleetById.set(fleet.id, {
              ...fleet,
              shipCount: take,
              ...(fleet.builderCount !== undefined
                ? { builderCount: fleet.builderCount }
                : {}),
            });
          }
        }
      }
    } else {
      remainingAfter = garrisonBefore;
    }

    for (const victim of victimsByOwner.values()) {
      events.push({
        kind: 'turret_defense',
        planetName: spaceStructureLabel(liveTurret.kind),
        planetId: liveTurret.id,
        position: { x: liveTurret.position.x, y: liveTurret.position.y },
        ownerName: playerName(players, liveTurret.ownerId),
        victimName: victim.name,
        shipsHit: victim.hit,
        shipsDestroyedByTurret: victim.turretKills,
        garrisonShipsBefore: garrisonBefore,
        garrisonLost,
        turretDestroyed,
        overflowCombat,
        attackerWonOverflow,
        remainingShips: remainingAfter,
        roundNumber,
      });
    }
  }

  const inTransit: Fleet[] = [];
  const arrived: Fleet[] = [];
  for (const fleet of fleetById.values()) {
    if (arrivedIds.has(fleet.id)) {
      arrived.push(fleet);
    } else {
      inTransit.push(fleet);
    }
  }

  return {
    inTransit,
    arrived,
    spaceStructures: structures,
    survivorFleets,
    battleRemnants,
  };
}
