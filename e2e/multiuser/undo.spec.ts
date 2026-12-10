import { Browser, expect, test } from '@playwright/test';
import { board, BRUTE, Client, health, party, serverSnapshot, settle, SPELLWEAVER } from './harness';

// Undo is table-wide: it reverts the latest change at the table, whoever made it. So that a tap
// on undo always undoes what the button showed when the player decided to tap it, undo stays
// disabled for a short window after an update from another client arrives. These tests use a
// 1 s window (wide margins for the harness), set through UNDO_LOCKOUT_SETTING in harness.ts.
//
// The lockout tests fail today because the option doesn't exist. The rest pass today and are
// there so the lockout (and any fix for the dropped updates in conflicts.spec.ts) keeps them passing.

const LOCKOUT = 1000;

/** two or more clients past any lockout, A's Brute -2 is the latest change at the table */
async function table(browser: Browser, label: string, names: string[] = ['A', 'B']) {
  const { code, clients } = await party(browser, label, names);
  for (const client of clients) {
    await client.setUndoLockout(LOCKOUT);
  }
  const start = await serverSnapshot(code);
  await clients[0].act('character.hp', BRUTE, -2);
  await settle(...clients);
  await clients[0].page.waitForTimeout(LOCKOUT + 500);
  return { code, clients, start };
}

async function offersBrute(client: Client) {
  const offered = await client.undoInfo();
  expect(offered[0], `${client.name}'s undo offers a HP change`).toBe('command.character.hp');
  expect(offered[1]?.toLowerCase(), `${client.name}'s undo offers the Brute`).toContain('brute');
}

/** taps undo and waits until the undo has reached the server */
async function tapUndoAndSend(client: Client) {
  const before = client.sentGames();
  await client.tapUndo();
  await expect.poll(() => client.sentGames(), { message: `${client.name}: the tap sent no undo` }).toBeGreaterThan(before);
  await client.flush();
}

test("a tap on undo right after another player's change does nothing", async ({ browser }) => {
  const { code, clients, start } = await table(browser, 'lockout-tap');
  const [a, b] = clients;
  await a.openMenu();
  await offersBrute(a);

  // A reads "undo Brute" and reaches for it, B's change lands just before the tap
  a.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -3);
  await b.flush();
  const arrived = Date.now();
  await a.releaseIncoming();
  await expect.soft(a.undoButton(), 'the undo button shows as disabled').toHaveClass(/disabled/, { timeout: 200 });
  const sent = a.sentGames();
  await a.tapUndo();
  expect(Date.now() - arrived, 'precondition: the harness tapped inside the window').toBeLessThan(LOCKOUT);
  await settle(a, b);

  expect(a.sentGames(), 'A sent no undo').toBe(sent);
  const server = await serverSnapshot(code);
  expect(health(server, 'brute'), "A's Brute change is still there").toBe(health(start, 'brute')! - 2);
  expect(health(server, 'spellweaver'), "B's Spellweaver change is still there").toBe(health(start, 'spellweaver')! - 3);
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));
});

test("Ctrl+Z right after another player's change does nothing, and works once the window has passed", async ({ browser }) => {
  const { code, clients, start } = await table(browser, 'lockout-key');
  const [a, b] = clients;

  a.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -3);
  await b.flush();
  const arrived = Date.now();
  await a.releaseIncoming();
  const sent = a.sentGames();
  await a.pressUndoKey();
  expect(Date.now() - arrived, 'precondition: the harness pressed inside the window').toBeLessThan(LOCKOUT);
  await settle(a, b);
  expect(a.sentGames(), 'Ctrl+Z inside the window sent no undo').toBe(sent);

  await a.page.waitForTimeout(LOCKOUT + 500);
  await a.pressUndoKey();
  await expect.poll(() => a.sentGames(), { message: 'Ctrl+Z after the window sent an undo' }).toBeGreaterThan(sent);
  await settle(a, b);
  const server = await serverSnapshot(code);
  expect(health(server, 'spellweaver'), "the latest change, B's, is undone").toBe(health(start, 'spellweaver'));
  expect(health(server, 'brute'), "A's earlier change stays").toBe(health(start, 'brute')! - 2);
});

test('once the window has passed, undo reverts the latest change at the table, whoever made it', async ({ browser }) => {
  const { code, clients, start } = await table(browser, 'table-wide');
  const [a, b] = clients;
  await a.openMenu();

  await b.act('character.hp', SPELLWEAVER, -3);
  await settle(a, b);
  await a.page.waitForTimeout(LOCKOUT + 500);
  await expect(a.undoButton()).not.toHaveClass(/disabled/);
  const offered = await a.undoInfo();
  expect(offered[1]?.toLowerCase(), "A's undo now offers B's Spellweaver change").toContain('spellweaver');
  await tapUndoAndSend(a);
  await settle(a, b);

  const server = await serverSnapshot(code);
  expect(health(server, 'spellweaver'), "B's change is undone").toBe(health(start, 'spellweaver'));
  expect(health(server, 'brute'), "A's earlier change stays").toBe(health(start, 'brute')! - 2);
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));
});

test('your own change does not lock undo', async ({ browser }) => {
  const { code, clients, start } = await table(browser, 'own-change');
  const [a, b] = clients;
  await a.openMenu();

  await a.act('character.hp', SPELLWEAVER, -1);
  await tapUndoAndSend(a);
  await settle(a, b);

  const server = await serverSnapshot(code);
  expect(health(server, 'spellweaver'), "A's change is undone").toBe(health(start, 'spellweaver'));
  expect(health(server, 'brute')).toBe(health(start, 'brute')! - 2);
});

test('a play-time sync from another client does not lock undo', async ({ browser }) => {
  const { code, clients, start } = await table(browser, 'play-time');
  const [a, b] = clients;
  await b.openMenu();
  await offersBrute(b);

  // a new client joining makes the first client send its play time to everyone ('game-update')
  b.holdIncoming();
  const c = await Client.open(browser, 'C', code);
  await settle(a, c);
  expect(b.received('game-update').length, 'precondition: B has a play-time sync waiting').toBeGreaterThan(0);
  await b.releaseIncoming();
  await tapUndoAndSend(b);
  await settle(a, b, c);

  const server = await serverSnapshot(code);
  expect(health(server, 'brute'), "B undid A's Brute change").toBe(health(start, 'brute'));
});

test('two players tapping undo at the same moment undo one change', async ({ browser }) => {
  const { code, clients, start } = await table(browser, 'double-undo');
  const [a, b] = clients;
  await a.openMenu();
  await b.openMenu();
  await offersBrute(a);
  await offersBrute(b);

  a.holdIncoming();
  b.holdIncoming();
  await tapUndoAndSend(a);
  await tapUndoAndSend(b);
  await a.releaseIncoming();
  await b.releaseIncoming();
  await settle(a, b);

  const server = await serverSnapshot(code);
  expect(board(server), 'only the Brute change is undone').toEqual(board(start));
  expect(board(await a.snapshot())).toEqual(board(server));
  expect(board(await b.snapshot())).toEqual(board(server));
});
