import { gameManager, labelManager } from 'src/app/game/businesslogic/Managers';
import {
  changeLabel,
  fieldLabel,
  groupLabel,
  groupsLabel,
  rejectedEntryLabel,
  rejectionNotice
} from 'src/app/game/businesslogic/SyncLabels';
import { createTestCharacter, createTestMonster, createTestMonsterEntity, resetTestGame } from 'src/app/game/commands/commandsTestHelpers';
import { Summon, SummonColor } from 'src/app/game/model/Summon';

describe('SyncLabels', () => {
  beforeEach(() => {
    resetTestGame();
    // a label is its key and its arguments
    vi.spyOn(labelManager, 'getLabel').mockImplementation(
      (key: string, args: string[] = []) => key + (args.length ? '(' + args.join('|') + ')' : '')
    );
    vi.spyOn(labelManager, 'labelExists').mockImplementation((key: string) =>
      ['health', 'maxHealth', 'gameClock'].some((field) => key === 'server.rejected.field.' + field)
    );
    vi.spyOn(gameManager.characterManager, 'characterName').mockImplementation((character) => 'name:' + character.name);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetTestGame();
  });

  describe('groupLabel', () => {
    it('names a field of a figure and of a standee', () => {
      const monster = createTestMonster('imp');
      createTestMonsterEntity(monster, 2);
      createTestCharacter(1);
      expect(groupLabel('value:test-imp/2/health')).toBe('server.rejected.group.field(%data.monster.imp% 2|server.rejected.field.health)');
      expect(groupLabel('value:test-testchar1/maxHealth')).toBe(
        'server.rejected.group.field(name:testchar1|server.rejected.field.maxHealth)'
      );
      expect(groupLabel('value:test-imp/level')).toBe('server.rejected.group.field(%data.monster.imp%|level)');
      // a field without a label in words
      expect(groupLabel('value:test-testchar1/longRest')).toBe('server.rejected.group.field(name:testchar1|long rest)');
    });

    it('names a field of a summon by its uuid', () => {
      const character = createTestCharacter(1);
      character.summons.push(new Summon('bear-uuid', 'bear', '1', 1, 1, SummonColor.blue));
      expect(groupLabel('value:test-testchar1/bear-uuid/health')).toBe(
        'server.rejected.group.field(%data.summon.bear%|server.rejected.field.health)'
      );
    });

    it('names a condition', () => {
      const monster = createTestMonster('imp');
      createTestMonsterEntity(monster, 2);
      expect(groupLabel('condition:test-imp/2/poison')).toBe('server.rejected.group.field(%data.monster.imp% 2|game.condition.poison)');
    });

    it('names decks, elements, the turn, the scenario and the party', () => {
      createTestCharacter(1);
      const monster = createTestMonster('imp');
      expect(groupLabel('deck:monster-am')).toBe('server.rejected.group.deck.monsterAm');
      expect(groupLabel('deck:town-guard')).toBe('server.rejected.group.deck.townGuard');
      expect(groupLabel('deck:test-testchar1-am')).toBe('server.rejected.group.deck.characterAm(name:testchar1)');
      expect(groupLabel('deck:test-imp-ability')).toBe('server.rejected.group.deck.ability(%data.monster.imp%)');
      expect(monster.name).toBe('imp');
      expect(groupLabel('element:fire')).toBe('game.element.fire');
      expect(groupLabel('turn')).toBe('server.rejected.group.turn');
      expect(groupLabel('scenario')).toBe('server.rejected.group.scenario');
      expect(groupLabel('value:party/reputation')).toBe('server.rejected.group.party(reputation)');
      expect(groupLabel('value:party/loot/lumber')).toBe('server.rejected.group.party(lumber)');
      expect(groupLabel('value:parties/3')).toBe('server.rejected.group.otherParty');
      expect(groupLabel('value:game/gameClock')).toBe('server.rejected.group.game(server.rejected.field.gameClock)');
    });

    it('names the presence of a figure or standee by its name', () => {
      const monster = createTestMonster('imp');
      createTestMonsterEntity(monster, 2);
      expect(groupLabel('presence:test-imp/2')).toBe('%data.monster.imp% 2');
    });

    it('names nothing for a figure that is gone or a group it doesn’t know', () => {
      expect(groupLabel('value:gh-brute/health')).toBeUndefined();
      expect(groupLabel('counter:monster/gh/imp')).toBeUndefined();
    });
  });

  it('names the groups once each, or a stand-in', () => {
    createTestCharacter(1);
    expect(groupsLabel(['value:test-testchar1/health', 'value:test-testchar1/health', 'turn'])).toBe(
      'server.rejected.group.field(name:testchar1|server.rejected.field.health), server.rejected.group.turn'
    );
    expect(groupsLabel(['value:gh-brute/health'])).toBe('server.rejected.group.unknown');
    // the conditions a health change marks don't count beside it
    expect(groupsLabel(['value:test-testchar1/health', 'condition:test-testchar1/shield'])).toBe(
      'server.rejected.group.field(name:testchar1|server.rejected.field.health)'
    );
    expect(groupsLabel(['condition:test-testchar1/poison'])).toBe('server.rejected.group.field(name:testchar1|game.condition.poison)');
    expect(groupsLabel([])).toBe('server.rejected.group.unknown');
  });

  it('words fields', () => {
    expect(fieldLabel('maxHealth')).toBe('server.rejected.field.maxHealth');
    expect(fieldLabel('battleGoals')).toBe('battle goals');
  });

  describe('changeLabel', () => {
    it('labels a change as the log does', () => {
      expect(changeLabel(['command.character.hp', 'Brute', '-2'])).toBe('state.info.command.character.hp(Brute|-2)');
      expect(changeLabel(['serverSync', 'changeHP', 'Brute', '-2'])).toBe('state.info.changeHP(Brute|-2)');
      expect(changeLabel([])).toBe('state.log.unknown');
      expect(changeLabel(undefined)).toBe('state.log.unknown');
    });

    it('names an undo and a redo as one', () => {
      expect(changeLabel(['a'], 'game-undo')).toBe('state.undo: state.info.a');
      expect(changeLabel(['a'], 'redo')).toBe('state.redo: state.info.a');
    });
  });

  describe('rejectionNotice', () => {
    it('names the change and the field another player changed', () => {
      createTestCharacter(1);
      expect(rejectionNotice('collision', ['change'], ['value:test-testchar1/health'])).toEqual({
        key: 'server.rejected.one',
        args: ['change', 'server.rejected.reason.collision(server.rejected.group.field(name:testchar1|server.rejected.field.health))']
      });
    });

    it('lists every dropped change', () => {
      expect(rejectionNotice('collision', ['first', 'second'], [])).toEqual({
        key: 'server.rejected.many',
        args: ['first; second', 'server.rejected.reason.collision(server.rejected.group.unknown)']
      });
    });

    it("doesn't claim either way when the server can't confirm a change", () => {
      expect(rejectionNotice('not-confirmed', ['first', 'second'], [])).toEqual({
        key: 'server.rejected.notConfirmed',
        args: ['first; second']
      });
    });

    it('words the other reasons', () => {
      expect(rejectionNotice('rejected-base', ['a'], []).args[1]).toBe(
        'server.rejected.reason.rejectedBase(server.rejected.group.unknown)'
      );
      expect(rejectionNotice('unknown-base', ['a'], []).args[1]).toBe('server.rejected.reason.unknownBase(server.rejected.group.unknown)');
      expect(rejectionNotice('permission', ['a'], []).args[1]).toBe('server.rejected.reason.permission(server.rejected.group.unknown)');
      expect(rejectionNotice('something-new', ['a'], []).args[1]).toBe('server.rejected.reason.unknown(server.rejected.group.unknown)');
    });
  });

  it('labels a rejected log entry', () => {
    expect(rejectedEntryLabel({ info: ['a'], reason: 'collision', groups: [], rejectedType: 'update' })).toEqual({
      key: 'state.rejected',
      args: ['state.info.a', 'server.rejected.reason.collision(server.rejected.group.unknown)']
    });
    expect(rejectedEntryLabel({ info: ['a'], reason: 'not-confirmed', rejectedType: 'undo' })).toEqual({
      key: 'server.rejected.notConfirmed',
      args: ['state.undo: state.info.a']
    });
  });
});
