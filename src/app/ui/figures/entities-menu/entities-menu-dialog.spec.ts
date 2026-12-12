import { Dialog, DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { TestBed } from '@angular/core/testing';
import { gameManager, labelManager, settingsManager } from 'src/app/game/businesslogic/Managers';
import { Character } from 'src/app/game/model/Character';
import { Action, ActionType } from 'src/app/game/model/data/Action';
import { CharacterData } from 'src/app/game/model/data/CharacterData';
import { CharacterStat } from 'src/app/game/model/data/CharacterStat';
import { MonsterData } from 'src/app/game/model/data/MonsterData';
import { MonsterStat } from 'src/app/game/model/data/MonsterStat';
import { MonsterType } from 'src/app/game/model/data/MonsterType';
import { SummonData } from 'src/app/game/model/data/SummonData';
import { Monster } from 'src/app/game/model/Monster';
import { MonsterEntity } from 'src/app/game/model/MonsterEntity';
import { Summon, SummonColor } from 'src/app/game/model/Summon';
import { EntitiesMenuDialogComponent } from 'src/app/ui/figures/entities-menu/entities-menu-dialog';
import { doing } from 'src/app/ui/figures/entities-menu/helpers/remote-changes';
import en from 'src/assets/locales/en.json';

// EntitiesMenuDialogComponent's constructor instantiates 12 helper classes and then calls update(),
// which fans out to each helper's own update(). Every helper's update()/close() guards its body on
// component state (figure/entity/entities) that defaults to undefined/[]/0, so both a DIALOG_DATA={}
// ("no figure") construction and a single Monster+MonsterEntity construction are safe to exercise
// without dialogs ever opening — confirmed by tracing every helper file in
// src/app/ui/figures/entities-menu/helpers/*.ts before writing this spec. Following the
// AppComponent.spec.ts pattern: create via TestBed, never call fixture.detectChanges(). This spec
// covers construction safety for both cases, the component's own near-pure methods
// (toggleEntity/toggleAll/figureForEntity/before), and update()/close() not throwing; the individual
// helpers' business logic (attack modifiers, campaign rewards, conditions, etc.) is out of scope —
// each is a substantial file in its own right.

function buildMonster(): { monster: Monster; entity: MonsterEntity } {
  const stat = new MonsterStat(MonsterType.normal, 1, 10, 2, 3, 0);
  const monster = new Monster(Object.assign(new MonsterData(), { name: 'bandit-guard', edition: 'gh', stats: [stat] }), 1);
  const entity = new MonsterEntity(1, MonsterType.normal, monster);
  monster.entities = [entity];
  return { monster, entity };
}

function buildCharacter(): Character {
  const data = Object.assign(new CharacterData(), { name: 'brute', edition: 'gh', stats: [new CharacterStat(1, 10)] });
  return new Character(data, 1);
}

function createComponent(data: Record<string, any> = {}): EntitiesMenuDialogComponent {
  TestBed.configureTestingModule({
    imports: [EntitiesMenuDialogComponent],
    providers: [
      { provide: DIALOG_DATA, useValue: data },
      { provide: DialogRef, useValue: { closed: { subscribe: () => {} }, close: () => {} } },
      { provide: Dialog, useValue: {} }
    ]
  });
  const fixture = TestBed.createComponent(EntitiesMenuDialogComponent);
  return fixture.componentInstance;
}

describe('EntitiesMenuDialogComponent', () => {
  beforeEach(() => {
    gameManager.game.figures = [];
    gameManager.game.edition = 'gh';
    gameManager.editionManager.editionData = [];
    settingsManager.settings.editions = ['gh'];
  });

  it('renders the template without throwing (no figure/entity)', () => {
    TestBed.configureTestingModule({
      imports: [EntitiesMenuDialogComponent],
      providers: [
        { provide: DIALOG_DATA, useValue: {} },
        { provide: DialogRef, useValue: { closed: { subscribe: () => {} }, close: () => {} } },
        { provide: Dialog, useValue: {} }
      ]
    });
    const fixture = TestBed.createComponent(EntitiesMenuDialogComponent);
    expect(() => fixture.detectChanges()).not.toThrow();
  });

  describe('construction', () => {
    it('constructs without a figure/entity by deriving figures from gameManager.game.figures', () => {
      const character = buildCharacter();
      gameManager.game.figures = [character];
      const component = createComponent({});
      expect(component).toBeTruthy();
      expect(component.figure).toBeUndefined();
      expect(component.entity).toBeUndefined();
      expect(component.figures).toContain(character);
    });

    it('constructs with a single monster figure + entity', () => {
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];
      const component = createComponent({ figure: monster, entity });
      expect(component.figure).toBe(monster);
      expect(component.entity).toBe(entity);
      expect(component.allEntities).toEqual([entity]);
    });

    it('is safe to call close() with no figure/entity (all helper close() calls are guarded no-ops)', () => {
      const component = createComponent({});
      expect(() => component.close()).not.toThrow();
    });

    it('is safe to call update() again after constructing with a monster+entity', () => {
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];
      const component = createComponent({ figure: monster, entity });
      expect(() => component.update()).not.toThrow();
    });
  });

  describe('toggleEntity', () => {
    it('adds an entity not yet selected', () => {
      const { entity } = buildMonster();
      const component = createComponent({});
      component.toggleEntity(entity);
      expect(component.entities).toEqual([entity]);
    });

    it('removes an entity already selected', () => {
      const { entity } = buildMonster();
      const component = createComponent({});
      component.entities = [entity];
      component.toggleEntity(entity);
      expect(component.entities).toEqual([]);
    });
  });

  describe('toggleAll', () => {
    it('selects every entity in allEntities', () => {
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];
      const component = createComponent({ figure: monster, entity });
      component.allEntities = [entity];
      component.toggleAll(true);
      expect(component.entities).toEqual([entity]);
    });

    it('clears the selection', () => {
      const { entity } = buildMonster();
      const component = createComponent({});
      component.entities = [entity];
      component.toggleAll(false);
      expect(component.entities).toEqual([]);
    });
  });

  describe('figureForEntity', () => {
    it('returns the fixed figure when one is set', () => {
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];
      const component = createComponent({ figure: monster, entity });
      expect(component.figureForEntity(entity)).toBe(monster);
    });

    it('resolves the owning monster from this.figures for a MonsterEntity', () => {
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];
      const component = createComponent({});
      expect(component.figureForEntity(entity)).toBe(monster);
    });

    it('returns a fallback Monster when no owning figure is found', () => {
      const { entity } = buildMonster();
      const component = createComponent({});
      const result = component.figureForEntity(entity);
      expect(result).toBeInstanceOf(Monster);
    });

    it('resolves a Character directly for a Character entity', () => {
      const character = buildCharacter();
      const component = createComponent({});
      expect(component.figureForEntity(character)).toBe(character);
    });
  });

  describe('taunt', () => {
    let standeeShieldRetaliate: boolean;

    beforeEach(() => {
      standeeShieldRetaliate = settingsManager.settings.standeeShieldRetaliate;
      settingsManager.settings.standeeShieldRetaliate = true;
    });

    afterEach(() => {
      settingsManager.settings.standeeShieldRetaliate = standeeShieldRetaliate;
      vi.restoreAllMocks();
    });

    function hasTaunt(entity: MonsterEntity, persistent: boolean = false): boolean {
      return (persistent ? entity.extraActionsPersistent : entity.extraActions).some((action) => action.type === ActionType.taunt);
    }

    it('is not offered without rpg rules', () => {
      vi.spyOn(gameManager, 'rpgRules').mockReturnValue(false);
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];
      expect(createComponent({ figure: monster, entity }).taunt).toBe(false);
    });

    it('adds and removes round taunt without touching persistent taunt', () => {
      vi.spyOn(gameManager, 'rpgRules').mockReturnValue(true);
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];

      let component = createComponent({ figure: monster, entity });
      expect(component.taunt).toBe(true);
      expect(component.entityTaunt).toBe(false);
      component.shieldRetaliateHelper.toggleTaunt(false);
      component.close();
      expect(hasTaunt(entity)).toBe(true);
      expect(hasTaunt(entity, true)).toBe(false);

      TestBed.resetTestingModule();
      component = createComponent({ figure: monster, entity });
      expect(component.entityTaunt).toBe(true);
      component.shieldRetaliateHelper.toggleTaunt(false);
      component.close();
      expect(hasTaunt(entity)).toBe(false);
    });

    it('adds persistent taunt', () => {
      vi.spyOn(gameManager, 'rpgRules').mockReturnValue(true);
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];

      const component = createComponent({ figure: monster, entity });
      component.shieldRetaliateHelper.toggleTaunt(true);
      component.close();
      expect(hasTaunt(entity, true)).toBe(true);
      expect(hasTaunt(entity)).toBe(false);
    });

    it('leaves taunt unchanged when not toggled', () => {
      vi.spyOn(gameManager, 'rpgRules').mockReturnValue(true);
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];
      const logLength = gameManager.historyManager.log.length;

      createComponent({ figure: monster, entity }).close();
      expect(hasTaunt(entity)).toBe(false);
      expect(gameManager.historyManager.log.length).toBe(logLength);
    });
  });

  describe('shield and retaliate', () => {
    let standeeShieldRetaliate: boolean;

    beforeEach(() => {
      standeeShieldRetaliate = settingsManager.settings.standeeShieldRetaliate;
      settingsManager.settings.standeeShieldRetaliate = true;
    });

    afterEach(() => {
      settingsManager.settings.standeeShieldRetaliate = standeeShieldRetaliate;
    });

    function buildSelection(): { monster: Monster; first: MonsterEntity; second: MonsterEntity } {
      const { monster, entity: first } = buildMonster();
      const second = new MonsterEntity(2, MonsterType.normal, monster);
      monster.entities = [first, second];
      first.extraActions = [new Action(ActionType.shield, 2), new Action(ActionType.retaliate, 1)];
      first.extraActionsPersistent = [new Action(ActionType.shield, 1), new Action(ActionType.retaliate, 2)];
      gameManager.game.figures = [monster];
      return { monster, first, second };
    }

    function value(entity: MonsterEntity, type: ActionType, persistent: boolean = false): number | undefined {
      const action = (persistent ? entity.extraActionsPersistent : entity.extraActions).find((action) => action.type === type);
      return action ? +action.value : undefined;
    }

    it('does not create undo entries for an unchanged selection', () => {
      const { monster, first, second } = buildSelection();
      const logLength = gameManager.historyManager.log.length;

      createComponent({ figure: monster }).close();

      expect(gameManager.historyManager.log.length).toBe(logLength);
      expect(value(first, ActionType.shield)).toBe(2);
      expect(value(first, ActionType.retaliate)).toBe(1);
      expect(value(first, ActionType.shield, true)).toBe(1);
      expect(value(first, ActionType.retaliate, true)).toBe(2);
      expect(second.extraActions.length).toBe(0);
      expect(second.extraActionsPersistent.length).toBe(0);
    });

    it('adds shield to every entity of the selection', () => {
      const { monster, first, second } = buildSelection();
      const component = createComponent({ figure: monster });
      component.shieldRetaliateHelper.changeShield(1);
      component.close();

      expect(value(first, ActionType.shield)).toBe(3);
      expect(value(second, ActionType.shield)).toBe(1);
      expect(value(first, ActionType.shield, true)).toBe(1);
    });

    it('does not create undo entries for an unchanged single entity', () => {
      const { monster, first } = buildSelection();
      const logLength = gameManager.historyManager.log.length;

      createComponent({ figure: monster, entity: first }).close();

      expect(gameManager.historyManager.log.length).toBe(logLength);
      expect(value(first, ActionType.shield)).toBe(2);
      expect(value(first, ActionType.retaliate)).toBe(1);
    });

    it('sets shield of a single entity', () => {
      const { monster, first } = buildSelection();
      const component = createComponent({ figure: monster, entity: first });
      component.shieldRetaliateHelper.changeShield(-2);
      component.close();

      expect(value(first, ActionType.shield)).toBeUndefined();
      expect(value(first, ActionType.shield, true)).toBe(1);
    });
  });

  describe('trap', () => {
    function buildTrap(name: string, summonData: Partial<SummonData>): { character: Character; trap: Summon } {
      const character = buildCharacter();
      const trap = new Summon(
        '',
        name,
        '',
        1,
        1,
        SummonColor.fh,
        Object.assign(new SummonData(), { name, edition: 'fh', trap: true }, summonData)
      );
      trap.init = false;
      character.summons = [trap];
      gameManager.game.figures = [character];
      return { character, trap };
    }

    it('assigns adjusted trap damage on close', () => {
      const { character, trap } = buildTrap('negative-trap', { movement: 3 });
      const component = createComponent({ figure: character, entity: trap });
      component.trapHelper.changeTrapDamage(-2);
      component.close();
      expect(trap.movement).toBe(1);
      expect(component.trapDamage).toBe(0);
    });

    it('assigns adjusted trap heal on close', () => {
      const { character, trap } = buildTrap('positive-trap', { attack: 3 });
      const component = createComponent({ figure: character, entity: trap });
      component.trapHelper.changeTrapHeal(-1);
      component.close();
      expect(trap.attack).toBe(2);
      expect(component.trapHeal).toBe(0);
    });
  });

  describe("unsaved changes under another player's change", () => {
    afterEach(() => {
      gameManager.lockoutManager.clear();
    });

    function monsterWindow() {
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];
      return { monster, entity, component: createComponent({ figure: monster, entity }) };
    }

    function arrives(change: (model: any) => void) {
      const before: any = JSON.parse(JSON.stringify(gameManager.game.toModel()));
      const after: any = JSON.parse(JSON.stringify(before));
      change(after);
      gameManager.lockoutManager.lockChanges(before, after);
    }

    it('warns when another player changes a field the window holds a change to, and keeps the change', () => {
      settingsManager.settings.inputLockout = 1000;
      const { entity, component } = monsterWindow();
      component.healthHelper.changeHealth(-2);
      arrives((model) => (model.monsters[0].entities[0].health = 7));
      expect(component.remoteChangeHelper.warningsFor(['health'])).toEqual([
        { field: 'health', name: '%data.monster.bandit-guard% 1', change: '-2', id: 'health:gh-bandit-guard/1' }
      ]);
      expect(component.health).toBe(-2);
      expect(component.locked('health')).toBe(true);
      expect(entity.health).toBe(10);
    });

    it('warns with lockouts turned off too', () => {
      settingsManager.settings.inputLockout = 0;
      const { component } = monsterWindow();
      component.healthHelper.changeHealth(-1);
      arrives((model) => (model.monsters[0].entities[0].health = 7));
      expect(component.remoteChangeHelper.warningsFor(['health']).length).toBe(1);
      expect(component.locked('health')).toBe(false);
    });

    it('does not warn without an unsaved change to that field', () => {
      settingsManager.settings.inputLockout = 1000;
      const { component } = monsterWindow();
      arrives((model) => (model.monsters[0].entities[0].health = 7));
      expect(component.remoteChangeHelper.warnings()).toEqual([]);
      expect(component.locked('health')).toBe(true);
    });

    it('does not warn when another player changes a different field', () => {
      const { component } = monsterWindow();
      component.healthHelper.changeHealth(-2);
      component.remoteChangeHelper.remoteChange(['value:gh-bandit-guard/1/maxHealth', 'value:gh-bandit-guard/3/health', 'undo']);
      expect(component.remoteChangeHelper.warnings()).toEqual([]);
    });

    it('keeps the warning after the lockout and drops it once the player changes the field', () => {
      const { component } = monsterWindow();
      component.healthHelper.changeHealth(-2);
      component.remoteChangeHelper.remoteChange(['value:gh-bandit-guard/1/health']);
      component.ngDoCheck();
      expect(component.remoteChangeHelper.warningsFor(['health']).length).toBe(1);
      component.healthHelper.changeHealth(1);
      component.ngDoCheck();
      component.healthHelper.changeHealth(-1);
      component.ngDoCheck();
      expect(component.remoteChangeHelper.warningsFor(['health'])).toEqual([]);
      expect(component.health).toBe(-2);
    });

    it("warns for a character's experience and loot, each by its own field", () => {
      const character = buildCharacter();
      gameManager.game.figures = [character];
      const component = createComponent({ figure: character, entity: character });
      component.experience = 2;
      component.loot = -1;
      component.remoteChangeHelper.remoteChange(['value:gh-brute/experience']);
      expect(component.remoteChangeHelper.warningsFor(['experience']).map((warning) => warning.field)).toEqual(['experience']);
      expect(component.remoteChangeHelper.warningsFor(['loot'])).toEqual([]);
      component.remoteChangeHelper.remoteChange(['value:gh-brute/loot', 'value:gh-brute/health']);
      expect(component.remoteChangeHelper.warnings().map((warning) => warning.field)).toEqual(['experience', 'loot']);
    });

    it('warns for maximum health and for token values held in an array', () => {
      const character = buildCharacter();
      gameManager.game.figures = [character];
      const component = createComponent({ figure: character, entity: character });
      component.maxHealth = 1;
      component.characterTokenValues = [0, 2];
      component.remoteChangeHelper.remoteChange(['value:gh-brute/maxHealth', 'value:gh-brute/tokenValues']);
      expect(component.remoteChangeHelper.warnings().map((warning) => warning.field)).toEqual(['maxHealth', 'tokenValues']);
    });

    it('stops listening when the window is destroyed', () => {
      const { monster, entity } = buildMonster();
      gameManager.game.figures = [monster];
      TestBed.configureTestingModule({
        imports: [EntitiesMenuDialogComponent],
        providers: [
          { provide: DIALOG_DATA, useValue: { figure: monster, entity } },
          { provide: DialogRef, useValue: { closed: { subscribe: () => {} }, close: () => {} } },
          { provide: Dialog, useValue: {} }
        ]
      });
      const fixture = TestBed.createComponent(EntitiesMenuDialogComponent);
      const component = fixture.componentInstance;
      component.healthHelper.changeHealth(-1);
      fixture.destroy();
      arrives((model) => (model.monsters[0].entities[0].health = 7));
      expect(component.remoteChangeHelper.warnings()).toEqual([]);
    });

    describe('to an attack modifier deck the window holds bless, curse, empower or enfeeble for', () => {
      let labels: any;
      let settings: any;

      beforeEach(() => {
        labels = labelManager.label;
        settings = JSON.parse(JSON.stringify(settingsManager.settings));
        labelManager.label = Object.assign(JSON.parse(JSON.stringify(en)), { data: { character: { gh: { brute: 'Brute' } } } });
      });

      afterEach(() => {
        labelManager.label = labels;
        Object.assign(settingsManager.settings, settings);
      });

      function sentence(component: EntitiesMenuDialogComponent): string[] {
        return component.remoteChangeHelper
          .deckWarnings()
          .map((warning) => labelManager.getLabel('entities.remoteChange.deck.' + warning.kind, [warning.deck, warning.doing], false));
      }

      function bruteWindow() {
        const character = buildCharacter();
        gameManager.game.figures = [character];
        return { character, component: createComponent({ figure: character, entity: character }) };
      }

      it('warns when another player draws from the monster deck, and keeps the counts', () => {
        settingsManager.settings.inputLockout = 1000;
        const { component } = monsterWindow();
        component.curse = 2;
        component.bless = 1;
        arrives((model) => (model.monsterAttackModifierDeck.current += 1));
        expect(component.remoteChangeHelper.deckWarnings()).toEqual([
          {
            id: 'deck:monster-am',
            kind: 'draw',
            deck: 'the monster attack modifier deck',
            doing: 'adding a bless and 2 curses',
            change: '[1,2,0,0]'
          }
        ]);
        expect(sentence(component)).toEqual([
          'Another player drew from the monster attack modifier deck while you were adding a bless and 2 curses.'
        ]);
        expect(component.curse).toBe(2);
        expect(component.bless).toBe(1);
        expect(component.deckLocked()).toBe(true);
      });

      it("warns that another player changed a character's deck when they shuffle it", () => {
        const { component } = bruteWindow();
        component.curse = 1;
        arrives((model) => model.characters[0].attackModifierDeck.cards.reverse());
        expect(component.remoteChangeHelper.deckWarnings().map((warning) => warning.kind)).toEqual(['change']);
        expect(sentence(component)).toEqual(["Another player changed Brute's attack modifier deck while you were adding a curse."]);
      });

      it("warns that another player changed a character's deck when they add a bless to it", () => {
        const { component } = bruteWindow();
        component.bless = -1;
        arrives((model) => model.characters[0].attackModifierDeck.cards.push('bless'));
        expect(component.remoteChangeHelper.deckWarnings().map((warning) => warning.kind)).toEqual(['change']);
        expect(sentence(component)).toEqual(["Another player changed Brute's attack modifier deck while you were removing a bless."]);
      });

      it('warns for a draw from a character deck, which stays a draw after a later change', () => {
        const { component } = bruteWindow();
        component.empower = 1;
        arrives((model) => (model.characters[0].attackModifierDeck.current = 1));
        arrives((model) => model.characters[0].attackModifierDeck.cards.push('bless'));
        expect(sentence(component)).toEqual(["Another player drew from Brute's attack modifier deck while you were adding an empower."]);
      });

      it('does not warn without unsaved counts', () => {
        settingsManager.settings.inputLockout = 1000;
        const { component } = monsterWindow();
        arrives((model) => (model.monsterAttackModifierDeck.current += 1));
        expect(component.remoteChangeHelper.deckWarnings()).toEqual([]);
        expect(component.deckLocked()).toBe(true);
      });

      it('does not warn for a change to a different deck', () => {
        const { component } = monsterWindow();
        component.curse = 1;
        arrives((model) => {
          model.allyAttackModifierDeck.current += 1;
          model.lootDeck.current += 1;
          model.monsters[0].entities[0].health = 3;
        });
        expect(component.remoteChangeHelper.deckWarnings()).toEqual([]);
      });

      it('warns for the ally deck when the monster draws from it', () => {
        settingsManager.settings.allyAttackModifierDeck = true;
        settingsManager.settings.alwaysAllyAttackModifierDeck = true;
        const { monster, component } = monsterWindow();
        monster.isAlly = true;
        component.bless = 1;
        arrives((model) => (model.monsterAttackModifierDeck.current += 1));
        expect(component.remoteChangeHelper.deckWarnings()).toEqual([]);
        arrives((model) => (model.allyAttackModifierDeck.current += 1));
        expect(sentence(component)).toEqual(['Another player drew from the ally attack modifier deck while you were adding a bless.']);
      });

      it('counts the cards for every standee the window applies them to', () => {
        const { monster, entity } = buildMonster();
        const second = new MonsterEntity(2, MonsterType.normal, monster);
        monster.entities.push(second);
        gameManager.game.figures = [monster];
        const component = createComponent({ figure: monster });
        component.entities = [entity, second];
        component.curse = 1;
        component.remoteChangeHelper.remoteChange(['deck:monster-am']);
        expect(sentence(component)).toEqual(['Another player changed the monster attack modifier deck while you were adding 2 curses.']);
      });

      it('drops the warning when any count changes, not when the deck changes again', () => {
        const { component } = monsterWindow();
        component.curse = 1;
        arrives((model) => (model.monsterAttackModifierDeck.current += 1));
        component.ngDoCheck();
        arrives((model) => (model.monsterAttackModifierDeck.current += 1));
        component.ngDoCheck();
        expect(component.remoteChangeHelper.deckWarnings().length).toBe(1);
        component.enfeeble = -1;
        component.ngDoCheck();
        expect(component.remoteChangeHelper.deckWarnings()).toEqual([]);
        component.enfeeble = 0;
        component.ngDoCheck();
        expect(component.remoteChangeHelper.deckWarnings(), 'not back when the count returns').toEqual([]);
        expect(component.curse).toBe(1);
      });

      it('names each kind of card, plural, joined, adding and removing', () => {
        expect(doing([1, 0, 0, 0])).toBe('adding a bless');
        expect(doing([0, 3, 0, 0])).toBe('adding 3 curses');
        expect(doing([1, 2, 0, 0])).toBe('adding a bless and 2 curses');
        expect(doing([1, 1, 1, 1])).toBe('adding a bless, a curse, an empower and an enfeeble');
        expect(doing([0, 0, -2, -1])).toBe('removing 2 empowers and an enfeeble');
        expect(doing([2, -1, 0, 1])).toBe('adding 2 blesses and an enfeeble and removing a curse');
      });
    });
  });

  describe('before', () => {
    it('records an undo entry without throwing', () => {
      const component = createComponent({});
      const before = gameManager.historyManager.log.length;
      component.before('testAction');
      expect(gameManager.historyManager.log.length).toEqual(before + 1);
      gameManager.stateManager.after();
    });
  });
});
