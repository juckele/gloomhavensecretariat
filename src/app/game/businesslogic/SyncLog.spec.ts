import {
  ackedRevision,
  isRevertInfo,
  revertDisplayInfo,
  revertFields,
  revertInfo,
  revertsOf,
  RevertStep,
  sortLog
} from 'src/app/game/businesslogic/SyncLog';
import { GameModel } from 'src/app/game/model/Game';
import { LogEntry } from 'src/app/game/model/LogEntry';

// The log and undo keyed by server revision (docs/multi-user-resilience.md, "Log view and undo"): the parts that need
// no managers.

function entry(revision: number, label: string, fields: Partial<LogEntry> = {}): LogEntry {
  return Object.assign(new LogEntry('update', revision, [label]), { mur: true }, fields);
}

function model(revision: number): GameModel {
  return { revision: revision, characters: [] } as unknown as GameModel;
}

describe('SyncLog', () => {
  describe('labels of an undo or redo by revision', () => {
    it('reads the revisions an undo or redo names, from an own or a remote label', () => {
      expect(revertsOf(['undo', '42'])).toEqual([42]);
      expect(revertsOf(['serverSync', 'undo', '44', '43'])).toEqual([44, 43]);
      expect(revertsOf(['redo', '45'])).toEqual([45]);
    });

    it('reads no revisions from other labels', () => {
      expect(revertsOf(['command.character.hp', '1', '-2'])).toBeUndefined();
      expect(revertsOf(['undo'])).toBeUndefined();
      expect(revertsOf(['undo', 'Brute'])).toBeUndefined();
      expect(revertsOf(['undoChange'])).toBeUndefined();
      expect(revertsOf(undefined)).toBeUndefined();
    });

    it('tells an undo or redo label, by revision or not', () => {
      expect(isRevertInfo(['serverSync', 'undo', '42'])).toBe(true);
      expect(isRevertInfo(['redoChange'])).toBe(true);
      expect(isRevertInfo(['setHP', '1'])).toBe(false);
    });

    it('labels an undo or redo by its revisions, newest first, or as a change without them', () => {
      expect(revertInfo('undo', [44, 43])).toEqual(['undo', '44', '43']);
      expect(revertInfo('redo', [45])).toEqual(['redo', '45']);
      expect(revertInfo('undo', undefined)).toEqual(['undoChange']);
      expect(revertInfo('redo', [])).toEqual(['redoChange']);
    });

    it('shows several revisions in one argument', () => {
      expect(revertDisplayInfo(['undo', '44', '43'])).toEqual(['undo', '44, #43']);
      expect(revertDisplayInfo(['serverSync', 'undo', '44', '43', '41'])).toEqual(['serverSync', 'undo', '44, #43, #41']);
      expect(revertDisplayInfo(['undo', '42'])).toEqual(['undo', '42']);
      expect(revertDisplayInfo(['setHP', '1', '2'])).toEqual(['setHP', '1', '2']);
    });
  });

  describe('ackedRevision', () => {
    it('is the revision of the game state that acknowledges the update', () => {
      expect(ackedRevision({ type: 'game', payload: { revision: 44 }, ack: 3 }, false)).toBe(44);
      expect(ackedRevision({ type: 'game', undoinfo: ['undo', '42'], reverted: { 42: 45 }, payload: { revision: 45 } }, true)).toBe(45);
    });

    it('is the earlier revert for an undo that changed nothing', () => {
      expect(ackedRevision({ type: 'game', reverted: { 42: 45 }, payload: { revision: 47 } }, true)).toBe(45);
      expect(ackedRevision({ type: 'game', reverted: { 44: 48, 43: 45 }, payload: { revision: 49 } }, true)).toBe(48);
    });

    it('is unknown without a game state', () => {
      expect(ackedRevision({ type: 'rejected', seq: 3, ack: 3 }, false)).toBeUndefined();
    });
  });

  describe('sortLog', () => {
    it("moves an own change the server stored later past the others' changes logged meanwhile", () => {
      const old = entry(40, 'old');
      const own = entry(44, 'own');
      const other = entry(43, 'other', { server: true });
      const log = [old, own, other];
      expect(sortLog(log, 1)).toBe(true);
      expect(log).toEqual([old, other, own]);
    });

    it('keeps pending own changes last, in their order', () => {
      const first = entry(44, 'first');
      const pending = entry(45, 'pending', { pending: true, seq: 6 });
      const second = entry(46, 'second', { pending: true, seq: 7 });
      const other = entry(43, 'other');
      const log = [first, pending, second, other];
      sortLog(log, 0);
      expect(log).toEqual([other, first, pending, second]);
    });

    it('keeps the order of entries with the same revision and leaves what comes before the start', () => {
      const earlierGame = entry(90, 'another game');
      const a = entry(44, 'a');
      const b = entry(44, 'b');
      const log = [earlierGame, a, b];
      expect(sortLog(log, 1)).toBe(false);
      expect(log).toEqual([earlierGame, a, b]);
    });
  });

  describe('revertFields', () => {
    const steps = (old: boolean): RevertStep[] => [
      { revisions: [46], before: model(45), after: model(46), old: old },
      { revisions: [44, 43], before: model(42), after: model(45), old: old }
    ];

    it('names every revision, newest first, without snapshots while the server holds them', () => {
      expect(revertFields(steps(false))).toEqual({ revert: [46, 44, 43] });
    });

    it('sends the snapshots around steps the server may have pruned, a step of several revisions under its newest', () => {
      expect(revertFields(steps(true))).toEqual({
        revert: [46, 44, 43],
        snapshots: [
          { revision: 46, before: model(45), after: model(46) },
          { revision: 44, before: model(42), after: model(45) },
          // marks 43 reverted without changing anything again: the step's snapshots already undo it
          { revision: 43, before: {}, after: {} }
        ]
      });
    });

    it('sends as many snapshots as fit, the newest first', () => {
      const size = JSON.stringify(model(45)).length + JSON.stringify(model(46)).length;
      expect(revertFields(steps(true), size).snapshots).toEqual([{ revision: 46, before: model(45), after: model(46) }]);
      expect(revertFields(steps(true), size - 1)).toEqual({ revert: [46, 44, 43] });
    });
  });
});
