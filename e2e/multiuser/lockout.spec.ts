import { Browser, expect, test } from '@playwright/test';
import { health, party, serverSnapshot, settle, SPELLWEAVER } from './harness';

// Input lockouts beyond undo (docs/multi-user-resilience.md, "Collisions in the UI"): when another
// player's change lands, the controls for exactly what it changed stay disabled for one lockout
// period, and the controls for everything else stay live.

const LOCKOUT = 1000;
const FIRE = 1;

async function table(browser: Browser, label: string) {
  const { code, clients } = await party(browser, label);
  for (const client of clients) {
    await client.setUndoLockout(LOCKOUT);
  }
  // let the lockouts from joining the game run out
  await clients[0].page.waitForTimeout(LOCKOUT + 500);
  return { code, clients };
}

test("another player's element change locks that element, not the others", async ({ browser }) => {
  const { clients } = await table(browser, 'lockout-element');
  const [a, b] = clients;
  const fire = a.page.locator('ghs-element .element').nth(0);
  const ice = a.page.locator('ghs-element .element').nth(1);
  const elements = () => a.page.evaluate(() => (window as any).gameManager.game.elementBoard.map((e: any) => e.state));

  a.holdIncoming();
  await b.act('element.toggle', FIRE);
  await b.flush();
  const arrived = Date.now();
  await a.releaseIncoming();
  await expect(fire, 'fire shows as locked').toHaveClass(/lockout/, { timeout: 200 });
  await expect(fire, 'fire is highlighted as just changed').toHaveClass(/lockout-changed/);
  await expect(ice, 'ice stays live').not.toHaveClass(/lockout/);
  const before = await elements();
  const sent = a.sentGames();
  await fire.click({ force: true });
  expect(Date.now() - arrived, 'precondition: the harness tapped inside the window').toBeLessThan(LOCKOUT);
  // a single tap waits for a possible double tap before it counts
  await a.page.waitForTimeout(500);
  await settle(a, b);
  expect(a.sentGames(), 'the tap on fire sent nothing').toBe(sent);
  expect(await elements(), 'the elements did not change').toEqual(before);

  await ice.click();
  await expect.poll(() => a.sentGames(), { message: 'a tap on ice inside the window still works' }).toBeGreaterThan(sent);
  await settle(a, b);

  await expect(fire, 'fire unlocks after the window').not.toHaveClass(/lockout/, { timeout: LOCKOUT + 500 });
  const unlocked = a.sentGames();
  await fire.click();
  await expect.poll(() => a.sentGames(), { message: 'a tap on fire after the window works' }).toBeGreaterThan(unlocked);
});

test("another player's health change locks health in an open figure window, with the new value", async ({ browser }) => {
  const { code, clients } = await table(browser, 'lockout-window');
  const [a, b] = clients;
  const start = await serverSnapshot(code);
  const spellweaver = health(start, 'spellweaver')!;

  await a.page.locator('ghs-character .title .name', { hasText: /spellweaver/i }).click();
  const dialog = a.page.locator('ghs-entities-menu-dialog');
  const minus = dialog.locator('.entity-container ghs-pointer-input.button').first();
  const shown = dialog.locator('.entity-container .badge-left').first();
  await expect(shown).toHaveText(String(spellweaver));

  a.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -3);
  await b.flush();
  const arrived = Date.now();
  await a.releaseIncoming();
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
  const sent = a.sentGames();
  await a.page.keyboard.press('Escape');
  await expect.poll(() => a.sentGames(), { message: 'closing the window sent the change' }).toBeGreaterThan(sent);
  await settle(a, b);

  const server = await serverSnapshot(code);
  expect(health(server, 'spellweaver'), "B's -3 and A's -1 after the window").toBe(spellweaver - 4);
});

test('your own change locks nothing', async ({ browser }) => {
  const { clients } = await table(browser, 'lockout-own');
  const [a, b] = clients;
  await a.act('element.toggle', FIRE);
  await settle(a, b);
  await expect(a.page.locator('ghs-element .element').nth(0)).not.toHaveClass(/lockout/);
  await expect(b.page.locator('ghs-element .element').nth(0), 'the other player sees it locked').toHaveClass(/lockout/);
});
