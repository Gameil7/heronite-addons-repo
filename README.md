# Heronite extensions

Extensions for [Heronite](https://github.com/RafaelGoulartB/Heronite). Each is a folder with an
`extension.toml` and a JavaScript module, sandboxed, and asks only for the permissions it uses.

| Extension | What it does | Needs |
| --- | --- | --- |
| [Import Playnite Achievements](extensions/import-playnite-achievements) | Imports achievements from a PlayniteAchievements CSV export into Heronite games that came from Playnite. | Heronite 2.3+ |

## Install

- **From Heronite:** open ☰ → Add-ons → Extensions and install it from the add-ons list.
- **From a package:** build one, then use **Install from file…** in the same place.

  ```sh
  heronite-rs ext pack extensions/import-playnite-achievements dist
  ```

## Try one from its folder

Close Heronite first, then:

```sh
heronite-rs ext check extensions/import-playnite-achievements
heronite-rs --ext-dev extensions/import-playnite-achievements
```

Create an [Issue](https://github.com/Gameil7/heronite-addons-repo/issues/new/choose) for bugs/errors.

## License

Each extension is under the license in its own folder, MIT unless it says otherwise.
