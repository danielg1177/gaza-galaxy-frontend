import { updateAiObservation } from './aiEngine';
import {
  forfeitEliminatedPlayerPlanets,
  resolveArrival,
  resolveMultiwayCombat,
  type MultiwayCombatant,
} from './combatEngine';
import { mulberry32 } from './mapGenerator';
import {
  advanceFleets,
  computeClickDistance,
  computeTurnsInTransit,
  createFleet,
  effectiveRange,
  effectiveSpeed,
  fleetMapPosition,
  isInRange,
  routeLength,
} from './movementEngine';
import { scaledBuildingCost } from './productionEngine';
import { runProduction } from './productionEngine';
import { isAiControlled } from './playerControl';
import {
  absorbHoldingFleetsAtStructures,
  advanceSpaceStructureWork,
  applyTurretInterceptions,
  createSpaceStructure,
  createStructureBattleRemnant,
  findSpaceStructure,
  isSpaceStructureId,
  pruneStructureBattleRemnants,
  resolveStructureArrival,
  spaceStructureGoldCost,
  updateSpaceStructure,
  upsertStructureBattleRemnant,
} from './spaceStructureEngine';
import type {
  BuildingType,
  Fleet,
  GameMap,
  GameState,
  Planet,
  Player,
  RouteVertex,
  ScheduledMovement,
  SpaceStructure,
  SpaceStructureKind,
  StructureBattleRemnant,
  TurnEvent,
} from './types';
import { flexibleMovementEnabled } from './types';

export type ResolveTurnResult = GameState & { events: TurnEvent[] };

export type PlayerAction =
  | {
      type: 'SEND_FLEET';
      fromPlanetId: string;
      toPlanetId: string;
      shipCount: number;
      /** Builders sent with the fighters. Absent means none. */
      builderCount?: number;
      /** Path after the origin. Absent for a straight flight. */
      stops?: RouteVertex[];
    }
  | { type: 'HOLD_FLEET'; fleetId: string }
  | { type: 'REDIRECT_FLEET'; fleetId: string; stops: RouteVertex[] }
  | {
      type: 'SPLIT_FLEET';
      fleetId: string;
      shipCount: number;
      /** Builders peeled into the new fleet. Absent means none. */
      builderCount?: number;
      stops: RouteVertex[];
    }
  | { type: 'BUILD'; planetId: string; buildingType: BuildingType }
  | { type: 'SET_PRODUCTION_SLIDER'; planetId: string; value: number }
  | {
      type: 'START_SPACE_BUILD';
      fleetId: string;
      kind: SpaceStructureKind;
    }
  | { type: 'KEEP_SPACE_STRUCTURE'; structureId: string }
  | { type: 'SCRAP_SPACE_STRUCTURE'; structureId: string }
  | { type: 'END_TURN' };

export interface TurnInput {
  actions: PlayerAction[];
  playerId: string;
}

function findPlanet(map: GameMap, planetId: string): Planet | undefined {
  return map.planets.find((p) => p.id === planetId);
}

function cloneMap(map: GameMap): GameMap {
  return {
    width: map.width,
    height: map.height,
    planets: map.planets.map((p) => ({ ...p, buildings: [...p.buildings] })),
  };
}

function hashSeed(n: number): number {
  let h = n >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function groupArrivalsByDestination(
  arrivals: Fleet[],
  map: GameMap,
  spaceStructures: SpaceStructure[] = [],
): Map<string, Fleet[]> {
  const destinationOrder: string[] = [];
  const byDestination = new Map<string, Fleet[]>();

  for (const fleet of arrivals) {
    const dest = fleet.destinationPlanetId;
    if (!byDestination.has(dest)) {
      byDestination.set(dest, []);
      destinationOrder.push(dest);
    }
    byDestination.get(dest)!.push(fleet);
  }

  const grouped = new Map<string, Fleet[]>();

  for (const destinationPlanetId of destinationOrder) {
    const destFleets = byDestination.get(destinationPlanetId)!;
    const byOwner = new Map<string, Fleet[]>();

    for (const fleet of destFleets) {
      if (!byOwner.has(fleet.ownerId)) {
        byOwner.set(fleet.ownerId, []);
      }
      byOwner.get(fleet.ownerId)!.push(fleet);
    }

    const merged: Fleet[] = [];
    for (const ownerFleets of byOwner.values()) {
      const first = ownerFleets[0];
      const shipCount = ownerFleets.reduce((sum, fleet) => sum + fleet.shipCount, 0);
      const builderCount = ownerFleets.reduce((sum, fleet) => sum + (fleet.builderCount ?? 0), 0);
      merged.push({
        ...first,
        shipCount,
        ...(builderCount > 0 ? { builderCount } : {}),
      });
    }

    const planet = findPlanet(map, destinationPlanetId);
    const structure = findSpaceStructure(spaceStructures, destinationPlanetId);
    const destinationOwner = planet?.owner ?? structure?.ownerId;

    merged.sort((a, b) => {
      const aIsOwner = a.ownerId === destinationOwner;
      const bIsOwner = b.ownerId === destinationOwner;
      if (aIsOwner && !bIsOwner) {
        return -1;
      }
      if (!aIsOwner && bIsOwner) {
        return 1;
      }
      return a.id.localeCompare(b.id);
    });

    grouped.set(destinationPlanetId, merged);
  }

  return grouped;
}

function groupAndSortArrivals(
  arrivals: Fleet[],
  map: GameMap,
  spaceStructures: SpaceStructure[] = [],
): Fleet[] {
  return [...groupArrivalsByDestination(arrivals, map, spaceStructures).values()].flat();
}

function countTotalCombatants(
  destFleets: Fleet[],
  planet: Planet | undefined,
  structure?: SpaceStructure,
): number {
  const arrivalOwners = new Set(destFleets.map((f) => f.ownerId));
  const garrisonOwner = planet?.owner ?? structure?.ownerId;
  const garrisonShips = planet?.shipCount ?? structure?.shipCount ?? 0;
  if (
    garrisonOwner !== undefined &&
    garrisonOwner !== 'neutral' &&
    garrisonShips > 0 &&
    !arrivalOwners.has(garrisonOwner)
  ) {
    return arrivalOwners.size + 1;
  }
  return arrivalOwners.size;
}

function buildCombatantList(destFleets: Fleet[], planet: Planet | undefined): MultiwayCombatant[] {
  const combatants: MultiwayCombatant[] = [];
  if (planet !== undefined && planet.owner !== 'neutral') {
    let garrisonShips = planet.shipCount;
    let garrisonBuilders = planet.builderCount ?? 0;
    const ownerArriving = destFleets.find((fleet) => fleet.ownerId === planet.owner);
    if (ownerArriving !== undefined) {
      garrisonShips += ownerArriving.shipCount;
      garrisonBuilders += ownerArriving.builderCount ?? 0;
    }
    combatants.push({
      ownerId: planet.owner,
      ships: garrisonShips,
      ...(garrisonBuilders > 0 ? { builders: garrisonBuilders } : {}),
    });
  }
  for (const fleet of destFleets) {
    if (planet === undefined || fleet.ownerId !== planet.owner) {
      const builders = fleet.builderCount ?? 0;
      combatants.push({
        ownerId: fleet.ownerId,
        ships: fleet.shipCount,
        ...(builders > 0 ? { builders } : {}),
      });
    }
  }
  return combatants;
}

function isPlayerEliminated(players: Player[], playerId: string): boolean {
  return players.some((player) => player.id === playerId && player.isEliminated);
}

/** Neutralize every planet still held by any eliminated player (buildings intact). */
function forfeitAllEliminatedPlayers(map: GameMap, players: Player[]): GameMap {
  let next = map;
  for (const player of players) {
    if (player.isEliminated) {
      next = forfeitEliminatedPlayerPlanets(next, player.id);
    }
  }
  return next;
}

function livingOwnerFleets(fleets: Fleet[], players: Player[]): Fleet[] {
  return fleets.filter((fleet) => !isPlayerEliminated(players, fleet.ownerId));
}

function applyArrivalsAtDestinations(
  arrivalsByDest: Map<string, Fleet[]>,
  map: GameMap,
  players: Player[],
  fleetsInTransit: Fleet[],
  spaceStructures: SpaceStructure[],
  seed: number,
  roundNumber: number,
  events: TurnEvent[],
  combatRngCounterStart: number,
): {
  map: GameMap;
  players: Player[];
  fleets: Fleet[];
  spaceStructures: SpaceStructure[];
  combatRngCounter: number;
  battleRemnants: StructureBattleRemnant[];
} {
  let nextMap = map;
  let nextPlayers = players;
  let nextFleets = fleetsInTransit;
  let nextStructures = spaceStructures;
  let combatRngCounter = combatRngCounterStart;
  const battleRemnants: StructureBattleRemnant[] = [];

  for (const [destId, destFleets] of arrivalsByDest) {
    // Home-planet elimination can mark an owner mid-batch; discard their later
    // arrivals so they cannot re-capture after forfeit.
    const activeFleets = livingOwnerFleets(destFleets, nextPlayers);
    if (activeFleets.length === 0) {
      continue;
    }

    const destPlanet = findPlanet(nextMap, destId);
    const destStructure = findSpaceStructure(nextStructures, destId);

    if (destStructure !== undefined) {
      for (let i = 0; i < activeFleets.length; i++) {
        const fleet = activeFleets[i];
        if (isPlayerEliminated(nextPlayers, fleet.ownerId)) {
          continue;
        }
        const combatRng = mulberry32(hashSeed(seed + roundNumber * 10000 + combatRngCounter * 100));
        combatRngCounter += 1;
        const result = resolveStructureArrival(
          combatRng,
          fleet,
          nextStructures,
          destId,
          roundNumber,
          events,
          nextPlayers,
        );
        nextStructures = result.structures;
        if (result.battleRemnant !== undefined) {
          battleRemnants.push(result.battleRemnant);
        }
      }
      continue;
    }

    // Structure was destroyed this turn (e.g. turret overflow) before arrivals
    // resolved — park survivors in space instead of treating it as a planet.
    if (destPlanet === undefined && isSpaceStructureId(destId)) {
      const remnant = battleRemnants.find((item) => item.id === destId);
      for (const fleet of activeFleets) {
        if (isPlayerEliminated(nextPlayers, fleet.ownerId)) {
          continue;
        }
        const end = fleet.course?.vertices[fleet.course.vertices.length - 1];
        const position = remnant?.position ??
          (end !== undefined ? { x: end.x, y: end.y } : { x: 0, y: 0 });
        nextFleets = [
          ...nextFleets,
          {
            ...fleet,
            destinationPlanetId: '',
            holding: true,
            turnsRemaining: 1,
            course: {
              vertices: [{ x: position.x, y: position.y }],
              distanceTraveled: 0,
            },
          },
        ];
      }
      continue;
    }

    if (destPlanet === undefined) {
      continue;
    }

    const totalCombatants = countTotalCombatants(activeFleets, destPlanet);
    if (totalCombatants >= 3) {
      const combatants = buildCombatantList(activeFleets, destPlanet);
      const combatRng = mulberry32(hashSeed(seed + roundNumber * 10000 + combatRngCounter * 100));
      combatRngCounter += 1;
      const result = resolveMultiwayCombat(
        combatRng,
        combatants,
        nextMap,
        destId,
        roundNumber,
        events,
        nextPlayers,
        nextFleets,
      );
      nextMap = result.map;
      if (result.players !== undefined) {
        nextPlayers = result.players;
      }
      if (result.fleets !== undefined) {
        nextFleets = result.fleets;
      }
    } else {
      for (let i = 0; i < activeFleets.length; i++) {
        const fleet = activeFleets[i];
        if (isPlayerEliminated(nextPlayers, fleet.ownerId)) {
          continue;
        }
        const destP = findPlanet(nextMap, fleet.destinationPlanetId);
        const nextFleet = activeFleets[i + 1];
        const isSilentReinforcement =
          destP !== undefined &&
          fleet.ownerId === destP.owner &&
          nextFleet !== undefined &&
          nextFleet.destinationPlanetId === fleet.destinationPlanetId &&
          !isPlayerEliminated(nextPlayers, nextFleet.ownerId);
        const combatRng = mulberry32(hashSeed(seed + roundNumber * 10000 + combatRngCounter * 100));
        combatRngCounter += 1;
        const arrivalResult = resolveArrival(
          combatRng,
          fleet,
          nextMap,
          roundNumber,
          isSilentReinforcement ? undefined : events,
          nextPlayers,
          nextFleets,
        );
        nextMap = arrivalResult.map;
        if (arrivalResult.players !== undefined) {
          nextPlayers = arrivalResult.players;
        }
        if (arrivalResult.fleets !== undefined) {
          nextFleets = arrivalResult.fleets;
        }
      }
    }
  }

  // Clear any mid-batch re-capture by an owner who was eliminated earlier in
  // this same arrival pass, and drop their leftover fleets.
  nextMap = forfeitAllEliminatedPlayers(nextMap, nextPlayers);
  nextFleets = livingOwnerFleets(nextFleets, nextPlayers);

  return {
    map: nextMap,
    players: nextPlayers,
    fleets: nextFleets,
    spaceStructures: nextStructures,
    combatRngCounter,
    battleRemnants,
  };
}

export function advanceToNextNonEliminatedPlayer(state: GameState): GameState {
  return {
    ...state,
    currentPlayerId: nextTurnSeat(
      state.players,
      state.playMode,
      state.roundNumber,
      state.currentPlayerId,
    ).nextId,
  };
}

/**
 * Who acts this round, in order.
 * With exactly two humans still commanding their own empire, they both go
 * before any AI and swap who leads each round. `roundFirstPlayerId` is that
 * leader. While it is unset (a match already underway before the swap existed),
 * this round stays in seat order and the next wrap installs the leader.
 */
export function turnCycle(
  players: Player[],
  playMode: GameState['playMode'],
  roundFirstPlayerId?: string | null,
): string[] {
  const active = players.filter((player) => !player.isEliminated);
  const humans = active.filter((player) => !isAiControlled(player, playMode));
  if (humans.length !== 2) {
    return active.map((player) => player.id);
  }
  const [first, second] = humans;
  const leader = humans.find((player) => player.id === roundFirstPlayerId);
  if (leader === undefined) {
    return active.map((player) => player.id);
  }
  const follower = leader.id === first.id ? second : first;
  const rest = active.filter((player) => player.id !== first.id && player.id !== second.id);
  return [leader.id, follower.id, ...rest.map((player) => player.id)];
}

export function humanLeadForRound(
  players: Player[],
  playMode: GameState['playMode'],
  roundNumber: number,
): string | null {
  const humans = players.filter(
    (player) => !player.isEliminated && !isAiControlled(player, playMode),
  );
  if (humans.length !== 2) {
    return null;
  }
  const [first, second] = humans;
  return (roundNumber % 2 === 1 ? first : second).id;
}

export function nextTurnSeat(
  players: Player[],
  playMode: GameState['playMode'],
  roundNumber: number,
  currentPlayerId: string,
  roundFirstPlayerId?: string | null,
): { nextId: string; isRoundWrap: boolean; roundFirstPlayerId: string | null } {
  const cycle = turnCycle(players, playMode, roundFirstPlayerId);
  const twoHumans = humanLeadForRound(players, playMode, roundNumber) !== null;
  const index = cycle.indexOf(currentPlayerId);
  if (index === -1 || index < cycle.length - 1) {
    const nextId =
      index === -1
        ? nextNonEliminatedPlayerId(players, currentPlayerId)
        : cycle[index + 1];
    const currentIndex = players.findIndex((player) => player.id === currentPlayerId);
    const nextIndex = players.findIndex((player) => player.id === nextId);
    const wrappedBySeat = index === -1 && currentIndex !== -1 && nextIndex <= currentIndex;
    if (wrappedBySeat && twoHumans) {
      const nextLead = humanLeadForRound(players, playMode, roundNumber + 1);
      return {
        nextId: nextLead ?? nextId,
        isRoundWrap: true,
        roundFirstPlayerId: nextLead,
      };
    }
    return {
      nextId,
      isRoundWrap: false,
      roundFirstPlayerId: twoHumans ? (roundFirstPlayerId ?? null) : null,
    };
  }
  const nextLead = twoHumans ? humanLeadForRound(players, playMode, roundNumber + 1) : null;
  if (nextLead !== null) {
    return { nextId: nextLead, isRoundWrap: true, roundFirstPlayerId: nextLead };
  }
  const nextRound = turnCycle(players, playMode, null);
  return {
    nextId: nextRound[0] ?? currentPlayerId,
    isRoundWrap: true,
    roundFirstPlayerId: null,
  };
}

function nextNonEliminatedPlayerId(players: Player[], currentPlayerId: string): string {
  const currentIndex = players.findIndex((p) => p.id === currentPlayerId);
  if (currentIndex === -1) {
    throw new Error(`Current player ${currentPlayerId} not found in players list`);
  }

  for (let offset = 1; offset <= players.length; offset++) {
    const candidate = players[(currentIndex + offset) % players.length];
    if (!candidate.isEliminated) {
      return candidate.id;
    }
  }

  return currentPlayerId;
}

function clampVertex(vertex: RouteVertex, map: GameMap): RouteVertex {
  return {
    ...vertex,
    x: Math.min(map.width, Math.max(0, vertex.x)),
    y: Math.min(map.height, Math.max(0, vertex.y)),
  };
}

function launchVertices(
  origin: { position: { x: number; y: number }; id?: string; structureId?: string },
  stops: RouteVertex[] | undefined,
  map: GameMap,
): RouteVertex[] {
  const start: RouteVertex = {
    x: origin.position.x,
    y: origin.position.y,
    ...(origin.structureId !== undefined
      ? { structureId: origin.structureId }
      : origin.id !== undefined
        ? { planetId: origin.id }
        : {}),
  };
  const path = [start];
  for (const stop of stops ?? []) {
    const clamped = clampVertex(stop, map);
    const previous = path[path.length - 1];
    if (computeClickDistance(previous, clamped) < 0.05) {
      continue;
    }
    path.push(clamped);
  }
  return path;
}

function attachFlexibleCourse(
  fleet: Fleet,
  vertices: RouteVertex[],
  fuelFraction: number,
  orderRange: number,
  orderSpeed: number,
): Fleet {
  const length = routeLength(vertices);
  const turns = Math.max(1, Math.ceil(length / orderSpeed));
  const end = vertices[vertices.length - 1];
  return {
    ...fleet,
    destinationPlanetId: end?.planetId ?? end?.structureId ?? '',
    turnsRemaining: turns,
    totalTurns: turns,
    course: { vertices, distanceTraveled: 0 },
    fuelFraction,
    orderRange,
    orderSpeed,
    holding: false,
  };
}

function assertFuelPath(vertices: RouteVertex[], fuelClicks: number): void {
  const length = routeLength(vertices);
  if (length < 0.05) {
    throw new Error('Path is too short');
  }
  if (length > fuelClicks + 1e-6) {
    throw new Error(
      `Path is ${length.toFixed(1)} clicks and fuel covers ${fuelClicks.toFixed(1)} clicks`,
    );
  }
  const end = vertices[vertices.length - 1];
  if (end?.planetId !== undefined && end.planetId === vertices[0]?.planetId && vertices.length === 2) {
    throw new Error('Origin and destination planets must be different');
  }
}

export function processSendFleet(
  map: GameMap,
  fleets: Fleet[],
  action: Extract<PlayerAction, { type: 'SEND_FLEET' }>,
  playerId: string,
  players: Player[],
  turnNumber: number,
  roundNumber: number,
  fleetIndex: number,
  flexible: boolean,
  spaceStructures: SpaceStructure[] = [],
): { map: GameMap; fleets: Fleet[]; spaceStructures: SpaceStructure[] } {
  const originPlanet = findPlanet(map, action.fromPlanetId);
  const originStructure = isSpaceStructureId(action.fromPlanetId)
    ? findSpaceStructure(spaceStructures, action.fromPlanetId)
    : undefined;
  if (originPlanet === undefined && originStructure === undefined) {
    throw new Error(`Origin not found: ${action.fromPlanetId}`);
  }
  if (originPlanet !== undefined && originPlanet.owner !== playerId) {
    throw new Error(`Origin planet ${action.fromPlanetId} is not owned by player ${playerId}`);
  }
  if (originStructure !== undefined && originStructure.ownerId !== playerId) {
    throw new Error(`Origin structure ${action.fromPlanetId} is not owned by player ${playerId}`);
  }
  if (originStructure?.awaitingCaptureChoice === true) {
    throw new Error('Resolve the captured structure before launching ships from it');
  }

  const originPosition =
    originPlanet?.position ?? originStructure!.position;
  const originShipCount = originPlanet?.shipCount ?? originStructure!.shipCount;
  // Planets often omit builderCount (classic). Do not fall through to originStructure
  // with ?? — that reads .builderCount on undefined when the origin is a planet.
  const originBuilderCount =
    originPlanet !== undefined
      ? (originPlanet.builderCount ?? 0)
      : (originStructure?.builderCount ?? 0);
  const originLabel = originPlanet?.name ?? 'build site';

  const destPlanet =
    action.toPlanetId.length > 0 ? findPlanet(map, action.toPlanetId) : undefined;
  const destStructure =
    action.toPlanetId.length > 0 && isSpaceStructureId(action.toPlanetId)
      ? findSpaceStructure(spaceStructures, action.toPlanetId)
      : undefined;
  const usingPath = flexible && action.stops !== undefined && action.stops.length > 0;
  if (!usingPath) {
    if (destPlanet === undefined && destStructure === undefined) {
      throw new Error(`Destination not found: ${action.toPlanetId}`);
    }
    if (action.fromPlanetId === action.toPlanetId) {
      throw new Error('Origin and destination must be different');
    }
  }

  if (action.shipCount < 0) {
    throw new Error('shipCount must be at least 0');
  }
  const builders = Math.max(0, Math.floor(action.builderCount ?? 0));
  if (action.shipCount < 1 && builders < 1) {
    throw new Error('shipCount must be at least 1');
  }
  if (action.shipCount > originShipCount) {
    throw new Error(
      `Cannot send ${action.shipCount} ships from ${originLabel}; only ${originShipCount} ships`,
    );
  }
  if (builders > originBuilderCount) {
    throw new Error(
      `Cannot send ${builders} builders from ${originLabel}; only ${originBuilderCount} builders`,
    );
  }

  const destPosition = destPlanet?.position ?? destStructure?.position;
  const player = players.find((p) => p.id === playerId);
  const range = effectiveRange(player?.techLevel ?? 0);
  const speed = effectiveSpeed(player?.techLevel ?? 0);
  const destStop: RouteVertex[] | undefined =
    destPlanet !== undefined
      ? [{ x: destPlanet.position.x, y: destPlanet.position.y, planetId: destPlanet.id }]
      : destStructure !== undefined
        ? [
            {
              x: destStructure.position.x,
              y: destStructure.position.y,
              structureId: destStructure.id,
            },
          ]
        : undefined;
  const vertices = flexible
    ? launchVertices(
        {
          position: originPosition,
          ...(originStructure !== undefined
            ? { structureId: originStructure.id }
            : { id: originPlanet!.id }),
        },
        usingPath ? action.stops : destStop,
        map,
      )
    : [];

  if (flexible) {
    assertFuelPath(vertices, range);
  } else if (
    destPosition !== undefined &&
    !isInRange(originPosition, destPosition, range)
  ) {
    throw new Error(`Destination is out of range (max ${range} clicks)`);
  }

  const turnsRemaining = flexible
    ? Math.max(1, Math.ceil(routeLength(vertices) / speed))
    : computeTurnsInTransit(originPosition, destPosition!, speed);

  let updatedMap = map;
  let nextStructures = spaceStructures;
  if (originPlanet !== undefined) {
    updatedMap = {
      ...map,
      planets: map.planets.map((planet) =>
        planet.id === action.fromPlanetId
          ? {
              ...planet,
              shipCount: planet.shipCount - action.shipCount,
              ...(builders > 0 || planet.builderCount !== undefined
                ? { builderCount: Math.max(0, (planet.builderCount ?? 0) - builders) }
                : {}),
            }
          : planet,
      ),
    };
  } else if (originStructure !== undefined) {
    nextStructures = updateSpaceStructure(spaceStructures, originStructure.id, (site) => {
      const nextBuilders = Math.max(0, site.builderCount - builders);
      const nextIdle = Math.min(site.idleBuilderCount ?? 0, nextBuilders);
      return {
        ...site,
        shipCount: site.shipCount - action.shipCount,
        builderCount: nextBuilders,
        idleBuilderCount: nextIdle > 0 ? nextIdle : undefined,
      };
    });
  }

  const destinationId =
    destPlanet?.id ?? destStructure?.id ?? action.toPlanetId;
  let fleet = createFleet(
    playerId,
    action.shipCount,
    action.fromPlanetId,
    destinationId,
    turnsRemaining,
    turnNumber,
    fleetIndex,
    roundNumber,
    builders,
  );
  if (flexible) {
    fleet = attachFlexibleCourse(fleet, vertices, 1, range, speed);
  } else if (
    destPosition !== undefined &&
    (originStructure !== undefined || destStructure !== undefined)
  ) {
    // Classic interpolation only knows planets; structure trips need an explicit course.
    const verts: RouteVertex[] = [
      {
        x: originPosition.x,
        y: originPosition.y,
        ...(originStructure !== undefined
          ? { structureId: originStructure.id }
          : { planetId: originPlanet!.id }),
      },
      {
        x: destPosition.x,
        y: destPosition.y,
        ...(destStructure !== undefined
          ? { structureId: destStructure.id }
          : { planetId: destPlanet!.id }),
      },
    ];
    fleet = {
      ...fleet,
      course: { vertices: verts, distanceTraveled: 0 },
      orderRange: range,
      orderSpeed: speed,
      holding: false,
    };
  }

  return { map: updatedMap, fleets: [...fleets, fleet], spaceStructures: nextStructures };
}

export function processStartSpaceBuild(
  map: GameMap,
  fleets: Fleet[],
  players: Player[],
  structures: SpaceStructure[],
  action: Extract<PlayerAction, { type: 'START_SPACE_BUILD' }>,
  playerId: string,
  turnNumber: number,
): { fleets: Fleet[]; players: Player[]; spaceStructures: SpaceStructure[] } {
  const fleet = fleets.find((candidate) => candidate.id === action.fleetId);
  if (fleet === undefined || fleet.ownerId !== playerId) {
    throw new Error(`Fleet not found: ${action.fleetId}`);
  }
  if (fleet.holding !== true) {
    throw new Error('Builders must be holding in space to start a build');
  }
  const builders = fleet.builderCount ?? 0;
  if (builders < 1) {
    throw new Error('At least one builder is required to start a build');
  }
  const cost = spaceStructureGoldCost(action.kind);
  const player = players.find((candidate) => candidate.id === playerId);
  if (player === undefined || player.gold < cost) {
    throw new Error(`Insufficient gold to build a ${action.kind} (${cost} required)`);
  }
  const position = fleetMapPosition(fleet, map.planets);
  if (position === null) {
    throw new Error('Could not locate the fleet in space');
  }
  const structure = createSpaceStructure({
    kind: action.kind,
    position,
    ownerId: playerId,
    shipCount: fleet.shipCount,
    builderCount: builders,
    turnNumber,
    index: structures.length,
  });
  return {
    fleets: fleets.filter((candidate) => candidate.id !== fleet.id),
    players: players.map((candidate) =>
      candidate.id === playerId ? { ...candidate, gold: candidate.gold - cost } : candidate,
    ),
    spaceStructures: [...structures, structure],
  };
}

export function processKeepSpaceStructure(
  structures: SpaceStructure[],
  action: Extract<PlayerAction, { type: 'KEEP_SPACE_STRUCTURE' }>,
  playerId: string,
): SpaceStructure[] {
  const structure = findSpaceStructure(structures, action.structureId);
  if (structure === undefined || structure.ownerId !== playerId) {
    throw new Error(`Structure not found: ${action.structureId}`);
  }
  if (structure.awaitingCaptureChoice !== true) {
    return structures;
  }
  return updateSpaceStructure(structures, action.structureId, (site) => ({
    ...site,
    awaitingCaptureChoice: undefined,
  }));
}

export function processScrapSpaceStructure(
  structures: SpaceStructure[],
  fleets: Fleet[],
  action: Extract<PlayerAction, { type: 'SCRAP_SPACE_STRUCTURE' }>,
  playerId: string,
  turnNumber: number,
  roundNumber: number,
  remnants?: StructureBattleRemnant[],
): {
  spaceStructures: SpaceStructure[];
  fleets: Fleet[];
  structureBattleRemnants?: StructureBattleRemnant[];
} {
  const structure = findSpaceStructure(structures, action.structureId);
  if (structure === undefined || structure.ownerId !== playerId) {
    throw new Error(`Structure not found: ${action.structureId}`);
  }
  const remaining = structures.filter((site) => site.id !== structure.id);
  const existing = remnants?.find((item) => item.id === structure.id);
  const previousOwnerId =
    existing?.previousOwnerId ?? structure.capturedFromOwnerId ?? 'neutral';
  let destroyedRemnant = createStructureBattleRemnant({
    structure,
    previousOwnerId,
    victorId: playerId,
    outcome: 'destroyed',
    roundNumber,
  });
  if (destroyedRemnant === undefined && existing !== undefined) {
    destroyedRemnant = {
      ...existing,
      outcome: 'destroyed',
      workDone: structure.workDone,
      workRequired: structure.workRequired,
      complete: structure.complete,
      victorId: playerId,
      expiresAfterRound: Math.max(existing.expiresAfterRound, roundNumber),
    };
  }
  const nextRemnants = upsertStructureBattleRemnant(remnants, destroyedRemnant);
  if (structure.shipCount <= 0 && structure.builderCount <= 0) {
    return {
      spaceStructures: remaining,
      fleets,
      structureBattleRemnants: nextRemnants,
    };
  }
  const fleet: Fleet = {
    id: `fleet-${turnNumber}-scrap-${fleets.length}`,
    ownerId: playerId,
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
  return {
    spaceStructures: remaining,
    fleets: [...fleets, fleet],
    structureBattleRemnants: nextRemnants,
  };
}

export function processHoldFleet(
  map: GameMap,
  fleets: Fleet[],
  action: Extract<PlayerAction, { type: 'HOLD_FLEET' }>,
  playerId: string,
): { map: GameMap; fleets: Fleet[] } {
  const fleet = fleets.find((candidate) => candidate.id === action.fleetId);
  if (fleet === undefined || fleet.ownerId !== playerId || fleet.course === undefined) {
    return { map, fleets };
  }
  const unmoved =
    fleet.course.distanceTraveled <= 1e-6 &&
    fleet.course.vertices[0]?.planetId === fleet.originPlanetId;
  const origin = findPlanet(map, fleet.originPlanetId);
  if (unmoved && origin !== undefined && origin.owner === playerId) {
    return {
      map: {
        ...map,
        planets: map.planets.map((planet) =>
          planet.id === origin.id
            ? {
                ...planet,
                shipCount: planet.shipCount + fleet.shipCount,
                ...(((planet.builderCount ?? 0) + (fleet.builderCount ?? 0) > 0 ||
                  planet.builderCount !== undefined)
                  ? {
                      builderCount: (planet.builderCount ?? 0) + (fleet.builderCount ?? 0),
                    }
                  : {}),
              }
            : planet,
        ),
      },
      fleets: fleets.filter((candidate) => candidate.id !== fleet.id),
    };
  }
  const position = fleetMapPosition(fleet, map.planets) ?? fleet.course.vertices[0];
  const held: Fleet = {
    ...fleet,
    holding: true,
    turnsRemaining: Math.max(1, fleet.turnsRemaining),
    destinationPlanetId: '',
    course: {
      vertices: [{ x: position.x, y: position.y }],
      distanceTraveled: 0,
    },
  };
  return {
    map,
    fleets: fleets.map((candidate) => (candidate.id === fleet.id ? held : candidate)),
  };
}

function processRedirectFleet(
  map: GameMap,
  fleets: Fleet[],
  action: Extract<PlayerAction, { type: 'REDIRECT_FLEET' }>,
  playerId: string,
  players: Player[],
): { map: GameMap; fleets: Fleet[] } {
  const fleet = fleets.find((candidate) => candidate.id === action.fleetId);
  if (fleet === undefined || fleet.ownerId !== playerId) {
    return { map, fleets };
  }
  const position = fleetMapPosition(fleet, map.planets);
  if (position === undefined || position === null) {
    return { map, fleets };
  }
  const player = players.find((candidate) => candidate.id === playerId);
  const range = effectiveRange(player?.techLevel ?? 0);
  const speed = effectiveSpeed(player?.techLevel ?? 0);
  const fuelClicks = (fleet.fuelFraction ?? 1) * range;
  const start: RouteVertex = { x: position.x, y: position.y };
  const vertices = [start];
  for (const stop of action.stops) {
    const clamped = clampVertex(stop, map);
    const previous = vertices[vertices.length - 1];
    if (computeClickDistance(previous, clamped) < 0.05) {
      continue;
    }
    vertices.push(clamped);
  }
  assertFuelPath(vertices, fuelClicks);
  const redirected = attachFlexibleCourse(
    fleet,
    vertices,
    fleet.fuelFraction ?? 1,
    range,
    speed,
  );
  return {
    map,
    fleets: fleets.map((candidate) => (candidate.id === fleet.id ? redirected : candidate)),
  };
}

/**
 * Peel some ships/builders onto a new course. The remainder keeps its current
 * holding state or in-transit path unchanged.
 */
function processSplitFleet(
  map: GameMap,
  fleets: Fleet[],
  action: Extract<PlayerAction, { type: 'SPLIT_FLEET' }>,
  playerId: string,
  players: Player[],
  turnNumber: number,
): { map: GameMap; fleets: Fleet[] } {
  const fleet = fleets.find((candidate) => candidate.id === action.fleetId);
  if (fleet === undefined || fleet.ownerId !== playerId) {
    return { map, fleets };
  }
  const ships = Math.max(0, Math.floor(action.shipCount));
  const builders = Math.max(0, Math.floor(action.builderCount ?? 0));
  if (ships < 1 && builders < 1) {
    throw new Error('Split must send at least one fighter or builder');
  }
  if (ships > fleet.shipCount) {
    throw new Error(
      `Cannot split ${ships} ships from fleet; only ${fleet.shipCount} ships`,
    );
  }
  const availableBuilders = fleet.builderCount ?? 0;
  if (builders > availableBuilders) {
    throw new Error(
      `Cannot split ${builders} builders from fleet; only ${availableBuilders} builders`,
    );
  }
  const position = fleetMapPosition(fleet, map.planets);
  if (position === undefined || position === null) {
    return { map, fleets };
  }
  const player = players.find((candidate) => candidate.id === playerId);
  const range = effectiveRange(player?.techLevel ?? 0);
  const speed = effectiveSpeed(player?.techLevel ?? 0);
  const fuelClicks = (fleet.fuelFraction ?? 1) * range;
  const start: RouteVertex = { x: position.x, y: position.y };
  const vertices = [start];
  for (const stop of action.stops) {
    const clamped = clampVertex(stop, map);
    const previous = vertices[vertices.length - 1];
    if (computeClickDistance(previous, clamped) < 0.05) {
      continue;
    }
    vertices.push(clamped);
  }
  assertFuelPath(vertices, fuelClicks);
  const end = vertices[vertices.length - 1];
  const peeledBase = createFleet(
    fleet.ownerId,
    ships,
    fleet.originPlanetId,
    end?.planetId ?? end?.structureId ?? '',
    1,
    turnNumber,
    fleets.length,
    fleet.dispatchedInRound,
    builders,
  );
  const peeled = attachFlexibleCourse(
    {
      ...peeledBase,
      // Avoid colliding with SEND_FLEET ids that reuse the send-action index.
      id: `fleet-${turnNumber}-split-${fleets.length}`,
    },
    vertices,
    fleet.fuelFraction ?? 1,
    range,
    speed,
  );
  const remainingShips = fleet.shipCount - ships;
  const remainingBuilders = availableBuilders - builders;
  if (remainingShips < 1 && remainingBuilders < 1) {
    return {
      map,
      fleets: [...fleets.filter((candidate) => candidate.id !== fleet.id), peeled],
    };
  }
  const remainder: Fleet = {
    ...fleet,
    shipCount: remainingShips,
  };
  if (remainingBuilders > 0) {
    remainder.builderCount = remainingBuilders;
  } else {
    delete remainder.builderCount;
  }
  return {
    map,
    fleets: [
      ...fleets.map((candidate) => (candidate.id === fleet.id ? remainder : candidate)),
      peeled,
    ],
  };
}

export function scheduledMovementId(
  fromPlanetId: string,
  toPlanetId: string,
  stops?: RouteVertex[],
): string {
  if (stops !== undefined && stops.length > 0) {
    const body = stops
      .map((stop) => `${stop.x.toFixed(2)},${stop.y.toFixed(2)},${stop.planetId ?? ''}`)
      .join('|');
    return `${fromPlanetId}:path:${body}`;
  }
  return `${fromPlanetId}:${toPlanetId}`;
}

export function resolveScheduledShipCount(
  amount: number | 'all',
  available: number,
): number {
  if (available < 1) {
    return 0;
  }
  if (amount === 'all') {
    return available;
  }
  return Math.max(0, Math.min(Math.floor(amount), available));
}

/** Fixed counts dispatch before `'all'` so All sends whatever is left on the origin. */
function sortScheduledMovementsForDispatch(
  movements: ScheduledMovement[],
): ScheduledMovement[] {
  return [...movements].sort((a, b) => {
    const aAll = a.amount === 'all' ? 1 : 0;
    const bAll = b.amount === 'all' ? 1 : 0;
    return aAll - bAll;
  });
}

/**
 * Drops standing orders whose **origin** is no longer owned by the scheduler,
 * or whose planets no longer exist.
 * Capture of one origin must not cancel schedules on any other planet.
 * Recapture does not restore a dropped order.
 */
export function pruneScheduledMovements(
  movements: ScheduledMovement[],
  map: GameMap,
  _players?: Player[],
): ScheduledMovement[] {
  return movements.filter((movement) => {
    const origin = findPlanet(map, movement.fromPlanetId);
    if (origin === undefined) {
      return false;
    }
    // Exact origin ownership only. Do not wipe a player's other origins if they
    // are marked eliminated, and do not cancel because the destination changed hands.
    if (origin.owner !== movement.ownerId) {
      return false;
    }
    if (movement.stops !== undefined && movement.stops.length > 0) {
      const last = movement.stops[movement.stops.length - 1];
      if (last.planetId !== undefined) {
        const destination = findPlanet(map, last.planetId);
        if (destination === undefined || destination.id === origin.id) {
          return false;
        }
      }
      return true;
    }
    const destination = findPlanet(map, movement.toPlanetId);
    if (destination === undefined || destination.id === origin.id) {
      return false;
    }
    return true;
  });
}

export function collectScheduledQueueOrders(
  state: GameState,
  playerId: string,
  existingQueued: Array<{
    fromPlanetId: string;
    toPlanetId: string;
    shipCount: number;
    builderCount?: number;
    stops?: RouteVertex[];
    holdFleetId?: string;
    redirectFleetId?: string;
  }>,
): Array<{
  fromPlanetId: string;
  toPlanetId: string;
  shipCount: number;
  builderCount?: number;
  stops?: RouteVertex[];
}> {
  const player = state.players.find((p) => p.id === playerId);
  const range = effectiveRange(player?.techLevel ?? 0);
  const movements = sortScheduledMovementsForDispatch(
    pruneScheduledMovements(
      state.scheduledMovements ?? [],
      state.map,
      state.players,
    ).filter((movement) => movement.ownerId === playerId),
  );

  const occupied = new Set(
    existingQueued
      .filter((order) => order.holdFleetId === undefined && order.redirectFleetId === undefined)
      .map((order) => scheduledMovementId(order.fromPlanetId, order.toPlanetId, order.stops)),
  );
  const reservedByPlanet: Record<string, number> = {};
  const reservedBuildersByPlanet: Record<string, number> = {};
  for (const order of existingQueued) {
    reservedByPlanet[order.fromPlanetId] =
      (reservedByPlanet[order.fromPlanetId] ?? 0) + order.shipCount;
    reservedBuildersByPlanet[order.fromPlanetId] =
      (reservedBuildersByPlanet[order.fromPlanetId] ?? 0) + (order.builderCount ?? 0);
  }

  const orders: Array<{
    fromPlanetId: string;
    toPlanetId: string;
    shipCount: number;
    builderCount?: number;
    stops?: RouteVertex[];
  }> = [];
  const flexible = flexibleMovementEnabled(state.flexibleMovement, state.gameType);
  for (const movement of movements) {
    const pair = scheduledMovementId(movement.fromPlanetId, movement.toPlanetId, movement.stops);
    if (occupied.has(pair)) {
      continue;
    }
    const origin = findPlanet(state.map, movement.fromPlanetId);
    if (origin === undefined) {
      continue;
    }
    const stops = flexible ? movement.stops : undefined;
    const destination = findPlanet(state.map, movement.toPlanetId);
    if (stops !== undefined && stops.length > 0) {
      const vertices = launchVertices(origin, stops, state.map);
      if (routeLength(vertices) > range + 1e-6) {
        continue;
      }
    } else if (
      destination === undefined ||
      !isInRange(origin.position, destination.position, range)
    ) {
      continue;
    }
    const available = origin.shipCount - (reservedByPlanet[origin.id] ?? 0);
    const shipCount = resolveScheduledShipCount(movement.amount, available);
    const builders =
      movement.amount === 'all'
        ? Math.max(0, (origin.builderCount ?? 0) - (reservedBuildersByPlanet[origin.id] ?? 0))
        : 0;
    if (shipCount < 1 && builders < 1) {
      continue;
    }
    const last = stops?.[stops.length - 1];
    orders.push({
      fromPlanetId: movement.fromPlanetId,
      toPlanetId: last?.planetId ?? movement.toPlanetId,
      shipCount,
      ...(builders > 0 ? { builderCount: builders } : {}),
      ...(stops !== undefined && stops.length > 0 ? { stops } : {}),
    });
    occupied.add(pair);
    reservedByPlanet[origin.id] = (reservedByPlanet[origin.id] ?? 0) + shipCount;
    reservedBuildersByPlanet[origin.id] = (reservedBuildersByPlanet[origin.id] ?? 0) + builders;
  }
  return orders;
}

function dispatchScheduledFleet(
  map: GameMap,
  fleets: Fleet[],
  movement: ScheduledMovement,
  players: Player[],
  turnNumber: number,
  roundNumber: number,
  fleetIndex: number,
  flexible: boolean,
): { map: GameMap; fleets: Fleet[] } {
  const origin = findPlanet(map, movement.fromPlanetId);
  const destination = findPlanet(map, movement.toPlanetId);
  const stops = flexible ? movement.stops : undefined;
  if (origin === undefined || origin.owner !== movement.ownerId) {
    return { map, fleets };
  }
  if ((stops === undefined || stops.length === 0) && (destination === undefined || origin.id === destination.id)) {
    return { map, fleets };
  }

  const shipCount = resolveScheduledShipCount(movement.amount, origin.shipCount);
  const builders = movement.amount === 'all' ? Math.max(0, origin.builderCount ?? 0) : 0;
  if (shipCount < 1 && builders < 1) {
    return { map, fleets };
  }

  const player = players.find((p) => p.id === movement.ownerId);
  const range = effectiveRange(player?.techLevel ?? 0);
  const speed = effectiveSpeed(player?.techLevel ?? 0);
  const vertices =
    stops !== undefined && stops.length > 0
      ? launchVertices(origin, stops, map)
      : destination === undefined
        ? []
        : launchVertices(
            origin,
            [{ x: destination.position.x, y: destination.position.y, planetId: destination.id }],
            map,
          );
  if (!flexible) {
    if (destination === undefined || !isInRange(origin.position, destination.position, range)) {
      return { map, fleets };
    }
  } else if (vertices.length < 2 || routeLength(vertices) > range + 1e-6) {
    return { map, fleets };
  }

  const turnsRemaining = flexible
    ? Math.max(1, Math.ceil(routeLength(vertices) / speed))
    : computeTurnsInTransit(origin.position, destination!.position, speed);
  const updatedMap: GameMap = {
    ...map,
    planets: map.planets.map((planet) =>
      planet.id === movement.fromPlanetId
        ? {
            ...planet,
            shipCount: planet.shipCount - shipCount,
            ...(builders > 0 || planet.builderCount !== undefined
              ? { builderCount: Math.max(0, (planet.builderCount ?? 0) - builders) }
              : {}),
          }
        : planet,
    ),
  };
  let fleet = createFleet(
    movement.ownerId,
    shipCount,
    movement.fromPlanetId,
    vertices[vertices.length - 1]?.planetId ?? movement.toPlanetId,
    turnsRemaining,
    turnNumber,
    fleetIndex,
    roundNumber,
    builders,
  );
  if (flexible) {
    fleet = attachFlexibleCourse(fleet, vertices, 1, range, speed);
  }
  return { map: updatedMap, fleets: [...fleets, fleet] };
}

function applyScheduledMovementsForPlayer(
  map: GameMap,
  fleets: Fleet[],
  movements: ScheduledMovement[],
  playerId: string,
  players: Player[],
  turnNumber: number,
  roundNumber: number,
  flexible: boolean,
): { map: GameMap; fleets: Fleet[] } {
  let nextMap = map;
  let nextFleets = fleets;
  const owned = sortScheduledMovementsForDispatch(
    movements.filter((movement) => movement.ownerId === playerId),
  );
  for (const movement of owned) {
    const result = dispatchScheduledFleet(
      nextMap,
      nextFleets,
      movement,
      players,
      turnNumber,
      roundNumber,
      nextFleets.length,
      flexible,
    );
    nextMap = result.map;
    nextFleets = result.fleets;
  }
  return { map: nextMap, fleets: nextFleets };
}

function processBuild(
  map: GameMap,
  players: Player[],
  action: Extract<PlayerAction, { type: 'BUILD' }>,
  playerId: string,
  roundNumber: number,
): { map: GameMap; players: Player[] } {
  const planet = map.planets.find((p) => p.id === action.planetId);
  if (planet === undefined) {
    throw new Error(`Planet not found: ${action.planetId}`);
  }
  if (planet.owner !== playerId) {
    throw new Error(`Planet ${action.planetId} is not owned by player ${playerId}`);
  }

  const activeAndPending = planet.buildings.length;
  if (activeAndPending >= planet.buildingSlots) {
    throw new Error(`No building slots available on planet ${action.planetId}`);
  }

  const cost = scaledBuildingCost(action.buildingType, planet);
  const player = players.find((p) => p.id === playerId);
  if (player === undefined || player.gold < cost) {
    throw new Error(`Insufficient gold to build on planet ${action.planetId}`);
  }

  const updatedPlayers = players.map((p) =>
    p.id === playerId ? { ...p, gold: p.gold - cost } : p,
  );

  const updatedMap: GameMap = {
    ...map,
    planets: map.planets.map((p) =>
      p.id === action.planetId
        ? { ...p, buildings: [...p.buildings, { type: action.buildingType, builtOnRound: roundNumber }] }
        : p,
    ),
  };

  return { map: updatedMap, players: updatedPlayers };
}

function processSetProductionSlider(
  map: GameMap,
  action: Extract<PlayerAction, { type: 'SET_PRODUCTION_SLIDER' }>,
  playerId: string,
): GameMap {
  const planet = map.planets.find((p) => p.id === action.planetId);
  if (planet === undefined) {
    throw new Error(`Planet not found: ${action.planetId}`);
  }
  if (planet.owner !== playerId) {
    throw new Error(`Planet ${action.planetId} is not owned by player ${playerId}`);
  }

  const value = Math.min(1, Math.max(0, action.value));
  return {
    ...map,
    planets: map.planets.map((p) =>
      p.id === action.planetId ? { ...p, productionSlider: value } : p,
    ),
  };
}

export function resolveTurn(state: GameState, input: TurnInput): ResolveTurnResult {
  if (input.playerId !== state.currentPlayerId) {
    throw new Error(
      `Turn player ${input.playerId} does not match current player ${state.currentPlayerId}`,
    );
  }
  if (state.status !== 'active') {
    throw new Error(`Cannot resolve turn when game status is ${state.status}`);
  }

  const events: TurnEvent[] = [];
  let map = cloneMap(state.map);
  let fleets: Fleet[] = state.fleets.map((f) => ({ ...f }));
  let players: Player[] = state.players.map((p) => ({ ...p }));
  let spaceStructures: SpaceStructure[] = (state.spaceStructures ?? []).map((site) => ({
    ...site,
  }));
  let structureBattleRemnants: StructureBattleRemnant[] | undefined = (
    state.structureBattleRemnants ?? []
  ).map((item) => ({ ...item }));
  if (structureBattleRemnants.length === 0) {
    structureBattleRemnants = undefined;
  }
  // Remnants created during a round-wrap resolve are stamped with the ending
  // round, then that round increments before prune — track them so they still
  // survive into the next round for both players' turns.
  const remnantsMintedThisResolve = new Set<string>();
  const mintRemnant = (remnant: StructureBattleRemnant | undefined) => {
    if (remnant === undefined) {
      return;
    }
    remnantsMintedThisResolve.add(remnant.id);
    structureBattleRemnants = upsertStructureBattleRemnant(
      structureBattleRemnants,
      remnant,
    );
  };

  // Fold fleets that finished on a structure without being marked arrived
  // (older clients treated structure ends as open-space holds).
  {
    const absorbed = absorbHoldingFleetsAtStructures(fleets, spaceStructures);
    fleets = absorbed.fleets;
    spaceStructures = absorbed.spaceStructures;
  }

  // Pre-compute whether this turn is a round-wrap so production can run
  // before any step-2 early-arrival combat — guarding against the case where
  // an enemy fleet is resolved here before runProduction is ever called.
  const preSeat = nextTurnSeat(
    state.players,
    state.playMode,
    state.roundNumber,
    state.currentPlayerId,
    state.roundFirstPlayerId,
  );
  const willRoundWrap = state.status === 'active' && preSeat.isRoundWrap;
  let productionAlreadyRan = false;
  if (willRoundWrap) {
    const { map: productionMap, players: productionPlayers } = runProduction(
      map,
      players,
      state.roundNumber,
      events,
      state.gameType,
    );
    map = productionMap;
    players = productionPlayers;
    productionAlreadyRan = true;
  }

  let eligibleArrivals: Fleet[] = [];
  let stillInTransit: Fleet[] = [];
  let combatRngCounter = 0;

  for (const fleet of fleets) {
    if (
      fleet.holding !== true &&
      fleet.turnsRemaining <= 0 &&
      fleet.dispatchedInRound < state.roundNumber
    ) {
      eligibleArrivals.push(fleet);
    } else {
      stillInTransit.push(fleet);
    }
  }

  {
    const early = applyArrivalsAtDestinations(
      groupArrivalsByDestination(eligibleArrivals, map, spaceStructures),
      map,
      players,
      stillInTransit,
      spaceStructures,
      state.seed,
      state.roundNumber,
      events,
      combatRngCounter,
    );
    map = early.map;
    players = early.players;
    fleets = early.fleets;
    spaceStructures = early.spaceStructures;
    combatRngCounter = early.combatRngCounter;
    for (const remnant of early.battleRemnants) {
      mintRemnant(remnant);
    }
  }
  let scheduledMovements = pruneScheduledMovements(
    state.scheduledMovements ?? [],
    map,
    players,
  );

  // Process BUILD actions before fleet dispatch so gold deductions are applied first.
  const buildActions = input.actions.filter(
    (action): action is Extract<PlayerAction, { type: 'BUILD' }> => action.type === 'BUILD',
  );
  for (const action of buildActions) {
    const result = processBuild(map, players, action, input.playerId, state.roundNumber);
    map = result.map;
    players = result.players;
  }

  for (const action of input.actions) {
    if (action.type === 'KEEP_SPACE_STRUCTURE') {
      spaceStructures = processKeepSpaceStructure(spaceStructures, action, input.playerId);
    } else if (action.type === 'SCRAP_SPACE_STRUCTURE') {
      const scraped = processScrapSpaceStructure(
        spaceStructures,
        fleets,
        action,
        input.playerId,
        state.turnNumber,
        state.roundNumber,
        structureBattleRemnants,
      );
      spaceStructures = scraped.spaceStructures;
      fleets = scraped.fleets;
      structureBattleRemnants = scraped.structureBattleRemnants;
    } else if (action.type === 'START_SPACE_BUILD') {
      const started = processStartSpaceBuild(
        map,
        fleets,
        players,
        spaceStructures,
        action,
        input.playerId,
        state.turnNumber,
      );
      fleets = started.fleets;
      players = started.players;
      spaceStructures = started.spaceStructures;
    }
  }

  // Process production slider adjustments.
  const sliderActions = input.actions.filter(
    (action): action is Extract<PlayerAction, { type: 'SET_PRODUCTION_SLIDER' }> =>
      action.type === 'SET_PRODUCTION_SLIDER',
  );
  for (const action of sliderActions) {
    map = processSetProductionSlider(map, action, input.playerId);
  }

  const flexible = flexibleMovementEnabled(state.flexibleMovement, state.gameType);
  if (flexible) {
    // Peels run before hold/redirect so remainder orders only affect what's left.
    for (const action of input.actions) {
      if (action.type === 'SPLIT_FLEET') {
        const split = processSplitFleet(
          map,
          fleets,
          action,
          input.playerId,
          players,
          state.turnNumber,
        );
        map = split.map;
        fleets = split.fleets;
      }
    }
    for (const action of input.actions) {
      if (action.type === 'HOLD_FLEET') {
        const held = processHoldFleet(map, fleets, action, input.playerId);
        map = held.map;
        fleets = held.fleets;
      } else if (action.type === 'REDIRECT_FLEET') {
        const redirected = processRedirectFleet(map, fleets, action, input.playerId, players);
        map = redirected.map;
        fleets = redirected.fleets;
      }
    }
  }

  const sendFleetActions = input.actions.filter(
    (action): action is Extract<PlayerAction, { type: 'SEND_FLEET' }> => action.type === 'SEND_FLEET',
  );

  sendFleetActions.forEach((action, index) => {
    const result = processSendFleet(
      map,
      fleets,
      action,
      input.playerId,
      players,
      state.turnNumber,
      state.roundNumber,
      index,
      flexibleMovementEnabled(state.flexibleMovement, state.gameType),
      spaceStructures,
    );
    map = result.map;
    fleets = result.fleets;
    spaceStructures = result.spaceStructures;
  });

  players = players.map((player) => {
    if (player.isEliminated) {
      return player;
    }
    const home = findPlanet(map, player.homePlanetId);
    const isEliminated = home === undefined || home.owner !== player.id;
    return { ...player, isEliminated };
  });
  // Safety net only flips flags above; sweep planets/fleets so a home lost
  // without combat-time forfeit cannot leave a zombie empire.
  map = forfeitAllEliminatedPlayers(map, players);
  fleets = livingOwnerFleets(fleets, players);

  let status: GameState['status'] = state.status;
  let winnerId: string | null = state.winnerId;

  const survivingPlayers = players.filter((p) => !p.isEliminated);
  if (survivingPlayers.length === 1) {
    status = 'finished';
    winnerId = survivingPlayers[0].id;
  }

  const nextSeat =
    status === 'active'
      ? nextTurnSeat(
          players,
          state.playMode,
          state.roundNumber,
          state.currentPlayerId,
          state.roundFirstPlayerId,
        )
      : {
          nextId: state.currentPlayerId,
          isRoundWrap: false,
          roundFirstPlayerId: null as string | null,
        };
  const currentPlayerId = nextSeat.nextId;
  // One turn = one player's action batch. One round = one full cycle of whoever
  // still acts. Round-gated simulation ticks only when that cycle completes.
  const isRoundWrap = status === 'active' && nextSeat.isRoundWrap;

  if (isRoundWrap) {
    if (!productionAlreadyRan) {
      const { map: productionMap, players: productionPlayers } = runProduction(
        map,
        players,
        state.roundNumber,
        events,
        state.gameType,
      );
      map = productionMap;
      players = productionPlayers;
    }

    const { inTransit, arrived, movements } = advanceFleets(fleets, map.planets);
    const turretRng = mulberry32(
      hashSeed(state.seed + state.roundNumber * 10000 + combatRngCounter * 100 + 7),
    );
    combatRngCounter += 1;
    const intercepted = applyTurretInterceptions({
      inTransit,
      arrived,
      movements,
      structures: spaceStructures,
      players,
      roundNumber: state.roundNumber,
      turnNumber: state.turnNumber,
      events,
      rng: turretRng,
    });
    fleets = [...intercepted.inTransit, ...intercepted.survivorFleets];
    spaceStructures = intercepted.spaceStructures;
    for (const remnant of intercepted.battleRemnants) {
      mintRemnant(remnant);
    }
    const late = applyArrivalsAtDestinations(
      groupArrivalsByDestination(intercepted.arrived, map, spaceStructures),
      map,
      players,
      fleets,
      spaceStructures,
      state.seed,
      state.roundNumber,
      events,
      combatRngCounter,
    );
    map = late.map;
    players = late.players;
    fleets = late.fleets;
    spaceStructures = late.spaceStructures;
    combatRngCounter = late.combatRngCounter;
    for (const remnant of late.battleRemnants) {
      mintRemnant(remnant);
    }
    spaceStructures = advanceSpaceStructureWork(spaceStructures);
    scheduledMovements = pruneScheduledMovements(scheduledMovements, map, players);
  }

  let roundNumber = state.roundNumber;
  if (isRoundWrap) {
    roundNumber += 1;
    // Combat ghosts minted on this wrap used the pre-increment round as expiry.
    // Stretch them through the new round so each player still gets a turn to
    // see/click the X’d site (same window as mid-round scrap ghosts).
    if (structureBattleRemnants !== undefined && remnantsMintedThisResolve.size > 0) {
      structureBattleRemnants = structureBattleRemnants.map((item) =>
        remnantsMintedThisResolve.has(item.id)
          ? {
              ...item,
              expiresAfterRound: Math.max(item.expiresAfterRound, roundNumber),
            }
          : item,
      );
    }
    structureBattleRemnants = pruneStructureBattleRemnants(
      structureBattleRemnants,
      roundNumber,
    );
  }

  scheduledMovements = pruneScheduledMovements(scheduledMovements, map, players);

  const nextTurnNumber = state.turnNumber + 1;
  // Humans see standing orders as queued departures on their own turn. AI and
  // sitting-out slots have no queue UI, so dispatch when they become current.
  if (status === 'active') {
    const nextPlayer = players.find((p) => p.id === currentPlayerId);
    if (nextPlayer !== undefined && isAiControlled(nextPlayer, state.playMode)) {
      const applied = applyScheduledMovementsForPlayer(
        map,
        fleets,
        scheduledMovements,
        currentPlayerId,
        players,
        nextTurnNumber,
        roundNumber,
        flexibleMovementEnabled(state.flexibleMovement, state.gameType),
      );
      map = applied.map;
      fleets = applied.fleets;
      scheduledMovements = pruneScheduledMovements(scheduledMovements, map, players);
    }
  }

  // Update AI fog-of-war memory for the player who just took their turn.
  // This runs after all fleet dispatches and production so the AI sees the
  // results of its own actions before the next decision cycle.
  const currentPlayer = players.find((p) => p.id === input.playerId);
  let aiStates = state.aiStates ?? {};
  if (currentPlayer !== undefined && isAiControlled(currentPlayer, state.playMode)) {
    const partialState: GameState = {
      ...state,
      map,
      players,
      fleets,
      turnNumber: nextTurnNumber,
      roundNumber,
      currentPlayerId,
      status,
      winnerId,
      aiStates,
      scheduledMovements,
      spaceStructures,
    };
    aiStates = {
      ...aiStates,
      [input.playerId]: updateAiObservation(partialState, input.playerId, aiStates[input.playerId]),
    };
  }

  // Spread `state` first so fields this function does not compute (seed, playMode,
  // commanderStatusNotices, the knockout queue, anything added later) survive the
  // turn. The result is submitted wholesale as `state_json`, so a field missing
  // here is deleted for every player in the game.
  return {
    ...state,
    map,
    players,
    fleets,
    turnNumber: nextTurnNumber,
    roundNumber,
    currentPlayerId,
    roundFirstPlayerId: nextSeat.roundFirstPlayerId,
    status,
    winnerId,
    aiStates,
    scheduledMovements,
    spaceStructures: spaceStructures.length > 0 ? spaceStructures : undefined,
    structureBattleRemnants,
    events,
  };
}
