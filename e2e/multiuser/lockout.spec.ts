import { Browser, expect, test } from '@playwright/test';
import { BRUTE, Client, expectSynced, health, party, serverSnapshot, settle, SPELLWEAVER } from './harness';

// Input lockouts: when another player's change lands, the controls for exactly what it changed stay
// disabled for one lockout period, and undo stays disabled too. A tap in that gap is built on the new
// game, so the server takes it even when the player meant it for the old value: an undo would undo
// the other player's change instead of the one the button showed. The controls for everything else
// stay live.

const LOCKOUT = 1000;
const FIRE = 1;

// two players with the lockout on, A's Brute -2 is the latest change at the table
async function table(browser: Browser) {
  const { code, clients, start } = await party(browser);
  for (const client of clients) {
    await client.setLockout(LOCKOUT);
  }
  await clients[0].act('character.hp', BRUTE, -2);
  await settle(...clients);
  // let the lockouts run out
  await clients[0].page.waitForTimeout(LOCKOUT + 500);
  return { code, clients, start };
}

// B changes the Spellweaver's health, A holds it back until B's change reached the server, returns when it arrived at A
async function arrives(a: Client, b: Client, change: () => Promise<void>): Promise<number> {
  a.holdIncoming();
  await change();
  await b.flush();
  const arrived = Date.now();
  await a.releaseIncoming();
  return arrived;
}

function undoButton(client: Client) {
  return client.page.locator('.menu-container.main .state.undo').first();
}

test("Ctrl+Z right after another player's change does nothing, and works once the window has passed", async ({ browser }) => {
  const { code, clients, start } = await table(browser);
  const [a, b] = clients;

  const arrived = await arrives(a, b, () => b.act('character.hp', SPELLWEAVER, -3));
  const sent = a.sentUpdates();
  await a.page.keyboard.press('Control+z');
  expect(Date.now() - arrived, 'precondition: the harness pressed inside the window').toBeLessThan(LOCKOUT);
  await settle(a, b);
  expect(a.sentUpdates(), 'Ctrl+Z inside the window sent no undo').toBe(sent);

  await a.page.waitForTimeout(LOCKOUT + 500);
  await a.undo();
  await settle(a, b);
  const server = await expectSynced(code, a, b);
  expect(health(server, 'spellweaver'), "the latest change, B's, is undone").toBe(health(start, 'spellweaver'));
  expect(health(server, 'brute'), "A's earlier change stays").toBe(health(start, 'brute')! - 2);
});

test("a tap on the undo button right after another player's change does nothing", async ({ browser }) => {
  const { code, clients, start } = await table(browser);
  const [a, b] = clients;
  await a.page.locator('.menu-button').first().click();
  await undoButton(a).waitFor();

  // A reads "undo Brute" and reaches for it, B's change lands just before the tap
  const arrived = await arrives(a, b, () => b.act('character.hp', SPELLWEAVER, -3));
  await expect.soft(undoButton(a), 'the undo button shows as disabled').toHaveClass(/disabled/, { timeout: 200 });
  const sent = a.sentUpdates();
  // a finger taps a disabled button too, whether anything happens is up to the app
  await undoButton(a).click({ force: true });
  expect(Date.now() - arrived, 'precondition: the harness tapped inside the window').toBeLessThan(LOCKOUT);
  await settle(a, b);

  expect(a.sentUpdates(), 'A sent no undo').toBe(sent);
  const server = await expectSynced(code, a, b);
  expect(health(server, 'brute'), "A's Brute change is still there").toBe(health(start, 'brute')! - 2);
  expect(health(server, 'spellweaver'), "B's Spellweaver change is still there").toBe(health(start, 'spellweaver')! - 3);
});

test("another player's element change locks that element, not the others", async ({ browser }) => {
  const { clients } = await table(browser);
  const [a, b] = clients;
  const fire = a.page.locator('ghs-element .element').nth(0);
  const ice = a.page.locator('ghs-element .element').nth(1);
  const elements = () => a.page.evaluate(() => (window as any).gameManager.game.elementBoard.map((element: any) => element.state));

  const arrived = await arrives(a, b, () => b.act('element.toggle', FIRE));
  await expect(fire, 'fire shows as locked').toHaveClass(/lockout/, { timeout: 200 });
  await expect(fire, 'fire is highlighted as just changed').toHaveClass(/lockout-changed/);
  await expect(ice, 'ice stays live').not.toHaveClass(/lockout/);
  const before = await elements();
  const sent = a.sentUpdates();
  await fire.click({ force: true });
  expect(Date.now() - arrived, 'precondition: the harness tapped inside the window').toBeLessThan(LOCKOUT);
  // a single tap waits for a possible double tap before it counts
  await a.page.waitForTimeout(500);
  await settle(a, b);
  expect(a.sentUpdates(), 'the tap on fire sent nothing').toBe(sent);
  expect(await elements(), 'the elements did not change').toEqual(before);

  await ice.click();
  await expect.poll(() => a.sentUpdates(), { message: 'a tap on ice inside the window still works' }).toBeGreaterThan(sent);
  await settle(a, b);

  await expect(fire, 'fire unlocks after the window').not.toHaveClass(/lockout/, { timeout: LOCKOUT + 500 });
  const unlocked = a.sentUpdates();
  await fire.click();
  await expect.poll(() => a.sentUpdates(), { message: 'a tap on fire after the window works' }).toBeGreaterThan(unlocked);
});

test("another player's health change locks health in an open figure window, with the new value", async ({ browser }) => {
  const { code, clients } = await table(browser);
  const [a, b] = clients;
  const spellweaver = health(await serverSnapshot(code), 'spellweaver')!;

  await a.page.locator('ghs-character', { hasText: 'Spellweaver' }).locator('span.name').first().click();
  const dialog = a.page.locator('ghs-entities-menu-dialog');
  const minus = dialog.locator('.entity-container ghs-pointer-input.button').first();
  const shown = dialog.locator('.entity-container .badge-left').first();
  await expect(shown).toHaveText(String(spellweaver));

  const arrived = await arrives(a, b, () => b.act('character.hp', SPELLWEAVER, -3));
  await expect(minus, 'the health button shows as locked').toHaveClass(/lockout/, { timeout: 200 });
  await expect(shown, 'the window shows the new value').toHaveText(String(spellweaver - 3));
  await expect(shown, 'the new value is highlighted as just changed').toHaveClass(/lockout-changed/);
  await minus.click({ force: true });
  expect(Date.now() - arrived, 'precondition: the harness tapped inside the window').toBeLessThan(LOCKOUT);
  await a.page.waitForTimeout(300);
  await expect(shown, 'the tap inside the window changed nothing').toHaveText(String(spellweaver - 3));

  await expect(minus, 'health unlocks after the window').not.toHaveClass(/lockout/, { timeout: LOCKOUT + 500 });
  await expect(shown, 'the highlight ends with the lockout').not.toHaveClass(/lockout-changed/);
  await minus.click();
  await expect(shown).toHaveText(String(spellweaver - 4));
  const sent = a.sentUpdates();
  await a.page.keyboard.press('Escape');
  await expect.poll(() => a.sentUpdates(), { message: 'closing the window sent the change' }).toBeGreaterThan(sent);
  await settle(a, b);

  const server = await expectSynced(code, a, b);
  expect(health(server, 'spellweaver'), "B's -3 and A's -1 after the window").toBe(spellweaver - 4);
});

test('your own change locks nothing', async ({ browser }) => {
  const { clients } = await table(browser);
  const [a, b] = clients;
  await a.act('element.toggle', FIRE);
  await settle(a, b);
  await expect(a.page.locator('ghs-element .element').nth(0)).not.toHaveClass(/lockout/);
  await expect(b.page.locator('ghs-element .element').nth(0), 'the other player sees it locked').toHaveClass(/lockout/);
  const sent = a.sentUpdates();
  await a.page.keyboard.press('Control+z');
  await expect.poll(() => a.sentUpdates(), { message: 'Ctrl+Z right after an own change sends the undo' }).toBeGreaterThan(sent);
});
