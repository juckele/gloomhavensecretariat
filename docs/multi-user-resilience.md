# Multi-User Resilience

Design doc, 2026-12-10

## Summary

At a multi-user table today, edits that cross on the way to the server are lost without warning. Instead, the server should merge each update into the current game state instead of keeping one update and dropping the other. 

The proposal in a nutshell:

- Each update notes what it was built from: a server revision the client applied, or the client's own previous update.
- The server diffs the update against that base and applies the change to its current game state.
- If another user changed the same thing since the updates base, the server rejects the update and sends its current game state. The client then warns that the change wasn't applied.
- A client ignores game states that don't account for all its updates yet, waiting for the updates from the server to incorporate all of its local changes.
- Undo names the revision it reverts. The log shows which changes were rejected and numbers rows by server revision. Most of the client work is in the log and undo, not in sync itself.
- Changes to both the client and server are required for the MUR (Multi-User Resilience) functionality, but a mix of MUR and non-MUR clients/servers continues to behave at least as well as today.

## How sync works today

Every change sends the whole game state with `revision + 1` (`StateManager.after()`), and the server compares that one number with its own (`MessageHandler`, around line 208):

| Incoming revision | What the server does |
|---|---|
| Higher | Replaces its game state with the update and sends it to the other clients |
| Equal | Drops the update, keeps only `playSeconds`, sends its own game state to the other clients, and tells the sender nothing |
| Lower | Answers `invalid revision`; the client undoes its last step |

A client applies every `game` message it receives, even one older than its own state. The server also reads each update into its typed `GameModel`, so a field it doesn't model is lost on the way through.

A revision number doesn't name a state. Client A's revision 7 and client B's revision 7 are different game states, so the server can't tell what an update was built on. Two edits made from the same game state can't both survive, and the client that loses usually isn't told.

## Naming what an update was built on

Each update names the state it was built on, and each game state the server sends says which of the client's updates it accounts for. The fields sit on the message, beside `type` and `undoinfo`, not inside the game state.

| Field | Sent by | Meaning |
|---|---|---|
| `client` | Client | An id for this tab of the app, kept across reconnects and reloads |
| `seq` | Client | This update's number from this client: 1, 2, 3 and so on |
| `builtOn` | Client | `rev 9`: built on server revision 9, a game state the client applied. `seq 2`: built on the client's own update 2 |
| `ack` | Server | The highest `seq` from this client that the server has handled, merged or rejected |

The client sets `builtOn` by one rule. After applying a server game state, its next update is built on that revision. After sending an update, its next update is built on that update. The server only looks the base up, in its history or among the client's updates; it infers nothing.

A client applies only game states that account for all its updates. So a revision it builds on already holds everything it sent before.

![builtOn and ack in a crossing edit: two clients, six messages](multi-user-resilience-crossing-edit.png)

B's edit lands first, as revision 7. A's second update is built on its first, so its change is only Brute 8. A skips revisions 7 and 8, which don't account for its second update, and applies revision 9. Skipped game states don't change what the next update is built on.

A reconnect keeps the client id and the numbering. The client resends every update the server hasn't acknowledged, and the server ignores a `seq` it has already handled. Every reply acknowledges, including errors and the reply to `request-game`, so a client never waits for an `ack` that won't come.

![a reconnect resends what wasn't acknowledged](multi-user-resilience-reconnect.png)

To look bases up, the server keeps a short history in memory: each game's recent game states by revision, and each client's recent updates. Nothing new is written to disk, so the database and its schema don't change. The history prunes itself by depth and by age, whether or not clients are still connected: at most 64 revisions per game, and nothing older than 5 minutes, both server settings. That covers updates in flight, and an idle game's history empties on its own. A game state measured 9 to 16 KB early in a campaign and about 52 KB late in one, so 64 revisions hold about 0.6 to 3.3 MB per game in play. Resends after a reconnect carry their base with them: the last server game state the client applied, which it holds as a snapshot. So a client that was offline for an hour still merges. The server also keeps the last seq it handled for each client, a few bytes each, for 24 hours, so a resend is never applied twice. If it has lost that record, after a restart or a longer absence, it can't tell whether a resend already landed, so it rejects it rather than guess. The client words this rejection as uncertain on purpose (see Collisions in the UI). The game state it's sent shows the truth either way.

![a resend after a server restart](multi-user-resilience-server-restart.png)

## Server merge

Each accepted update becomes exactly one new server revision, so one revision is still one change. The log and undo rely on that.

For each update the server:

1. Looks up the base named by `builtOn`. A base it doesn't have, or an update of this client's that it rejected, means a rejection.
2. Diffs the base against the update: the change this client made.
3. Diffs the base against its current game state: what others changed meanwhile.
4. If the two changes touch the same collision group (below), rejects the update.
5. Otherwise applies the change to its current game state, stores it as the next revision, and sends it to every client, the sender included. Each copy carries that client's own `ack`, plus the change's `undoinfo`.

A rejection carries forward: every later update built on a rejected one is rejected too. The server can't tell whether a later change depended on the rejected one.

![a rejection carries forward](multi-user-resilience-rejection-carries-forward.png)

### Matching list entries

Lists are matched by identity, not by position. Turn order sorts the figures, so a diff by index would attach an edit to the wrong figure.

| List | Matched by |
|---|---|
| Characters, monsters | Edition and name, as in `figureIdentifier` |
| Monster standees | Standee number |
| Character summons, objective containers | `uuid` |
| Conditions on an entity | Condition name |

### Collision groups

A collision group is a set of paths in the game state that the merge treats as one thing: two changes collide when both changed something in the same group since the base. Groups exist only in the server's merge function. The game state's JSON doesn't change, and clients see a group only by name, in a rejection's reason. Groups are as small as the rules allow, so that parallel play merges.

The merge uses them like this:

1. It diffs the base against the update, and the base against the current game state. Each difference is a JSON path, with list entries matched by identity as in the table above.
2. It maps each path to the name of its group, using the first row of the table below that fits.
3. If a group name is in both diffs, it rejects the update and names that group.
4. Otherwise it copies the update's changed paths into the current game state. Counter groups are the one exception: their numbers merge as amounts.

A group's name is built from the identities of the entries it sits in, such as `value:gh-bandit-guard/elite-3/health`, so the same thing gets the same name in every diff.

| Group name | Paths it covers | Rule |
|---|---|---|
| `turn` | `state` (draw or play), `round`, `roundResets`, `roundResetsHidden`, the order of `figures`, `active` and `off` on every character, monster, standee, objective container and objective entity, and `active` and `afterTurnActive` on every summon | Any two changes to turn state collide, even on different figures. Ending a turn, starting a round, re-sorting and dragging a figure are all turn changes. The order changes only when ids present in both base and update appear in a different relative order; an id added or removed is a presence change |
| `presence:<figure>`, `presence:<figure>/<entity>` | A figure in `figures` and its model list, or a standee, summon or objective entity, being there | Two players adding the same standee collide. A removal also claims every group inside what it removes, so editing a standee someone else removed collides. The exception is removing a dead standee, which claims only its presence group: if the standee is still dead in the current game state, the removal lands, even if someone marked conditions on it meanwhile. It still collides with a heal or an undo of the kill, since those change its health |
| `value:<figure>/<field>` | One field on a character, monster or objective container: health, maxHealth, experience, loot, initiative, level, exhausted, absent, longRest, isAlly, and so on | If only one side changed it, that change lands. If both did, the later update is rejected, even when both lower the same monster's health |
| `value:<figure>/<entity>/<field>` | One field on a standee, summon or objective entity: health, maxHealth, marker, revealed, dormant, and so on | As above |
| `value:<…>/<field>` for lists and objects | A list or object field on any of those, taken whole: immunities, markers, tags, extraActions, lootCards, treasures, battleGoals, and a character's progress and scenarioStats | As above |
| `condition:<…>/<name>` | One condition entry on a character, standee or summon, with its value, state and highlight | Adding, removing or changing it. Two players poisoning the same standee collide; poison and wound from two players don't |
| `value:party/<field>` | One field of the current party, in both copies the game state holds (`party`, and its entry in `parties`), together with its top-level twin where it has one. The twins are `edition`, `conditions`, `battleGoalEditions`, `filteredBattleGoals`, `unlockedCharacters`, `level`, `levelCalculation`, `levelAdjustment`, `bonusAdjustment`, `ge5Player`, `playerCount` and `solo`; during play the top-level copy is the live one. Covers reputation, prosperity, morale, inspiration, donations, soldiers, defense, weeks, name, location, notes, achievements, the scenario lists, buildings, characters, retirements, and so on; lists and objects are taken whole | As for figures. Switching the current party changes every party field and every twin at once, so it claims every party group and collides with any concurrent party edit |
| `value:party/loot/<type>`, `value:party/factionReputation/<faction>` | One key of the party's resources (lumber, metal, hide, herbs, and so on) or of its faction reputation | As above. Wood and metal changed at once both land |
| `deck:town-guard` | The party's `townGuardDeck` | A draw and a shuffle can't be merged, so two changes to one deck collide |
| `presence:parties/<id>`, `value:parties/<id>` | Another party in `parties`, being there, and taken whole | Edited rarely. Adding or removing a party is a presence change |
| `deck:monster-am`, `deck:ally-am` | `monsterAttackModifierDeck`, `allyAttackModifierDeck`: current, cards, discarded, revealed, active, state | As for the town guard deck |
| `deck:<character>-am` | A character's `attackModifierDeck` | As above |
| `deck:<monster>-ability` | A monster's ability, abilities, revealedAbilities, lastDraw, drawExtra and abilityVisible | As above |
| `deck:loot` | `lootDeck`, `lootDeckEnhancements`, `lootDeckFixed`, `lootDeckSections`, and the party's copies of the last three | As above |
| `deck:challenge` | `challengeDeck` | As above |
| `element:<type>` | One entry's state in `elementBoard` | Elements change independently |
| `counter:<identifier>` | One row of `entitiesCounter`: total and killed | Amounts: the server adds the update's difference to the current numbers. No player sets these; the client derives them from other changes. Emptying the list, as a scenario reset does, claims every row |
| `scenario` | `scenario`, `sections`, `scenarioRules`, `appliedScenarioRules`, `discardedScenarioRules`, `activeScenarioRules`, `finish`, `eventDraw` | Coarse: changing the scenario resets most of the rest, so any two changes to the scenario, its rules or its finish collide |
| `value:game/<field>` | Any other top-level field, taken whole: `ge5PlayerCapped`, `unlockedPersonalQuests`, `favors`, `favorPoints`, `keepFavors`, `gameClock`, `totalSeconds`, and any field added in a later version | As for figures |

Changes such as ending a round touch many groups, so they collide with any concurrent change to those groups. The diff decides that; there's no hand-written list of commands.

Some fields are bookkeeping, not changes, and are never diffed: `revision`, `revisionOffset`, `server`, `serverPing` and `playSeconds` are set by the server, and version is the model's format; `seed` is taken from the latest update that advanced it. `entitiesCounter` merges as counter groups. Two kills of different standees both count; two kills of the same standee already collide on its health. Figure order is part of the turn group. So that two clients sorting the same figures always agree, the sort breaks ties by figure id, not by the translated name it uses today (RoundManager.sortFiguresByTypeAndName).

### Rejection

The sender gets a `rejected` message naming its `seq` and the reason: the collision group that collided, or that the server can't tell whether the update already landed. Then comes the current game state. A non-MUR client gets `invalid revision`, then the current game state.

### Implementation notes

- Merge JSON trees (`JsonElement`), not `GameModel`, so fields the server doesn't model survive.
- Write the merge as a pure function of base, update and current game state, so it can be unit tested on its own.
- Run the permission checks (`PermissionChecks`) on the client's change rather than on the whole game state.
- The REST API in `GameController` has two endpoints that write the game state. `POST /game` takes a whole game state under the same revision rules as the WebSocket, silent drop included, so it goes through the merge and returns 409 Conflict when the merge rejects it. `POST /game/initiative` sets one character's initiative on the current game state, which is already a one-field merge; it needs no change. `POST /game/command` is out of scope: it writes nothing itself, only asks the host client to run a command, and stays fire-and-forget. The update the host sends merges like any other.

## Client changes

Sync itself needs little on the client: the new fields, one rule for incoming game states, and resending after a reconnect. No command replay is needed. The log and undo are most of the work (next section).

- **Fields.** A client id is made once per tab and kept in its session storage, so a reload keeps it. It is per tab, not per device, because each tab has its own connection, game, undo stack and unacknowledged updates, and the server counts seqs per id: two tabs sharing one would see each other's updates as already handled. A duplicated tab, which copies the session storage, finds the id held by the other tab (a web lock) and makes a new one. Another server or game code starts a new id. `seq` counts up across reconnects. `builtOn` follows the rule above. Every message carries `client`, so every reply carries the `ack`; only `game`, `game-undo` and `game-redo` carry `seq` and `builtOn`.
- **Skip game states that are behind.** A game state whose `ack` is below the client's last `seq` doesn't account for all its updates. The client doesn't apply it, take an undo snapshot or start an input lockout. It does log the change the game state carries. A later game state will cover everything, so the screen never jumps back.
- **A steady burst.** While a player taps faster than the round trip, `ack` trails behind, and that player sees others' changes only when it catches up: within about one round trip of their last tap.
- **Reconnects.** On reconnect the client resends every update the server hasn't acknowledged, in order.
- **Rejections.** On `rejected`, the client applies the current game state that follows, which drops its change and those built on it. It shows a short notice and logs the rejected change.
- **Non-MUR servers.** The reply to `request-game` from a MUR server says it can merge: `"mur": 1` beside `type`, with its `ack`. Until a connection's reply says so, the client keeps today's behaviour: it applies every game state, keeps nothing to resend, and resends nothing.
- **Figure sort.** `sortFiguresByTypeAndName` breaks ties by figure id instead of the translated name, so two devices sorting the same figures agree on the order, and a different order is always a real turn change.

### Collisions in the UI

Two edits to the same value are a collision, including two players editing one monster's health: the later one is rejected, not added to the first. The players settle it at the table.

- **Flag it.** The rejected player sees a short notice on the value itself, such as the standee's health, which shows the server's number. The log gets a rejected entry. When a rejection carries forward to later updates, the notice and the log list every change that was dropped, not only the one that collided. When the server can't tell whether the change landed, the notice doesn't claim either way: "Not confirmed: Living Bones −1. The connection was interrupted; check the board."
- **Only for this player's changes.** A notice is only for a change a player made on this device. Automatic changes (removing a dead standee, the game clock clocking in or out) and remote commands from the REST API go in the log only when they're rejected, directly or carried forward, and the list of dropped changes leaves them out. The player didn't make them, and the game clock's changes happen while the app is hidden.
- **Input lockouts.** A lockout can't prevent a collision: a collision means two updates crossed on the network, before either client saw the other's change. A lockout covers the gap after that, between another player's change reaching the screen and this player noticing it. A tap in that gap is built on the new state, so the server accepts it, even though the player meant it for the old value. So when another player's change lands, the controls for what it changed are disabled on this screen for one lockout period. The period is one global setting, 1 second to start, adjustable in the client settings. Lockouts go on the controls that are easy to tap by accident: undo and redo, the elements, drawing from a deck and shuffling it, a character's experience and initiative, and every field in the standee and figure menus (the black windows). A lockout is per control: another player changing fire locks fire, not ice.
- **Windows with unsaved changes.** The standee and figure menus hold a change while they're open and apply it when the window closes, as a difference onto whatever the field holds by then (`helpers/health.ts`). If another player's change to the same field lands while the window is open, the closing update is built on a state that already has it, so the server accepts it and both land: two players each marking Black Imp 2 down 2 take 4 off. The server can't see this, so the client has to. What happens depends on the order:
   1. **The other change lands while this window holds an unsaved change to that field.** The window warns at once, before it's closed: "Another player changed Black Imp 2's health while you were editing it." It keeps the unsaved change, shown on top of the new value, and locks the field for one lockout period. If the player still means it, they close the window and it applies on top of the other player's change; if not, they set it back to zero first.
   2. **The window closes first and the two updates cross on the network.** The server rejects the later one, and its player gets the rejection notice: "Your change to Black Imp 2's health was rejected: another player changed it at the same time."
   3. **The other change lands before this player touches the field.** The window shows the new value and locks the field for one lockout period, with no warning.

![an edit lands under an open window](multi-user-resilience-open-window.png)

## Log view and undo

The log and undo need the most work: they key on server revisions, log rejected changes, and undo by naming a revision.

Today each client keeps its own log (`HistoryManager`), stored with `append` and `trim`. Entries and undo snapshots are keyed by effective revision, `revision − revisionOffset`, and `buildHistory` matches them by revision ranges. A remote change is logged as `serverSync` plus the sender's `undoinfo`. The undo dialog lists snapshots and the entries linked to them, and disables its undo rows while the game state is ahead of the log (`undoOffset`, the `state.missing` warning).

| Change | Why |
|---|---|
| Key the log and undo on server revision, online and offline | `revisionOffset` moves with every undo and automatic change, on each client separately, so effective revisions differ across devices. Your own change is keyed by its seq until its ack names a revision; offline, that lasts until the reconnect, and the entry shows as pending. A MUR client doesn't use revisionOffset at all; it stays only for non-MUR servers |
| Renumber and re-sort your own entries when their `ack` arrives, and rewrite the stored log | The server may store your change under a later revision than you logged. `undoneEntries` reads a lower revision after a higher one as "an older game state was loaded" and drops entries, so order matters. Append-only storage can't renumber, so the log is rewritten with `writeArray` |
| List every entry, not only those linked to snapshots | Changes from skipped game states have no snapshot of their own |
| Don't raise the missing-entries warning for skipped game states | It disables every undo row while it shows |
| Log rejected changes | A new entry type, shown with a warning: "Not applied: Living Bones −1. Another player changed its health at the same moment." It links to no snapshot and can't be undone |
| Same numbers on every device | Rows show the server revision, so "#42" is the same change at every seat running a MUR client |

### Undo and redo name a revision

After skipped game states, one applied game state can cover several changes, so restoring the previous snapshot would undo all of them. Undo instead names the revision it reverts: an `undo` message saying "revert #42". If the server still holds revision 42 and the one before it, it reverses that change. If they've been pruned, the client sends its own snapshots from before and after #42 with the message. Where #42 came in with skipped game states, the client's snapshots cover several changes, and undo reverts them together, as it does today. Either way the server merges the result as a new revision. It collides only if a later change touched the same collision group.

- **Twice at once.** Reverting a revision that is already reverted succeeds and changes nothing, so two players tapping "undo #42" together revert it once.
- **Redo** names the revert it undoes ("redo #43" re-applies what #43 reverted) and merges the same way. A new change still clears redo, as today.
- **Several steps.** Undoing back to a row in the dialog reverts each later revision, newest first, as one update: all of them or none.
- **Depth.** Undo reaches as far back as it does today, because depth comes from the client's own maxUndo snapshots (100 by default, 50 without IndexedDB, a user setting). The server's short history only saves the client from sending them, and a server restart doesn't shorten undo. Offline, undo still restores a snapshot, but as a new change with its own seq, logged as "undo #N" and sent on reconnect like any other, so the log never moves backward.
- **Non-MUR clients** get the result as a plain `game` message. Their `game-undo` handling moves snapshots by their own revisions and would scramble their stacks.

![two players undo the same revision](multi-user-resilience-undo-same-revision.png)

The undo lockout is specified in the test suite but not built yet, and it still matters: the button's label can change between reading it and tapping it. Undo and redo stay disabled for one input lockout period after another player's change is applied, and the button names the change.

## Compatibility and rollout

The server ships first and helps non-MUR clients on its own; the client change follows. Every combination keeps working, but non-MUR clients keep some rough edges:

| Server | Client | Behaviour |
|---|---|---|
| Non-MUR | Non-MUR | Today's behaviour |
| Non-MUR | MUR | The `request-game` reply doesn't say the server can merge, so the client applies every game state, as today |
| MUR | Non-MUR | No `builtOn` arrives. The server guesses the base: the last game state it sent that session, or the session's last update if it sent one since. A `game-undo` already carries the revision it returns to, so undo needs no guess. Most edits still merge successfully; a wrong guess when messages cross can still reject or lose one |
| MUR | MUR | The full design |

Rough edges at a table with non-MUR clients:

- **Rejection.** A non-MUR client answers `invalid revision` by undoing its last step. That logs a phantom undo row and leaves its rejected change on its redo stack, so a later redo re-sends it.
- **Non-MUR clients can see their own actions briefly missing from the board.** When a non-MUR client's update crosses another player's, the other player's game state reaches it first. A non-MUR client applies every game state, so its own change disappears from its screen for a moment; that state has the revision the client is already on, so it logs no row for it. The server then sends the sender the merged game state. A `game` message carries the label (`undoinfo`) of the update it came from, and each client logs it as a remote row under that label, so reusing today's message would label it with the sender's own change and log that a second time. Instead the server labels it with the other players' changes it merged in, which the sender hadn't logged. The sender's log then matches the table: its own change once, and the other player's change once.
- **Numbers.** Non-MUR clients keep numbering rows locally, so "#42" matches only between MUR clients.

![a non-MUR client's update crosses another player's](multi-user-resilience-non-mur-crossing.png)

Play-time sync (`game-update`) keeps its own path, since it changes only `playSeconds` and isn't an edit.

The public server and self-hosted servers upgrade at their own pace, so MUR clients must keep today's behaviour against non-MUR servers for a long time.

## Implementation order

Each pull request either changes nothing visible or turns specific tests green, so it can be reviewed and checked on its own.

1. **Tests.** Land the multi-user suite with today's failing tests marked as expected failures. Each later pull request is reviewed partly by which of them it turns green, and confirming that none turn back to red.
2. **Input lockouts.** They need nothing from the server and help tables today, so they can ship first or alongside the rest. The undo lockout tests cover them.
3. **Server: message fields and history, with no change in behaviour.** Accept `client`, `seq` and `builtOn`, put an `ack` on every reply, and keep the history. The revision rule stays as it is today. Check: the existing tests pass unchanged, and unit tests cover history pruning and its limits.
4. **Server: the merge as a pure function, not yet connected.** It takes the base, the update and the current game state as JSON trees and returns the merged state or a rejection that names the collision groups. Keep the collision groups in one table in the code, so a reviewer can check it row by row against the table above, with at least one unit test per row. If the pull request is too big, land the JSON diff and list-entry matching first, then the groups.
5. **Server: connect the merge, behind a switch.** Guess the base for non-MUR clients, carry rejections forward, return 409 from `POST /game`, label the merged state with the merged-in changes, and run the permission checks on the client's change. Check: the mixed-table tests with non-MUR clients, and the `ServerTests` assertion that is meant to change. A self-hosted server can run it from here.
6. **Client: the new fields.** Send `builtOn` and `seq`, skip game states that are behind, and resend on reconnect, with no UI change. Check: the crossing-edit, double-edit and reconnect tests turn green.
7. **Client: rejections.** Notices on the player's own changes, rejected rows in the log, and "Not confirmed" after a server restart.
8. **Client: the log and undo.** Rows numbered by server revision, and undo and redo by revision.
9. **Client: windows with unsaved changes.** It needs step 6 to know that a remote edit touched a field the window holds, and is otherwise independent of steps 7 and 8.

The mixed-table tests run on every pull request from step 3 on, to show nothing gets worse for tables that still have non-MUR clients.

## Tests

The multi-user suite (`e2e/multiuser` in the client, branch `multiuser-sync-tests`) runs real clients against a real server, with each link's messages held, released or delayed. Today 9 of its 14 tests fail on every run. With this design:

| Test | Expected |
|---|---|
| Simultaneous edits to different characters both survive | Passes: different collision groups merge |
| Every client shows the server state after crossing edits | Passes: clients skip game states that are behind |
| A quick double edit does not erase another player's edit | Passes: the second update's base is the first |
| A client whose edit was rejected as stale ends up showing the server state | Needs a rewrite: its edits no longer collide, so its precondition (a rejection) fails. Make the two edits touch the same collision group |
| An edit made while another player undoes survives the undo | Passes: the undo and the edit touch different collision groups |
| Over a slow link, draws while another player edits health (two tests) | Pass: no losses and no rejections |
| Two players tapping undo at once undo one change | Passes by design: undo names its revision |
| The undo lockout tests | Unaffected: the lockout is its own feature |

On the server, `MultiUserConflictTests` passes, and `ServerTests.sameRevisionUpdateOnlyRefreshesPlaySeconds` changes, since it asserts today's silent drop.

Tests to add:

- [ ] Two players edit the same monster's health at once: the later edit is rejected and flagged
- [ ] Two players draw from the same deck at once: one draw is rejected, visibly.
- [ ] One player draws from a deck while another player shuffles it. The draw or shuffle is rejected visibly.
- [ ] Two players draw or shuffle different decks. Both changes are allowed.
- [ ] One player adds a curse to a monster deck while another player draws for the monster. One action is rejected visibly.
- [ ] A reconnect in the middle of a burst: the client resends, and nothing is lost or applied twice
- [ ] A reconnect after the history pruned the base: the resend merges, using the base the client sends
- [ ] A server restart: a resent update is rejected as not confirmed, not applied twice, and undo still reaches back through the client's snapshots
- [ ] An idle game's history empties after the age limit while its clients stay connected, and never holds more than the depth limit
- [ ] Mixed table (a MUR server, one MUR client, one non-MUR client): changes to different collision groups from each client land on both screens
- [ ] Mixed table: a non-MUR client's colliding update gets `invalid revision` and then the current game state. Both screens end up the same, and the non-MUR client shows no damage beyond the listed rough edges
- [ ] Mixed table: a MUR client's update that collides with a non-MUR client's update gets the normal rejection notice
- [ ] Mixed table: an undo on the MUR client reaches the non-MUR client as a plain `game` message, and the non-MUR client's own undo stack stays intact
- [ ] Mixed table: a non-MUR client's undo (`game-undo`) lands, and the MUR client logs it
- [ ] Mixed table: a non-MUR client's update crosses a MUR client's change to a different collision group. Both changes land, and the non-MUR client's log shows its own change once and the other change once, as a remote row
- [ ] A MUR client on a non-MUR server behaves as today: it applies every game state and keeps using revisionOffset
- [ ] The log: rows numbered by server revision on each client, with rejected entries
- [ ] Undo and redo by revision, including two players undoing the same revision
- [ ] Server unit tests of the merge function, at least one per row of the collision groups table
