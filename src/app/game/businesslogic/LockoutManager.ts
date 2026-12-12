import { signal } from '@angular/core';
import { settingsManager } from 'src/app/game/businesslogic/Managers';
import { Character } from 'src/app/game/model/Character';
import { AttackModifierDeck, GameAttackModifierDeckModel } from 'src/app/game/model/data/AttackModifier';
import { ChallengeDeck } from 'src/app/game/model/data/Challenges';
import { LootDeck } from 'src/app/game/model/data/Loot';
import { Entity } from 'src/app/game/model/Entity';
import { Figure } from 'src/app/game/model/Figure';
import { Game, GameModel } from 'src/app/game/model/Game';
import { effectiveRevision } from 'src/app/game/model/LogEntry';
import { Monster } from 'src/app/game/model/Monster';
import { MonsterEntity } from 'src/app/game/model/MonsterEntity';
import { ObjectiveContainer } from 'src/app/game/model/ObjectiveContainer';
import { ObjectiveEntity } from 'src/app/game/model/ObjectiveEntity';
import { Summon } from 'src/app/game/model/Summon';

export const UNDO_LOCKOUT = 'undo';
export const LOOT_DECK_LOCKOUT = 'deck:loot';
export const CHALLENGE_DECK_LOCKOUT = 'deck:challenge';
export const TOWN_GUARD_DECK_LOCKOUT = 'deck:town-guard';
export const MONSTER_AM_DECK_LOCKOUT = 'deck:monster-am';
export const ALLY_AM_DECK_LOCKOUT = 'deck:ally-am';

// fields set by the server, the clock or the model format, never a player's change
const BOOKKEEPING: string[] = ['revision', 'revisionOffset', 'playSeconds', 'totalSeconds', 'server', 'serverPing', 'gameClock', 'version'];

const MONSTER_ABILITY_FIELDS: string[] = ['ability', 'abilities', 'revealedAbilities', 'lastDraw', 'drawExtra', 'abilityVisible'];

const same = (a: any, b: any): boolean => JSON.stringify(a) === JSON.stringify(b);

function byId<T>(list: T[] | undefined, id: (item: T) => string): Map<string, T> {
  const map = new Map<string, T>();
  (list || []).forEach((item) => map.set(id(item), item));
  return map;
}

/** calls `changed` for every id in both lists whose entry differs */
function diffList<T>(before: T[] | undefined, after: T[] | undefined, id: (item: T) => string, changed: (id: string, a: T, b: T) => void) {
  const beforeMap = byId(before, id);
  byId(after, id).forEach((b, key) => {
    const a = beforeMap.get(key);
    if (a !== undefined && !same(a, b)) {
      changed(key, a, b);
    }
  });
}

function diffConditions(prefix: string, before: any[] | undefined, after: any[] | undefined, keys: Set<string>) {
  const beforeMap = byId(before, (condition: any) => condition.name);
  const afterMap = byId(after, (condition: any) => condition.name);
  new Set([...beforeMap.keys(), ...afterMap.keys()]).forEach((name) => {
    if (!same(beforeMap.get(name), afterMap.get(name))) {
      keys.add('condition:' + prefix + '/' + name);
    }
  });
}

/** adds `value:<prefix>/<field>` for each changed field, `special` handles fields that map to other keys */
function diffFields(prefix: string, before: any, after: any, keys: Set<string>, special: Record<string, (a: any, b: any) => void> = {}) {
  new Set([...Object.keys(before), ...Object.keys(after)]).forEach((field) => {
    if (special[field]) {
      special[field](before[field], after[field]);
    } else if (!same(before[field], after[field])) {
      keys.add('value:' + prefix + '/' + field);
    }
  });
}

function entityFields(prefix: string, keys: Set<string>) {
  return (a: any, b: any) => {
    diffFields(prefix, a, b, keys, {
      entityConditions: (before, after) => diffConditions(prefix, before, after, keys)
    });
  };
}

export function figureLockoutId(model: { edition: string; name: string }): string {
  return model.edition + '-' + model.name;
}

export function objectiveLockoutId(model: { escort: boolean; uuid: string }): string {
  return (model.escort ? 'escort' : 'objective') + '-' + model.uuid;
}

/**
 * The lockout keys for what changed from one game to the other. The names follow the collision groups of
 * docs/multi-user-resilience.md: `value:<figure>/<field>`, `value:<figure>/<entity>/<field>`,
 * `condition:<figure>[/<entity>]/<name>`, `element:<type>`, `deck:<deck>` and `undo` for any change.
 * Figures and entities that were added or removed lock nothing but undo.
 */
export function lockoutKeys(before: GameModel, after: GameModel): string[] {
  const keys = new Set<string>();

  diffList(
    before.elementBoard,
    after.elementBoard,
    (element) => element.type,
    (type) => keys.add('element:' + type)
  );

  if (!same(before.monsterAttackModifierDeck, after.monsterAttackModifierDeck)) {
    keys.add(MONSTER_AM_DECK_LOCKOUT);
  }
  if (!same(before.allyAttackModifierDeck, after.allyAttackModifierDeck)) {
    keys.add(ALLY_AM_DECK_LOCKOUT);
  }
  if (!same(before.lootDeck, after.lootDeck)) {
    keys.add(LOOT_DECK_LOCKOUT);
  }
  if (!same(before.challengeDeck, after.challengeDeck)) {
    keys.add(CHALLENGE_DECK_LOCKOUT);
  }
  if (!same(before.party && before.party.townGuardDeck, after.party && after.party.townGuardDeck)) {
    keys.add(TOWN_GUARD_DECK_LOCKOUT);
  }

  diffList(before.characters, after.characters, figureLockoutId, (id, a, b) => {
    diffFields(id, a, b, keys, {
      entityConditions: (before, after) => diffConditions(id, before, after, keys),
      attackModifierDeck: (before, after) => !same(before, after) && keys.add('deck:' + id + '-am'),
      summons: (before, after) =>
        diffList(
          before,
          after,
          (summon: any) => summon.uuid,
          (uuid, a, b) => entityFields(id + '/' + uuid, keys)(a, b)
        )
    });
  });

  diffList(before.monsters, after.monsters, figureLockoutId, (id, a, b) => {
    const special: Record<string, (a: any, b: any) => void> = {
      entities: (before, after) =>
        diffList(
          before,
          after,
          (entity: any) => '' + entity.number,
          (number, a, b) => entityFields(id + '/' + number, keys)(a, b)
        )
    };
    MONSTER_ABILITY_FIELDS.forEach((field) => {
      special[field] = (before, after) => !same(before, after) && keys.add('deck:' + id + '-ability');
    });
    diffFields(id, a, b, keys, special);
  });

  diffList(before.objectiveContainers, after.objectiveContainers, objectiveLockoutId, (id, a, b) => {
    diffFields(id, a, b, keys, {
      entities: (before, after) =>
        diffList(
          before,
          after,
          (entity: any) => entity.uuid,
          (uuid, a, b) => entityFields(id + '/' + uuid, keys)(a, b)
        )
    });
  });

  if (keys.size || effectiveRevision(before) !== effectiveRevision(after) || !same(withoutBookkeeping(before), withoutBookkeeping(after))) {
    keys.add(UNDO_LOCKOUT);
  }

  return [...keys];
}

/** the attack modifier deck a lockout key names in a game model: `deck:monster-am`, `deck:ally-am` or `deck:<character>-am` */
export function attackModifierDeckModel(model: GameModel, key: string): GameAttackModifierDeckModel | undefined {
  if (key === MONSTER_AM_DECK_LOCKOUT) {
    return model.monsterAttackModifierDeck;
  } else if (key === ALLY_AM_DECK_LOCKOUT) {
    return model.allyAttackModifierDeck;
  }
  const character = (model.characters || []).find((character) => 'deck:' + figureLockoutId(character) + '-am' === key);
  return character && character.attackModifierDeck;
}

/** told the lockout keys of another player's change and the game before and after it was applied */
export type RemoteChangeListener = (keys: string[], before: GameModel, after: GameModel) => void;

function withoutBookkeeping(model: GameModel): Partial<GameModel> {
  const copy: any = Object.assign({}, model);
  BOOKKEEPING.forEach((field) => delete copy[field]);
  return copy;
}

/**
 * Input lockouts (docs/multi-user-resilience.md): when another player's change is applied, the controls for what it
 * changed stay disabled on this screen for `settings.inputLockout` ms. A tap in that gap would be built on the new
 * state, so the server takes it, even though the player meant it for the old value.
 */
export class LockoutManager {
  game: Game;
  private until: Map<string, number> = new Map();
  private timeout: any;
  private listeners: Set<RemoteChangeListener> = new Set();

  /** bumped when a lockout starts or ends, so a template that asks `locked()` renders again */
  readonly changed = signal(0);

  constructor(game: Game) {
    this.game = game;
  }

  /** locks what another player's change touched, given the game before and after it was applied */
  lockChanges(before: GameModel, after: GameModel) {
    const lock = settingsManager.settings.inputLockout > 0;
    if (!lock && !this.listeners.size) {
      return;
    }
    const keys = lockoutKeys(before, after);
    if (lock) {
      this.lock(keys);
    }
    this.listeners.forEach((listener) => listener(keys, before, after));
  }

  /**
   * Calls `listener` with the lockout keys of every change another player makes, after they're locked, whether or not
   * lockouts are turned on, and with the game before and after the change. Returns the function that stops it.
   */
  onRemoteChange(listener: RemoteChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  lock(keys: string[], period: number = settingsManager.settings.inputLockout) {
    if (!keys.length || period <= 0) {
      return;
    }
    const until = Date.now() + period;
    document.documentElement.style.setProperty('--ghs-lockout', period + 'ms');
    keys.forEach((key) => this.until.set(key, Math.max(until, this.until.get(key) || 0)));
    this.changed.update((value) => value + 1);
    this.schedule();
  }

  clear() {
    this.until.clear();
    clearTimeout(this.timeout);
    this.timeout = undefined;
    this.changed.update((value) => value + 1);
  }

  locked(...keys: (string | undefined)[]): boolean {
    this.changed();
    const now = Date.now();
    return keys.some((key) => !!key && (this.until.get(key) || 0) > now);
  }

  undoLocked(): boolean {
    return this.locked(UNDO_LOCKOUT);
  }

  elementLocked(type: string): boolean {
    return this.locked('element:' + type);
  }

  /** the key of an attack modifier deck in the game, undefined for decks outside it (standalone tools) */
  attackModifierDeckKey(deck: AttackModifierDeck, townGuard: boolean = false): string | undefined {
    if (townGuard) {
      return TOWN_GUARD_DECK_LOCKOUT;
    } else if (deck === this.game.monsterAttackModifierDeck) {
      return MONSTER_AM_DECK_LOCKOUT;
    } else if (deck === this.game.allyAttackModifierDeck) {
      return ALLY_AM_DECK_LOCKOUT;
    }
    const character = this.game.figures.find((figure) => figure instanceof Character && figure.attackModifierDeck === deck);
    return character ? 'deck:' + this.figureKey(character) + '-am' : undefined;
  }

  attackModifierDeckLocked(deck: AttackModifierDeck, townGuard: boolean = false): boolean {
    return this.locked(this.attackModifierDeckKey(deck, townGuard));
  }

  lootDeckLocked(deck: LootDeck): boolean {
    return deck === this.game.lootDeck && this.locked(LOOT_DECK_LOCKOUT);
  }

  challengeDeckLocked(deck: ChallengeDeck): boolean {
    return deck === this.game.challengeDeck && this.locked(CHALLENGE_DECK_LOCKOUT);
  }

  abilityDeckLocked(monster: Monster): boolean {
    return this.locked('deck:' + this.figureKey(monster) + '-ability');
  }

  figureKey(figure: Figure): string {
    return figure instanceof ObjectiveContainer ? objectiveLockoutId(figure) : figureLockoutId(figure);
  }

  /** the key of a figure, or of one of its standees, summons or objective entities */
  entityKey(entity: Entity | Figure, figure: Figure | undefined = this.figureOf(entity)): string | undefined {
    if (!figure) {
      return undefined;
    } else if (entity === figure) {
      return this.figureKey(figure);
    } else if (entity instanceof MonsterEntity) {
      return this.figureKey(figure) + '/' + entity.number;
    } else if (entity instanceof Summon || entity instanceof ObjectiveEntity) {
      return this.figureKey(figure) + '/' + entity.uuid;
    }
    return undefined;
  }

  figureOf(entity: Entity | Figure): Figure | undefined {
    if (entity instanceof Character || entity instanceof Monster || entity instanceof ObjectiveContainer) {
      return entity;
    }
    return this.game.figures.find(
      (figure) =>
        (figure instanceof Character && entity instanceof Summon && figure.summons.includes(entity)) ||
        (figure instanceof Monster && entity instanceof MonsterEntity && figure.entities.includes(entity)) ||
        (figure instanceof ObjectiveContainer && entity instanceof ObjectiveEntity && figure.entities.includes(entity))
    );
  }

  /** whether another player just changed one of these fields of a figure or entity, e.g. `health` */
  valueLocked(entity: Entity | Figure, figure: Figure | undefined, ...fields: string[]): boolean {
    const key = this.entityKey(entity, figure || this.figureOf(entity));
    return !!key && this.locked(...fields.map((field) => 'value:' + key + '/' + field));
  }

  /** whether another player just changed this condition of a figure or entity, any condition without a name */
  conditionLocked(entity: Entity | Figure, figure: Figure | undefined, name: string | undefined = undefined): boolean {
    const key = this.entityKey(entity, figure || this.figureOf(entity));
    if (!key) {
      return false;
    }
    if (name) {
      return this.locked('condition:' + key + '/' + name);
    }
    this.changed();
    const prefix = 'condition:' + key + '/';
    const now = Date.now();
    return [...this.until.entries()].some(([lock, until]) => until > now && lock.startsWith(prefix));
  }

  private schedule() {
    clearTimeout(this.timeout);
    const now = Date.now();
    let next = Infinity;
    this.until.forEach((until, key) => {
      if (until <= now) {
        this.until.delete(key);
      } else {
        next = Math.min(next, until);
      }
    });
    if (next !== Infinity) {
      this.timeout = setTimeout(() => {
        this.changed.update((value) => value + 1);
        this.schedule();
      }, next - now);
    } else {
      this.timeout = undefined;
    }
  }
}
