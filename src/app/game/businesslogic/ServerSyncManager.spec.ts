import { commandManager, gameManager, settingsManager, storageManager } from 'src/app/game/businesslogic/Managers';
import { SyncState, UpdateMeta } from 'src/app/game/businesslogic/SyncState';
import { DATA_VERSION } from 'src/app/game/model/DataVersion';
import { Game, GameModel } from 'src/app/game/model/Game';
import { Permissions } from 'src/app/game/model/Permissions';

function legacyGameModel(): any {
  const model: any = JSON.parse(JSON.stringify(new Game().toModel()));
  delete model.version;
  model.revision = 5;
  model.lootDeckEnhancements = [{ type: 'metal', cardId: 1408, value4P: 1, value3P: 2, value2P: 2 }];
  return model;
}

function messageEvent(message: any): any {
  return { data: JSON.stringify(message) };
}

describe('ServerSyncManager', () => {
  const serverSyncManager = gameManager.serverSyncManager;
  let fromModel: any;

  beforeEach(() => {
    vi.spyOn(storageManager, 'writeGameModel').mockResolvedValue(undefined);
    vi.spyOn(storageManager, 'writeArray').mockResolvedValue(undefined);
    vi.spyOn(storageManager, 'addBackup').mockImplementation(() => undefined as any);
    vi.spyOn(gameManager, 'triggerUiChange').mockImplementation(() => undefined);
    fromModel = vi.spyOn(gameManager.game, 'fromModel').mockImplementation(() => undefined);
    gameManager.game.revision = 0;
    gameManager.game.revisionOffset = 0;
    gameManager.stateManager.undos = [];
    gameManager.stateManager.redos = [];
    gameManager.stateManager.permissions = undefined;
    serverSyncManager.automaticTheme = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    gameManager.stateManager.permissions = undefined;
    document.body.className = '';
  });

  it('migrates games of older clients before loading them', async () => {
    serverSyncManager.onMessage(messageEvent({ type: 'game', payload: legacyGameModel() }));

    await vi.waitFor(() => expect(fromModel).toHaveBeenCalled());
    const model: GameModel = fromModel.mock.calls[0][0];
    expect(model.version).toBe(DATA_VERSION);
    expect(model.lootDeckEnhancements[0].cardId).toBe(1409);
    expect(fromModel.mock.calls[0][1]).toBe(true);
  });

  it('keeps the message order while migrating', async () => {
    const order: string[] = [];
    fromModel.mockImplementation(() => order.push('game'));
    const permissions = new Permissions();
    vi.spyOn(gameManager.stateManager, 'updatePermissions').mockImplementation(() => {
      if (gameManager.stateManager.permissions) {
        order.push('permissions');
      }
    });

    serverSyncManager.onMessage(messageEvent({ type: 'game', payload: legacyGameModel() }));
    serverSyncManager.onMessage(messageEvent({ type: 'permissions', payload: permissions }));
    expect(order).toEqual([]);

    await vi.waitFor(() => expect(order).toEqual(['game', 'permissions']));
    // queued messages which are no games are not migrated
    expect(gameManager.stateManager.permissions).toEqual(permissions);
  });

  it('loads current games without migration', () => {
    const model = JSON.parse(JSON.stringify(new Game().toModel()));
    serverSyncManager.onMessage(messageEvent({ type: 'game', payload: model }));
    expect(fromModel).toHaveBeenCalledWith(model, true);
  });

  describe('undo and redo of other clients', () => {
    function snapshot(revision: number): GameModel {
      const model = new Game().toModel();
      model.revision = revision;
      model.revisionOffset = 0;
      return model;
    }

    function revisions(models: GameModel[]): number[] {
      return models.map((model) => model.revision);
    }

    beforeEach(() => {
      vi.spyOn(gameManager.historyManager, 'addServerLog').mockImplementation(() => undefined);
      vi.spyOn(gameManager.stateManager, 'saveStorage').mockResolvedValue(undefined);
      vi.spyOn(gameManager.game, 'toModel').mockImplementation(() => snapshot(gameManager.game.revision));
      gameManager.game.revision = 4;
    });

    it('moves the undone snapshots onto the redo stack', () => {
      gameManager.stateManager.undos = [snapshot(1), snapshot(2), snapshot(3)];
      serverSyncManager.onMessage(messageEvent({ type: 'game-undo', payload: snapshot(2), revision: 2 }));
      expect(revisions(gameManager.stateManager.undos)).toEqual([1]);
      expect(revisions(gameManager.stateManager.redos)).toEqual([4, 3]);
    });

    it('moves the redone snapshots onto the undo stack', () => {
      gameManager.game.revision = 1;
      gameManager.stateManager.redos = [snapshot(4), snapshot(3), snapshot(2)];
      serverSyncManager.onMessage(messageEvent({ type: 'game-redo', payload: snapshot(3), revision: 3 }));
      expect(revisions(gameManager.stateManager.redos)).toEqual([4]);
      expect(revisions(gameManager.stateManager.undos)).toEqual([1, 2]);
    });

    it('keeps snapshots beyond the revision', () => {
      gameManager.stateManager.undos = [snapshot(1)];
      serverSyncManager.onMessage(messageEvent({ type: 'game-undo', payload: snapshot(2), revision: 2 }));
      expect(revisions(gameManager.stateManager.undos)).toEqual([1]);
      expect(revisions(gameManager.stateManager.redos)).toEqual([4]);
    });
  });

  describe('send', () => {
    afterEach(() => {
      serverSyncManager.ws = undefined;
      settingsManager.settings.serverCode = undefined;
    });

    it('sends the message for the own game code only when connected', () => {
      const send = vi.fn();
      serverSyncManager.ws = { readyState: WebSocket.OPEN, send: send } as unknown as WebSocket;
      expect(serverSyncManager.send('ping')).toBe(false);

      settingsManager.settings.serverCode = 'code';
      expect(serverSyncManager.send('ping', { payload: 1 })).toBe(true);
      expect(JSON.parse(send.mock.calls[0][0])).toEqual({ code: 'code', type: 'ping', client: serverSyncManager.sync.client, payload: 1 });
    });

    it('sends settings of restricted codes only with the settings permission', () => {
      const serverSettings = settingsManager.settings.serverSettings;
      const send = vi.fn();
      serverSyncManager.ws = { readyState: WebSocket.OPEN, send: send } as unknown as WebSocket;
      settingsManager.settings.serverCode = 'code';
      settingsManager.settings.serverSettings = true;
      try {
        expect(serverSyncManager.canSendSettings()).toBe(true);

        gameManager.stateManager.permissions = new Permissions();
        expect(serverSyncManager.canSendSettings()).toBe(false);
        serverSyncManager.sendSettings();
        expect(send).not.toHaveBeenCalled();

        gameManager.stateManager.permissions.settings = true;
        serverSyncManager.sendSettings();
        expect(JSON.parse(send.mock.calls[0][0]).type).toBe('settings');
      } finally {
        settingsManager.settings.serverSettings = serverSettings;
      }
    });
  });

  describe('multi-user sync fields', () => {
    let sync: SyncState;
    let ws: { readyState: number; send: ReturnType<typeof vi.fn> };
    let lockChanges: any;

    function game(revision: number): GameModel {
      const model = JSON.parse(JSON.stringify(new Game().toModel()));
      model.revision = revision;
      return model;
    }

    function receive(message: any) {
      serverSyncManager.onMessage(messageEvent(message));
    }

    // a new connection, as a reconnect opens it
    function open() {
      ws = { readyState: WebSocket.OPEN, send: vi.fn() };
      serverSyncManager.ws = ws as unknown as WebSocket;
      serverSyncManager.onOpen({ target: ws } as unknown as Event);
    }

    function sent(): any[] {
      return ws.send.mock.calls.map((call: any[]) => JSON.parse(call[0]));
    }

    function update(location: string, meta: UpdateMeta = { origin: 'player', info: [location] }): any {
      serverSyncManager.sendUpdate('game', { payload: { location: location }, undoinfo: [location] }, meta);
      return sent()[sent().length - 1];
    }

    beforeEach(() => {
      sync = serverSyncManager.sync;
      serverSyncManager.sync = new SyncState(null, null);
      settingsManager.settings.serverUrl = 'localhost';
      settingsManager.settings.serverPort = 8080;
      settingsManager.settings.serverCode = 'code';
      vi.spyOn(gameManager.historyManager, 'addLog').mockImplementation(() => undefined);
      vi.spyOn(gameManager.historyManager, 'addServerLog').mockImplementation(() => undefined);
      vi.spyOn(gameManager.stateManager, 'saveStorage').mockResolvedValue(undefined);
      lockChanges = vi.spyOn(gameManager.lockoutManager, 'lockChanges').mockImplementation(() => undefined);
    });

    afterEach(() => {
      serverSyncManager.sync = sync;
      serverSyncManager.ws = undefined;
      settingsManager.settings.serverUrl = undefined as any;
      settingsManager.settings.serverPort = undefined as any;
      settingsManager.settings.serverCode = undefined;
    });

    it('names the client on every message and numbers game updates only', () => {
      open();
      const request = sent()[0];
      expect(request.type).toBe('request-game');
      expect(request.client).toBe(serverSyncManager.sync.client);
      expect(request.seq).toBeUndefined();

      serverSyncManager.sendUpdate('game-update', { payload: {} });
      serverSyncManager.sendUpdate('game-undo', { payload: {}, revision: 3, undolength: 1 });
      const [, gameUpdate, undo] = sent();
      expect(gameUpdate.seq).toBeUndefined();
      expect(gameUpdate.client).toBe(serverSyncManager.sync.client);
      expect(undo).toMatchObject({ type: 'game-undo', client: serverSyncManager.sync.client, seq: 1, revision: 3 });
    });

    it('builds each update on the last server game state applied, or on its own previous update', () => {
      open();
      receive({ type: 'game', payload: game(5), ack: 0 });
      expect(update('a')).toMatchObject({ seq: 1, builtOn: 'rev 5' });
      expect(update('b')).toMatchObject({ seq: 2, builtOn: 'seq 1' });
      receive({ type: 'game', payload: game(8), ack: 2 });
      expect(update('c')).toMatchObject({ seq: 3, builtOn: 'rev 8' });
    });

    it('sends the fields to a server without the capability flag', () => {
      open();
      receive({ type: 'game', payload: game(5) });
      expect(update('a')).toMatchObject({ code: 'code', type: 'game', seq: 1, builtOn: 'rev 5', undoinfo: ['a'] });
      expect(serverSyncManager.sync.mur).toBe(false);
    });

    describe('without the capability flag', () => {
      it('applies every game state, also one behind its own updates', () => {
        open();
        receive({ type: 'game', payload: game(5), ack: 0 });
        update('a');
        fromModel.mockClear();
        receive({ type: 'game', payload: game(6), ack: 0, undoinfo: ['other'] });
        expect(fromModel).toHaveBeenCalledTimes(1);
        expect(lockChanges).toHaveBeenCalled();
        // and builds on it, as it applied it
        expect(update('b').builtOn).toBe('rev 6');
      });

      it('resends nothing after a reconnect', () => {
        open();
        receive({ type: 'game', payload: game(5), ack: 0 });
        update('a');
        open();
        receive({ type: 'game', payload: game(5), ack: 0 });
        expect(sent().map((message) => message.type)).toEqual(['request-game']);
      });
    });

    describe('with the capability flag', () => {
      it('skips a game state behind its own updates, only logging it, and applies a later one', () => {
        open();
        receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
        update('a');
        fromModel.mockClear();
        lockChanges.mockClear();
        const undos = gameManager.stateManager.undos.length;
        receive({ type: 'game', payload: game(6), ack: 0, undoinfo: ['other', 'x'] });
        expect(fromModel).not.toHaveBeenCalled();
        expect(lockChanges).not.toHaveBeenCalled();
        expect(gameManager.stateManager.undos.length).toBe(undos);
        const entry = (gameManager.historyManager.addLog as any).mock.calls[0][0];
        expect(entry).toMatchObject({ type: 'update', info: ['serverSync', 'other', 'x'], server: true });
        // a skipped game state is no base
        expect(update('b').builtOn).toBe('seq 1');

        receive({ type: 'game', payload: game(8), ack: 2, undoinfo: ['other'] });
        expect(fromModel).toHaveBeenCalledTimes(1);
        expect(lockChanges).toHaveBeenCalled();
        expect(update('c').builtOn).toBe('rev 8');
      });

      it("skips another client's undo behind its own updates, only logging it", () => {
        open();
        receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
        update('a');
        fromModel.mockClear();
        gameManager.stateManager.undos = [game(3), game(4)];
        receive({ type: 'game-undo', payload: game(4), ack: 0, revision: 4, undoinfo: ['other'] });
        expect(fromModel).not.toHaveBeenCalled();
        // keyed by its server revision, it joins the step of the next game state applied
        const entry = (gameManager.historyManager.addLog as any).mock.calls[0][0];
        expect(entry).toMatchObject({ type: 'undo', info: ['serverSync', 'other'], server: true, mur: true, revision: 4, skipped: true });
        expect(gameManager.stateManager.undos.map((model) => model.revision)).toEqual([3, 4]);
        expect(gameManager.stateManager.redos).toEqual([]);
      });

      it('resends the unacknowledged updates after a reconnect, in order, with the game state each was built on', () => {
        open();
        receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
        const raw = () => ws.send.mock.calls.map((call: any[]) => call[0]);
        update('a');
        update('b');
        update('c');
        const unacknowledged = raw().slice(2);
        // the connection drops before seq 2 and 3 are acknowledged
        open();
        fromModel.mockClear();
        receive({ type: 'game', payload: game(6), ack: 1, mur: 1 });
        // the reply doesn't account for seq 2 and 3 yet
        expect(fromModel).not.toHaveBeenCalled();
        const resent = raw()
          .slice(1)
          .map((message: string) => JSON.parse(message));
        const [b, c] = unacknowledged.map((message: string) => JSON.parse(message));
        // seq 2 was built on seq 1, which the server acknowledged and may have pruned since
        expect(resent).toEqual([{ ...b, base: { location: 'a' } }, c]);

        // later messages resend nothing
        receive({ type: 'game', payload: game(7), ack: 1 });
        receive({ type: 'game', payload: game(8), ack: 3 });
        expect(raw().length).toBe(3);
        expect(fromModel).toHaveBeenCalledTimes(1);
      });

      describe('rejections', () => {
        let addRejected: any;

        beforeEach(() => {
          addRejected = vi.spyOn(gameManager.historyManager, 'addRejected').mockImplementation(() => undefined);
          serverSyncManager.notices.set([]);
          vi.useFakeTimers();
        });

        afterEach(() => {
          vi.useRealTimers();
          serverSyncManager.notices.set([]);
        });

        it('drops the rejected update and those built on it, and applies the game state that follows', () => {
          open();
          receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
          const checkpoint = { undos: [game(4)], redos: [game(9)] };
          update('a', { origin: 'player', info: ['a'], checkpoint });
          update('b');
          update('c');
          gameManager.stateManager.undos = [game(4), game(5), game(6), game(7)];
          gameManager.game.revision = 8;
          fromModel.mockClear();

          receive({ type: 'rejected', seq: 1, reason: 'collision', groups: ['value:gh-brute/health'], ack: 1 });
          expect(serverSyncManager.sync.unacknowledged).toEqual([]);
          // not behind: seq 2 and 3 are dropped
          receive({ type: 'game', payload: game(6), ack: 1 });
          expect(fromModel).toHaveBeenCalledTimes(1);
          // no backup of the dropped changes, back to the undo and redo stacks before them
          expect(storageManager.addBackup).not.toHaveBeenCalled();
          expect(gameManager.stateManager.undos).toEqual(checkpoint.undos);
          expect(gameManager.stateManager.redos).toEqual(checkpoint.redos);
          expect(update('d').builtOn).toBe('rev 6');

          // the server rejects seq 2 and 3 as built on the rejected seq 1, they are gone already
          receive({ type: 'rejected', seq: 2, reason: 'rejected-base', ack: 2 });
          receive({ type: 'game', payload: game(6), ack: 2 });
          expect(addRejected).toHaveBeenCalledTimes(1);
          // and never resent
          open();
          receive({ type: 'game', payload: game(6), ack: 3, mur: 1 });
          expect(sent().filter((message) => message.seq && message.seq < 4)).toEqual([]);
        });

        it('logs every dropped change, the later ones as built on the rejected one', () => {
          open();
          receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
          update('a');
          update('b');
          receive({ type: 'rejected', seq: 1, reason: 'collision', groups: ['value:gh-brute/health'], ack: 1 });
          expect(addRejected).toHaveBeenCalledWith([
            { info: ['a'], entry: undefined, type: 'game', reason: 'collision', groups: ['value:gh-brute/health'] },
            { info: ['b'], entry: undefined, type: 'game', reason: 'rejected-base', groups: [] }
          ]);
        });

        it("notifies the player of their own changes, listing every dropped one, and no one else's", () => {
          open();
          receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
          update('a');
          update('clock', { origin: 'automatic', info: ['gameClock.automaticGameClockOut'] });
          update('b');
          update('remote', { origin: 'remote', info: ['remote'] });
          receive({ type: 'rejected', seq: 1, reason: 'collision', groups: [], ack: 1 });
          const notices = serverSyncManager.notices();
          expect(notices.length).toBe(1);
          expect(notices[0]).toMatchObject({ reason: 'collision', key: 'server.rejected.many' });
          expect(notices[0].args[0]).toContain('a');
          expect(notices[0].args[0]).toContain('b');
          expect(notices[0].args[0]).not.toContain('clock');
          expect(notices[0].args[0]).not.toContain('remote');
          expect(addRejected.mock.calls[0][0].length).toBe(4);

          // shown for a while
          vi.advanceTimersByTime(10000);
          expect(serverSyncManager.notices()).toEqual([]);
        });

        it('only logs a rejected automatic change and a remote command', () => {
          open();
          receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
          update('clock', { origin: 'automatic', info: ['gameClock.automaticGameClockOut'] });
          receive({ type: 'rejected', seq: 1, reason: 'collision', groups: [], ack: 1 });
          update('remote', { origin: 'remote', info: ['remote'] });
          receive({ type: 'rejected', seq: 2, reason: 'collision', groups: [], ack: 2 });
          expect(serverSyncManager.notices()).toEqual([]);
          expect(addRejected).toHaveBeenCalledTimes(2);
        });

        it("doesn't give a player's change built on a rejected automatic one the automatic one's collision", () => {
          open();
          receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
          update('clock', { origin: 'automatic', info: ['gameClock.automaticGameClockOut'] });
          update('a');
          receive({ type: 'rejected', seq: 1, reason: 'collision', groups: ['value:game/gameClock'], ack: 1 });
          expect(serverSyncManager.notices()).toEqual([expect.objectContaining({ reason: 'rejected-base', key: 'server.rejected.one' })]);
        });

        it("words a change the server can't confirm as uncertain", () => {
          open();
          receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
          update('a');
          update('b');
          receive({ type: 'rejected', seq: 1, reason: 'not-confirmed', ack: 1 });
          expect(serverSyncManager.notices()).toEqual([
            expect.objectContaining({ reason: 'not-confirmed', key: 'server.rejected.notConfirmed' })
          ]);
          expect(addRejected.mock.calls[0][0].map((change: any) => change.reason)).toEqual(['not-confirmed', 'not-confirmed']);
        });

        it('runs a remote command as a remote change', () => {
          let remote: boolean | undefined;
          vi.spyOn(commandManager, 'execute').mockImplementation(() => (remote = serverSyncManager.remoteCommand));
          gameManager.game.server = true;
          try {
            receive({ type: 'remoteCommand', payload: { id: 'character.hp', parameters: [1, -1] } });
          } finally {
            gameManager.game.server = false;
          }
          expect(remote).toBe(true);
          expect(serverSyncManager.remoteCommand).toBe(false);
        });
      });

      it('keeps the capability for the current connection only', () => {
        open();
        receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
        update('a');
        open();
        receive({ type: 'game', payload: game(5), ack: 0 });
        expect(sent().map((message) => message.type)).toEqual(['request-game']);
        update('b');
        fromModel.mockClear();
        receive({ type: 'game', payload: game(6), ack: 0 });
        expect(fromModel).toHaveBeenCalledTimes(1);
      });
    });
  });

  it('loads undo and redo of other clients as server models', () => {
    const model = JSON.parse(JSON.stringify(new Game().toModel()));
    serverSyncManager.onMessage(messageEvent({ type: 'game-undo', payload: model }));
    serverSyncManager.onMessage(messageEvent({ type: 'game-redo', payload: model }));
    expect(fromModel).toHaveBeenCalledTimes(2);
    expect(fromModel.mock.calls.every((call: any[]) => call[1] === true)).toBe(true);
  });
});
