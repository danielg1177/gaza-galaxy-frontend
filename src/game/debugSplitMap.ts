import { Platform } from 'react-native';
import { DEFAULT_PLAYER_NAME } from '../constants/app';
import type { GameConfig } from '../store/gameStore';
import { generateMap } from './mapGenerator';
import type { GameState, Planet, PlanetClass, Player } from './types';

const A_TO_E: readonly PlanetClass[] = ['A', 'B', 'C', 'D', 'E'];
const DEBUG_STARTING_GOLD = 10_000;
const DEBUG_FIGHTERS_PER_PLANET = 5;
/** Small map, two players — same count as Create Game "Small". */
const DEBUG_PLANET_COUNT = 35;

/** True in Expo/RN dev builds and when the web app is opened on localhost. */
export function isLocalDevEnvironment(): boolean {
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    return true;
  }
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    const host = window.location.hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  }
  return false;
}

function fillFactories(slotCount: number): Planet['buildings'] {
  const slots = Math.max(1, slotCount);
  return Array.from({ length: slots }, () => ({
    type: 'factory' as const,
    // Active from round 1 (production counts buildings with builtOnRound < currentRound).
    builtOnRound: 0,
  }));
}

/**
 * Local-only sandbox: Total Annihilation, two humans, pass-and-play, each owns
 * half the map. Every world is class A–E, packed with gold factories, 5 fighters,
 * and each player starts with 10,000 gold. Fog + flexible movement are forced on
 * like a normal TA match.
 */
export function generateDebugSplitMapGame(
  player1Name: string,
  player2Name = 'Player 2',
  seed = Date.now(),
): { state: GameState; config: GameConfig } {
  const gridSide = Math.ceil(Math.sqrt(DEBUG_PLANET_COUNT * 90));
  const rawMap = generateMap({
    seed,
    width: gridSide,
    height: gridSide,
    planetCount: DEBUG_PLANET_COUNT,
    playerCount: 2,
    galaxyShape: 'scattered',
  });

  const sorted = [...rawMap.planets].sort(
    (a, b) => a.position.x - b.position.x || a.position.y - b.position.y,
  );
  const mid = Math.floor(sorted.length / 2);
  const left = sorted.slice(0, mid);
  const right = sorted.slice(mid);
  const leftIds = new Set(left.map((planet) => planet.id));

  const player1Id = 'player-0';
  const player2Id = 'player-1';
  const homeLeft = left.reduce((best, planet) =>
    planet.position.x < best.position.x ? planet : best,
  );
  const homeRight = right.reduce((best, planet) =>
    planet.position.x > best.position.x ? planet : best,
  );

  let classIndex = 0;
  const planets: Planet[] = rawMap.planets.map((planet) => {
    const owner = leftIds.has(planet.id) ? player1Id : player2Id;
    const planetClass = A_TO_E[classIndex % A_TO_E.length];
    classIndex += 1;
    return {
      ...planet,
      class: planetClass,
      owner,
      shipCount: DEBUG_FIGHTERS_PER_PLANET,
      builderCount: 0,
      troopAccumulator: 0,
      buildings: fillFactories(planet.buildingSlots),
      // productionSlider 0 → all factory output goes to gold / no build time.
      productionSlider: 0,
      isHomePlanet: planet.id === homeLeft.id || planet.id === homeRight.id,
    };
  });

  const name1 = player1Name.trim() || DEFAULT_PLAYER_NAME;
  const name2 = player2Name.trim() || 'Player 2';
  const players: Player[] = [
    {
      id: player1Id,
      name: name1,
      homePlanetId: homeLeft.id,
      techLevel: 0,
      gold: DEBUG_STARTING_GOLD,
      researchPoints: 0,
      isEliminated: false,
      isAI: false,
    },
    {
      id: player2Id,
      name: name2,
      homePlanetId: homeRight.id,
      techLevel: 0,
      gold: DEBUG_STARTING_GOLD,
      researchPoints: 0,
      isEliminated: false,
      isAI: false,
    },
  ];

  const config: GameConfig = {
    playerName: name1,
    gameName: 'Split Map Sandbox',
    playerSlots: [
      { type: 'human', name: name1 },
      { type: 'human', name: name2 },
    ],
    mapSize: 'small',
    mapWidth: gridSide,
    mapHeight: gridSide,
    planetCount: DEBUG_PLANET_COUNT,
    galaxyShape: 'scattered',
    visibility: 'fog',
    planetMultipliers: 'off',
    flexibleMovement: 'on',
    gameType: 'totalAnnihilation',
    playMode: 'passAndPlay',
  };

  const state: GameState = {
    map: { width: gridSide, height: gridSide, planets },
    players,
    fleets: [],
    turnNumber: 1,
    roundNumber: 1,
    currentPlayerId: player1Id,
    seed,
    playMode: 'passAndPlay',
    visibility: 'fog',
    planetMultipliers: 'off',
    flexibleMovement: 'on',
    gameType: 'totalAnnihilation',
    status: 'active',
    winnerId: null,
    scheduledMovements: [],
    spaceStructures: [],
  };

  return { state, config };
}
