# makefun-png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/satriax30-commits/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/satriax30-commits/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG compressor written from scratch (Node 22, standard library
only, no network, no installed tools). One program, `main.ts`, answers all 8
screenshots of a set in a single run, deterministically, well inside the
60-second wall.

## How it works

1. **Decode** the stored input PNG (colour type 6, unfiltered) to RGBA with
   its own decoder (all five PNG filters, all colour types at bit depth 8).
2. **Reduce the representation** per image, exactly and losslessly: a palette
   (type 3 + tRNS, entries by count or by luminance) when the image holds at
   most 256 colours; grey (type 0) or grey+alpha (type 4) when every pixel is
   grey; RGB (type 2) or RGBA (type 6) otherwise — with a tRNS key when the
   image has exactly one fully-transparent colour and every other pixel is
   opaque.
3. **Filter search** per row: fixed filters 0–4, the minimum-sum heuristic,
   the fewest-distinct-pairs heuristic, or brute force (each filter compressed
   by zlib after the 32 KiB written before it, smallest kept). Every candidate
   form/filter pair is weighed by zlib level 6; the smallest wins.
4. **DEFLATE, written from scratch** in the manner of zopfli: optimal-parsing
   LZ77 (hash chains, a cost-model DP over literal/match choices, trying the
   longest match's distance and the closest match's distance, with short,
   intermediate and full match lengths), length-limited dynamic Huffman
   (max 15 bits, rebuilt between two parse passes), and block splitting for
   Huffman adaptation. Pure JavaScript — no native zlib in the output path,
   no clock reads, no randomness, every budget a fixed amount of work, so two
   runs write byte-identical files.

## Practice-set score

Measured with the kit's own scorer on the practice set (8 instances):

| | score |
|---|---:|
| house baseline fixed-paeth 1.0.0 | 420,399 |
| **this entry** | **717,264** |
| scale compressor (666.67 pts = its own size) | 666,667 |
| make.fun reference compressor | ~760,000–790,000 |

All 8 instances answered exactly, `passed: 1`. Runtime on the practice set:
~33 s for all 8 (single thread, well inside the 60 s wall).

## Run it

```sh
node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png`, creating the
output directories. For local runs, `MAKEFUN_INPUT_DIR` and
`MAKEFUN_OUTPUT_DIR` override the directories (the same names the kit's
starter uses):

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22 or later, standard library only, no network.

---

<sub>Entered on [make.fun](https://make.fun/?ref=kssgyf66&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
