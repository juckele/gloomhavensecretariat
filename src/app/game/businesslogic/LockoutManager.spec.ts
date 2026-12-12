import {
  ALLY_AM_DECK_LOCKOUT,
  attackModifierDeckModel,
  lockoutKeys,
  MONSTER_AM_DECK_LOCKOUT,
  UNDO_LOCKOUT
} from 'src/app/game/businesslogic/LockoutManager';
import { gameManager, settingsManager, storageManager } from 'src/app/game/businesslogic/Managers';
import { ElementState } from 'src/app/game/model/data/Element';
import { Game, GameModel } from 'src/app/game/model/Game';

function model(): any {
  const game: any = JSON.parse(JSON.stringify(new Game().toModel()));
  game.characters = [
    {
      name: 'brute',
      edition: 'gh',
      experience: 0,
      initiative: 0,
      health: 10,
      entityConditions: [],
      attackModifierDeck: { current: -1, cards: ['a', 'b'] },
      summons: [{ uuid: 'bear', health: 8, entityConditions: [] }]
    }
  ];
  game.monsters = [
    {
      name: 'bandit-guard',
      edition: 'gh',
      level: 1,
      ability: -1,
      abilities: [1, 2, 3],
      entities: [
        { number: 1, health: 5, entityConditions: [] },
        { number: 3, health: 5, entityConditions: [] }
      ]
    }
  ];
  return game;
}

function changed(change: (game: any) => void): string[] {
  const before = model();
  const after = JSON.parse(JSON.stringify(before));
  change(after);
  return lockoutKeys(before as GameModel, after as GameModel).sort();
}

describe('lockoutKeys', () => {
  it('locks nothing when nothing changed', () => {
    expect(changed(() => undefined)).toEqual([]);
  });

  it('locks nothing for play time and the game clock', () => {
    expect(
      changed((game) => {
        game.playSeconds = 100;
        game.totalSeconds = 100;
        game.gameClock = [{ clockIn: 1, clockOut: 2 }];
        game.server = true;
      })
    ).toEqual([]);
  });

  it('locks undo when only the revision moved', () => {
    expect(changed((game) => (game.revision = 3))).toEqual([UNDO_LOCKOUT]);
  });

  it('locks one element, not the others', () => {
    const keys = changed((game) => (game.elementBoard[0].state = ElementState.strong));
    expect(keys).toEqual(['element:' + model().elementBoard[0].type, UNDO_LOCKOUT].sort());
  });

  it('locks the changed field of a character', () => {
    expect(changed((game) => (game.characters[0].experience = 2))).toEqual(['undo', 'value:gh-brute/experience']);
    expect(changed((game) => (game.characters[0].initiative = 35))).toEqual(['undo', 'value:gh-brute/initiative']);
  });

  it('locks a condition by its name', () => {
    expect(changed((game) => game.characters[0].entityConditions.push({ name: 'poison', value: 1 }))).toEqual([
      'condition:gh-brute/poison',
      'undo'
    ]);
  });

  it("locks a character's attack modifier deck as a deck", () => {
    expect(changed((game) => (game.characters[0].attackModifierDeck.current = 0))).toEqual(['deck:gh-brute-am', 'undo']);
  });

  it('locks summons and standees by their own identity', () => {
    expect(changed((game) => (game.characters[0].summons[0].health = 6))).toEqual(['undo', 'value:gh-brute/bear/health']);
    expect(changed((game) => (game.monsters[0].entities[1].health = 2))).toEqual(['undo', 'value:gh-bandit-guard/3/health']);
    expect(changed((game) => game.monsters[0].entities[0].entityConditions.push({ name: 'wound', value: 1 }))).toEqual([
      'condition:gh-bandit-guard/1/wound',
      'undo'
    ]);
  });

  it('matches standees by number, not position, so a re-sort locks nothing but undo', () => {
    expect(changed((game) => game.monsters[0].entities.reverse())).toEqual(['undo']);
  });

  it('locks a monster ability draw as its deck', () => {
    expect(
      changed((game) => {
        game.monsters[0].ability = 0;
        game.monsters[0].abilities = [3, 1, 2];
      })
    ).toEqual(['deck:gh-bandit-guard-ability', 'undo']);
  });

  it('locks the shared decks', () => {
    expect(changed((game) => (game.monsterAttackModifierDeck.current = 0))).toEqual(['deck:monster-am', 'undo']);
    expect(changed((game) => (game.lootDeck.current = 0))).toEqual(['deck:loot', 'undo']);
  });

  it('locks only undo for a figure that was added or removed', () => {
    expect(changed((game) => game.monsters[0].entities.pop())).toEqual(['undo']);
    expect(changed((game) => (game.characters = []))).toEqual(['undo']);
  });
});

describe('attackModifierDeckModel', () => {
  it('finds the deck a lockout key names in a game model', () => {
    const game = model();
    expect(attackModifierDeckModel(game, 'deck:gh-brute-am')).toBe(game.characters[0].attackModifierDeck);
    expect(attackModifierDeckModel(game, MONSTER_AM_DECK_LOCKOUT)).toBe(game.monsterAttackModifierDeck);
    expect(attackModifierDeckModel(game, ALLY_AM_DECK_LOCKOUT)).toBe(game.allyAttackModifierDeck);
    expect(attackModifierDeckModel(game, 'deck:gh-spellweaver-am')).toBeUndefined();
    expect(attackModifierDeckModel(game, 'deck:loot')).toBeUndefined();
  });
});

describe('LockoutManager', () => {
  const lockoutManager = gameManager.lockoutManager;

  beforeEach(() => {
    vi.useFakeTimers();
    lockoutManager.clear();
  });

  afterEach(() => {
    lockoutManager.clear();
    vi.useRealTimers();
  });

  it('locks a key for the lockout period', () => {
    settingsManager.settings.inputLockout = 1000;
    lockoutManager.lock(['element:fire']);
    expect(lockoutManager.elementLocked('fire')).toBe(true);
    expect(lockoutManager.elementLocked('ice')).toBe(false);
    vi.advanceTimersByTime(999);
    expect(lockoutManager.elementLocked('fire')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(lockoutManager.elementLocked('fire')).toBe(false);
  });

  it('tells templates when a lockout ends', () => {
    settingsManager.settings.inputLockout = 500;
    const start = lockoutManager.changed();
    lockoutManager.lock([UNDO_LOCKOUT]);
    expect(lockoutManager.changed()).toBe(start + 1);
    vi.advanceTimersByTime(500);
    expect(lockoutManager.changed()).toBe(start + 2);
    expect(lockoutManager.undoLocked()).toBe(false);
  });

  it('locks nothing when the period is 0', () => {
    settingsManager.settings.inputLockout = 0;
    const before = model();
    const after = JSON.parse(JSON.stringify(before));
    after.revision = 1;
    lockoutManager.lockChanges(before, after);
    expect(lockoutManager.undoLocked()).toBe(false);
  });

  it("tells listeners what another player's change touched, after locking it", () => {
    settingsManager.settings.inputLockout = 1000;
    const before = model();
    const after = JSON.parse(JSON.stringify(before));
    after.characters[0].health = 7;
    const heard: { keys: string[]; locked: boolean }[] = [];
    const stop = lockoutManager.onRemoteChange((keys) =>
      heard.push({ keys: [...keys].sort(), locked: lockoutManager.locked('value:gh-brute/health') })
    );
    lockoutManager.lockChanges(before, after);
    stop();
    lockoutManager.lockChanges(before, after);
    expect(heard).toEqual([{ keys: ['undo', 'value:gh-brute/health'], locked: true }]);
  });

  it('tells listeners the game before and after the change', () => {
    settingsManager.settings.inputLockout = 0;
    const before = model();
    const after = JSON.parse(JSON.stringify(before));
    after.characters[0].attackModifierDeck.current = 0;
    const heard: any[][] = [];
    const stop = lockoutManager.onRemoteChange((keys, a, b) => heard.push([a, b]));
    lockoutManager.lockChanges(before, after);
    stop();
    expect(heard).toEqual([[before, after]]);
  });

  it('tells listeners about a change when the period is 0, and locks nothing', () => {
    settingsManager.settings.inputLockout = 0;
    const before = model();
    const after = JSON.parse(JSON.stringify(before));
    after.characters[0].experience = 3;
    const heard: string[][] = [];
    const stop = lockoutManager.onRemoteChange((keys) => heard.push([...keys].sort()));
    lockoutManager.lockChanges(before, after);
    stop();
    expect(heard).toEqual([['undo', 'value:gh-brute/experience']]);
    expect(lockoutManager.locked('value:gh-brute/experience')).toBe(false);
  });

  it("locks what another player's game changed when it arrives", () => {
    vi.spyOn(storageManager, 'writeGameModel').mockResolvedValue(undefined);
    vi.spyOn(storageManager, 'writeArray').mockResolvedValue(undefined);
    vi.spyOn(gameManager, 'triggerUiChange').mockImplementation(() => undefined);
    gameManager.serverSyncManager.automaticTheme = false;
    settingsManager.settings.inputLockout = 1000;

    const remote: any = gameManager.game.toModel();
    remote.revision = gameManager.game.revision + 1;
    remote.elementBoard[1].state = ElementState.strong;
    gameManager.serverSyncManager.onGameMessage({ type: 'game', payload: remote, undoinfo: ['updateElement'] });

    expect(lockoutManager.elementLocked(remote.elementBoard[1].type)).toBe(true);
    expect(lockoutManager.elementLocked(remote.elementBoard[0].type)).toBe(false);
    expect(lockoutManager.undoLocked()).toBe(true);
  });
});
