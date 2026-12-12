import { signal } from '@angular/core';
import { gameManager } from 'src/app/game/businesslogic/Managers';
import { Character } from 'src/app/game/model/Character';
import { Entity } from 'src/app/game/model/Entity';
import { Figure } from 'src/app/game/model/Figure';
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

/**
 * Windows with unsaved changes (docs/multi-user-resilience.md, "Collisions in the UI", case 1). The window holds a
 * change and applies it as a difference when it closes. When another player's change to the same field lands while
 * the window holds an unsaved change to it, the window warns and keeps the change, shown on top of the new value (the
 * input lockout locks the field). The warning stays until the player changes the field or closes the window.
 */
export class RemoteChangeHelper {
  readonly warnings = signal<RemoteChangeWarning[]>([]);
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

  /** another player's change touched these lockout keys: warns for each field it changed that holds a change here */
  remoteChange(keys: string[]) {
    const changed = new Set(keys);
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

function objectiveName(objective: ObjectiveContainer): string {
  return objective.title || (objective.name ? '%data.objective.' + objective.name + '%' : objective.escort ? '%escort%' : '%objective%');
}
