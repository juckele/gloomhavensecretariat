import { BASE_AGE, MAX_UNACKNOWLEDGED, SyncFields, SyncLocks, SyncState, UpdateMeta } from 'src/app/game/businesslogic/SyncState';

class MemoryStorage implements Storage {
  private items = new Map<string, string>();
  get length(): number {
    return this.items.size;
  }
  clear() {
    this.items.clear();
  }
  getItem(key: string): string | null {
    return this.items.has(key) ? this.items.get(key)! : null;
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
  keys(): string[] {
    return [...this.items.keys()];
  }
}

const TARGET = 'ws://localhost:8080 code';

// builds the message like the server sync does, the fields beside the type
function update(
  state: SyncState,
  open: boolean = true,
  meta: UpdateMeta = { origin: 'player' },
  payload: any = undefined
): (SyncFields & { base?: any }) | undefined {
  const message = state.numberUpdate(open, (fields) => JSON.stringify({ type: 'game', payload, ...fields }), 'game', meta);
  return message ? JSON.parse(message) : undefined;
}

function seqs(messages: string[]): number[] {
  return messages.map((message) => JSON.parse(message).seq);
}

function merging(state: SyncState, ack: number = 0) {
  state.connected();
  state.answered({ mur: 1, ack: ack });
}

describe('SyncState', () => {
  let storage: MemoryStorage;
  let state: SyncState;

  beforeEach(() => {
    storage = new MemoryStorage();
    state = new SyncState(storage, null);
    state.use(TARGET);
  });

  describe('client id', () => {
    it('makes an id and keeps it for the same server and game code', () => {
      const client = state.client;
      expect(client).toMatch(/^[0-9a-f-]{36}$/);
      state.use(TARGET);
      expect(state.client).toBe(client);
    });

    it('keeps the id, numbering and base after a reload of the tab', () => {
      merging(state);
      update(state);
      state.applied(7);
      update(state);
      const reloaded = new SyncState(storage, null);
      reloaded.use(TARGET);
      expect(reloaded.client).toBe(state.client);
      expect(reloaded.seq).toBe(2);
      expect(reloaded.builtOn).toBe('seq 2');
      expect(reloaded.lastMur).toBe(true);
      expect(reloaded.unacknowledged.map((entry) => entry.seq)).toEqual([1, 2]);
    });

    it('starts a new id and numbering for another game code', () => {
      merging(state);
      update(state);
      const client = state.client;
      state.use('ws://localhost:8080 other');
      expect(state.client).not.toBe(client);
      expect(state.seq).toBe(0);
      expect(state.builtOn).toBeUndefined();
      expect(state.unacknowledged).toEqual([]);
      expect(state.lastMur).toBeUndefined();
      expect(storage.keys().filter((key) => key.startsWith('ghs-sync-update-'))).toEqual([]);
    });

    it('takes a new id in a duplicated tab, whose id another tab holds', async () => {
      const held = new Set<string>();
      const locks: SyncLocks = {
        request: async (name, _options, callback) => {
          if (held.has(name)) {
            return callback(null);
          }
          held.add(name);
          return callback({});
        }
      };
      const first = new SyncState(storage, locks);
      first.use(TARGET);
      first.connected();
      first.answered({ mur: 1, ack: 0 });
      update(first);
      first.applied(4);

      // a duplicated tab starts with a copy of the session storage
      const copy = new MemoryStorage();
      storage.keys().forEach((key) => copy.setItem(key, storage.getItem(key)!));
      const duplicate = new SyncState(copy, locks);
      await Promise.resolve();
      expect(duplicate.client).not.toBe(first.client);
      expect(duplicate.seq).toBe(0);
      expect(duplicate.unacknowledged).toEqual([]);
      // the server revision is still a base for the same game
      expect(duplicate.builtOn).toBe('rev 4');
      expect(held.has('ghs-sync-client-' + duplicate.client)).toBe(true);
    });
  });

  describe('seq', () => {
    it('numbers updates 1, 2, 3 for each client', () => {
      expect([update(state)!.seq, update(state)!.seq, update(state)!.seq]).toEqual([1, 2, 3]);
      expect(update(state)!.client).toBe(state.client);
    });

    it('keeps counting across reconnects', () => {
      merging(state);
      update(state);
      update(state);
      state.connected();
      state.answered({ mur: 1, ack: 2 });
      expect(update(state)!.seq).toBe(3);
    });

    it('numbers nothing that is neither sent nor kept', () => {
      state.connected();
      state.answered({});
      expect(update(state, false)).toBeUndefined();
      expect(state.seq).toBe(0);
    });
  });

  describe('builtOn', () => {
    it('is unknown before the first server game state', () => {
      expect(update(state)!.builtOn).toBeUndefined();
    });

    it('names the last server revision applied', () => {
      state.applied(9);
      expect(update(state)!.builtOn).toBe('rev 9');
    });

    it("names the client's own update after sending one", () => {
      state.applied(6);
      expect(update(state)!.builtOn).toBe('rev 6');
      expect(update(state)!.builtOn).toBe('seq 1');
      expect(update(state)!.builtOn).toBe('seq 2');
      state.applied(9);
      expect(update(state)!.builtOn).toBe('rev 9');
    });

    it('is not changed by a skipped game state', () => {
      merging(state);
      state.applied(6);
      update(state);
      expect(state.behind(0)).toBe(true);
      expect(update(state)!.builtOn).toBe('seq 1');
    });
  });

  describe('game states behind', () => {
    it('are skipped when the ack is below the last update sent', () => {
      merging(state);
      update(state);
      update(state);
      state.acknowledge(0);
      expect(state.behind(0)).toBe(true);
      state.acknowledge(1);
      expect(state.behind(1)).toBe(true);
      state.acknowledge(2);
      expect(state.behind(2)).toBe(false);
    });

    it('are not skipped without unacknowledged updates, after the server lost its record', () => {
      merging(state, 0);
      update(state);
      state.acknowledge(1);
      // the server restarted
      merging(state, 0);
      expect(state.behind(0)).toBe(false);
    });

    it('are applied without the capability flag', () => {
      state.connected();
      state.answered({ ack: 0 });
      update(state);
      expect(state.behind(0)).toBe(false);
    });

    it('are applied while the reply to request-game is pending', () => {
      merging(state);
      update(state);
      state.connected();
      expect(state.behind(0)).toBe(false);
    });

    it('are applied without an ack', () => {
      merging(state);
      update(state);
      expect(state.behind(undefined)).toBe(false);
    });

    it('need an ack beside the capability flag', () => {
      state.connected();
      state.answered({ mur: 1 });
      expect(state.mur).toBe(false);
    });
  });

  describe('resend', () => {
    it('resends the unacknowledged updates of an earlier connection in order, exactly as sent', () => {
      merging(state);
      const sent = [update(state), update(state), update(state)].map((fields) => JSON.stringify({ type: 'game', ...fields }));
      state.connected();
      state.acknowledge(1);
      state.answered({ mur: 1, ack: 1 });
      expect(state.resend()).toEqual(sent.slice(1));
    });

    it('resends each update once per connection', () => {
      merging(state);
      update(state);
      state.connected();
      state.answered({ mur: 1, ack: 0 });
      expect(seqs(state.resend())).toEqual([1]);
      expect(seqs(state.resend())).toEqual([]);
      state.connected();
      state.answered({ mur: 1, ack: 0 });
      expect(seqs(state.resend())).toEqual([1]);
    });

    it('does not resend an update sent on the current connection before its reply', () => {
      merging(state);
      update(state);
      state.connected();
      update(state);
      state.answered({ mur: 1, ack: 0 });
      expect(seqs(state.resend())).toEqual([1]);
    });

    it('keeps offline updates after a connection to a merging server', () => {
      merging(state);
      update(state);
      const offline = update(state, false)!;
      expect(offline).toMatchObject({ seq: 2, builtOn: 'seq 1' });
      state.connected();
      state.acknowledge(1);
      state.answered({ mur: 1, ack: 1 });
      expect(seqs(state.resend())).toEqual([2]);
    });

    it('keeps nothing offline before any reply or after a server without the flag', () => {
      expect(update(state, false)).toBeUndefined();
      state.connected();
      state.answered({ ack: 0 });
      expect(update(state, false)).toBeUndefined();
      expect(update(state)).toBeDefined();
      expect(state.unacknowledged).toEqual([]);
    });

    it('resends nothing and drops what it kept without the capability flag', () => {
      merging(state);
      update(state);
      state.connected();
      update(state);
      state.answered({ ack: 0 });
      expect(state.resend()).toEqual([]);
      expect(state.unacknowledged).toEqual([]);
    });

    it('drops acknowledged updates', () => {
      merging(state);
      update(state);
      update(state);
      update(state);
      state.acknowledge(2);
      expect(state.unacknowledged.map((entry) => entry.seq)).toEqual([3]);
      expect(storage.keys().filter((key) => key.startsWith('ghs-sync-update-'))).toEqual(['ghs-sync-update-3']);
      state.acknowledge('2');
      expect(state.unacknowledged.length).toBe(1);
    });

    it('keeps at most the newest unacknowledged updates', () => {
      merging(state);
      for (let i = 0; i < MAX_UNACKNOWLEDGED + 5; i++) {
        update(state, false);
      }
      expect(state.unacknowledged.length).toBe(MAX_UNACKNOWLEDGED);
      expect(state.unacknowledged[0].seq).toBe(6);
    });
  });
  describe('rejections', () => {
    it('drops the rejected update and every update built on it, and never resends them', () => {
      merging(state);
      state.applied(5);
      update(state, true, { origin: 'player', info: ['a'] });
      update(state, true, { origin: 'automatic', info: ['b'] });
      update(state, true, { origin: 'remote', info: ['c'] });
      const dropped = state.reject(1);
      expect(dropped.map((entry) => entry.seq)).toEqual([1, 2, 3]);
      expect(dropped.map((entry) => entry.meta)).toEqual([
        { origin: 'player', info: ['a'] },
        { origin: 'automatic', info: ['b'] },
        { origin: 'remote', info: ['c'] }
      ]);
      expect(state.unacknowledged).toEqual([]);
      expect(storage.keys().filter((key) => key.startsWith('ghs-sync-update-'))).toEqual([]);
      state.connected();
      state.answered({ mur: 1, ack: 0 });
      expect(state.resend()).toEqual([]);
    });

    it('keeps the updates before it and those not built on it', () => {
      merging(state);
      update(state);
      update(state);
      state.applied(9);
      update(state);
      expect(state.reject(2).map((entry) => entry.seq)).toEqual([2]);
      expect(state.unacknowledged.map((entry) => entry.seq)).toEqual([1, 3]);
    });

    it('drops an update built on one dropped before, when a later rejection comes', () => {
      merging(state);
      update(state);
      update(state);
      expect(state.reject(1).map((entry) => entry.seq)).toEqual([1, 2]);
      // made before the game state that follows the rejection arrived, so built on the dropped seq 2
      expect(update(state)!.builtOn).toBe('seq 2');
      // the server rejects seq 2 as built on the rejected seq 1
      expect(state.reject(2).map((entry) => entry.seq)).toEqual([3]);
      expect(state.reject(3)).toEqual([]);
      expect(state.unacknowledged).toEqual([]);
    });

    it("drops nothing for an update it doesn't know", () => {
      merging(state);
      update(state);
      expect(state.reject(7)).toEqual([]);
      expect(state.reject(undefined)).toEqual([]);
      expect(state.unacknowledged.map((entry) => entry.seq)).toEqual([1]);
    });

    it('builds on the game state that follows a rejection', () => {
      merging(state);
      update(state);
      state.reject(1);
      state.acknowledge(1);
      state.applied(6);
      expect(update(state)!.builtOn).toBe('rev 6');
    });

    it('keeps who made each update and its label across a reload', () => {
      merging(state);
      update(state, true, {
        origin: 'automatic',
        info: ['gameClock.automaticGameClockOut'],
        entry: {},
        checkpoint: { undos: [], redos: [] }
      });
      const reloaded = new SyncState(storage, null);
      reloaded.use(TARGET);
      expect(reloaded.reject(1)).toEqual([
        { seq: 1, type: 'game', meta: { origin: 'automatic', info: ['gameClock.automaticGameClockOut'] } }
      ]);
    });
  });

  describe('a server that lost its record', () => {
    it('starts a new id and numbering when nothing waits for a resend', () => {
      merging(state);
      update(state);
      state.acknowledge(1);
      const client = state.client;
      // the server restarted: it acknowledges nothing of this id
      merging(state, 0);
      expect(state.client).not.toBe(client);
      expect(state.seq).toBe(0);
      expect(update(state)!.seq).toBe(1);
    });

    it('keeps the id while updates wait for a resend, the server answers them as not confirmed', () => {
      merging(state);
      update(state);
      update(state);
      state.acknowledge(1);
      const client = state.client;
      merging(state, 0);
      expect(state.client).toBe(client);
      expect(seqs(state.resend())).toEqual([2]);
    });

    it('keeps the id of a new client', () => {
      const client = state.client;
      merging(state, 0);
      expect(state.client).toBe(client);
    });
  });

  describe('base', () => {
    const game = (revision: number) => JSON.stringify({ revision: revision });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('resends an update with the server game state it was built on', () => {
      merging(state);
      state.applied(5, game(5));
      const sent = update(state, true, undefined, { revision: 6 })!;
      expect(sent.base).toBeUndefined();
      state.connected();
      state.answered({ mur: 1, ack: 0 });
      const [resent] = state.resend().map((message) => JSON.parse(message));
      expect(resent).toEqual({ ...sent, base: { revision: 5 } });
    });

    it('resends an update built on an acknowledged one with that one as its base', () => {
      merging(state);
      update(state, true, undefined, { revision: 6 });
      update(state, true, undefined, { revision: 7 });
      update(state, true, undefined, { revision: 8 });
      state.connected();
      state.acknowledge(1);
      state.answered({ mur: 1, ack: 1 });
      const resent = state.resend().map((message) => JSON.parse(message));
      expect(resent.map((message) => message.seq)).toEqual([2, 3]);
      expect(resent[0].base).toEqual({ revision: 6 });
      // the server gets seq 2 first and keeps it
      expect(resent[1].base).toBeUndefined();
    });

    it('sends the base with an update built on a game state applied long ago', () => {
      merging(state);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      state.applied(5, game(5));
      expect(update(state)!.base).toBeUndefined();
      state.applied(6, game(6));
      clock.mockReturnValue(now + BASE_AGE + 1);
      const sent = update(state)!;
      expect(sent).toMatchObject({ builtOn: 'rev 6', base: { revision: 6 } });
      // not twice in a resend
      state.connected();
      state.acknowledge(1);
      state.answered({ mur: 1, ack: 1 });
      expect(state.resend().map((message) => JSON.parse(message))).toEqual([sent]);
    });

    it('keeps no game state while nothing is kept for a resend', () => {
      state.connected();
      state.answered({ ack: 0 });
      expect(state.serialize({ revision: 5 })).toBeUndefined();
      merging(state);
      expect(state.serialize({ revision: 5 })).toBe(game(5));
    });
  });
});
