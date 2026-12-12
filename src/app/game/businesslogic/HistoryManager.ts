import { gameManager, labelManager, settingsManager, storageManager } from 'src/app/game/businesslogic/Managers';
import { randomUUID } from 'src/app/game/businesslogic/RandomManager';
import {
  ackedRevision,
  isRevertInfo,
  revertDisplayInfo,
  revertsOf,
  RevertStep,
  SERVER_HISTORY_AGE,
  SERVER_HISTORY_DEPTH,
  sortLog
} from 'src/app/game/businesslogic/SyncLog';
import { Game, GameModel } from 'src/app/game/model/Game';
import { effectiveRevision, LogEntry, LogEntryType } from 'src/app/game/model/LogEntry';

export type HistoryInfo = {
  undo: (LogEntry | undefined)[];
  redo: (LogEntry | undefined)[];
  // log entries linked to an undo/redo snapshot, with the undos index or redo index (0 = next redo)
  links: Map<LogEntry, { type: 'undo' | 'redo'; index: number }>;
  // update entries which were undone and never redone
  undone: Set<LogEntry>;
};

export class HistoryManager {
  game: Game;
  log: LogEntry[] = [];
  historyVersion: number = 0;
  historyCache: { key: string; history: HistoryInfo } | undefined;
  private logSaving: boolean = false;
  private logSavePending: boolean = false;

  constructor(game: Game) {
    this.game = game;
  }

  createLog(
    type: LogEntryType,
    info: string[],
    server: boolean = false,
    target: number | undefined = undefined,
    length: number | undefined = undefined
  ): LogEntry {
    return new LogEntry(
      type,
      effectiveRevision(this.game),
      info,
      Date.now(),
      this.game.party ? this.game.party.id : undefined,
      this.game.edition,
      server,
      target,
      length
    );
  }

  addLog(entry: LogEntry) {
    // -1: unlimited
    const maxLog = settingsManager.settings.maxLog ?? 1000;
    this.historyVersion++;
    if (maxLog === 0) {
      if (this.log.length) {
        this.log = [];
        storageManager.clear('log').catch((error) => console.error('Failed to clear log:', error));
      }
      return;
    }
    this.log.push(entry);
    storageManager.append('log', entry, this.log).catch((error) => console.error('Failed to save log:', error));
    if (maxLog > 0 && this.log.length > maxLog) {
      // never drop entries describing an existing undo/redo snapshot
      const links = this.history().links;
      const linked = this.log.findIndex((logEntry) => links.has(logEntry));
      const remove = Math.min(this.log.length - maxLog, linked === -1 ? this.log.length : linked);
      if (remove > 0) {
        this.log.splice(0, remove);
        this.historyVersion++;
        storageManager.trim('log', this.log.length, this.log).catch((error) => console.error('Failed to trim log:', error));
      }
    }
  }

  /** log an undo/redo received from the server, must be called before the game state gets applied */
  addServerLog(type: 'undo' | 'redo', gameModel: GameModel, message: any) {
    const undoinfo: string[] | undefined = Array.isArray(message.undoinfo) ? message.undoinfo.map((value: any) => '' + value) : undefined;
    const info = undoinfo ? (undoinfo[0] === 'serverSync' ? undoinfo : ['serverSync', ...undoinfo]) : ['serverSync'];
    this.addLog(this.createLog(type, info, true, effectiveRevision(gameModel), message.undolength || 1));
  }

  /**
   * Log changes of this client that the server rejected: each change's own entry becomes a rejected entry, which no
   * undo snapshot links to, or one is added if the entry is gone (a reload, a trimmed log).
   */
  addRejected(changes: { info?: string[]; entry?: unknown; type: string; reason: string; groups: string[] }[]) {
    let rewrite = false;
    changes.forEach((change) => {
      const entry = this.log.find((logEntry) => logEntry === change.entry);
      if (entry) {
        entry.rejectedType = entry.type;
        entry.type = 'rejected';
        delete entry.pending;
        entry.reason = change.reason;
        entry.groups = change.groups;
        rewrite = true;
      } else {
        const added = this.createLog('rejected', change.info || []);
        added.rejectedType = change.type === 'game-undo' ? 'undo' : change.type === 'game-redo' ? 'redo' : 'update';
        added.reason = change.reason;
        added.groups = change.groups;
        this.addLog(added);
      }
    });
    if (rewrite) {
      this.historyVersion++;
      storageManager.writeArray('log', this.log).catch((error) => console.error('Failed to save log:', error));
    }
  }

  /** log entries describing the undo/redo snapshots, cached until the history changes */
  history(): HistoryInfo {
    const key = [
      this.historyVersion,
      gameManager.stateManager.undos.length,
      gameManager.stateManager.redos.length,
      this.log.length,
      this.game.revision,
      this.game.revisionOffset,
      this.mur()
    ].join('|');
    if (!this.historyCache || this.historyCache.key !== key) {
      this.historyCache = { key, history: this.mur() ? this.buildMurHistory() : this.buildHistory() };
    }
    return this.historyCache.history;
  }

  /**
   * Link the log to the undo/redo snapshots by effective revision.
   * The entry of a change from state `a` to state `b` is the latest `update` entry with a revision in [a, b) (or exactly `a`, if b <= a).
   * Searching the undos downwards only before already matched entries (and the redos upwards only after them) keeps entries of an
   * earlier game (e.g. another server game with overlapping revisions) from being linked to newer snapshots.
   */
  private buildHistory(): HistoryInfo {
    const history: HistoryInfo = {
      undo: new Array(gameManager.stateManager.undos.length),
      redo: new Array(gameManager.stateManager.redos.length),
      links: new Map(),
      undone: this.undoneEntries()
    };
    const find = (from: number, to: number, maxIndex: number, minIndex: number): number => {
      for (let index = maxIndex; index >= minIndex; index--) {
        const entry = this.log[index];
        if (entry && entry.type === 'update' && (to > from ? entry.revision >= from && entry.revision < to : entry.revision === from)) {
          return index;
        }
      }
      return -1;
    };

    let maxIndex = this.log.length - 1;
    let minIndex = -1;
    let next = effectiveRevision(this.game);
    for (let i = gameManager.stateManager.undos.length - 1; i >= 0; i--) {
      const revision = effectiveRevision(gameManager.stateManager.undos[i]);
      const index = find(revision, next, maxIndex, 0);
      if (index !== -1) {
        history.undo[i] = this.log[index];
        history.links.set(this.log[index], { type: 'undo', index: i });
        maxIndex = index - 1;
        if (minIndex === -1) {
          minIndex = index;
        }
      }
      next = revision;
    }

    let previous = effectiveRevision(this.game);
    for (let i = 0; i < gameManager.stateManager.redos.length; i++) {
      const revision = effectiveRevision(gameManager.stateManager.redos[gameManager.stateManager.redos.length - 1 - i]);
      const index = find(previous, revision, this.log.length - 1, minIndex + 1);
      if (index !== -1) {
        history.redo[i] = this.log[index];
        history.links.set(this.log[index], { type: 'redo', index: i });
        minIndex = index;
      }
      previous = revision;
    }
    return history;
  }

  /**
   * Replay the log to find the update entries which were undone and never redone,
   * including undone changes which got discarded by a later change (and therefore have no redo snapshot anymore).
   */
  private undoneEntries(): Set<LogEntry> {
    const applied: LogEntry[] = [];
    // last element is the next to redo
    const undone: LogEntry[] = [];
    const result = new Set<LogEntry>();
    // keyed by server revision: an undo or redo names the revisions it reverts, a revert of a revert re-applies
    const byRevision = new Map<number, LogEntry>();
    const mark = (entry: LogEntry | undefined, undone: boolean, depth: number) => {
      if (!entry || depth > 32) {
        return;
      }
      if (undone) {
        result.add(entry);
      } else {
        result.delete(entry);
      }
      (entry.reverts || []).forEach((revision) => mark(byRevision.get(revision), !undone, depth + 1));
    };
    this.log.forEach((entry) => {
      if (entry.mur) {
        if (entry.type === 'rejected') {
          return;
        }
        (entry.reverts || []).forEach((revision) => mark(byRevision.get(revision), true, 0));
        if (!entry.pending) {
          byRevision.set(entry.revision, entry);
        }
        return;
      }
      if (entry.type === 'update') {
        // changes on an earlier revision replace later ones (e.g. an older game got loaded)
        while (applied.length && applied[applied.length - 1].revision >= entry.revision) {
          applied.pop();
        }
        undone.length = 0;
        applied.push(entry);
      } else if (entry.type === 'undo') {
        const target = entry.target ?? entry.revision - (entry.length || 1);
        while (applied.length && applied[applied.length - 1].revision >= target) {
          const undoneEntry = applied.pop()!;
          undone.push(undoneEntry);
          result.add(undoneEntry);
        }
      } else if (entry.type === 'redo') {
        const target = entry.target ?? entry.revision + (entry.length || 1);
        while (undone.length && undone[undone.length - 1].revision < target) {
          const redoneEntry = undone.pop()!;
          applied.push(redoneEntry);
          result.delete(redoneEntry);
        }
      }
    });
    return result;
  }

  /** info of the undo snapshot at the given undos index */
  undoInfo(index: number, hideInitiative: boolean = true): string[] {
    return this.displayInfo(this.history().undo[index], hideInitiative);
  }

  /** info of the redo snapshot at the given redo index (0 = next redo) */
  redoInfo(index: number, hideInitiative: boolean = true): string[] {
    return this.displayInfo(this.redoShown(this.history().redo[index]), hideInitiative);
  }

  /**
   * The entry a redo row shows: with a merging server the redo stack is linked to the own undo, which names what it
   * reverted, the row shows the change it would re-apply (the newest one), or the undo itself if that isn't logged.
   */
  redoShown(entry: LogEntry | undefined): LogEntry | undefined {
    if (!entry || !entry.mur || !entry.reverts || !entry.reverts.length) {
      return entry;
    }
    const newest = Math.max(...entry.reverts);
    for (let index = this.log.length - 1; index >= 0; index--) {
      const logEntry = this.log[index];
      if (logEntry.mur && !logEntry.pending && logEntry.type !== 'rejected' && logEntry.revision === newest) {
        return logEntry;
      }
    }
    return entry;
  }

  /** label key and arguments of a log entry, server infos get resolved into a single argument */
  displayInfo(entry: LogEntry | undefined, hideInitiative: boolean = true): string[] {
    if (!entry || !entry.info || !entry.info.length) {
      return [];
    }
    const info = revertDisplayInfo(entry.info);
    if (entry.mur && (entry.type === 'undo' || entry.type === 'redo') && !isRevertInfo(info)) {
      // another client's undo or redo that names no revision, labelled with the change it undid
      const change = this.displayInfo({ ...entry, type: 'update' } as LogEntry, hideInitiative);
      const label =
        change.length > 1 && change[0] === 'serverSync' ? change[1] : labelManager.getLabel('state.info.' + change[0], change.slice(1));
      return ['serverSync', labelManager.getLabel('state.' + entry.type) + ': ' + label];
    }
    if (info.length > 1 && info[0] === 'serverSync') {
      if (hideInitiative && info[1] === 'setInitiative' && info.length > 3) {
        return ['serverSync', labelManager.getLabel('state.info.' + info[1], [info[2], ''])];
      }
      return ['serverSync', labelManager.getLabel('state.info.' + info[1], info.slice(2))];
    } else if (info.length === 1 && info[0] === 'serverSync') {
      return ['serverSync', ''];
    }
    return info;
  }

  /** whether the log and undo are keyed by server revision: the server merges (docs/multi-user-resilience.md) */
  mur(): boolean {
    return gameManager.serverSyncManager.mur();
  }

  /** keys an entry by server revision */
  keyEntry(entry: LogEntry, fields: Partial<LogEntry>): LogEntry {
    return Object.assign(entry, { mur: true }, fields);
  }

  /** stores the whole log, once more if it changes while being stored: entries changed in place or moved */
  saveLog() {
    if (this.logSaving) {
      this.logSavePending = true;
      return;
    }
    this.logSaving = true;
    const save = async () => {
      try {
        do {
          this.logSavePending = false;
          await storageManager.writeArray('log', [...this.log]);
        } while (this.logSavePending);
      } catch (error) {
        console.error('Failed to save log:', error);
      } finally {
        this.logSaving = false;
        this.logSavePending = false;
      }
    };
    save();
  }

  /** an own change was numbered for the server: keyed by its seq until the server acknowledges it */
  numbered(entry: LogEntry, seq: number) {
    if (entry.mur && entry.pending && this.log.includes(entry)) {
      entry.seq = seq;
      this.saveLog();
    }
  }

  /** logs a change from a game state that was skipped, behind the own updates: it joins the step of the next game state applied */
  addSkipped(type: 'update' | 'undo' | 'redo', info: string[], revision: number) {
    this.addLog(this.keyEntry(this.createLog(type, info, true), { revision: revision, skipped: true, reverts: revertsOf(info) }));
  }

  /**
   * A game state was applied: the changes from skipped game states it covers join the step of the newest undo snapshot,
   * as restoring that snapshot undoes them too. Without one they belong to no step.
   */
  attachSkipped(step: LogEntry | undefined) {
    let changed = false;
    this.log.forEach((entry) => {
      if (entry.skipped) {
        delete entry.skipped;
        if (step && step !== entry) {
          step.id = step.id || randomUUID();
          entry.step = step.id;
        }
        changed = true;
      }
    });
    if (changed) {
      this.historyVersion++;
      this.saveLog();
    }
  }

  /**
   * The server acknowledged own updates (`acked`, in order) with `message`: their entries get the server revision, the
   * game state's (for an undo or redo that changed nothing, the revert that did), and move to their place among the
   * others' changes logged meanwhile. The log is stored anew, as entries moved.
   */
  renumber(acked: { seq: number; entry?: unknown }[], message: any) {
    const ack = typeof message.ack === 'number' ? message.ack : undefined;
    if (!acked.length || ack === undefined) {
      return;
    }
    const highest = acked[acked.length - 1].seq;
    const handled = new Set<LogEntry>();
    const removed = new Set<LogEntry>();
    let start = -1;
    const resolved = (entry: LogEntry) => {
      const index = this.log.indexOf(entry);
      start = start === -1 ? index : Math.min(start, index);
      delete entry.pending;
      handled.add(entry);
    };
    acked.forEach((update) => {
      const known = update.entry as LogEntry | undefined;
      const entry =
        known && this.log.includes(known) ? known : this.log.find((logEntry) => logEntry.pending && logEntry.seq === update.seq);
      if (!entry || !entry.pending) {
        return;
      }
      const reply = update.seq === highest;
      const revert = (entry.type === 'undo' || entry.type === 'redo') && !!entry.reverts;
      const revision = ackedRevision(message, revert && reply);
      if (revision !== undefined) {
        entry.revision = revision;
      }
      if (revert && reply) {
        const reverts = revertsOf(message.undoinfo);
        if (reverts) {
          // as the server labelled it: the revisions it reverted
          entry.info = message.undoinfo.map((value: unknown) => '' + value);
          entry.reverts = reverts;
        } else if (!Array.isArray(message.undoinfo) && message.reverted) {
          // another player reverted them first: that revert is logged already, as theirs
          this.log
            .filter((logEntry) => logEntry !== entry && logEntry.mur && logEntry.server && logEntry.revision === entry.revision)
            .filter((logEntry) => logEntry.skipped || logEntry.step !== undefined)
            .forEach((logEntry) => removed.add(logEntry));
        }
      }
      resolved(entry);
    });
    // dropped from the updates kept for a resend without an ack of their own
    this.log.forEach((entry) => {
      if (entry.pending && entry.seq !== undefined && entry.seq <= ack && !handled.has(entry)) {
        resolved(entry);
      }
    });
    if (removed.size) {
      start = Math.min(start, ...[...removed].map((entry) => this.log.indexOf(entry)));
      this.log = this.log.filter((entry) => !removed.has(entry));
    }
    if (start === -1) {
      return;
    }
    sortLog(this.log, start);
    this.historyVersion++;
    this.saveLog();
  }

  /**
   * The steps undoing back to the undo snapshot at `index` reverts, newest first: for each, the server revisions of
   * its changes and the snapshots around it. Undefined if a revision isn't known: a change the server hasn't
   * acknowledged yet, or one logged without a merging server.
   */
  revertSteps(index: number, current: GameModel): RevertStep[] | undefined {
    const history = this.history();
    const undos = gameManager.stateManager.undos;
    const steps: RevertStep[] = [];
    for (let i = undos.length - 1; i >= index; i--) {
      const linked = history.undo[i];
      if (!linked || !linked.mur || linked.pending) {
        return undefined;
      }
      const entries = [
        linked,
        ...(linked.id === undefined ? [] : this.log.filter((entry) => entry.step === linked.id && entry.type !== 'rejected'))
      ];
      if (entries.some((entry) => entry.pending)) {
        return undefined;
      }
      steps.push({
        revisions: [...new Set(entries.map((entry) => entry.revision))].sort((a, b) => b - a),
        before: undos[i],
        after: i === undos.length - 1 ? current : undos[i + 1],
        old: this.mayBePruned(entries)
      });
    }
    return steps;
  }

  /** the steps a redo of `count` steps reverts: the own undos the redo snapshots came from, newest first */
  redoSteps(count: number, current: GameModel): RevertStep[] | undefined {
    const history = this.history();
    const redos = gameManager.stateManager.redos;
    const steps: RevertStep[] = [];
    for (let i = 0; i < count; i++) {
      const entry = history.redo[i];
      if (!entry || !entry.mur || entry.pending) {
        return undefined;
      }
      const position = redos.length - 1 - i;
      steps.push({
        revisions: [entry.revision],
        before: redos[position],
        after: i === 0 ? current : redos[position + 1],
        old: this.mayBePruned([entry])
      });
    }
    return steps;
  }

  /**
   * Whether the server may no longer hold the revisions of these entries: it keeps a few minutes and a few dozen
   * revisions, and nothing across a restart, which a reconnect may hide.
   */
  private mayBePruned(entries: LogEntry[]): boolean {
    const now = Date.now();
    const since = gameManager.serverSyncManager.murSince;
    return entries.some(
      (entry) =>
        (entry.timestamp || 0) < now - SERVER_HISTORY_AGE ||
        (entry.timestamp || 0) < since ||
        entry.revision <= this.game.revision - SERVER_HISTORY_DEPTH
    );
  }

  /**
   * Links the log to the undo/redo snapshots with a merging server: an undo snapshot to the entry of the change made
   * from it (`snapshot`), a redo snapshot to the own undo that pushed it (`redoSnapshot`), searching from the newest
   * entry down, so entries of an earlier game with the same revisions aren't linked.
   */
  private buildMurHistory(): HistoryInfo {
    const undos = gameManager.stateManager.undos;
    const redos = gameManager.stateManager.redos;
    const history: HistoryInfo = {
      undo: new Array(undos.length),
      redo: new Array(redos.length),
      links: new Map(),
      undone: this.undoneEntries()
    };
    let maxIndex = this.log.length - 1;
    for (let i = undos.length - 1; i >= 0; i--) {
      const revision = undos[i].revision || 0;
      for (let index = maxIndex; index >= 0; index--) {
        const entry = this.log[index];
        if (entry.mur && entry.snapshot === revision && entry.type !== 'rejected' && entry.type !== 'automatic') {
          history.undo[i] = entry;
          history.links.set(entry, { type: 'undo', index: i });
          maxIndex = index - 1;
          break;
        }
      }
    }
    let maxRedo = this.log.length - 1;
    for (let i = 0; i < redos.length; i++) {
      const revision = redos[redos.length - 1 - i].revision || 0;
      for (let index = maxRedo; index >= 0; index--) {
        const entry = this.log[index];
        if (entry.mur && entry.type === 'undo' && !entry.server && entry.redoSnapshot === revision) {
          history.redo[i] = entry;
          history.links.set(entry, { type: 'redo', index: i });
          maxRedo = index - 1;
          break;
        }
      }
    }
    return history;
  }

  /** clear the log, except entries describing an existing undo/redo snapshot */
  clearLog() {
    const links = this.history().links;
    this.log = this.log.filter((entry) => links.has(entry));
    this.historyVersion++;
    storageManager.writeArray('log', this.log).catch((error) => console.error('Failed to clear log:', error));
  }
}
