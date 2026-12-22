# Import Playnite Achievements

Brings the achievements that the **PlayniteAchievements** plugin tracks in Playnite into Heronite,
for the games you imported from Playnite. Nothing leaves your computer.

## What you need

- Heronite 2.3 or newer.
- Your Playnite games already in Heronite. They have the app name `playnite_<Playnite game id>`;
  that id is how the extension matches games.
- The PlayniteAchievements plugin in Playnite, with your games scanned.

## Steps, in order

1. **Export from Playnite.** Open PlayniteAchievements, go to **Settings → Maintenance** and
   export your data. It writes a folder named `achievement_export_<date>_<time>` into the
   plugin's data folder:

   `%APPDATA%\Playnite\ExtensionsData\e6aad2c9-6e06-4d8d-ac55-ac3b252b5f7b`

   (A portable Playnite keeps it in its own folder, under `ExtensionsData`.) The file this
   extension reads is `achievementsummary.csv` inside that export folder.

2. **Install the extension.**

3. **Optional: set it up once.** In **Settings → Extensions → Import Playnite Achievements**:
   - **PlayniteAchievements data folder**: the folder from step 1. The newest export in it is
     imported without asking.
   - **achievementsummary.csv**: one file to import every time. It is used before the folder.
   - **Offer a detailed log after an import** (off by default).

   Leave the first two empty and the extension asks you each time.

4. **Run it.** Use the command palette (**Import Playnite achievements…**) or the ☰ menu row of
   the same name.

5. **Choose the export** (only if you did not set one in step 3). The first dialog repeats step 1.
   - **Find the newest export**: pick the data folder. The newest `achievement_export_` folder is
     shown for you to confirm.
   - **Pick achievementsummary.csv myself**: choose the file directly.
   - **Copy the data folder path**: copies the path above so you can paste it into the address
     bar of the folder dialog (Windows expands `%APPDATA%` there).

6. **Read the report.** It tells you how many games and achievements were imported, how many
   duplicates were resolved or rows skipped, which games in the export are not in Heronite, and how
   many of your Playnite games have no achievements in the export.

7. **Check a game.** Open a game's page: its Achievements section shows them with an
   "Imported · Import Playnite Achievements" chip.

## The detailed log (optional)

With **Offer a detailed log after an import** on, you are asked after the import whether to save a
text file. It lists every imported game, the Playnite games with no achievements in the export,
the games in the export that are not in Heronite, each skipped row, each duplicate (what was kept and
what was dropped), values that were changed or left out, and any game Heronite refused. With the
setting off nothing is asked and nothing is saved.

## Rules

- Columns used: `PlayniteGameId`, `ApiName`, `AchievementName`, `Description`, `Unlocked`,
  `UnlockTimeUtc`, `Hidden`, `GlobalPercentUnlocked` (as rarity) and `TrophyType` (platinum, gold,
  silver or bronze). The other columns are ignored.
- If a game has the same `ApiName` twice, the unlocked row is kept; of two unlocked rows, the one
  with the newer unlock time.
- Imported achievements only show for games that have none from another source (store,
  RetroAchievements, the game's files or an emulator). Heronite keeps showing its own in that case.
- Running it again replaces this extension's earlier import for the games in the file. Each batch
  is an entry in Settings → Extensions → this extension → UI & Activity, where it can be undone
  (Heronite keeps the last five).
- One extension owns a game's imported achievements. If another extension already imported them,
  Heronite refuses and the report says so.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| "None of the … games has an appName starting with playnite_" | The games were not imported from Playnite, or Heronite names them differently. |
| "Ran longer than its turn budget" | Open Heronite's log: the lines starting `import-playnite-achievements:` name the stage it was in. |
| "The file is too big to read within the 30 second limit" | The export is very large for this computer. Export fewer games or try again. |
| A game lists no achievements after the import | It already has achievements from its store, RetroAchievements, its files or an emulator. |
| The settings fields are refused when installing | Run `heronite-rs ext check` and send the message. |
