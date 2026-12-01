# heroforge-exporter

Exports a HeroForge model, posed and with its base, as a binary STL.

It opens the model in Chromium via Playwright, reads the meshes from the 3D scene and writes `heroforge_<id>.stl`.

## Usage

```sh
npm install
npx playwright install chromium   # first time only
node extract_correct.mjs -i "https://www.heroforge.com/load_config%3D535942285/" -o ./out
```

- `-i, --input`: HeroForge link with `load_config=<id>`
- `-o, --output`: output folder (default: current directory)

A browser window opens for about 30 seconds while the model loads.
