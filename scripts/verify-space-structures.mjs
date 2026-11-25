/**
 * Requirement audit for space-builder turrets.
 * Run: node --experimental-strip-types scripts/verify-space-structures.mjs
 * (or npx tsx scripts/verify-space-structures.ts after compile via dynamic import of .ts)
 */
import assert from 'node:assert/strict';
import {
  TURRET_GOLD_COST,
  TURRET_BUILDER_TURNS,
  TURRET_BASE_RANGE_CLICKS,
  TURRET_RANGE_PER_TECH_LEVEL,
  TURRET_BASE_KILL_CAPACITY,
  TURRET_KILL_CAPACITY_PER_TECH_LEVEL,
  createSpaceStructure,
  createStructureBattleRemnant,
  pruneStructureBattleRemnants,
  advanceSpaceStructureWork,
  applyTurretInterceptions,
  resolveStructureArrival,
  mergeIntoSpaceStructure,
  segmentEntersRange,
  spaceStructureTurnsRemaining,
  turretKillCapacity,
  turretRangeClicks,
} from '../src/game/spaceStructureEngine.ts';

import {
  processStartSpaceBuild,
  processKeepSpaceStructure,
  processScrapSpaceStructure,
  processSendFleet,
} from '../src/game/turnEngine.ts';

const failures = [];

function check(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL  ${name}`);
    console.error(error);
  }
}

check('turret costs 4000 gold and needs 8 builder-turns', () => {
  assert.equal(TURRET_GOLD_COST, 4000);
  assert.equal(TURRET_BUILDER_TURNS, 8);
});

check('1 builder = 8 rounds, 2 builders = 4 rounds', () => {
  const one = createSpaceStructure({
    kind: 'turret',
    position: { x: 0, y: 0 },
    ownerId: 'p1',
    shipCount: 1,
    builderCount: 1,
    turnNumber: 1,
    index: 0,
  });
  assert.equal(spaceStructureTurnsRemaining(one, 1), 8);
  assert.equal(spaceStructureTurnsRemaining(one, 2), 4);
});

check('work advances by builderCount each round and completes', () => {
  let sites = [
    createSpaceStructure({
      kind: 'turret',
      position: { x: 1, y: 1 },
      ownerId: 'p1',
      shipCount: 2,
      builderCount: 2,
      turnNumber: 1,
      index: 0,
    }),
  ];
  for (let i = 0; i < 3; i += 1) {
    sites = advanceSpaceStructureWork(sites);
    assert.equal(sites[0].complete, false);
  }
  sites = advanceSpaceStructureWork(sites);
  assert.equal(sites[0].workDone, 8);
  assert.equal(sites[0].complete, true);
});

check('extra builders join and speed remaining work', () => {
  const site = createSpaceStructure({
    kind: 'turret',
    position: { x: 2, y: 2 },
    ownerId: 'p1',
    shipCount: 1,
    builderCount: 1,
    turnNumber: 1,
    index: 0,
  });
  site.workDone = 4;
  assert.equal(spaceStructureTurnsRemaining(site, 1), 4);
  const joined = mergeIntoSpaceStructure(site, 0, 1, 'p1');
  assert.equal(joined.builderCount, 2);
  assert.equal(spaceStructureTurnsRemaining(joined, 2), 2);
});

check('combat loss destroys defender builders; capturer gets keep/scrap on incomplete', () => {
  const site = createSpaceStructure({
    kind: 'turret',
    position: { x: 3, y: 3 },
    ownerId: 'p1',
    shipCount: 2,
    builderCount: 3,
    turnNumber: 1,
    index: 0,
  });
  site.workDone = 5;
  const result = resolveStructureArrival(
    () => 0.01,
    {
      id: 'atk',
      ownerId: 'p2',
      shipCount: 10,
      builderCount: 1,
      originPlanetId: '',
      destinationPlanetId: site.id,
      turnsRemaining: 0,
      totalTurns: 1,
      dispatchedInRound: 1,
    },
    [site],
    site.id,
    2,
  );
  assert.equal(result.captureChoiceStructureId, site.id);
  assert.equal(result.structures[0].ownerId, 'p2');
  assert.equal(result.structures[0].builderCount, 1);
  assert.equal(result.structures[0].awaitingCaptureChoice, true);
  assert.equal(result.structures[0].workDone, 5);
});

check('undefended incomplete also requires keep/scrap', () => {
  const site = createSpaceStructure({
    kind: 'turret',
    position: { x: 4, y: 4 },
    ownerId: 'p1',
    shipCount: 0,
    builderCount: 2,
    turnNumber: 1,
    index: 0,
  });
  site.workDone = 2;
  const result = resolveStructureArrival(
    () => 0.5,
    {
      id: 'atk',
      ownerId: 'p2',
      shipCount: 3,
      builderCount: 0,
      originPlanetId: '',
      destinationPlanetId: site.id,
      turnsRemaining: 0,
      totalTurns: 1,
      dispatchedInRound: 1,
    },
    [site],
    site.id,
    2,
  );
  assert.equal(result.captureChoiceStructureId, site.id);
  assert.equal(result.structures[0].builderCount, 0);
  assert.equal(result.structures[0].awaitingCaptureChoice, true);
  assert.equal(result.structures[0].workDone, 2);
});

check('keep clears pause; scrap removes site and parks troops', () => {
  const site = createSpaceStructure({
    kind: 'turret',
    position: { x: 5, y: 5 },
    ownerId: 'p2',
    shipCount: 4,
    builderCount: 1,
    turnNumber: 1,
    index: 0,
  });
  site.workDone = 3;
  site.awaitingCaptureChoice = true;
  const kept = processKeepSpaceStructure([site], { type: 'KEEP_SPACE_STRUCTURE', structureId: site.id }, 'p2');
  assert.equal(kept[0].awaitingCaptureChoice, undefined);
  assert.equal(kept[0].workDone, 3);

  const scraped = processScrapSpaceStructure(
    [site],
    [],
    { type: 'SCRAP_SPACE_STRUCTURE', structureId: site.id },
    'p2',
    9,
    3,
  );
  assert.equal(scraped.spaceStructures.length, 0);
  assert.equal(scraped.fleets.length, 1);
  assert.equal(scraped.fleets[0].holding, true);
  assert.equal(scraped.fleets[0].shipCount, 4);
  assert.equal(scraped.fleets[0].builderCount, 1);
});

check('start build spends gold, consumes holding fleet, creates structure destination', () => {
  const fleet = {
    id: 'hold-1',
    ownerId: 'p1',
    shipCount: 5,
    builderCount: 2,
    originPlanetId: '',
    destinationPlanetId: '',
    turnsRemaining: 1,
    totalTurns: 1,
    dispatchedInRound: 1,
    holding: true,
    course: { vertices: [{ x: 8, y: 9 }], distanceTraveled: 0 },
    fuelFraction: 1,
  };
  const players = [
    {
      id: 'p1',
      name: 'A',
      homePlanetId: 'home',
      techLevel: 0,
      gold: 5000,
      researchPoints: 0,
      isEliminated: false,
      isAI: false,
    },
  ];
  const map = {
    width: 20,
    height: 20,
    planets: [
      {
        id: 'home',
        name: 'Home',
        position: { x: 0, y: 0 },
        owner: 'p1',
        shipCount: 0,
        productionSlider: 0.5,
        buildings: [],
        buildingSlots: 3,
      },
    ],
  };
  const started = processStartSpaceBuild(
    map,
    [fleet],
    players,
    [],
    { type: 'START_SPACE_BUILD', fleetId: fleet.id, kind: 'turret' },
    'p1',
    3,
  );
  assert.equal(started.fleets.length, 0);
  assert.equal(started.players[0].gold, 1000);
  assert.equal(started.spaceStructures.length, 1);
  assert.equal(started.spaceStructures[0].shipCount, 5);
  assert.equal(started.spaceStructures[0].builderCount, 2);
  assert.equal(started.spaceStructures[0].workRequired, 8);
  assert.equal(started.spaceStructures[0].id.startsWith('structure-'), true);
});

check('send fleet to structure id is a valid destination', () => {
  const structure = createSpaceStructure({
    kind: 'turret',
    position: { x: 6, y: 6 },
    ownerId: 'p1',
    shipCount: 1,
    builderCount: 1,
    turnNumber: 1,
    index: 0,
  });
  const map = {
    width: 30,
    height: 30,
    planets: [
      {
        id: 'home',
        name: 'Home',
        position: { x: 6, y: 7 },
        owner: 'p1',
        shipCount: 10,
        builderCount: 2,
        productionSlider: 0.5,
        buildings: [],
        buildingSlots: 3,
      },
    ],
  };
  const players = [
    {
      id: 'p1',
      name: 'A',
      homePlanetId: 'home',
      techLevel: 5,
      gold: 0,
      researchPoints: 0,
      isEliminated: false,
      isAI: false,
    },
  ];
  const result = processSendFleet(
    map,
    [],
    {
      type: 'SEND_FLEET',
      fromPlanetId: 'home',
      toPlanetId: structure.id,
      shipCount: 3,
      builderCount: 1,
    },
    'p1',
    players,
    1,
    1,
    0,
    false,
    [structure],
  );
  assert.equal(result.fleets.length, 1);
  assert.equal(result.fleets[0].destinationPlanetId, structure.id);
  assert.equal(result.map.planets[0].shipCount, 7);
  assert.equal(result.map.planets[0].builderCount, 1);
});

check('awaiting capture pauses work until keep', () => {
  let sites = [
    createSpaceStructure({
      kind: 'turret',
      position: { x: 7, y: 7 },
      ownerId: 'p2',
      shipCount: 2,
      builderCount: 2,
      turnNumber: 1,
      index: 0,
    }),
  ];
  sites[0].workDone = 2;
  sites[0].awaitingCaptureChoice = true;
  sites = advanceSpaceStructureWork(sites);
  assert.equal(sites[0].workDone, 2);
  sites = processKeepSpaceStructure(
    sites,
    { type: 'KEEP_SPACE_STRUCTURE', structureId: sites[0].id },
    'p2',
  );
  sites = advanceSpaceStructureWork(sites);
  assert.equal(sites[0].workDone, 4);
});

check('turret range and kill capacity scale with research', () => {
  assert.equal(TURRET_BASE_RANGE_CLICKS, 2);
  assert.equal(TURRET_RANGE_PER_TECH_LEVEL, 0.5);
  assert.equal(TURRET_BASE_KILL_CAPACITY, 30);
  assert.equal(TURRET_KILL_CAPACITY_PER_TECH_LEVEL, 10);
  assert.equal(turretRangeClicks(0), 2);
  assert.equal(turretRangeClicks(1), 2.5);
  assert.equal(turretRangeClicks(2), 3);
  assert.equal(turretKillCapacity(0), 30);
  assert.equal(turretKillCapacity(1), 40);
});

check('segment enters turret range when path crosses circle', () => {
  assert.equal(
    segmentEntersRange({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 0 }, 2),
    true,
  );
  assert.equal(
    segmentEntersRange({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 5 }, 2),
    false,
  );
});

check('turret under kill cap wipes fleet and stays intact', () => {
  const turret = createSpaceStructure({
    kind: 'turret',
    position: { x: 5, y: 5 },
    ownerId: 'p1',
    shipCount: 0,
    builderCount: 0,
    turnNumber: 1,
    index: 0,
  });
  turret.complete = true;
  const events = [];
  const result = applyTurretInterceptions({
    inTransit: [
      {
        id: 'enemy-1',
        ownerId: 'p2',
        shipCount: 20,
        originPlanetId: '',
        destinationPlanetId: '',
        turnsRemaining: 2,
        totalTurns: 3,
        dispatchedInRound: 1,
        course: {
          vertices: [
            { x: 3, y: 5 },
            { x: 7, y: 5 },
          ],
          distanceTraveled: 2,
        },
      },
    ],
    arrived: [],
    movements: [
      {
        fleetId: 'enemy-1',
        ownerId: 'p2',
        from: { x: 3, y: 5 },
        to: { x: 7, y: 5 },
      },
    ],
    structures: [turret],
    players: [
      {
        id: 'p1',
        name: 'Owner',
        homePlanetId: 'h1',
        techLevel: 0,
        gold: 0,
        researchPoints: 0,
        isEliminated: false,
        isAI: false,
      },
      {
        id: 'p2',
        name: 'Victim',
        homePlanetId: 'h2',
        techLevel: 0,
        gold: 0,
        researchPoints: 0,
        isEliminated: false,
        isAI: false,
      },
    ],
    roundNumber: 3,
    turnNumber: 10,
    events,
    rng: () => 0.5,
  });
  assert.equal(result.inTransit.length, 0);
  assert.equal(result.spaceStructures.length, 1);
  assert.equal(result.spaceStructures[0].complete, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'turret_defense');
  assert.equal(events[0].shipsDestroyedByTurret, 20);
  assert.equal(events[0].turretDestroyed, false);
  assert.equal(events[0].position.x, 5);
});

check('overflow without garrison destroys turret; survivors keep course', () => {
  const turret = createSpaceStructure({
    kind: 'turret',
    position: { x: 5, y: 5 },
    ownerId: 'p1',
    shipCount: 0,
    builderCount: 0,
    turnNumber: 1,
    index: 0,
  });
  turret.complete = true;
  const events = [];
  const result = applyTurretInterceptions({
    inTransit: [
      {
        id: 'enemy-2',
        ownerId: 'p2',
        shipCount: 45,
        originPlanetId: '',
        destinationPlanetId: 'planet-dest',
        turnsRemaining: 2,
        totalTurns: 3,
        dispatchedInRound: 1,
        course: {
          vertices: [
            { x: 3, y: 5 },
            { x: 7, y: 5 },
          ],
          distanceTraveled: 2,
        },
      },
    ],
    arrived: [],
    movements: [
      {
        fleetId: 'enemy-2',
        ownerId: 'p2',
        from: { x: 3, y: 5 },
        to: { x: 7, y: 5 },
      },
    ],
    structures: [turret],
    players: [
      {
        id: 'p1',
        name: 'Owner',
        homePlanetId: 'h1',
        techLevel: 0,
        gold: 0,
        researchPoints: 0,
        isEliminated: false,
        isAI: false,
      },
      {
        id: 'p2',
        name: 'Victim',
        homePlanetId: 'h2',
        techLevel: 0,
        gold: 0,
        researchPoints: 0,
        isEliminated: false,
        isAI: false,
      },
    ],
    roundNumber: 3,
    turnNumber: 10,
    events,
    rng: () => 0.5,
  });
  assert.equal(result.spaceStructures.length, 0);
  assert.equal(result.survivorFleets.length, 0);
  assert.equal(result.inTransit.length, 1);
  assert.equal(result.inTransit[0].shipCount, 15);
  assert.equal(result.inTransit[0].holding === true, false);
  assert.equal(result.inTransit[0].destinationPlanetId, 'planet-dest');
  assert.equal(result.inTransit[0].course?.distanceTraveled, 2);
  assert.equal(events[0].turretDestroyed, true);
  assert.equal(events[0].shipsDestroyedByTurret, 30);
  assert.equal(events[0].remainingShips, 15);
  assert.equal(result.battleRemnants.length, 1);
  assert.equal(result.battleRemnants[0].outcome, 'destroyed');
  assert.equal(result.battleRemnants[0].id, turret.id);
  assert.equal(result.battleRemnants[0].previousOwnerId, 'p1');
  assert.equal(result.battleRemnants[0].victorId, 'p2');
});

check('overflow destroys destination turret; survivors hold at site', () => {
  const turret = createSpaceStructure({
    kind: 'turret',
    position: { x: 5, y: 5 },
    ownerId: 'p1',
    shipCount: 0,
    builderCount: 0,
    turnNumber: 1,
    index: 0,
  });
  turret.complete = true;
  const events = [];
  const result = applyTurretInterceptions({
    inTransit: [],
    arrived: [
      {
        id: 'enemy-dest',
        ownerId: 'p2',
        shipCount: 45,
        originPlanetId: '',
        destinationPlanetId: turret.id,
        turnsRemaining: 0,
        totalTurns: 2,
        dispatchedInRound: 1,
        course: {
          vertices: [
            { x: 3, y: 5 },
            { x: 5, y: 5 },
          ],
          distanceTraveled: 2,
        },
      },
    ],
    movements: [
      {
        fleetId: 'enemy-dest',
        ownerId: 'p2',
        from: { x: 3, y: 5 },
        to: { x: 5, y: 5 },
      },
    ],
    structures: [turret],
    players: [
      {
        id: 'p1',
        name: 'Owner',
        homePlanetId: 'h1',
        techLevel: 0,
        gold: 0,
        researchPoints: 0,
        isEliminated: false,
        isAI: false,
      },
      {
        id: 'p2',
        name: 'Victim',
        homePlanetId: 'h2',
        techLevel: 0,
        gold: 0,
        researchPoints: 0,
        isEliminated: false,
        isAI: false,
      },
    ],
    roundNumber: 3,
    turnNumber: 10,
    events,
    rng: () => 0.5,
  });
  assert.equal(result.spaceStructures.length, 0);
  assert.equal(result.arrived.length, 0);
  assert.equal(result.inTransit.length, 1);
  assert.equal(result.inTransit[0].shipCount, 15);
  assert.equal(result.inTransit[0].holding, true);
  assert.equal(result.inTransit[0].destinationPlanetId, '');
  assert.equal(events[0].turretDestroyed, true);
  assert.equal(events[0].remainingShips, 15);
  assert.equal(result.battleRemnants.length, 1);
  assert.equal(result.battleRemnants[0].outcome, 'destroyed');
  assert.equal(result.battleRemnants[0].expiresAfterRound, 3);
});

check('wrap-minted destroyed remnant survives into the next round', () => {
  const remnant = createStructureBattleRemnant({
    structure: {
      id: 'structure-1-0',
      kind: 'turret',
      position: { x: 1, y: 2 },
      workDone: 8,
      workRequired: 8,
      complete: true,
    },
    previousOwnerId: 'p1',
    victorId: 'p2',
    outcome: 'destroyed',
    roundNumber: 5,
  });
  assert.ok(remnant);
  // Same stretch resolveTurn applies after round wrap increments 5 → 6.
  const stretched = { ...remnant, expiresAfterRound: 6 };
  const kept = pruneStructureBattleRemnants([stretched], 6);
  assert.equal(kept?.length, 1);
  const gone = pruneStructureBattleRemnants([stretched], 7);
  assert.equal(gone, undefined);
});

check('overflow fights garrison; defender win keeps turret', () => {
  const turret = createSpaceStructure({
    kind: 'turret',
    position: { x: 5, y: 5 },
    ownerId: 'p1',
    shipCount: 20,
    builderCount: 1,
    turnNumber: 1,
    index: 0,
  });
  turret.complete = true;
  const events = [];
  const result = applyTurretInterceptions({
    inTransit: [
      {
        id: 'enemy-3',
        ownerId: 'p2',
        shipCount: 35,
        originPlanetId: '',
        destinationPlanetId: '',
        turnsRemaining: 2,
        totalTurns: 3,
        dispatchedInRound: 1,
        course: {
          vertices: [
            { x: 3, y: 5 },
            { x: 7, y: 5 },
          ],
          distanceTraveled: 2,
        },
      },
    ],
    arrived: [],
    movements: [
      {
        fleetId: 'enemy-3',
        ownerId: 'p2',
        from: { x: 3, y: 5 },
        to: { x: 7, y: 5 },
      },
    ],
    structures: [turret],
    players: [
      {
        id: 'p1',
        name: 'Owner',
        homePlanetId: 'h1',
        techLevel: 0,
        gold: 0,
        researchPoints: 0,
        isEliminated: false,
        isAI: false,
      },
      {
        id: 'p2',
        name: 'Victim',
        homePlanetId: 'h2',
        techLevel: 0,
        gold: 0,
        researchPoints: 0,
        isEliminated: false,
        isAI: false,
      },
    ],
    roundNumber: 3,
    turnNumber: 10,
    events,
    // Attacker always loses each roll so garrison holds.
    rng: () => 0.99,
  });
  assert.equal(result.spaceStructures.length, 1);
  assert.equal(result.spaceStructures[0].shipCount > 0, true);
  assert.equal(result.survivorFleets.length, 0);
  assert.equal(result.inTransit.length, 0);
  assert.equal(events[0].turretDestroyed, false);
  assert.equal(events[0].overflowCombat, true);
  assert.equal(events[0].attackerWonOverflow, false);
});

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('\nAll space-structure requirement checks passed.');
