import { Browser, expect, test } from '@playwright/test';
import { BRUTE, Client, health, party, serverGame, serverSnapshot, settle, SPELLWEAVER } from './harness';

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

// Windows with unsaved changes (docs/multi-user-resilience.md, "Collisions in the UI"): the figure window applies its
// change as a difference when it closes, so a change another player makes to the same field meanwhile would be
// added to silently. Case 1: the window warns at once, keeps the unsaved change on top of the new value and locks
// the field. Case 3 (nothing unsaved) only locks.

async function openSpellweaver(a: Client) {
  await a.page.locator('ghs-character .title .name', { hasText: /spellweaver/i }).click();
  const dialog = a.page.locator('ghs-entities-menu-dialog');
  return {
    dialog,
    minus: dialog.locator('.entity-container ghs-pointer-input.button').first(),
    shown: dialog.locator('.entity-container .badge-left').first(),
    warning: dialog.locator('.remote-change')
  };
}

test("another player's change to a field the open window holds a change to warns and keeps both", async ({ browser }) => {
  const { code, clients } = await table(browser, 'window-warning');
  const [a, b] = clients;
  const spellweaver = health(await serverSnapshot(code), 'spellweaver')!;
  const { minus, shown, warning } = await openSpellweaver(a);
  await expect(shown).toHaveText(String(spellweaver));
  await minus.click();
  await expect(shown).toHaveText(String(spellweaver - 1));
  await minus.click();
  await expect(shown, "A's unsaved -2").toHaveText(String(spellweaver - 2));
  await expect(warning).toHaveCount(0);

  a.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -3);
  await b.flush();
  const arrived = Date.now();
  await a.releaseIncoming();
  await expect(warning, 'the window warns at once').toHaveText("Another player changed Spellweaver's health while you were editing it.", {
    timeout: 200
  });
  await expect(minus, 'the health button shows as locked').toHaveClass(/lockout/);
  await expect(shown, "B's change with A's unsaved -2 on top").toHaveText(String(spellweaver - 5));
  await minus.click({ force: true });
  expect(Date.now() - arrived, 'precondition: the harness tapped inside the window').toBeLessThan(LOCKOUT);
  await a.page.waitForTimeout(300);
  await expect(shown, 'the tap inside the lockout changed nothing').toHaveText(String(spellweaver - 5));

  await expect(minus, 'health unlocks after the lockout').not.toHaveClass(/lockout/, { timeout: LOCKOUT + 500 });
  await expect(warning, 'the warning stays after the lockout').toHaveCount(1);
  await expect(shown, 'the unsaved change was kept').toHaveText(String(spellweaver - 5));
  const sent = a.sentGames();
  await a.page.keyboard.press('Escape');
  await expect.poll(() => a.sentGames(), { message: 'closing the window sent the change' }).toBeGreaterThan(sent);
  await settle(a, b);

  expect(health(await serverSnapshot(code), 'spellweaver'), "B's -3 and A's -2").toBe(spellweaver - 5);
  expect(health(await b.snapshot(), 'spellweaver'), 'B shows both changes').toBe(spellweaver - 5);
});

test("another player's change to a different field doesn't warn the open window", async ({ browser }) => {
  const { code, clients } = await table(browser, 'window-other-field');
  const [a, b] = clients;
  const start = await serverSnapshot(code);
  const spellweaver = health(start, 'spellweaver')!;
  const brute = health(start, 'brute')!;
  const { minus, shown, warning } = await openSpellweaver(a);
  await minus.click();
  await expect(shown).toHaveText(String(spellweaver - 1));
  await minus.click();
  await expect(shown, "A's unsaved -2").toHaveText(String(spellweaver - 2));

  a.holdIncoming();
  await b.act('character.xp', SPELLWEAVER, 2);
  await b.act('character.hp', BRUTE, -3);
  await b.flush();
  await a.releaseIncoming();
  await expect
    .poll(() => a.page.evaluate(() => (window as any).gameManager.game.figures.find((f: any) => f.name === 'spellweaver').experience))
    .toBe(2);
  await a.page.waitForTimeout(200);
  await expect(warning, "B's experience change and B's change to another character don't warn").toHaveCount(0);
  await expect(minus, 'health stays live').not.toHaveClass(/lockout/);
  await expect(shown).toHaveText(String(spellweaver - 2));

  await a.page.keyboard.press('Escape');
  await settle(a, b);
  const server = await serverSnapshot(code);
  expect(health(server, 'spellweaver')).toBe(spellweaver - 2);
  expect(health(server, 'brute')).toBe(brute - 3);
});

// Bless, curse, empower and enfeeble lock the whole attack modifier deck. The window holds them as counts and adds them
// to the deck as it is when it closes, so a draw meanwhile came from the deck without them and the server sees no
// collision: the warning is the only signal.

test("another player's draw from a deck the open window adds a curse to warns, and the curse goes in on close", async ({ browser }) => {
  const { code, clients } = await table(browser, 'window-deck-draw');
  const [a, b] = clients;
  const deck = (model: any) => model.characters.find((character: any) => character.name === 'spellweaver').attackModifierDeck;
  const curses = (model: any) => deck(model).cards.filter((id: string) => id === 'curse').length;
  // a draw needs a started round, which needs every character's initiative
  await b.act('character.initiative', BRUTE, 20, false);
  await b.act('character.initiative', SPELLWEAVER, 30, false);
  await b.act('round.next', 1, false);
  await settle(a, b);
  expect(await b.page.evaluate(() => (window as any).gameManager.game.state), 'precondition: the round started').toBe('next');
  await a.page.waitForTimeout(LOCKOUT + 500);
  const start = await serverGame(code);
  expect(curses(start), 'precondition: no curse in the deck').toBe(0);

  const { dialog, warning } = await openSpellweaver(a);
  const plus = dialog.locator('.item:has(.curse-count) + .item ghs-pointer-input.button');
  await plus.click();
  await expect(dialog.locator('.curse-count'), "A's unsaved curse").toHaveText('1');
  await expect(warning).toHaveCount(0);

  a.holdIncoming();
  await b.act('attackModifierDeck.draw', SPELLWEAVER, 1);
  await b.flush();
  await a.releaseIncoming();
  await expect(warning, 'the window warns at once').toHaveText(
    "Another player drew from Spellweaver's attack modifier deck while you were adding a curse.",
    { timeout: 200 }
  );
  await expect(plus, 'the deck shows as locked').toHaveClass(/lockout/);
  await expect(plus, 'the deck unlocks after the lockout').not.toHaveClass(/lockout/, { timeout: LOCKOUT + 500 });
  await expect(warning, 'the warning stays after the lockout').toHaveCount(1);

  const sent = a.sentGames();
  await a.page.keyboard.press('Escape');
  await expect.poll(() => a.sentGames(), { message: 'closing the window sent the curse' }).toBeGreaterThan(sent);
  await settle(a, b);

  const server = await serverGame(code);
  expect(deck(server).current, "B's draw").toBe(deck(start).current + 1);
  expect(curses(server), "A's curse is in the deck on the server").toBe(1);
  const onB = await b.page.evaluate(() => (window as any).gameManager.game.toModel());
  expect(deck(onB).current, 'B shows its draw').toBe(deck(start).current + 1);
  expect(curses(onB), "B shows A's curse").toBe(1);
});

test("another player's change to a field the open window holds no change to locks it without a warning", async ({ browser }) => {
  const { code, clients } = await table(browser, 'window-no-change');
  const [a, b] = clients;
  const spellweaver = health(await serverSnapshot(code), 'spellweaver')!;
  const { minus, shown, warning } = await openSpellweaver(a);
  await expect(shown).toHaveText(String(spellweaver));

  a.holdIncoming();
  await b.act('character.hp', SPELLWEAVER, -3);
  await b.flush();
  await a.releaseIncoming();
  await expect(minus, 'the health button shows as locked').toHaveClass(/lockout/, { timeout: 200 });
  await expect(shown, 'the window shows the new value').toHaveText(String(spellweaver - 3));
  await expect(warning, 'no warning without an unsaved change').toHaveCount(0);
  await expect(minus, 'health unlocks after the lockout').not.toHaveClass(/lockout/, { timeout: LOCKOUT + 500 });
  await expect(warning).toHaveCount(0);
});

test('your own change locks nothing', async ({ browser }) => {
  const { clients } = await table(browser, 'lockout-own');
  const [a, b] = clients;
  await a.act('element.toggle', FIRE);
  await settle(a, b);
  await expect(a.page.locator('ghs-element .element').nth(0)).not.toHaveClass(/lockout/);
  await expect(b.page.locator('ghs-element .element').nth(0), 'the other player sees it locked').toHaveClass(/lockout/);
});
