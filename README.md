[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ardimakefun/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ardimakefun/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze — Squeeze screenshots into the smallest PNG

Entry for the make.fun bounty [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127) (27 November 2026).

## What it does

`main.ts` is a single program (Node 22, TypeScript erasable syntax, built-in modules only) that rewrites each 1280×720 RGBA screenshot as a lossless PNG in as few bytes as possible. Every pixel's R/G/B/A decodes exactly the same, including the colour of fully transparent pixels.

It uses its own PNG decoder, colour-type reduction, a palette ordered by luminance, 7 filter candidates per row, and a hand-written optimal-parse DEFLATE encoder.

## Measured results (practice set, official kit scorer)

- **Entry score: 699,568 / 1,000,000** (8/8 instances answered)
- **House baseline fixed-paeth 1.0.0 on the same set: 420,399**
- Margin: **+279,169**, wins on 8/8 instances
- Lossless: 0 pixels / 0 bytes different on all 8 instances
- Deterministic: byte-identical outputs across repeated runs
- Runtime: ~25 s on 1 CPU for the whole 8-instance set (limit 60 s); peak memory ~198 MiB (limit 512 MiB)
- Repository: 34,048 bytes (limit 1 MiB)

## Run

```sh
node main.ts
```

The program reads instances from `/input/<id>/image.png` and writes `/output/<id>/image.png`, creating the output directories itself.
