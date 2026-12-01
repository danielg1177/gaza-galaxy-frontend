import type { AiDifficulty } from './aiEngine';

/**
 * Letter grade for a planet's economic quality (A = best, P = weakest).
 * Higher classes yield more factory troop and gold output per factory.
 */
export type PlanetClass =
  | 'A'
  | 'B'
  | 'C'
  | 'D'
  | 'E'
  | 'F'
  | 'G'
  | 'H'
  | 'I'
  | 'J'
  | 'K'
  | 'L'
  | 'M'
  | 'N'
  | 'O'
  | 'P';

/**
 * Kind of structure that can be built on a planet within building slots.
 */
export type BuildingType = 'factory' | 'researchLab';

/**
 * A notable event emitted during turn resolution for the turn report UI.
 */
export type TurnEvent =
  | {
      kind: 'fleet_arrived';
      planetName: string;
      planetId?: string;
      attackerName: string;
      shipCount: number;
      roundNumber?: number;
    }
  | {
      kind: 'combat';
      planetName: string;
      planetId?: string;
      attackerName: string;
      defenderName: string;
      attackerWon: boolean;
      attackerLost: number;
      defenderLost: number;
      attackerShipsBefore: number;
      defenderShipsBefore: number;
      remainingShips: number;
      isHomePlanetConquest?: boolean;
      roundNumber?: number;
    }
  | {
      kind: 'multiway_combat';
      planetName: string;
      planetId?: string;
      participants: Array<{
        name: string;
        ownerId: OwnerId;
        shipsBefore: number;
        survived: boolean;
      }>;
      winnerName: string;
      winnerId: OwnerId;
      remainingShips: number;
      roundNumber?: number;
      isHomePlanetConquest?: true;
    }
  | { kind: 'research_levelup'; playerName: string; newLevel: number }
  | {
      kind: 'build_complete';
      planetName: string;
      planetId?: string;
      buildingType: 'factory' | 'researchLab';
    }
  | {
      kind: 'troop_produced';
      planetName: string;
      planetId?: string;
      ownerName: string;
      troopsAdded: number;
      /** Builders finished this turn. Total Annihilation only. */
      buildersAdded?: number;
    }
  | {
      /** Complete turret intercepted enemy fleets this round. */
      kind: 'turret_defense';
      planetName: string;
      planetId: string;
      position: Position;
      ownerName: string;
      victimName: string;
      shipsHit: number;
      shipsDestroyedByTurret: number;
      garrisonShipsBefore: number;
      garrisonLost: number;
      turretDestroyed: boolean;
      overflowCombat: boolean;
      attackerWonOverflow: boolean;
      remainingShips: number;
      roundNumber?: number;
    };

/**
 * How a match is played: shared device (pass-and-play) or async across devices.
 */
export type PlayMode = 'passAndPlay' | 'asyncMultiplayer';

/**
 * How much of the galaxy a player can see.
 * `classic` shows every planet's class and hides enemy fleets.
 * `fog` reveals class, ownership, and troop counts only within one turn of an owned planet.
 */
export type VisibilityMode = 'classic' | 'fog';

/** Off leaves every planet at normal cost and output. On marks about one in ten. */
export type PlanetMultiplierMode = 'off' | 'on';

/**
 * Off keeps straight planet-to-planet flights.
 * On spends the same research range as fuel along a path that can bend, stop, and redirect.
 */
export type FlexibleMovementMode = 'off' | 'on';

/** A unit a factory can spend build time on. Fighters are the garrison in `shipCount`. */
export type UnitKind = 'fighter' | 'builder';

/**
 * How a Total Annihilation factory spends its build time.
 * One unit receives whatever time is left after the fixed counts.
 * Absent on a planet means every whole point of time becomes a fighter.
 */
export interface PlanetBuildPlan {
  remainder: UnitKind;
  counts?: Partial<Record<UnitKind, number>>;
}

/**
 * Which rule set a match uses.
 * Absent on older saves, which play as classic.
 */
export type GameType = 'classic' | 'totalAnnihilation';

export function normalizeGameType(value: string | undefined): GameType {
  return value === 'totalAnnihilation' ? 'totalAnnihilation' : 'classic';
}

/** True when this match is marked as Total Annihilation. */
export function isTotalAnnihilation(value: GameType | undefined): boolean {
  return value === 'totalAnnihilation';
}

/** Total Annihilation always uses path/fuel movement; classic follows the setting. */
export function flexibleMovementEnabled(
  value: FlexibleMovementMode | undefined,
  gameType?: GameType,
): boolean {
  if (isTotalAnnihilation(gameType)) {
    return true;
  }
  return value === 'on';
}

/** A corner or stop on a fleet path. `planetId` / `structureId` mark a destination. */
export interface RouteVertex {
  x: number;
  y: number;
  planetId?: string;
  /** Open-space build site when this stop is a structure rather than a planet. */
  structureId?: string;
}

/** Polyline a fleet is flying. Distance is in clicks from the first vertex. */
export interface FleetCourse {
  vertices: RouteVertex[];
  distanceTraveled: number;
}

export const GALAXY_SHAPES = [
  'scattered',
  'dense_core',
  'ring',
  'cluster',
  'spiral',
  'crescent',
  'binary',
  'halo',
  'broken_ring',
  'crossroads',
  'clover',
  'barred',
  'hourglass',
  'lanes',
  'asterisk',
] as const;

export type GalaxyShape = (typeof GALAXY_SHAPES)[number];

export function isGalaxyShape(value: string | undefined): value is GalaxyShape {
  return value != null && (GALAXY_SHAPES as readonly string[]).includes(value);
}

export type MapSize = 'small' | 'medium' | 'large';

/**
 * Identity of who controls a planet or fleet: a player id string, or `'neutral'` for unowned territory.
 */
export type OwnerId = string | 'neutral';

/**
 * Coordinates of a planet on the 2D galaxy map grid.
 */
export interface Position {
  x: number;
  y: number;
}

/**
 * A single built structure on a planet.
 */
export interface Building {
  type: BuildingType;
  builtOnRound: number;
}

/**
 * A capturable world on the map with ownership, garrison, economy buildings, and optional home-planet status.
 */
export interface Planet {
  id: string;
  name: string;
  position: Position;
  class: PlanetClass;
  owner: OwnerId;
  shipCount: number;
  troopAccumulator: number;
  /**
   * Builders garrisoned on this planet. Total Annihilation only.
   * Absent means none. Fighters stay in `shipCount`.
   */
  builderCount?: number;
  /**
   * How this planet spends factory build time. Total Annihilation only.
   * Absent means the remainder is fighters and nothing else is ordered.
   */
  buildPlan?: PlanetBuildPlan;
  buildings: Building[];
  buildingSlots: number;
  productionSlider: number;
  isHomePlanet: boolean;
  /**
   * Present only on a fog-filtered view, never on authoritative state.
   * `scouted` — within one turn: class, owner, and garrison are shown; economy is not.
   * `hidden` — farther away: class, owner, and garrison are withheld.
   */
  fogSight?: 'scouted' | 'hidden';
  /**
   * Present only on worlds chosen by the multiplier setting.
   * Scales factory and lab cost, and the gold, troops, and research produced here.
   * Removed from any view of a planet the viewer does not own.
   */
  outputMultiplier?: 1.25 | 1.5 | 1.75 | 2;
}

/**
 * Planet information as seen by a specific player (fog of war).
 * Non-own planets expose position, class, and name only; economy and garrison are hidden.
 */
export interface VisiblePlanet {
  id: string;
  position: Position;
  class: PlanetClass;
  name: string;
  isOwn: boolean;
  isHomePlanet: boolean;
  owner: OwnerId;
  shipCount: number | null;
  buildingSlots: number | null;
  buildings: Building[] | null;
  productionSlider: number | null;
  troopAccumulator: number | null;
}

/**
 * A standing order that dispatches ships from an owned planet every turn
 * until the origin is captured or the player cancels it.
 */
export interface ScheduledMovement {
  id: string;
  ownerId: string;
  fromPlanetId: string;
  toPlanetId: string;
  /** Fixed troop count, or `'all'` to send the entire garrison each turn. */
  amount: number | 'all';
  /**
   * Path after the origin planet. Absent on a straight planet-to-planet order.
   * The last vertex is a planet when `planetId` is set, and a space stop otherwise.
   */
  stops?: RouteVertex[];
}

/** Structures that can be raised in open space. Total Annihilation only. */
export type SpaceStructureKind = 'turret';

/**
 * An in-progress or finished build in open space.
 * Incomplete sites keep a fighter/builder garrison and can be reinforced like a planet.
 */
export interface SpaceStructure {
  id: string;
  kind: SpaceStructureKind;
  position: Position;
  ownerId: OwnerId;
  /** Fighter garrison protecting the site. */
  shipCount: number;
  /** Builders assigned to the site. They add one work unit each per round while incomplete. */
  builderCount: number;
  /**
   * Builders that arrived since the last work tick. They are on site (and in builderCount)
   * but do not contribute until the following construction tick.
   */
  idleBuilderCount?: number;
  /** Builder-turns already spent. */
  workDone: number;
  /** Builder-turns needed to finish. Turret is 8. */
  workRequired: number;
  /** True once workDone reaches workRequired. */
  complete: boolean;
  /**
   * Set after an enemy wins combat at an incomplete site.
   * That player must keep or scrap the project before it progresses again.
   */
  awaitingCaptureChoice?: boolean;
  /**
   * Who owned this site before the current owner took it in combat/claim.
   * Used when scrapping so the loser still gets a one-turn battle ghost.
   */
  capturedFromOwnerId?: OwnerId;
}

/**
 * One-turn map memory of a space-structure fight.
 * Captured sites show as a lost ghost for the former owner; destroyed sites
 * (scrap or turret wipe) show with an X for both the former owner and victor
 * so either can reopen the battle report.
 */
export interface StructureBattleRemnant {
  id: string;
  kind: SpaceStructureKind;
  position: Position;
  workDone: number;
  workRequired: number;
  complete: boolean;
  previousOwnerId: OwnerId;
  victorId: OwnerId;
  /** Captured sites may still exist; destroyed ones were scrapped or wiped. */
  outcome: 'captured' | 'destroyed';
  createdRound: number;
  /**
   * Remnant stays through this round (both seats get a turn to see it), then
   * is pruned. Wrap-time combat bumps this to the post-increment round.
   */
  expiresAfterRound: number;
}

/**
 * A group of ships in transit from one planet toward another, owned by a single player.
 */
export interface Fleet {
  id: string;
  ownerId: OwnerId;
  shipCount: number;
  /** Builders traveling with these ships. Total Annihilation only. Absent means none. */
  builderCount?: number;
  originPlanetId: string;
  /**
   * Destination planet id, or a space-structure id when flying to a build site.
   * Empty while holding in space.
   */
  destinationPlanetId: string;
  turnsRemaining: number;
  /** Total turns from dispatch to arrival (same value as turnsRemaining at creation). */
  totalTurns: number;
  dispatchedInRound: number;
  /**
   * Set when flexible movement plotted this flight. Absent on straight classic fleets.
   * The first vertex is where the current order started.
   */
  course?: FleetCourse;
  /** Share of a full tank still unused, from 0 to 1. */
  fuelFraction?: number;
  /** Research range that spends fuel for the order now being flown. */
  orderRange?: number;
  /** Clicks this order moves per round. */
  orderSpeed?: number;
  /** Sitting at a space point with no path left. */
  holding?: boolean;
}

/**
 * A participant in a match (human or AI) with economy, tech progress, and elimination state.
 */
export interface Player {
  id: string;
  name: string;
  homePlanetId: string;
  techLevel: number;
  gold: number;
  researchPoints: number;
  isEliminated: boolean;
  /**
   * Human already opened (or skipped) their knockout farewell turn.
   * Async submit uses this so an eliminated player is not given another
   * "your turn" after they have seen the defeat UI.
   */
  knockoutFarewellComplete?: boolean;
  isAI: boolean;
  /**
   * Human player is sitting out; the AI plays their turns until they rejoin.
   * Does not change `isAI` (slot type / identity). Absent on created AI slots
   * and on humans who have never forfeited.
   */
  isForfeited?: boolean;
  /**
   * Pass-and-play only. When true, skip the rejoin prompt and treat this
   * forfeited human as AI-controlled until the game ends.
   */
  autoAiUntilEnd?: boolean;
  /** Set for created AI players, and for humans the first time they forfeit. */
  difficulty?: AiDifficulty;
}

/**
 * The spatial layout of a match: grid dimensions and all planets placed on it.
 */
export interface GameMap {
  width: number;
  height: number;
  planets: Planet[];
}

/**
 * What an AI player last observed about a specific planet.
 * Stale when lastSeenRound < currentRound and the planet is outside observation range.
 */
export interface AiPlanetMemory {
  lastSeenRound: number;
  lastSeenOwner: OwnerId;
  lastSeenShipCount: number;
  /** True once the AI has ever observed this planet. False = unexplored (position known, details unknown). */
  isExplored: boolean;
}

/**
 * Persistent brain state for a single AI player.
 * Stored inside GameState so it serialises with state_json when the backend is added.
 */
export interface AiPlayerState {
  /** Keyed by planet id. Entries for unexplored planets may be absent. */
  planetMemory: Record<string, AiPlanetMemory>;
  /** Planet ids of enemy home planets that have been confirmed through observation. */
  knownEnemyHomePlanetIds: string[];
  /** Current strategic focus — transitions happen inside computeAiTurn. */
  strategicPhase: 'expand' | 'build' | 'strike' | 'defend';
}

export type CommanderStatusNoticeKind = 'forfeit' | 'rejoin';

/**
 * Roster change other players should see once, on their next turn.
 * Stored on `GameState` so it survives `resolveTurn` and async `state_json`.
 */
export interface CommanderStatusNotice {
  id: string;
  kind: CommanderStatusNoticeKind;
  playerId: string;
  playerName: string;
  acknowledgedByPlayerIds: string[];
}

/**
 * Full authoritative snapshot of an in-progress or finished match.
 */
export interface GameState {
  map: GameMap;
  players: Player[];
  fleets: Fleet[];
  turnNumber: number;
  roundNumber: number;
  currentPlayerId: string;
  seed: number;
  playMode: PlayMode;
  /**
   * Setup choice for what each player can see. Absent on older saves, which play as classic.
   */
  visibility?: VisibilityMode;
  /** Absent on older saves. Treated as off, so no planet carries a multiplier. */
  planetMultipliers?: PlanetMultiplierMode;
  /** Absent on older saves. Treated as off, so fleets fly straight from planet to planet. */
  flexibleMovement?: FlexibleMovementMode;
  /** Absent on older saves. Treated as classic until a match is created as Total Annihilation. */
  gameType?: GameType;
  /**
   * When two humans are commanding, the human who leads this round.
   * Null or absent means this round still follows seat order; the next round
   * wrap records the leader and the two humans start swapping.
   */
  roundFirstPlayerId?: string | null;
  status: 'active' | 'finished';
  winnerId: string | null;
  /** Persistent fog-of-war brain state for each AI player. Keyed by player id. */
  aiStates?: Record<string, AiPlayerState>;
  /** Unfinished forfeit/rejoin briefings for other living humans. */
  commanderStatusNotices?: CommanderStatusNotice[];
  /**
   * Async: remaining humans who still need a knockout farewell turn.
   * Persisted in `state_json` so the next submitter can redirect to them.
   * Pass-and-play keeps the equivalent list on the Zustand store only.
   */
  pendingFarewellPlayerIds?: string[];
  /**
   * Async: living player `resolveTurn` already selected, restored after a
   * knockout farewell submit. Same role as `GameRecord.knockoutResumePlayerId`
   * in pass-and-play.
   */
  knockoutResumePlayerId?: string;
  /**
   * Standing fleet orders. Applied at the start of the owning player's turn
   * (when they become `currentPlayerId`). Dropped only if **that order's origin**
   * is captured — other planets' schedules stay. Recapture does not restore them.
   * Absent on older saves.
   */
  scheduledMovements?: ScheduledMovement[];
  /**
   * Open-space builds (turrets, later more). Total Annihilation only.
   * Absent on older saves and classic matches.
   */
  spaceStructures?: SpaceStructure[];
  /**
   * Recent structure fights still drawn on the map for one round.
   * Absent on older saves.
   */
  structureBattleRemnants?: StructureBattleRemnant[];
}
