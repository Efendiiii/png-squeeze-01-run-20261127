# PNG Squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Efendiiii/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Efendiiii/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder for the [make.fun "PNG Squeeze" competition](https://make.fun/bounty/png-squeeze-01-run-20261127): it reads 8 stored 1280×720 RGBA screenshots from `/input/<id>/image.png` and writes the smallest exact PNG it can find to `/output/<id>/image.png`. Node 22, built-ins only, no install, no dependencies, no network.

## How it works

1. **Colour-type reduction from pixel analysis** — palette (type 3, ≤256 colours, by-count and by-luminance orders), grey (type 0), grey+alpha (type 4), RGB (type 2, alpha dropped when opaque), RGBA (type 6), plus a defensive `tRNS` key for types 0/2 when every non-opaque pixel is fully transparent with one value. Pixel colours (including fully transparent pixels) are never altered, and bit depth is never reduced.
2. **Per-row filter choice** — fixed filters (0/1/2/4), minimum signed sum, fewest distinct byte pairs, and brute-lite (each row's five filters weighed by a real level-1 deflate run with the previous 32 KiB as dictionary). A level-4 brute refinement is run on the winning grey form only. Screening is two-pass: brute-lite is skipped outright when the first pass already shows a large (noisy) image.
3. **zlib multi-setting + block-split deflate** — the winner is re-encoded at level 9 (memLevel 9 and 8) and with sync-flush block splits (every 180/90/45/20 rows, plus Z_FILTERED variants). The variant budget is tiered by the winner's level-6 size so photo-heavy images stay well inside the 60-second wall.
4. **Self-verification** — every output is decoded again and compared pixel-by-pixel against the input before it is written.

Everything is deterministic: no clock, no nondeterminism, no environment-dependent branching — two runs produce byte-identical files, on Node 22 and Node 24 alike.

## Measured results (practice set, kit checker)

| Instance | Theme | Bytes | Points |
|---|---|---|---|
| i001 | flat | 12,387 | 723.7 |
| i002 | rich | 51,247 | 712.9 |
| i003 | alpha | 105,064 | 684.1 |
| i004 | grey | 105,486 | 697.0 |
| i005 | flat | 16,413 | 747.2 |
| i006 | rich | 176,977 | 696.6 |
| i007 | alpha | 60,538 | 705.5 |
| i008 | grey | 24,505 | 723.9 |
| **Total** | | **553,162** | **score 711,376** |

Baseline (fixed-Paeth house entry) scores 420,399 on the same set. 8/8 valid, 0 pixels differ. Two independent synthetic sets drawn from the kit generator with different seeds scored 712,200 and 713,200 with no timeout (worst CPU 32.3 s on one CPU, peak RSS 311 MB).

## Run

```sh
node main.ts
```

Reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`), writes `/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`). Only `main.ts` and `package.json` are in this repo.

## License

MIT — see [LICENSE](LICENSE).
