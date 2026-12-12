import { gameManager, labelManager } from 'src/app/game/businesslogic/Managers';
import { isRevertInfo, revertDisplayInfo } from 'src/app/game/businesslogic/SyncLog';
import { Character } from 'src/app/game/model/Character';
import { Entity } from 'src/app/game/model/Entity';
import { Figure } from 'src/app/game/model/Figure';
import { Monster } from 'src/app/game/model/Monster';
import { MonsterEntity } from 'src/app/game/model/MonsterEntity';
import { ObjectiveContainer } from 'src/app/game/model/ObjectiveContainer';
import { ObjectiveEntity } from 'src/app/game/model/ObjectiveEntity';
import { Summon } from 'src/app/game/model/Summon';

/*
 * Labels for multi-user sync (docs/multi-user-resilience.md): the name of a change as the log shows it, and the
 * collision groups of a rejection in the player's terms. The labels keep their placeholders (`%data.monster.imp%`),
 * a `ghs-label` with `[ghs-label-args-replace]="false"` resolves them.
 */

const GROUP = 'server.rejected.group.';
const FIELD = 'server.rejected.field.';

/** a label key and its arguments, for `ghs-label` */
export type LabelText = { key: string; args: string[] };

function objectiveName(objective: ObjectiveContainer): string {
  return objective.title || (objective.name ? '%data.objective.' + objective.name + '%' : objective.escort ? '%escort%' : '%objective%');
}

/** the display name of a figure, or of one of its standees, summons or objective entities */
export function entityName(entity: Entity | Figure): string {
  const figure = gameManager.lockoutManager.figureOf(entity);
  if (entity instanceof Character) {
    return gameManager.characterManager.characterName(entity, true);
  } else if (entity instanceof Monster) {
    return '%data.monster.' + entity.name + '%';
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

/** the figure or entity a collision group or lockout key names, e.g. `gh-bandit-guard` and `3` */
function entityByKey(figureKey: string, entityKey: string | undefined): Entity | Figure | undefined {
  const figure = gameManager.game.figures.find((figure) => gameManager.lockoutManager.figureKey(figure) === figureKey);
  if (!figure || entityKey === undefined) {
    return figure;
  } else if (figure instanceof Monster) {
    return figure.entities.find((entity) => '' + entity.number === entityKey);
  } else if (figure instanceof Character) {
    return figure.summons.find((summon) => summon.uuid === entityKey);
  } else if (figure instanceof ObjectiveContainer) {
    return figure.entities.find((entity) => entity.uuid === entityKey);
  }
  return undefined;
}

/** a field of the game state in words, e.g. `maxHealth`: maximum health */
export function fieldLabel(field: string): string {
  if (labelManager.labelExists(FIELD + field)) {
    return labelManager.getLabel(FIELD + field);
  }
  return field.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

function deckLabel(deck: string): string | undefined {
  const label = (key: string, ...args: string[]) => labelManager.getLabel(GROUP + 'deck.' + key, args, false);
  switch (deck) {
    case 'monster-am':
      return label('monsterAm');
    case 'ally-am':
      return label('allyAm');
    case 'loot':
      return label('loot');
    case 'challenge':
      return label('challenge');
    case 'town-guard':
      return label('townGuard');
  }
  const match = deck.match(/^(.+)-(am|ability)$/);
  const figure = match && entityByKey(match[1], undefined);
  return figure ? label(match[2] === 'am' ? 'characterAm' : 'ability', entityName(figure)) : undefined;
}

/**
 * A collision group in words, e.g. `value:gh-imp/2/health`: Imp 2's health. Undefined for a figure or entity that
 * isn't in the game (anymore).
 */
export function groupLabel(group: string): string | undefined {
  const label = (key: string, ...args: string[]) => labelManager.getLabel(GROUP + key, args, false);
  const separator = group.indexOf(':');
  const kind = separator === -1 ? group : group.substring(0, separator);
  const path = separator === -1 ? [] : group.substring(separator + 1).split('/');
  const named = (figureKey: string, entityKey: string | undefined) => {
    const entity = entityByKey(figureKey, entityKey);
    return entity ? entityName(entity) : undefined;
  };
  switch (kind) {
    case 'turn':
      return label('turn');
    case 'scenario':
      return label('scenario');
    case 'element':
      return labelManager.getLabel('game.element.' + path[0]);
    case 'deck':
      return deckLabel(path.join('/'));
    case 'presence':
      return path[0] === 'parties' ? label('otherParty') : named(path[0], path[1]);
    case 'condition': {
      const name = named(path[0], path.length > 2 ? path[1] : undefined);
      return name && label('field', name, labelManager.getLabel('game.condition.' + path[path.length - 1]));
    }
    case 'value': {
      if (path[0] === 'party') {
        return label('party', fieldLabel(path[path.length - 1]));
      } else if (path[0] === 'parties') {
        return label('otherParty');
      } else if (path[0] === 'game') {
        return label('game', fieldLabel(path[1]));
      }
      const name = named(path[0], path.length > 2 ? path[1] : undefined);
      return name && label('field', name, fieldLabel(path[path.length - 1]));
    }
  }
  return undefined;
}

/**
 * The collision groups in words, the same words once, or a stand-in if none can be named. Conditions only count when
 * nothing else collided: damage also marks shield and retaliate on the figure it hits, so a health change brings
 * those along.
 */
export function groupsLabel(groups: string[]): string {
  const values = groups.filter((group) => !group.startsWith('condition:'));
  const labels = [
    ...new Set((values.length ? values : groups).map((group) => groupLabel(group)).filter((label): label is string => !!label))
  ];
  return labels.length ? labels.join(', ') : labelManager.getLabel(GROUP + 'unknown');
}

/**
 * The label of a change as the log shows it (`state.info.*`, as the undo dialog renders it), in one string. `type`
 * is the log entry's type or the update's message type: an undo or redo is named as one.
 */
export function changeLabel(info: string[] | undefined, type: string = 'update'): string {
  const own = revertDisplayInfo(info && info[0] === 'serverSync' ? info.slice(1) : info || []);
  const label = own.length
    ? labelManager.getLabel(
        'state.info.' + own[0],
        own.slice(1).map((arg) => labelManager.getLabel('' + arg, [], false, true)),
        false,
        true
      )
    : labelManager.getLabel('state.log.unknown');
  if (isRevertInfo(own)) {
    // an undo or redo by revision names itself: "Undo #42"
    return label;
  } else if (type === 'undo' || type === 'game-undo') {
    return labelManager.getLabel('state.undo') + ': ' + label;
  } else if (type === 'redo' || type === 'game-redo') {
    return labelManager.getLabel('state.redo') + ': ' + label;
  }
  return label;
}

const REASONS: Record<string, string> = {
  collision: 'collision',
  'rejected-base': 'rejectedBase',
  'unknown-base': 'unknownBase',
  permission: 'permission'
};

/** why the server rejected a change, one sentence */
export function reasonLabel(reason: string, groups: string[]): string {
  return labelManager.getLabel('server.rejected.reason.' + (REASONS[reason] || 'unknown'), [groupsLabel(groups)], false);
}

/**
 * The notice for changes of this player that the server rejected, e.g. "Your change was rejected: Imp 2 −1. Another
 * player changed Imp 2's health at the same time."
 */
export function rejectionNotice(reason: string, changes: string[], groups: string[]): LabelText {
  const list = changes.join('; ');
  if (reason === 'not-confirmed') {
    return { key: 'server.rejected.notConfirmed', args: [list] };
  }
  return { key: 'server.rejected.' + (changes.length > 1 ? 'many' : 'one'), args: [list, reasonLabel(reason, groups)] };
}

/** a rejected change in the log, e.g. "Not applied: Imp 2 −1. Another player changed Imp 2's health at the same time." */
export function rejectedEntryLabel(entry: { info: string[]; reason?: string; groups?: string[]; rejectedType?: string }): LabelText {
  const change = changeLabel(entry.info, entry.rejectedType);
  if (entry.reason === 'not-confirmed') {
    return { key: 'server.rejected.notConfirmed', args: [change] };
  }
  return { key: 'state.rejected', args: [change, reasonLabel(entry.reason || '', entry.groups || [])] };
}
