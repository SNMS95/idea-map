# Vendored libraries

Pinned copies, loaded by `index.html` with plain `<script src>` tags (and inlined into exported
files), so the app needs no network. Do not edit these files; to upgrade, download the new pinned
version, update this table and re-check the hashes.

| File | Library | Version | Source | sha256 | License |
|---|---|---|---|---|---|
| `d3.min.js` | D3 | 7.9.0 | https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js | `f2094bbf6141b359722c4fe454eb6c4b0f0e42cc10cc7af921fc158fceb86539` | ISC (Copyright 2010-2023 Mike Bostock) |
| `marked.min.js` | marked | 12.0.2 | https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js | `15fabce5b65898b32b03f5ed25e9f891a729ad4c0d6d877110a7744aa847a894` | MIT (Copyright 2011-2024 Christopher Jeffrey) |

Both hashes were also checked against jsDelivr's published file hashes
(`https://data.jsdelivr.com/v1/packages/npm/<pkg>@<version>?structure=flat`) on 2026-11-25.

Check a copy with:

```bash
shasum -a 256 skills/ideamap/app/vendor/*.js
```

Upstream projects: https://github.com/d3/d3 and https://github.com/markedjs/marked
