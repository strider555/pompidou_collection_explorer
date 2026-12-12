# Centre Pompidou Collection Explorer

An interactive D3.js force-directed graph visualization of the Centre Pompidou /
Musée national d'art moderne collection — 129,276 artworks, 8,782 artists.
Adapted (copy-and-adapt) from the M+ Collection Explorer.

## Pages

- `index.html` — tag graph explorer (`main.js`, `styles.css`, `graph.js`).
  Departments, categories, mediums, nationalities and decades as graph nodes;
  click a node for a sample of its objects, click an object for its details
  and a link to the record on collection.centrepompidou.fr.
- `viewByCategory.html?category=<tag>` — list view for one tag (or `?tag=A&tag=B`
  for a cross-filter). Click a card to open the record on
  collection.centrepompidou.fr.

## Data (`data/`)

- `pompidou-index.json` — compact index: 78 tags, 1,125 tag links, per-tag
  object samples (max 50 per tag), 8,782 artists, stats. Loaded on page load.
- `slugs/slug_00..24.json` — Navigart slugs for all 129,276 records
  (`{id: slug}` per shard, ~450 KB each). Never loaded upfront:
  `slug-manifest.json` maps each record id to its shard (sorted id array +
  parallel shard array, 2.6 MB), so opening a record panel fetches only the
  one shard that contains its slug, and the panel links to
  `collection.centrepompidou.fr/artworks/<slug>`.
  (No Pulse page and no full-record shards — dropped 2026-12-12. Record
  panels show the compact index fields: artist, country, date, medium,
  department, category, inventory. Dimensions, acquisition,
  rights and the images live only in the local harvest snapshot,
  not in the deployed site.)
- `search/search_00..05.json` — 138,058 search entries (artworks + artists).
  Loaded lazily on first search use, never on page load.
- `country-mapping.json` — French nationality adjective → English country
  name (514 mapped values, 99.93% of records covered; `apatride` / empty
  values intentionally unmapped and shown verbatim). Loaded at runtime when
  present; the site still runs without it.

Source data: Navigart API vault 15 (Centre Pompidou / MNAM), harvested
2026-12-12. See `../SCHEMA.md` and `../data/provenance.json`. All record text
is French as harvested; the UI chrome is English. No translation is applied.

## Notes and limits

- Per-tag panels show the 50-object sample from the index; the tag's true
  count is shown in the panel header. A full listing would require scanning
  the raw harvest and is not done client-side.
- Artist pages on the Centre Pompidou portal are not confirmed (artist
  records carry no slug / URL in the data), so artist names are never linked
  to an external page. Record pages link to the Navigart record page via
  the slug lookup above.
- Dates are the free-text `date_creation` values as harvested; only ~55%
  parse to a year.
- No images are displayed anywhere on the site (same policy as the M+
  Collection Explorer): the Pompidou collection images carry no reuse
  licence, so cards and panels show text only and link out to the official
  record page on collection.centrepompidou.fr, where the image can be
  viewed. Image URLs remain in the local harvest snapshot only.
- The M+-only pages of the model (MoMA, Compare, River, Spiral, Articles)
  were not copied — they have no Pompidou equivalent.

## Run locally

```bash
python3 -m http.server 8000
# open http://localhost:8000/index.html
```
