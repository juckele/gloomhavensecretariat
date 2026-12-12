import { randomUUID } from 'src/app/game/businesslogic/RandomManager';

/** the messages whose updates are numbered (`seq`) and name what they were built on (`builtOn`) */
export const SEQ_TYPES: string[] = ['game', 'game-undo', 'game-redo'];

/** unacknowledged updates kept for a resend, the oldest are dropped beyond this */
export const MAX_UNACKNOWLEDGED = 100;

const STORAGE_KEY = 'ghs-sync';
const UPDATE_KEY = 'ghs-sync-update-';

/** an update built on a server game state applied longer ago than this carries that game state (`base`) */
export const BASE_AGE = 2 * 60 * 1000;

/** the seqs dropped after a rejection that are remembered, to drop later updates built on them too */
const MAX_DROPPED = 100;

/** the fields of a numbered update, beside `type` */
export type SyncFields = { client: string; seq: number; builtOn?: string };

/**
 * Who made an update: the player on this device, an automatic change (`beforeAutomatic()`, such as the game clock or
 * removing dead standees) or a remote command from the server's REST API. Only a player's own rejected change gets a
 * notice, the others are only logged.
 */
export type UpdateOrigin = 'player' | 'automatic' | 'remote';

/**
 * What a rejection needs to know about an update: who made it and its label, kept from when it was made. `entry` and
 * `checkpoint` live in memory only, a reload loses them.
 */
export type UpdateMeta = {
  origin: UpdateOrigin;
  // the label the log uses (the log entry's info, sent as `undoinfo`)
  info?: string[];
  // the log entry of the change, turned into a rejected entry
  entry?: unknown;
  // the undo and redo stacks before the change, restored when it is rejected
  checkpoint?: { undos: unknown[]; redos: unknown[] };
};

/** an update dropped because the server rejected it, or one it was built on */
export type DroppedUpdate = { seq: number; type: string; meta: UpdateMeta };

type Unacknowledged = {
  seq: number;
  type: string;
  // the message as sent, a resend repeats it, with its base added if it has none
  message: string;
  // the connection it was sent on, -1 if it wasn't sent yet
  connection: number;
  builtOn: string | undefined;
  meta: UpdateMeta;
  // the game state `builtOn` names, for a resend after the server may have pruned it; in memory only
  base?: string;
  // the message carries `base` already
  withBase?: boolean;
};

type StoredUpdate = { seq: number; type: string; builtOn: string | undefined; origin: UpdateOrigin; info?: string[] };

type StoredSyncState = {
  client: string;
  target: string;
  seq: number;
  builtOn: string | undefined;
  lastMur: boolean | undefined;
  // seqs only, before rejections kept what made each update
  unacknowledged: (number | StoredUpdate)[];
};

export type SyncLocks = {
  request(name: string, options: { ifAvailable: boolean }, callback: (lock: unknown) => Promise<void> | void): Promise<unknown>;
};

function defaultStorage(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function defaultLocks(): SyncLocks | null {
  return (typeof navigator !== 'undefined' && (navigator as any).locks) || null;
}

/**
 * The client side of the multi-user sync fields (docs/multi-user-resilience.md): the client id, the numbering of
 * updates, what the next update is built on, and the updates the server hasn't acknowledged yet.
 *
 * The id belongs to the tab (session storage), not to the device: each tab has its own connection, game, undo
 * stack and numbering, and the server counts seqs per id. A reload keeps the id, the numbering and the
 * unacknowledged updates. A duplicated tab copies the session storage, so a tab whose id is already held by
 * another tab (web locks) takes a new one. Another server or game code starts a new id and numbering.
 */
export class SyncState {
  client: string = '';
  // the server and game code the id and numbering belong to
  target: string = '';
  // the last seq given out
  seq: number = 0;
  // what the next update is built on: `rev N` or `seq N`, unknown before the first server game state
  builtOn: string | undefined;
  unacknowledged: Unacknowledged[] = [];
  // the reply to `request-game` on the current connection said the server merges
  mur: boolean = false;
  // the same for the last connection that got its reply, undefined if none did
  lastMur: boolean | undefined;
  // the current connection's reply to `request-game` hasn't arrived yet
  awaitingGame: boolean = false;
  private connection: number = 0;
  private releaseLock: (() => void) | undefined;
  // the last server game state applied, serialized, and when, while updates are kept for a resend
  private appliedGame: string | undefined;
  private appliedAt: number = 0;
  // seqs dropped after a rejection: an update built on one of them is dropped too
  private dropped: Set<number> = new Set();

  constructor(
    private storage: Storage | null = defaultStorage(),
    private locks: SyncLocks | null = defaultLocks()
  ) {
    this.load();
    this.claim();
  }

  /** the server and game code the next message goes to, another one starts a new id and numbering */
  use(target: string) {
    if (!this.client || target !== this.target) {
      this.reset(target);
    }
  }

  /** a connection opened, its reply to `request-game` decides whether the server merges */
  connected() {
    this.connection++;
    this.mur = false;
    this.awaitingGame = true;
  }

  /** the reply to `request-game`: without the capability flag the client behaves as before multi-user sync */
  answered(message: { mur?: unknown; ack?: unknown }) {
    this.awaitingGame = false;
    this.mur = typeof message.mur === 'number' && message.mur >= 1 && typeof message.ack === 'number';
    this.lastMur = this.mur;
    if (!this.mur) {
      this.drop(this.unacknowledged.length);
    } else if (message.ack === 0 && this.seq > 0 && !this.unacknowledged.length) {
      // the server lost its record of this id (a restart, or a long absence) and would reject the next update as
      // not confirmed, though nothing is waiting for a resend: a new id and numbering
      this.reset(this.target);
    }
    this.save();
  }

  /**
   * Whether updates are kept for a resend: when the server merges, and also while that isn't known yet, offline
   * after a connection to a merging server or before the reply on an open connection.
   */
  queueing(open: boolean): boolean {
    return this.lastMur === true || (open && this.lastMur === undefined);
  }

  /**
   * Numbers the next update and builds its message, kept until acknowledged where needed.
   * Undefined if the update would neither be sent nor kept.
   */
  numberUpdate(
    open: boolean,
    build: (fields: SyncFields & { base?: unknown }) => string,
    type: string = 'game',
    meta: UpdateMeta = { origin: 'player' }
  ): string | undefined {
    const queueing = this.queueing(open);
    if (!open && !queueing) {
      return undefined;
    }
    this.seq++;
    const fields: SyncFields & { base?: unknown } = { client: this.client, seq: this.seq };
    if (this.builtOn) {
      fields.builtOn = this.builtOn;
    }
    // the server keeps its game states for a few minutes, an update built on an older one carries it
    const base = this.builtOn && this.builtOn.startsWith('rev ') ? this.appliedGame : undefined;
    const withBase = !!base && open && Date.now() - this.appliedAt > BASE_AGE;
    if (withBase) {
      fields.base = JSON.parse(base!);
    }
    const message = build(fields);
    if (queueing) {
      this.unacknowledged.push({
        seq: this.seq,
        type: type,
        message: message,
        connection: open ? this.connection : -1,
        builtOn: this.builtOn,
        meta: meta,
        base: base,
        withBase: withBase
      });
      this.write(UPDATE_KEY + this.seq, message);
      if (this.unacknowledged.length > MAX_UNACKNOWLEDGED) {
        this.drop(this.unacknowledged.length - MAX_UNACKNOWLEDGED);
      }
    }
    // the next update is built on this one
    this.builtOn = 'seq ' + this.seq;
    this.save();
    return message;
  }

  /**
   * A server game state was applied, the next update is built on it. With updates kept for a resend, the game state
   * (serialized, see `serialize()`) is kept too, as the base of the next update for a server that pruned it.
   */
  applied(revision: number, game: string | undefined = undefined) {
    this.builtOn = 'rev ' + (revision || 0);
    this.appliedGame = game;
    this.appliedAt = Date.now();
    this.save();
  }

  /** a game state about to be applied, serialized as a base for `applied()`, undefined while nothing is kept for a resend */
  serialize(game: unknown): string | undefined {
    return this.queueing(true) ? JSON.stringify(game) : undefined;
  }

  /** the kept updates `ack` acknowledges, in order, before `acknowledge()` drops them */
  acknowledging(ack: unknown): { seq: number; type: string; info?: string[]; entry?: unknown }[] {
    if (typeof ack !== 'number') {
      return [];
    }
    return this.unacknowledged
      .filter((update) => update.seq <= ack)
      .map((update) => ({ seq: update.seq, type: update.type, info: update.meta.info, entry: update.meta.entry }));
  }

  /** the server has handled every update up to `ack` */
  acknowledge(ack: unknown) {
    if (typeof ack !== 'number') {
      return;
    }
    const count = this.unacknowledged.findIndex((update) => update.seq > ack);
    const acknowledged = count === -1 ? this.unacknowledged.length : count;
    if (acknowledged > 0) {
      const last = this.unacknowledged[acknowledged - 1];
      const next = this.unacknowledged[acknowledged];
      // the server stored the acknowledged update as the base of the next, for a resend it keeps it as its base
      if (next && next.builtOn === 'seq ' + last.seq && !next.base) {
        next.base = payloadOf(last.message);
      }
      this.drop(acknowledged);
      this.save();
    }
  }

  /**
   * The server rejected update `seq`: drops it, and every kept update built on it or on an update dropped before, so
   * none is resent. Returns them in order, the rejected update first if it was still kept.
   */
  reject(seq: unknown): DroppedUpdate[] {
    if (typeof seq !== 'number') {
      return [];
    }
    const dropped: DroppedUpdate[] = [];
    const remember = (number: number) => {
      this.dropped.add(number);
      if (this.dropped.size > MAX_DROPPED) {
        this.dropped.delete(this.dropped.values().next().value!);
      }
    };
    remember(seq);
    this.unacknowledged = this.unacknowledged.filter((update) => {
      const builtOnDropped = !!update.builtOn && update.builtOn.startsWith('seq ') && this.dropped.has(+update.builtOn.substring(4));
      if (update.seq !== seq && !builtOnDropped) {
        return true;
      }
      remember(update.seq);
      dropped.push({ seq: update.seq, type: update.type, meta: update.meta });
      this.remove(UPDATE_KEY + update.seq);
      return false;
    });
    this.save();
    return dropped;
  }

  /** a game state that doesn't account for all updates sent, only skipped when the server merges */
  behind(ack: unknown): boolean {
    return this.mur && typeof ack === 'number' && this.unacknowledged.some((update) => update.seq > ack);
  }

  /**
   * The unacknowledged updates not sent on the current connection, in order, now counted as sent on it. Each carries
   * the game state it was built on if that is known, the server may have pruned it meanwhile.
   */
  resend(): string[] {
    if (!this.mur) {
      return [];
    }
    const resend = this.unacknowledged.filter((update) => update.connection !== this.connection);
    resend.forEach((update) => (update.connection = this.connection));
    return resend.map((update) =>
      update.base && !update.withBase && update.message.endsWith('}')
        ? // the message is a JSON object: the base goes in beside the other fields
          update.message.substring(0, update.message.length - 1) + ',"base":' + update.base + '}'
        : update.message
    );
  }

  /** a new id and numbering, `target` changes for another server or game code, a duplicated tab keeps it */
  private reset(target: string) {
    const sameTarget = target === this.target;
    this.drop(this.unacknowledged.length);
    this.dropped.clear();
    this.client = randomUUID();
    this.target = target;
    this.seq = 0;
    // a server revision is still a valid base for the same game, an update of the previous id is not
    this.builtOn = sameTarget && this.builtOn && this.builtOn.startsWith('rev ') ? this.builtOn : undefined;
    if (!sameTarget) {
      this.lastMur = undefined;
    }
    this.save();
    this.claim();
  }

  /** holds a lock on the id while the tab lives, a duplicated tab finds it held and takes a new id */
  private claim() {
    if (!this.locks || !this.client) {
      return;
    }
    if (this.releaseLock) {
      this.releaseLock();
      this.releaseLock = undefined;
    }
    const client = this.client;
    this.locks
      .request('ghs-sync-client-' + client, { ifAvailable: true }, (lock) => {
        if (this.client !== client) {
          return;
        }
        if (!lock) {
          console.info('Another tab uses this sync client id, taking a new one');
          this.reset(this.target);
          return;
        }
        return new Promise<void>((resolve) => (this.releaseLock = resolve));
      })
      .catch(() => undefined);
  }

  private drop(count: number) {
    this.unacknowledged.splice(0, count).forEach((update) => this.remove(UPDATE_KEY + update.seq));
  }

  private load() {
    try {
      const stored: StoredSyncState | undefined = JSON.parse((this.storage && this.storage.getItem(STORAGE_KEY)) || 'null') || undefined;
      if (!stored || typeof stored.client !== 'string' || !stored.client) {
        return;
      }
      this.client = stored.client;
      this.target = stored.target || '';
      this.seq = stored.seq || 0;
      this.builtOn = stored.builtOn;
      this.lastMur = stored.lastMur;
      (stored.unacknowledged || []).forEach((entry) => {
        const update: StoredUpdate = typeof entry === 'number' ? { seq: entry, type: 'game', builtOn: undefined, origin: 'player' } : entry;
        const message = this.storage!.getItem(UPDATE_KEY + update.seq);
        if (message) {
          this.unacknowledged.push({
            seq: update.seq,
            type: update.type,
            message: message,
            connection: -1,
            builtOn: update.builtOn,
            meta: { origin: update.origin, info: update.info }
          });
        }
      });
    } catch (error) {
      console.warn('Could not read the sync state', error);
    }
  }

  private save() {
    const stored: StoredSyncState = {
      client: this.client,
      target: this.target,
      seq: this.seq,
      builtOn: this.builtOn,
      lastMur: this.lastMur,
      unacknowledged: this.unacknowledged.map((update) => ({
        seq: update.seq,
        type: update.type,
        builtOn: update.builtOn,
        origin: update.meta.origin,
        info: update.meta.info
      }))
    };
    this.write(STORAGE_KEY, JSON.stringify(stored));
  }

  private write(key: string, value: string) {
    try {
      this.storage?.setItem(key, value);
    } catch (error) {
      // full or unavailable: the state still holds in memory, a reload loses it
      console.warn('Could not store the sync state', error);
    }
  }

  private remove(key: string) {
    try {
      this.storage?.removeItem(key);
    } catch {
      // nothing stored
    }
  }
}

/** the game state of a sent update, serialized, undefined if it can't be read */
function payloadOf(message: string): string | undefined {
  try {
    const payload = JSON.parse(message).payload;
    return payload ? JSON.stringify(payload) : undefined;
  } catch {
    return undefined;
  }
}
