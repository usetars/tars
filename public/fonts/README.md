# The app's fonts, committed

The three families the window uses, in the files Google serves for them. They are committed so no build depends on the
network, nor on what Google serves that day: on 22/11 one build received six different files of the same fonts, and 27
of 45 surfaces screenshots failed on the edges of their glyphs (#632). `src/app/fonts.css` declares them.

Change a file only on purpose, with its hash below, and re-record the surfaces references with it.

| Family | Taken | Copyright | Licence |
|---|---|---|---|
| Geist | Google Fonts, v5, 22/12/2026, weights 400 to 700 | Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font.git) | SIL Open Font License 1.1: `OFL-geist.txt` |
| Geist Mono | Google Fonts, v6, 22/12/2026, weights 400 and 500 | Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font.git) | SIL Open Font License 1.1: `OFL-geist-mono.txt` |
| Instrument Serif | #632's files, version 1.000 | Copyright 2022 The Instrument Serif Project Authors (https://github.com/Instrument/instrument-serif) | SIL Open Font License 1.1: `OFL-instrument-serif.txt` |

Each family is split by Google into one file per Unicode subset, and the browser loads a subset only when the page uses
one of its characters.

| File | sha1 |
|---|---|
| `geist-cyrillic-ext.woff2` | `e05ad86bd3fd6e9e03980230930aedd9930b9839` |
| `geist-cyrillic.woff2` | `c71bf42ee30cd73ffba5e13ee5a7454ca1269c42` |
| `geist-vietnamese.woff2` | `8ce1f5e06cbb4acfbd5d9a947e6e87604950459b` |
| `geist-latin-ext.woff2` | `66a33f6a78ae71cd10e9cce31bd3c987af14297e` |
| `geist-latin.woff2` | `9d846db84c501327431670fe23b1a8ea1d2a5349` |
| `geist-mono-cyrillic-ext.woff2` | `e79d03bf3f306cb5f72e58da4e48a77a58d9e459` |
| `geist-mono-cyrillic.woff2` | `c2458988c25917f90fb76380aa01a2517d1aa12c` |
| `geist-mono-symbols2.woff2` | `55e5a488c6929ad2a88a00c175ad81e3ea0a3ab1` |
| `geist-mono-vietnamese.woff2` | `7881dbe72f7e536546e5ea03574bb6538c5d24ca` |
| `geist-mono-latin-ext.woff2` | `fbd56f5f92011dd1c11b39396cef32d44d8be3ab` |
| `geist-mono-latin.woff2` | `0e04bb6e7b54057d64c421b959c8c22774ae632d` |
| `instrument-serif-italic-latin-ext.woff2` | `d30d32243e6f1f7dfd3b99e9a6abb99718a4c74a` |
| `instrument-serif-italic-latin.woff2` | `bd51d639d9f210bed8da3fdc5136c3ebe531b22d` |
| `instrument-serif-normal-latin-ext.woff2` | `a0ca5e485ac9f3e403eadf8d0cc650ee617676f1` |
| `instrument-serif-normal-latin.woff2` | `6c8e8a291bdd46678c3dc97ecb41ae3e2177215a` |
