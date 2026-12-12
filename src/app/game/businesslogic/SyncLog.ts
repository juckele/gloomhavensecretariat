import { GameModel } from 'src/app/game/model/Game';
import { LogEntry } from 'src/app/game/model/LogEntry';

/*
 * The log and undo keyed by server revision, with a merging server (docs/multi-user-resilience.md, "Log view and undo"):
 * the parts that need no managers, so they can be tested on their own.
 */

/** the labels (`state.info.*`) of an undo or redo by revision: `['undo', '42']`, `['undo', '44', '43']`, `['redo', '45']` */
export const REVERT_LABELS: string[] = ['undo', 'redo'];

/** the labels of an undo or redo whose revisions aren't known (yet), e.g. of a change the server hasn't acknowledged */
export const REVERT_CHANGE_LABELS: string[] = ['undoChange', 'redoChange'];

/** the server keeps this many revisions (64 by default), an undo of an older one sends the client's own snapshots */
export const SERVER_HISTORY_DEPTH = 48;

/** the server keeps its revisions for 5 minutes by default, an undo of an older one sends the client's own snapshots */
export const SERVER_HISTORY_AGE = 2 * 60 * 1000;

/** the most the snapshots of one undo may take serialized, the server takes messages of up to 1 MB */
export const MAX_SNAPSHOTS_SIZE = 600 * 1000;

/** the log's label of a change, without the `serverSync` of a remote one */
function ownInfo(info: string[] | undefined): string[] {
  return info && info[0] === 'serverSync' ? info.slice(1) : info || [];
}

/** the revisions an undo or redo label names, undefined for any other label */
export function revertsOf(info: string[] | undefined): number[] | undefined {
  const own = ownInfo(info);
  if (!REVERT_LABELS.includes(own[0]) || own.length < 2) {
    return undefined;
  }
  const revisions = own.slice(1).map((value) => Number(value));
  return revisions.every((revision) => Number.isInteger(revision) && revision > 0) ? revisions : undefined;
}

/** whether a label names an undo or redo, by revision or not */
export function isRevertInfo(info: string[] | undefined): boolean {
  const own = ownInfo(info);
  return REVERT_LABELS.includes(own[0]) || REVERT_CHANGE_LABELS.includes(own[0]);
}

/** the label of an undo or redo for `state.info.undo` ("Undo #{0}"), several revisions in one argument: `['undo', '44, #43']` */
export function revertDisplayInfo(info: string[]): string[] {
  const serverSync = info[0] === 'serverSync';
  const own = serverSync ? info.slice(1) : info;
  if (!REVERT_LABELS.includes(own[0]) || own.length <= 2) {
    return info;
  }
  const display = [own[0], own.slice(1).join(', #')];
  return serverSync ? ['serverSync', ...display] : display;
}

/** the label of an undo or redo of the given revisions, newest first */
export function revertInfo(type: 'undo' | 'redo', revisions: number[] | undefined): string[] {
  return revisions && revisions.length ? [type, ...revisions.map((revision) => '' + revision)] : [type + 'Change'];
}

/**
 * The server revision of an own change that a game state acknowledges: the game state's revision. An undo or redo by
 * revision that changed nothing, as another player reverted the same revisions first, got the current game state:
 * it is the revert that did it, named in `reverted`.
 */
export function ackedRevision(message: any, revert: boolean): number | undefined {
  const payload = message && message.type === 'game' ? message.payload : undefined;
  const revision = payload && typeof payload.revision === 'number' ? payload.revision : undefined;
  if (revert && message.reverted && typeof message.reverted === 'object' && !Array.isArray(message.undoinfo)) {
    const reverts = Object.values(message.reverted).filter((value): value is number => typeof value === 'number');
    if (reverts.length) {
      return Math.max(...reverts);
    }
  }
  return revision;
}

/** where an entry sorts with a merging server: by server revision, a pending own change after every confirmed one */
function sortKey(entry: LogEntry): number {
  return entry.pending ? Number.POSITIVE_INFINITY : entry.revision;
}

/**
 * Sorts the log from `start` on by server revision, in place, keeping the order of entries with the same key. Every
 * entry from `start` on was logged after an own change that was pending there, so they belong to the same game: an
 * own change the server stored under a later revision than it was logged with moves past the others' changes logged
 * meanwhile. Returns whether the order changed.
 */
export function sortLog(log: LogEntry[], start: number): boolean {
  if (start < 0 || start >= log.length - 1) {
    return false;
  }
  const tail = log.slice(start);
  const sorted = tail
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => sortKey(a.entry) - sortKey(b.entry) || a.index - b.index)
    .map((item) => item.entry);
  if (sorted.every((entry, index) => entry === tail[index])) {
    return false;
  }
  log.splice(start, sorted.length, ...sorted);
  return true;
}

/**
 * One step of an undo or redo: the server revisions it reverts and the client's own game states before and after it.
 * `old` if the server may have pruned its revisions, so the request carries the game states.
 */
export type RevertStep = { revisions: number[]; before: GameModel; after: GameModel; old: boolean };

export type RevertSnapshot = { revision: number; before: unknown; after: unknown };

/**
 * The fields of an undo or redo by revision (`game-undo`, `game-redo`): `revert`, every revision, newest first, and the
 * client's own game states around the steps whose revisions the server may have pruned (`snapshots`), the newest first,
 * as many as fit. A step that covers several revisions (changes from skipped game states) goes as one change, under its
 * newest revision; the others get empty game states, which change nothing but mark them reverted on the server.
 */
export function revertFields(steps: RevertStep[], budget: number = MAX_SNAPSHOTS_SIZE): { revert: number[]; snapshots?: RevertSnapshot[] } {
  const revert = [...new Set(steps.flatMap((step) => step.revisions))].sort((a, b) => b - a);
  const snapshots: RevertSnapshot[] = [];
  let size = 0;
  for (const step of steps) {
    if (!step.old || !step.revisions.length) {
      continue;
    }
    const newest = Math.max(...step.revisions);
    const stepSize = JSON.stringify(step.before).length + JSON.stringify(step.after).length;
    if (size + stepSize > budget) {
      break;
    }
    size += stepSize;
    snapshots.push({ revision: newest, before: step.before, after: step.after });
    step.revisions
      .filter((revision) => revision !== newest)
      .forEach((revision) => snapshots.push({ revision: revision, before: {}, after: {} }));
  }
  return snapshots.length ? { revert, snapshots } : { revert };
}
