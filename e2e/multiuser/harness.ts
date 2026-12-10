import { Browser, BrowserContext, expect, Page, WebSocketRoute } from '@playwright/test';
import { randomUUID } from 'node:crypto';

export const SERVER_PORT = Number(process.env['GHS_SERVER_PORT'] || 8099);
export const SERVER_HTTP = `http://localhost:${SERVER_PORT}`;

type Message = { type: string; [key: string]: any };

/** what the tests compare between clients and the server */
export type Snapshot = {
  revision: number;
  characters: { name: string; health: number; conditions: string[] }[];
};

const GAME_TYPES = ['game', 'game-undo', 'game-redo'];

/**
 * One direction of a client's websocket. While held, messages queue up in the harness
 * instead of being delivered, so a test decides exactly when each side sees what.
 */
class Gate {
  held = false;
  private queue: string[] = [];
  readonly seen: Message[] = [];
  delivered = 0;

  constructor(private deliver: (raw: string) => void) {}

  push(raw: string, message: Message) {
    this.seen.push(message);
    if (this.held) {
      this.queue.push(raw);
    } else {
      this.forward(raw);
    }
  }

  hold() {
    this.held = true;
  }

  release() {
    this.held = false;
    const queue = this.queue;
    this.queue = [];
    queue.forEach((raw) => this.forward(raw));
  }

  private forward(raw: string) {
    this.delivered++;
    this.deliver(raw);
  }
}

/** a real GHS client in its own browser context, connected through a controllable websocket */
export class Client {
  readonly toServer: Gate;
  readonly toClient: Gate;
  private server: WebSocketRoute | undefined;
  private pongWaiters: (() => void)[] = [];
  private connectedWaiters: (() => void)[] = [];

  private constructor(
    readonly name: string,
    readonly context: BrowserContext,
    readonly page: Page,
    public code: string
  ) {
    this.toServer = new Gate((raw) => this.server?.send(raw));
    this.toClient = new Gate((raw) => this.clientSocket?.send(raw));
  }

  private clientSocket: WebSocketRoute | undefined;

  static async open(browser: Browser, name: string, code: string): Promise<Client> {
    const context = await browser.newContext();
    const page = await context.newPage();
    const client = new Client(name, context, page, code);
    page.on('console', (msg) => {
      if (msg.text().startsWith('[GHS]')) {
        console.log(`[${name}] ${msg.type()}: ${msg.text()}`);
      }
    });
    await page.routeWebSocket(new RegExp(`localhost:${SERVER_PORT}`), (ws) => {
      client.clientSocket = ws;
      const server = ws.connectToServer();
      client.server = server;
      ws.onMessage((raw) => {
        const text = raw.toString();
        client.toServer.push(text, JSON.parse(text));
      });
      server.onMessage((raw) => {
        const text = raw.toString();
        const message = JSON.parse(text) as Message;
        // answers to the harness' own pings never reach the page
        if (message.type === 'ping' && client.pongWaiters.length) {
          client.pongWaiters.shift()!();
          return;
        }
        client.toClient.push(text, message);
        if (message.type === 'game') {
          client.connectedWaiters.splice(0).forEach((resolve) => resolve());
        }
      });
    });

    await page.goto('/');
    await page.waitForFunction(() => (window as any).gameManager?.stateManager?.ready === true, undefined, { timeout: 60_000 });
    // count the server messages the page has fully handled
    await page.evaluate(() => {
      const w = window as any;
      w.__ghsHandled = 0;
      const sync = w.gameManager.serverSyncManager;
      const handle = sync.handleMessage.bind(sync);
      sync.handleMessage = (message: any, ev: any) => {
        try {
          return handle(message, ev);
        } finally {
          w.__ghsHandled++;
        }
      };
      w.settingsManager.settings.animations = false;
    });
    await client.connect();
    return client;
  }

  /** connects to the server with the client's game code, the same way the server menu does */
  async connect() {
    const connected = new Promise<void>((resolve) => this.connectedWaiters.push(resolve));
    await this.page.evaluate(
      ([port, code]) => {
        const w = window as any;
        const settings = w.settingsManager.settings;
        settings.serverUrl = 'localhost';
        settings.serverPort = port;
        settings.serverCode = code;
        settings.serverWss = false;
        settings.serverAutoconnect = true;
        w.settingsManager.storeSettings();
        w.gameManager.serverSyncManager.connect();
      },
      [SERVER_PORT, this.code] as const
    );
    await connected;
    await this.processed();
  }

  /** runs a command exactly like the UI does and waits until its update left the page */
  async act(id: string, ...parameters: (string | number | boolean)[]) {
    const before = this.sentGames();
    await this.page.evaluate(([id, parameters]) => (window as any).commandManager.execute(id, false, ...parameters), [
      id,
      parameters
    ] as const);
    await expect.poll(() => this.sentGames(), { message: `${this.name}: ${id} sent no game update` }).toBeGreaterThan(before);
  }

  async undo() {
    const before = this.sentGames();
    await this.page.evaluate(() => (window as any).gameManager.stateManager.undo());
    await expect.poll(() => this.sentGames(), { message: `${this.name}: undo sent no update` }).toBeGreaterThan(before);
  }

  /** the undo-lockout window in ms, see UNDO_LOCKOUT_SETTING */
  async setUndoLockout(ms: number) {
    await this.page.evaluate(
      ([setting, ms]) => {
        const w = window as any;
        w.settingsManager.settings[setting] = ms;
        w.settingsManager.storeSettings();
      },
      [UNDO_LOCKOUT_SETTING, ms] as const
    );
  }

  /** opens the main menu, where the undo button shows the change it would undo */
  async openMenu() {
    await this.page.locator('.menu-button').first().click();
    await this.undoButton().waitFor();
  }

  undoButton() {
    return this.page.locator('.menu-container.main .state.undo').first();
  }

  /**
   * The log entry the undo button describes, e.g. ['command.character.hp', 'Brute', '-2'], for a change
   * from another client too (its entry starts with 'serverSync', which is dropped here).
   */
  async undoInfo(): Promise<string[]> {
    return this.page.evaluate(() => {
      const gm = (window as any).gameManager;
      const entry = gm.historyManager.history().undo[gm.stateManager.undos.length - 1];
      const info: string[] = (entry && entry.info) || [];
      return info[0] === 'serverSync' ? info.slice(1) : info;
    });
  }

  /** what the menu's undo button says it would undo */
  async undoLabel(): Promise<string> {
    return (await this.undoButton().innerText()).replace(/\s+/g, ' ').trim();
  }

  /**
   * Taps the menu's undo button like a finger would: a disabled button gets the tap too,
   * so whether anything happens is up to the app.
   */
  async tapUndo() {
    await this.undoButton().click({ force: true });
  }

  async pressUndoKey() {
    await this.page.keyboard.press('Control+z');
  }

  /** game updates (game, game-undo, game-redo) this client has sent so far */
  sentGames(): number {
    return this.toServer.seen.filter((message) => GAME_TYPES.includes(message.type)).length;
  }

  received(type: string): Message[] {
    return this.toClient.seen.filter((message) => message.type === type);
  }

  holdIncoming() {
    this.toClient.hold();
  }

  async releaseIncoming() {
    this.toClient.release();
    await this.processed();
  }

  /**
   * Resolves once the server has handled everything this client sent so far and everything
   * the server sent to this client before that has reached the harness (one socket keeps its order).
   */
  async flush() {
    const pong = new Promise<void>((resolve) => this.pongWaiters.push(resolve));
    this.server!.send(JSON.stringify({ code: this.code, type: 'ping' }));
    await pong;
  }

  /** waits until the page has handled every message delivered to it */
  async processed() {
    const delivered = this.toClient.delivered;
    await expect
      .poll(() => this.page.evaluate(() => (window as any).__ghsHandled as number), {
        message: `${this.name}: messages not handled`,
        intervals: [10, 20, 50, 100]
      })
      .toBeGreaterThanOrEqual(delivered);
  }

  async snapshot(): Promise<Snapshot> {
    return project(await this.page.evaluate(() => (window as any).gameManager.game.toModel()));
  }

  async close() {
    await this.context.close();
  }
}

/** lets every message in flight land: server handles all sends, every page handles all deliveries */
export async function settle(...clients: Client[]) {
  for (let round = 0; round < 5; round++) {
    const sent = clients.map((client) => client.toServer.seen.length);
    for (const client of clients) await client.flush();
    for (const client of clients) await client.flush();
    for (const client of clients) await client.processed();
    if (clients.every((client, index) => client.toServer.seen.length === sent[index])) {
      return;
    }
  }
  throw new Error('clients did not settle');
}

export function newCode(label: string): string {
  return `mu-${label}-${randomUUID()}`;
}

export async function serverGame(code: string): Promise<any> {
  const response = await fetch(`${SERVER_HTTP}/game`, { headers: { Authorization: code } });
  expect(response.ok, `GET /game for ${code}: ${response.status}`).toBeTruthy();
  return response.json();
}

export async function serverSnapshot(code: string): Promise<Snapshot> {
  return project(await serverGame(code));
}

export function project(model: any): Snapshot {
  return {
    revision: model.revision,
    characters: (model.characters || [])
      .map((character: any) => ({
        name: character.name,
        health: character.health,
        conditions: (character.entityConditions || [])
          .filter((condition: any) => !condition.expired)
          .map((condition: any) => condition.name)
          .sort()
      }))
      .sort((a: any, b: any) => a.name.localeCompare(b.name))
  };
}

/** the game state without the revision, to compare what players see */
export function board(snapshot: Snapshot) {
  return snapshot.characters;
}

export function health(snapshot: Snapshot, name: string): number | undefined {
  return snapshot.characters.find((character) => character.name === name)?.health;
}

/**
 * A party of two characters on a fresh game code, set up by the first client.
 * Brute is player 1, Spellweaver player 2.
 */
export async function party(browser: Browser, label: string, names: string[] = ['A', 'B']): Promise<{ code: string; clients: Client[] }> {
  const code = newCode(label);
  const first = await Client.open(browser, names[0], code);
  await first.act('character.add', 'gh', 'brute', 1, 1);
  await first.act('character.add', 'gh', 'spellweaver', 1, 2);
  const clients = [first];
  for (const name of names.slice(1)) {
    clients.push(await Client.open(browser, name, code));
  }
  await settle(...clients);
  for (const client of clients) {
    expect(board(await client.snapshot()), `${client.name} starts with the party`).toEqual(board(await serverSnapshot(code)));
  }
  return { code, clients };
}

/**
 * The setting for how long (ms) undo stays disabled after an update from another client arrives.
 * The option doesn't exist yet: when it lands, put its real name here.
 */
export const UNDO_LOCKOUT_SETTING = 'undoLockout';

export const BRUTE = 1;
export const SPELLWEAVER = 2;
