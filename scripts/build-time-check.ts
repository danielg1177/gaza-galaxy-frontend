import assert from 'node:assert/strict';
import { allocateBuildTime, runProduction } from '../src/game/productionEngine';
import type { Planet, Player } from '../src/game/types';

assert.deepEqual(allocateBuildTime(10, undefined), { fighter: 10, builder: 0, unspent: 0 });
assert.deepEqual(
  allocateBuildTime(10, { remainder: 'fighter', counts: { builder: 1 } }),
  { fighter: 5, builder: 1, unspent: 0 },
);
assert.deepEqual(
  allocateBuildTime(10, { remainder: 'fighter', counts: { builder: 2 } }),
  { fighter: 0, builder: 2, unspent: 0 },
);
assert.deepEqual(
  allocateBuildTime(7, { remainder: 'fighter', counts: { builder: 2 } }),
  { fighter: 2, builder: 1, unspent: 0 },
);
assert.deepEqual(
  allocateBuildTime(12, { remainder: 'builder', counts: { fighter: 3 } }),
  { fighter: 3, builder: 1, unspent: 4 },
);
assert.deepEqual(
  allocateBuildTime(4, { remainder: 'builder', counts: {} }),
  { fighter: 0, builder: 0, unspent: 4 },
);

function planet(partial: Partial<Planet> = {}): Planet {
  return {
    id: 'p',
    name: 'Forge',
    position: { x: 0, y: 0 },
    class: 'A',
    owner: 'human',
    shipCount: 4,
    troopAccumulator: 9,
    buildings: [{ type: 'factory', builtOnRound: 0 }],
    buildingSlots: 4,
    productionSlider: 1,
    isHomePlanet: true,
    ...partial,
  };
}

const player: Player = {
  id: 'human',
  name: 'You',
  homePlanetId: 'p',
  techLevel: 0,
  gold: 0,
  researchPoints: 0,
  isEliminated: false,
  isAI: false,
};

const classic = runProduction(
  { width: 1, height: 1, planets: [planet()] },
  [player],
  1,
);
assert.equal(classic.map.planets[0].shipCount, 14);
assert.equal(classic.map.planets[0].builderCount, undefined);
assert.equal(classic.map.planets[0].troopAccumulator, 0);

const annihilation = runProduction(
  {
    width: 1,
    height: 1,
    planets: [planet({ buildPlan: { remainder: 'fighter', counts: { builder: 1 } } })],
  },
  [player],
  1,
  undefined,
  'totalAnnihilation',
);
assert.equal(annihilation.map.planets[0].shipCount, 9);
assert.equal(annihilation.map.planets[0].builderCount, 1);
assert.equal(annihilation.map.planets[0].troopAccumulator, 0);

const carried = runProduction(
  {
    width: 1,
    height: 1,
    planets: [
      planet({
        troopAccumulator: 11,
        buildPlan: { remainder: 'builder', counts: {} },
      }),
    ],
  },
  [player],
  1,
  undefined,
  'totalAnnihilation',
);
assert.equal(carried.map.planets[0].shipCount, 4);
assert.equal(carried.map.planets[0].builderCount, 2);
assert.equal(carried.map.planets[0].troopAccumulator, 2);

console.log('build time checks passed');
