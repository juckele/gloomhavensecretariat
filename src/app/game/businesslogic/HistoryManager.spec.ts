import { gameManager, labelManager, settingsManager, storageManager } from 'src/app/game/businesslogic/Managers';
import { SyncState } from 'src/app/game/businesslogic/SyncState';
import { Game, GameModel } from 'src/app/game/model/Game';
import { LogEntry } from 'src/app/game/model/LogEntry';

// The log and undo keyed by server revision with a merging server (docs/multi-user-resilience.md, "Log view and
// undo", implementation step 8), through the real state, history and sync managers: only the socket and storage are
// stand-ins.

describe('HistoryManager with a merging server', () => {
  const stateManager = gameManager.stateManager;
  const historyManager = gameManager.historyManager;
  const serverSyncManager = gameManager.serverSyncManager;
  let sync: SyncState;
  let ws: { readyState: number; send: ReturnType<typeof vi.fn> };
  let writeArray: any;

  // the server's game state at a revision, with a location to tell game states apart
  function game(revision: number, location: string = 'server ' + revision): GameModel {
    const model = JSON.parse(JSON.stringify(gameManager.game.toModel()));
    model.revision = revision;
    model.party.location = location;
    return model;
  }

  function receive(message: any) {
    serverSyncManager.onMessage({ data: JSON.stringify(message) });
  }

  function open() {
    ws = { readyState: WebSocket.OPEN, send: vi.fn() };
    serverSyncManager.ws = ws as unknown as WebSocket;
    serverSyncManager.onOpen({ target: ws } as unknown as Event);
  }

  function sent(): any[] {
    return ws.send.mock.calls.map((call: any[]) => JSON.parse(call[0]));
  }

  function lastSent(): any {
    return sent()[sent().length - 1];
  }

  async function change(label: string) {
    stateManager.before('setLocation', label);
    gameManager.game.party.location = label;
    await stateManager.after(0);
  }

  // the log as revision, label and flags
  function log(): string[] {
    return historyManager.log.map(
      (entry: LogEntry) =>
        (entry.pending ? '…' : entry.revision) +
        ' ' +
        entry.type +
        ' ' +
        (entry.info[0] === 'serverSync' ? 'remote ' + entry.info.slice(1).join(' ') : entry.info.join(' '))
    );
  }

  /** connected to a merging server at revision 5 */
  function connect() {
    open();
    receive({ type: 'game', payload: game(5), ack: 0, mur: 1 });
    expect(serverSyncManager.mur()).toBe(true);
  }

  beforeEach(() => {
    vi.spyOn(storageManager, 'writeGameModel').mockResolvedValue(undefined);
    writeArray = vi.spyOn(storageManager, 'writeArray').mockResolvedValue(undefined);
    vi.spyOn(storageManager, 'addBackup').mockImplementation(() => undefined as any);
    vi.spyOn(gameManager, 'triggerUiChange').mockImplementation(() => undefined);
    vi.spyOn(gameManager.lockoutManager, 'lockChanges').mockImplementation(() => undefined);
    labelManager.label = { data: { partyAchievements: {}, globalAchievements: {} } };
    Object.assign(gameManager.game, new Game());
    gameManager.game.revision = 0;
    stateManager.undos = [];
    stateManager.redos = [];
    stateManager.permissions = undefined;
    historyManager.log = [];
    historyManager.historyVersion++;
    sync = serverSyncManager.sync;
    serverSyncManager.sync = new SyncState(null, null);
    serverSyncManager.automaticTheme = false;
    settingsManager.settings.serverUrl = 'localhost';
    settingsManager.settings.serverPort = 8080;
    settingsManager.settings.serverCode = 'code';
    settingsManager.settings.autoBackup = 0;
  });

  afterEach(() => {
    serverSyncManager.sync = sync;
    serverSyncManager.ws = undefined;
    settingsManager.settings.serverUrl = undefined as any;
    settingsManager.settings.serverPort = undefined as any;
    settingsManager.settings.serverCode = undefined;
    vi.restoreAllMocks();
    labelManager.label = {};
    document.body.className = '';
  });

  describe('the log keyed by server revision', () => {
    it('keys an own change by its seq until the echo names its revision, and logs it once', async () => {
      connect();
      await change('a');
      expect(historyManager.log[0]).toMatchObject({ mur: true, pending: true, seq: 1, snapshot: 5 });
      expect(log()).toEqual(['… update setLocation a']);

      receive({ type: 'game', payload: game(6, 'a'), ack: 1, undoinfo: ['setLocation', 'a'] });
      expect(log()).toEqual(['6 update setLocation a']);
      // the echo takes no undo snapshot of its own
      expect(stateManager.undos.map((model) => model.revision)).toEqual([5]);
    });

    it("moves an own change the server stored after another client's change, and stores the log anew", async () => {
      connect();
      await change('a');
      // B's change crossed A's: skipped, behind A's update, but logged
      receive({ type: 'game', payload: game(6, 'b'), ack: 0, undoinfo: ['setLocation', 'b'] });
      expect(log()).toEqual(['… update setLocation a', '6 update remote setLocation b']);
      writeArray.mockClear();

      receive({ type: 'game', payload: game(7, 'a'), ack: 1, undoinfo: ['setLocation', 'a'] });
      expect(log()).toEqual(['6 update remote setLocation b', '7 update setLocation a']);
      await vi.waitFor(() => expect(writeArray).toHaveBeenCalledWith('log', historyManager.log));
      // B's change joins the step of A's: restoring its snapshot undoes both
      const [b, a] = historyManager.log;
      expect(b.step).toBe(a.id);
      expect(historyManager.history().undo[0]).toBe(a);
    });

    it("logs another client's change that acknowledges an own update, from a server that doesn't echo", async () => {
      connect();
      await change('a');
      // the server dropped A's change and stored B's as revision 7
      receive({ type: 'game', payload: game(7, 'b'), ack: 1, undoinfo: ['setLocation', 'b'] });
      expect(log()).toEqual(['6 update setLocation a', '7 update remote setLocation b']);
      expect(stateManager.undos.length).toBe(2);
    });

    it("keys another client's change by its revision and links it to its undo snapshot", () => {
      connect();
      receive({ type: 'game', payload: game(8, 'b'), ack: 0, undoinfo: ['setLocation', 'b'] });
      expect(log()).toEqual(['8 update remote setLocation b']);
      expect(historyManager.log[0]).toMatchObject({ snapshot: 5, server: true });
      expect(historyManager.history().undo[0]).toBe(historyManager.log[0]);
    });

    it('lists the revisions another client reverted as undone', () => {
      connect();
      receive({ type: 'game', payload: game(6, 'b'), ack: 0, undoinfo: ['setLocation', 'b'] });
      receive({ type: 'game', payload: game(7, 'server 5'), ack: 0, undoinfo: ['undo', '6'], reverted: { 6: 7 } });
      const [change, undo] = historyManager.log;
      expect(undo.reverts).toEqual([6]);
      expect(historyManager.history().undone.has(change)).toBe(true);

      receive({ type: 'game', payload: game(8, 'b'), ack: 0, undoinfo: ['redo', '7'], reverted: { 7: 8 } });
      expect(historyManager.history().undone.has(change)).toBe(false);
      expect(historyManager.history().undone.has(undo)).toBe(true);
    });

    it('keeps the effective revisions without a merging server', async () => {
      open();
      receive({ type: 'game', payload: game(5), ack: 0 });
      await change('a');
      expect(historyManager.log[0].mur).toBeUndefined();
      receive({ type: 'game', payload: game(7, 'a'), ack: 1, undoinfo: ['setLocation', 'a'] });
      // the echo is logged again, as before
      expect(historyManager.log.length).toBe(2);
    });
  });

  describe('undo and redo name a revision', () => {
    it('undoes by naming the revision, and the echo names the revert', async () => {
      connect();
      await change('a');
      receive({ type: 'game', payload: game(6, 'a'), ack: 1, undoinfo: ['setLocation', 'a'] });

      stateManager.undo();
      expect(lastSent()).toMatchObject({ type: 'game-undo', seq: 2, builtOn: 'rev 6', revert: [6], undoinfo: ['undo', '6'] });
      expect(lastSent().snapshots).toBeUndefined();
      expect(lastSent().payload.party.location).toBe('server 5');
      expect(log()).toEqual(['6 update setLocation a', '… undo undo 6']);
      expect(stateManager.redos.length).toBe(1);

      receive({ type: 'game', payload: game(9, 'server 5'), ack: 2, undoinfo: ['undo', '6'], reverted: { 6: 9 } });
      expect(log()).toEqual(['6 update setLocation a', '9 undo undo 6']);
      expect(historyManager.history().undone.has(historyManager.log[0])).toBe(true);
      // the redo row shows the change it re-applies
      expect(historyManager.redoInfo(0)).toEqual(['setLocation', 'a']);

      stateManager.redo();
      expect(lastSent()).toMatchObject({ type: 'game-redo', seq: 3, builtOn: 'rev 9', revert: [9], undoinfo: ['redo', '9'] });
      receive({ type: 'game', payload: game(10, 'a'), ack: 3, undoinfo: ['redo', '9'], reverted: { 9: 10 } });
      expect(log()).toEqual(['6 update setLocation a', '9 undo undo 6', '10 redo redo 9']);
      expect(historyManager.history().undone.has(historyManager.log[0])).toBe(false);
      // and the redo is a step of its own, undone by its revision
      stateManager.undo();
      expect(lastSent()).toMatchObject({ type: 'game-undo', revert: [10] });
    });

    it('reverts the changes from skipped game states with the step that covers them', async () => {
      connect();
      await change('a');
      receive({ type: 'game', payload: game(6, 'b'), ack: 0, undoinfo: ['setLocation', 'b'] });
      receive({ type: 'game', payload: game(7, 'a'), ack: 1, undoinfo: ['setLocation', 'a'] });
      stateManager.undo();
      expect(lastSent()).toMatchObject({ type: 'game-undo', revert: [7, 6], undoinfo: ['undo', '7', '6'] });
    });

    it('undoes several steps as one update, leaving one redo snapshot', async () => {
      connect();
      receive({ type: 'game', payload: game(6, 'b'), ack: 0, undoinfo: ['setLocation', 'b'] });
      await change('a');
      receive({ type: 'game', payload: game(7, 'a'), ack: 1, undoinfo: ['setLocation', 'a'] });
      receive({ type: 'game', payload: game(8, 'c'), ack: 1, undoinfo: ['setLocation', 'c'] });
      expect(stateManager.undos.length).toBe(3);

      stateManager.fixedUndo(3);
      expect(sent().filter((message) => message.type === 'game-undo').length).toBe(1);
      expect(lastSent()).toMatchObject({ type: 'game-undo', revert: [8, 7, 6], undoinfo: ['undo', '8', '7', '6'] });
      expect(lastSent().payload.party.location).toBe('server 5');
      expect(stateManager.undos.length).toBe(0);
      expect(stateManager.redos.length).toBe(1);
    });

    it('takes the earlier revert of another player who undid the same revision first, logged once', async () => {
      connect();
      await change('a');
      receive({ type: 'game', payload: game(6, 'a'), ack: 1, undoinfo: ['setLocation', 'a'] });
      stateManager.undo();
      // B's undo of 6 lands first, behind A's undo
      receive({ type: 'game', payload: game(7, 'server 5'), ack: 1, undoinfo: ['undo', '6'], reverted: { 6: 7 } });
      expect(log()).toEqual(['6 update setLocation a', '… undo undo 6', '7 update remote undo 6']);
      // A's undo changed nothing: no label, the earlier revert named
      receive({ type: 'game', payload: game(7, 'server 5'), ack: 2, reverted: { 6: 7 } });
      expect(log()).toEqual(['6 update setLocation a', '7 undo undo 6']);
      expect(serverSyncManager.notices()).toEqual([]);
      // and a redo names that revert
      stateManager.redo();
      expect(lastSent()).toMatchObject({ type: 'game-redo', revert: [7] });
    });

    it('sends the snapshots of a step the server may have pruned', async () => {
      connect();
      await change('a');
      receive({ type: 'game', payload: game(6, 'a'), ack: 1, undoinfo: ['setLocation', 'a'] });
      historyManager.log[0].timestamp = Date.now() - 10 * 60 * 1000;
      stateManager.undo();
      const snapshots = lastSent().snapshots;
      expect(snapshots.length).toBe(1);
      expect(snapshots[0].revision).toBe(6);
      expect(snapshots[0].before.party.location).toBe('server 5');
      expect(snapshots[0].after.party.location).toBe('a');
    });

    it("undoes a change the server hasn't acknowledged as a new change", async () => {
      connect();
      await change('a');
      stateManager.undo();
      expect(lastSent()).toMatchObject({ type: 'game', seq: 2, builtOn: 'seq 1', undoinfo: ['undoChange'] });
      expect(lastSent().revert).toBeUndefined();
    });

    it('undoes offline as a new change, sent on reconnect, logged as undo #N', async () => {
      connect();
      await change('a');
      receive({ type: 'game', payload: game(6, 'a'), ack: 1, undoinfo: ['setLocation', 'a'] });
      ws.readyState = WebSocket.CLOSED;
      serverSyncManager.onClose({} as Event);

      stateManager.undo();
      expect(gameManager.game.party.location).toBe('server 5');
      expect(log()).toEqual(['6 update setLocation a', '… undo undo 6']);

      open();
      receive({ type: 'game', payload: game(6, 'a'), ack: 1, mur: 1 });
      expect(lastSent()).toMatchObject({ type: 'game', seq: 2, builtOn: 'rev 6', undoinfo: ['undo', '6'] });
      expect(lastSent().revert).toBeUndefined();
      receive({ type: 'game', payload: game(7, 'server 5'), ack: 2, undoinfo: ['undo', '6'] });
      expect(log()).toEqual(['6 update setLocation a', '7 undo undo 6']);
    });

    it('undoes as before without a merging server', async () => {
      open();
      receive({ type: 'game', payload: game(5), ack: 0 });
      await change('a');
      stateManager.undo();
      expect(lastSent()).toMatchObject({ type: 'game-undo', revision: 5, undolength: 1 });
      expect(lastSent().revert).toBeUndefined();
    });
  });
});
