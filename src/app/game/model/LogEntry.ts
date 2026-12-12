export type LogEntryType = 'update' | 'undo' | 'redo' | 'automatic' | 'rejected';

/**
 * A single entry of the game log. Unlike undo/redo snapshots it never contains game state, so the log can be much longer than the undo history.
 *
 * Entries are bound to the effective game revision (`revision - revisionOffset`), which is also carried by every undo/redo snapshot:
 * - `update`: a change of the game. `revision` is the effective revision of the state *before* the change, i.e. the revision of the undo snapshot taken for it.
 * - `undo`/`redo`: an undo/redo of `length` steps from effective revision `revision` to effective revision `target`. `info` is the info of the (last) affected change.
 * - `automatic`: a change done automatically in background (e.g. auto. clock out). It has no undo snapshot, keeps the redo history and does not change the effective revision.
 * - `rejected`: a change of this client that a merging server rejected (docs/multi-user-resilience.md). The change's own entry turns into it,
 *   keeping its `info`, revision and time, with the type it had in `rejectedType`. It has no undo snapshot and can't be undone.
 *
 * With a merging server (`mur`, docs/multi-user-resilience.md, "Log view and undo") entries are keyed by server revision instead, so every
 * device numbers a change the same: `revision` is the server revision of the change, the game state after it. An own change is `pending`
 * until the server's `ack` names its revision, keyed by its `seq` meanwhile, with the revision it would get without other changes. An undo
 * snapshot is linked by `snapshot`, its revision, to the entry of the change made from it; changes from game states that were skipped
 * (`skipped`) join the step of the next game state applied, as its undo snapshot covers them too: their `step` is the `id` of that step's entry. An undo or redo is a change
 * of its own, it names the revisions it `reverts`; an own undo is linked to the redo snapshot it pushed by `redoSnapshot`.
 */
export class LogEntry {
  type: LogEntryType;
  revision: number;
  info: string[];
  timestamp: number | undefined;
  // undo/redo only
  target: number | undefined;
  length: number | undefined;
  // active party (campaign) and edition when the entry was created
  party: number | undefined;
  edition: string | undefined;
  // received from another client via server sync
  server: boolean;
  // rejected only: the server's reason (e.g. `collision`, `not-confirmed`), the collision groups and the type the entry had
  reason?: string;
  groups?: string[];
  rejectedType?: LogEntryType;
  // keyed by server revision (with a merging server), see above
  mur?: boolean;
  seq?: number;
  pending?: boolean;
  snapshot?: number;
  skipped?: boolean;
  id?: string;
  step?: string;
  redoSnapshot?: number;
  reverts?: number[];

  constructor(
    type: LogEntryType,
    revision: number,
    info: string[],
    timestamp: number | undefined = Date.now(),
    party: number | undefined = undefined,
    edition: string | undefined = undefined,
    server: boolean = false,
    target: number | undefined = undefined,
    length: number | undefined = undefined
  ) {
    this.type = type;
    this.revision = revision;
    this.info = info;
    this.timestamp = timestamp;
    this.party = party;
    this.edition = edition;
    this.server = server;
    this.target = target;
    this.length = length;
  }
}

/** effective revision of a game (model): the position in the linear undo/redo history */
export function effectiveRevision(model: { revision: number; revisionOffset: number } | undefined): number {
  return (model && (model.revision || 0) - (model.revisionOffset || 0)) || 0;
}
