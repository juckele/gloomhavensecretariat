import { signal } from '@angular/core';
import { ALLY_AM_DECK_LOCKOUT, attackModifierDeckModel, MONSTER_AM_DECK_LOCKOUT } from 'src/app/game/businesslogic/LockoutManager';
import { gameManager, labelManager } from 'src/app/game/businesslogic/Managers';
import { Character } from 'src/app/game/model/Character';
import { AttackModifierDeck } from 'src/app/game/model/data/AttackModifier';
import { Entity } from 'src/app/game/model/Entity';
import { Figure } from 'src/app/game/model/Figure';
import { GameModel } from 'src/app/game/model/Game';
import { Monster } from 'src/app/game/model/Monster';
import { MonsterEntity } from 'src/app/game/model/MonsterEntity';
import { ObjectiveContainer } from 'src/app/game/model/ObjectiveContainer';
import { ObjectiveEntity } from 'src/app/game/model/ObjectiveEntity';
import { Summon } from 'src/app/game/model/Summon';
import type { EntitiesMenuDialogComponent } from 'src/app/ui/figures/entities-menu/entities-menu-dialog';

/** a field this window holds an unsaved change to, named as in `entities.remoteChange.field` */
export type HeldField =
  | 'health'
  | 'maxHealth'
  | 'experience'
  | 'loot'
  | 'token'
  | 'tokenValues'
  | 'trapDamage'
  | 'trapHeal'
  | 'objectiveNumber'
  | 'objectiveMarker';

type HeldTarget = { entity: Entity | Figure; fields: string[] };

type Held = {
  /** the unsaved change: 0, or all zeros, for none */
  change: () => number | number[];
  /** what the change applies to when the window closes, by the field names of the lockout keys */
  targets: () => HeldTarget[];
};

export type RemoteChangeWarning = {
  field: HeldField;
  /** the figure or entity, for the warning text */
  name: string;
  /** the unsaved change when the warning came up */
  change: string;
  /** one warning per field and figure or entity */
  id: string;
};

/** the attack modifier cards the window holds counts of and adds to or removes from a deck when it closes */
export type DeckCard = 'bless' | 'curse' | 'empower' | 'enfeeble';

const DECK_CARDS: DeckCard[] = ['bless', 'curse', 'empower', 'enfeeble'];

const DECK_CARDS_PLURAL: Record<DeckCard, string> = {
  bless: 'blesses',
  curse: 'curses',
  empower: 'empowers',
  enfeeble: 'enfeebles'
};

export type DeckWarning = {
  /** the deck's lockout key: one warning per deck */
  id: string;
  /** `draw` when another player drew from the deck, `change` for any other change to it */
  kind: 'draw' | 'change';
  /** {0} of `entities.remoteChange.deck.<kind>`, the deck, with placeholders for the label */
  deck: string;
  /** {1}, what the player was doing, e.g. "adding a bless and 2 curses" */
  doing: string;
  /** the unsaved counts when the warning came up */
  change: string;
};

/**
 * Windows with unsaved changes (docs/multi-user-resilience.md, "Collisions in the UI", case 1). The window holds a
 * change and applies it as a difference when it closes. When another player's change to the same field lands while
 * the window holds an unsaved change to it, the window warns and keeps the change, shown on top of the new value (the
 * input lockout locks the field). The warning stays until the player changes the field or closes the window.
 */
export class RemoteChangeHelper {
  readonly warnings = signal<RemoteChangeWarning[]>([]);
  /**
   * Bless, curse, empower and enfeeble: their lockout key is the whole attack modifier deck, so any change to a deck
   * the window holds counts for warns. A draw meanwhile came from the deck without the unsaved cards, and the window
   * applies them to the deck after the draw when it closes, so the server sees no collision.
   */
  readonly deckWarnings = signal<DeckWarning[]>([]);
  private held: Record<HeldField, Held>;

  constructor(private component: EntitiesMenuDialogComponent) {
    const entities =
      (...fields: string[]) =>
      () =>
        this.component.applicableEntities.map((entity): HeldTarget => ({ entity, fields }));
    const entity =
      (type: abstract new (...args: any[]) => Entity, ...fields: string[]) =>
      () =>
        this.component.entity instanceof type ? [{ entity: this.component.entity, fields }] : [];
    this.held = {
      health: { change: () => this.component.health, targets: entities('health') },
      maxHealth: {
        change: () => this.component.maxHealth,
        targets: () => [
          ...entities('maxHealth')(),
          ...(this.component.figure instanceof ObjectiveContainer ? [{ entity: this.component.figure, fields: ['health'] }] : [])
        ]
      },
      experience: { change: () => this.component.experience, targets: entity(Character, 'experience') },
      loot: { change: () => this.component.loot, targets: entity(Character, 'loot') },
      token: { change: () => this.component.characterToken, targets: entity(Character, 'token') },
      tokenValues: { change: () => this.component.characterTokenValues, targets: entity(Character, 'tokenValues') },
      trapDamage: { change: () => this.component.trapDamage, targets: entity(Summon, 'movement') },
      trapHeal: { change: () => this.component.trapHeal, targets: entity(Summon, 'attack') },
      objectiveNumber: { change: () => this.component.objectiveId, targets: entity(ObjectiveEntity, 'number') },
      objectiveMarker: {
        change: () => this.component.objectiveMarker,
        targets: () =>
          this.component.entity instanceof ObjectiveEntity
            ? [{ entity: this.component.entity, fields: ['marker'] }]
            : this.component.figure instanceof ObjectiveContainer
              ? [{ entity: this.component.figure, fields: ['marker'] }]
              : []
      }
    };
  }

  /**
   * another player's change touched these lockout keys: warns for each field it changed that holds a change here.
   * The game before and after the change tells a draw from another change to an attack modifier deck.
   */
  remoteChange(keys: string[], before?: GameModel, after?: GameModel) {
    const changed = new Set(keys);
    this.remoteDeckChange(changed, before, after);
    const warnings = [...this.warnings()];
    (Object.keys(this.held) as HeldField[]).forEach((field) => {
      const held = this.held[field];
      const change = held.change();
      if (!pending(change)) {
        return;
      }
      held.targets().forEach((target) => {
        const key = gameManager.lockoutManager.entityKey(target.entity);
        if (!key || !target.fields.some((name) => changed.has('value:' + key + '/' + name))) {
          return;
        }
        const id = field + ':' + key;
        const index = warnings.findIndex((warning) => warning.id === id);
        const warning = { field, name: this.name(target.entity), change: JSON.stringify(change), id };
        if (index !== -1) {
          warnings[index] = warning;
        } else {
          warnings.push(warning);
        }
      });
    });
    if (warnings.length !== this.warnings().length || warnings.some((warning, index) => warning !== this.warnings()[index])) {
      this.warnings.set(warnings);
    }
  }

  /** drops the warnings for fields the player changed since they came up */
  check() {
    const warnings = this.warnings().filter((warning) => JSON.stringify(this.held[warning.field].change()) === warning.change);
    if (warnings.length !== this.warnings().length) {
      this.warnings.set(warnings);
    }
    const counts = JSON.stringify(this.deckCounts());
    const deckWarnings = this.deckWarnings().filter((warning) => warning.change === counts);
    if (deckWarnings.length !== this.deckWarnings().length) {
      this.deckWarnings.set(deckWarnings);
    }
  }

  /** the window's unsaved bless, curse, empower and enfeeble, in the order of DECK_CARDS */
  private deckCounts(): number[] {
    return DECK_CARDS.map((card) => this.component[card]);
  }

  /** warns for each attack modifier deck the change touched that the window holds counts for */
  private remoteDeckChange(changed: Set<string>, before: GameModel | undefined, after: GameModel | undefined) {
    const counts = this.deckCounts();
    if (!pending(counts)) {
      return;
    }
    const change = JSON.stringify(counts);
    const warnings = [...this.deckWarnings()];
    this.heldDecks().forEach(({ deck, entities }, key) => {
      if (!changed.has(key)) {
        return;
      }
      const index = warnings.findIndex((warning) => warning.id === key);
      // a draw stays a draw while the counts stay as they were
      const drew = drawn(key, before, after) || (index !== -1 && warnings[index].kind === 'draw' && warnings[index].change === change);
      const warning: DeckWarning = {
        id: key,
        kind: drew ? 'draw' : 'change',
        deck: this.deckName(key, deck),
        doing: doing(counts.map((count) => count * entities)),
        change
      };
      if (index !== -1) {
        warnings[index] = warning;
      } else {
        warnings.push(warning);
      }
    });
    if (warnings.length !== this.deckWarnings().length || warnings.some((warning, index) => warning !== this.deckWarnings()[index])) {
      this.deckWarnings.set(warnings);
    }
  }

  /**
   * The attack modifier decks the window's counts go into when it closes, by lockout key, each with how many of the
   * entities it applies to use it: the counts are per entity.
   */
  private heldDecks(): Map<string, { deck: AttackModifierDeck; entities: number }> {
    const decks = new Map<string, { deck: AttackModifierDeck; entities: number }>();
    this.component.applicableEntities.forEach((entity) => {
      const deck = gameManager.attackModifierManager.byFigure(this.component.figureForEntity(entity));
      const key = gameManager.lockoutManager.attackModifierDeckKey(deck);
      if (key) {
        const held = decks.get(key);
        decks.set(key, { deck, entities: held ? held.entities + 1 : 1 });
      }
    });
    return decks;
  }

  /** the deck for the warning text, with placeholders for the label */
  private deckName(key: string, deck: AttackModifierDeck): string {
    if (key === MONSTER_AM_DECK_LOCKOUT) {
      return label('name.monster');
    } else if (key === ALLY_AM_DECK_LOCKOUT) {
      return label('name.ally');
    }
    const character = gameManager.game.figures.find((figure) => figure instanceof Character && figure.attackModifierDeck === deck);
    return label('name.character', character ? this.name(character) : '');
  }

  warningsFor(fields: HeldField[]): RemoteChangeWarning[] {
    return this.warnings().filter((warning) => fields.includes(warning.field));
  }

  /** the display name of a figure or entity, with placeholders for the label */
  name(entity: Entity | Figure): string {
    const figure = gameManager.lockoutManager.figureOf(entity);
    if (entity instanceof Character) {
      return gameManager.characterManager.characterName(entity, true);
    } else if (entity instanceof MonsterEntity) {
      return (figure instanceof Monster ? '%data.monster.' + figure.name + '% ' : '') + entity.number;
    } else if (entity instanceof Summon) {
      return entity.title || (entity.name ? '%data.summon.' + entity.name + '%' : '%summon%');
    } else if (entity instanceof ObjectiveContainer) {
      return objectiveName(entity);
    } else if (entity instanceof ObjectiveEntity) {
      return (figure instanceof ObjectiveContainer ? objectiveName(figure) + ' ' : '') + entity.number;
    }
    return '';
  }
}

function pending(change: number | number[]): boolean {
  return Array.isArray(change) ? change.some((value) => !!value) : !!change;
}

/** a label under `entities.remoteChange.deck`, its arguments inserted as they are */
function label(key: string, ...args: string[]): string {
  return labelManager.getLabel('entities.remoteChange.deck.' + key, args, false);
}

/** whether another player drew from the deck: its draw position moved forward */
function drawn(key: string, before: GameModel | undefined, after: GameModel | undefined): boolean {
  const from = before && attackModifierDeckModel(before, key);
  const to = after && attackModifierDeckModel(after, key);
  return !!from && !!to && to.current > from.current;
}

/** what the player was doing with these counts, in the order of DECK_CARDS, e.g. "adding a bless and 2 curses" */
export function doing(counts: number[]): string {
  const adding = cardList(counts);
  const removing = cardList(counts.map((count) => -count));
  if (adding && removing) {
    return label('addingAndRemoving', adding, removing);
  }
  return adding ? label('adding', adding) : label('removing', removing);
}

/** the cards of the positive counts, in the order of DECK_CARDS, e.g. "a bless and 2 curses" */
function cardList(counts: number[]): string {
  const cards = DECK_CARDS.map((card, index) => ({ card, count: counts[index] }))
    .filter(({ count }) => count > 0)
    .map(({ card, count }) => (count === 1 ? label(card) : label(DECK_CARDS_PLURAL[card], '' + count)));
  if (cards.length < 2) {
    return cards.join('');
  }
  return cards.slice(0, -1).join(', ') + ' ' + labelManager.getLabel('and') + ' ' + cards[cards.length - 1];
}

function objectiveName(objective: ObjectiveContainer): string {
  return objective.title || (objective.name ? '%data.objective.' + objective.name + '%' : objective.escort ? '%escort%' : '%objective%');
}
