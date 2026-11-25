import assert from 'node:assert/strict';
import { resolveArrival, resolveMultiwayCombat } from '../src/game/combatEngine';
import { resolveTurn } from '../src/game/turnEngine';
import type { Fleet, GameMap, GameState, Planet, Player } from '../src/game/types';

function planet(partial: Partial<Planet> & Pick<Planet, 'id' | 'owner'>): Planet {
  return {
    name: partial.id,
    position: { x: 0, y: 0 },
    class: 'C',
    shipCount: 0,
    troopAccumulator: 0,
    buildings: [],
    buildingSlots: 4,
    productionSlider: 0,
    isHomePlanet: false,
    ...partial,
  };
}

function player(id: string, homePlanetId: string): Player {
  return {
    id,
    name: id,
    homePlanetId,
    techLevel: 0,
    gold: 0,
    researchPoints: 0,
    isEliminated: false,
    isAI: id !== 'human',
  };
}

function fleet(partial: Partial<Fleet> & Pick<Fleet, 'ownerId' | 'shipCount' | 'destinationPlanetId'>): Fleet {
  return {
    id: 'fleet-1',
    originPlanetId: 'origin',
    turnsRemaining: 0,
    totalTurns: 1,
    dispatchedInRound: 0,
    ...partial,
  };
}

function mapOf(...planets: Planet[]): GameMap {
  return { width: 20, height: 20, planets };
}

function state(planets: Planet[]): GameState {
  return {
    map: mapOf(...planets),
    players: [player('human', 'origin'), player('ai', 'enemy')],
    fleets: [],
    turnNumber: 1,
    roundNumber: 1,
    currentPlayerId: 'human',
    seed: 1,
    playMode: 'passAndPlay',
    status: 'active',
    winnerId: null,
    gameType: 'totalAnnihilation',
  };
}

const sent = resolveTurn(
  state([
    planet({ id: 'origin', owner: 'human', position: { x: 0, y: 0 }, shipCount: 6, builderCount: 3, isHomePlanet: true }),
    planet({ id: 'dest', owner: 'ai', position: { x: 2, y: 0 }, shipCount: 1, isHomePlanet: true }),
  ]),
  {
    playerId: 'human',
    actions: [{ type: 'SEND_FLEET', fromPlanetId: 'origin', toPlanetId: 'dest', shipCount: 2, builderCount: 1 }],
  },
);
const originAfterBoth = sent.map.planets.find((item) => item.id === 'origin')!;
assert.equal(originAfterBoth.shipCount, 4);
assert.equal(originAfterBoth.builderCount, 2);
assert.equal(sent.fleets[0]?.shipCount, 2);
assert.equal(sent.fleets[0]?.builderCount, 1);

const buildersOnly = resolveTurn(
  state([
    planet({ id: 'origin', owner: 'human', position: { x: 0, y: 0 }, shipCount: 6, builderCount: 3, isHomePlanet: true }),
    planet({ id: 'dest', owner: 'neutral', position: { x: 2, y: 0 } }),
  ]),
  {
    playerId: 'human',
    actions: [{ type: 'SEND_FLEET', fromPlanetId: 'origin', toPlanetId: 'dest', shipCount: 0, builderCount: 2 }],
  },
);
assert.equal(buildersOnly.map.planets.find((item) => item.id === 'origin')?.builderCount, 1);
assert.equal(buildersOnly.fleets[0]?.shipCount, 0);
assert.equal(buildersOnly.fleets[0]?.builderCount, 2);

assert.throws(
  () =>
    resolveTurn(
      state([
        planet({ id: 'origin', owner: 'human', position: { x: 0, y: 0 }, shipCount: 4, isHomePlanet: true }),
        planet({ id: 'dest', owner: 'neutral', position: { x: 2, y: 0 } }),
      ]),
      { playerId: 'human', actions: [{ type: 'SEND_FLEET', fromPlanetId: 'origin', toPlanetId: 'dest', shipCount: 0 }] },
    ),
  /shipCount must be at least 1/,
);

const friendly = resolveArrival(
  () => 0,
  fleet({ ownerId: 'human', shipCount: 2, builderCount: 3, destinationPlanetId: 'home' }),
  mapOf(planet({ id: 'home', owner: 'human', shipCount: 4, builderCount: 1 })),
  2,
);
const friendlyPlanet = friendly.map.planets[0];
assert.equal(friendlyPlanet.shipCount, 6);
assert.equal(friendlyPlanet.builderCount, 4);

const neutral = resolveArrival(
  () => 0,
  fleet({ ownerId: 'human', shipCount: 0, builderCount: 2, destinationPlanetId: 'empty' }),
  mapOf(planet({ id: 'empty', owner: 'neutral' })),
  2,
);
assert.equal(neutral.map.planets[0].owner, 'human');
assert.equal(neutral.map.planets[0].shipCount, 0);
assert.equal(neutral.map.planets[0].builderCount, 2);

const attackerWins = resolveArrival(
  () => 0,
  fleet({ ownerId: 'human', shipCount: 3, builderCount: 2, destinationPlanetId: 'enemy' }),
  mapOf(planet({ id: 'enemy', owner: 'ai', shipCount: 1, builderCount: 4 })),
  2,
);
assert.equal(attackerWins.map.planets[0].owner, 'human');
assert.equal(attackerWins.map.planets[0].shipCount, 3);
assert.equal(attackerWins.map.planets[0].builderCount, 2);

const attackerLoses = resolveArrival(
  () => 0.99,
  fleet({ ownerId: 'human', shipCount: 1, builderCount: 2, destinationPlanetId: 'enemy' }),
  mapOf(planet({ id: 'enemy', owner: 'ai', shipCount: 4, builderCount: 3 })),
  2,
);
assert.equal(attackerLoses.map.planets[0].owner, 'ai');
assert.equal(attackerLoses.map.planets[0].shipCount, 4);
assert.equal(attackerLoses.map.planets[0].builderCount, 3);

const buildersDie = resolveArrival(
  () => 0.99,
  fleet({ ownerId: 'human', shipCount: 0, builderCount: 5, destinationPlanetId: 'enemy' }),
  mapOf(planet({ id: 'enemy', owner: 'ai', shipCount: 2, builderCount: 1 })),
  2,
);
assert.equal(buildersDie.map.planets[0].owner, 'ai');
assert.equal(buildersDie.map.planets[0].shipCount, 2);
assert.equal(buildersDie.map.planets[0].builderCount, 1);

const defenderBuildersDie = resolveArrival(
  () => 0,
  fleet({ ownerId: 'human', shipCount: 2, builderCount: 1, destinationPlanetId: 'enemy' }),
  mapOf(planet({ id: 'enemy', owner: 'ai', shipCount: 0, builderCount: 6 })),
  2,
);
assert.equal(defenderBuildersDie.map.planets[0].owner, 'human');
assert.equal(defenderBuildersDie.map.planets[0].builderCount, 1);

const bothBuildersDie = resolveMultiwayCombat(
  () => 0,
  [
    { ownerId: 'ai', ships: 0, builders: 4 },
    { ownerId: 'human', ships: 0, builders: 3 },
  ],
  mapOf(planet({ id: 'contested', owner: 'ai', shipCount: 0, builderCount: 4 })),
  'contested',
  2,
);
assert.equal(bothBuildersDie.map.planets[0].owner, 'ai');
assert.equal(bothBuildersDie.map.planets[0].shipCount, 0);
assert.equal(bothBuildersDie.map.planets[0].builderCount, 0);

console.log('builder move checks passed');
