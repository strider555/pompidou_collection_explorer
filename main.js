// Centre Pompidou Collection Explorer
// Adapted from the M+ Collection Explorer (copy-and-adapt).
// Data: Navigart vault 15 (Musée national d'art moderne), 129,276 artworks.
// - Compact index: ./data/pompidou-index.json?v=1 (tags, links, objectsByTag capped
//   at 50 per tag, artists, stats). No searchIndex key — search lives in shards.
// - Navigart slugs: ./data/slugs/slug_00..24.json, loaded LAZILY one shard at a time
//   via ./data/slug-manifest.json (sorted id array + parallel shard array).
//   Record panels link out to the Navigart record page from the slug.
//   (No Pulse page and no full-record shards — dropped 2026-12-12.)
// - Search entries: ./data/search/search_00..05.json, loaded lazily on first use.
// - Optional English country names: ./data/country-mapping.json (may not exist yet);
//   missing file is fine — French values are shown verbatim.

let collectionData = null;
let countryMap = null; // French adjective -> English country name (optional)
let searchIndex = null; // lazy-loaded from search shards
let searchIndexPromise = null;
let slugManifest = null; // {ids: [...sorted], shard: [...], shardCounts: [...]}
let slugManifestPromise = null;
const slugShardCache = new Map(); // shard number -> {id: slug}
let currentGraph = null;
let currentFilter = 'all';
let currentTypeFilter = 'all';
let selectedTags = new Set(); // Multi-select: specific tag IDs

// Color scheme for tag types
const tagColors = {
  area: '#E6A817',       // Gold
  category: '#4ecdc4',   // Teal
  medium: '#ff6b6b',     // Coral
  country: '#45b7d1',    // Blue
  decade: '#96ceb4'      // Green
};

// Current data source (single mode — no Sigg / sub-collection variants)
function getCurrentData() {
  if (!collectionData) return null;
  return {
    tags: collectionData.tags,
    links: collectionData.links,
    objectsByTag: collectionData.objectsByTag,
    searchIndex: searchIndex || [],
    artists: collectionData.artists || []
  };
}

// Load the compact index
async function loadData() {
  try {
    const response = await fetch('./data/pompidou-index.json?v=1');
    if (!response.ok) throw new Error('Failed to load data');
    collectionData = await response.json();
    console.log('Pompidou data loaded:', collectionData.stats);
    return collectionData;
  } catch (error) {
    console.error('Error loading data:', error);
    document.getElementById('loading').innerHTML = `
      <div class="spinner"></div>
      <div>Error loading collection data</div>
    `;
    throw error;
  }
}

// Optional country mapping (French adjective -> English name). The file is built
// by a parallel task and may not exist yet — a 404 is normal, not an error.
async function loadCountryMapping() {
  try {
    const resp = await fetch('./data/country-mapping.json?v=1');
    if (!resp.ok) return;
    const m = await resp.json();
    // Accept either a flat {french: english} object or {"mapping": {...}, "meta": {...}}.
    countryMap = (m && typeof m === 'object')
      ? ((m.mapping && typeof m.mapping === 'object') ? m.mapping : m)
      : null;
    console.log('Country mapping loaded:', countryMap ? Object.keys(countryMap).length : 0, 'entries');
  } catch (e) {
    countryMap = null;
  }
}

// Display a country value: mapped English name when available, else verbatim French.
function displayCountry(v) {
  if (!v) return '';
  if (countryMap && Object.prototype.hasOwnProperty.call(countryMap, v)) return countryMap[v];
  return v;
}

// Merge country tags by their English display name (e.g. "française",
// "française (américaine à la naissance)" and "française depuis 1952 ..."
// all become one "France" tag). Raw French adjectives otherwise appear as
// separate map nodes and duplicate filter rows. Runs once, after the
// country mapping has loaded; a no-op when the mapping is unavailable.
function normalizeCountryTags() {
  if (!collectionData || !countryMap) return;
  const byName = new Map(); // english name -> merged tag
  const rawToCanonical = new Map(); // raw id -> english name
  for (const tag of collectionData.tags) {
    if (tag.type !== 'country') continue;
    const name = displayCountry(tag.id);
    rawToCanonical.set(tag.id, name);
    if (!byName.has(name)) byName.set(name, { id: name, type: 'country', count: 0 });
    byName.get(name).count += tag.count || 0;
  }
  if (byName.size === 0) return;
  // Merge per-tag object samples (dedup by id, cap 50) under the new key.
  const mergedObjects = {};
  for (const [rawId, name] of rawToCanonical) {
    const objs = collectionData.objectsByTag[rawId] || [];
    const acc = mergedObjects[name] || (mergedObjects[name] = []);
    const seen = new Set(acc.map(o => String(o.id)));
    for (const o of objs) {
      if (acc.length >= 50) break;
      if (!seen.has(String(o.id))) { seen.add(String(o.id)); acc.push(o); }
    }
  }
  for (const [rawId] of rawToCanonical) delete collectionData.objectsByTag[rawId];
  Object.assign(collectionData.objectsByTag, mergedObjects);
  // Rewrite links to canonical ids, drop self-links, dedup (summing weights).
  const linkMap = new Map();
  for (const link of collectionData.links || []) {
    const s = rawToCanonical.get(link.source) || link.source;
    const t = rawToCanonical.get(link.target) || link.target;
    if (s === t) continue;
    const key = `${s}|${t}`;
    if (linkMap.has(key)) linkMap.get(key).weight += link.weight || 1;
    else linkMap.set(key, { source: s, target: t, weight: link.weight || 1 });
  }
  collectionData.links = [...linkMap.values()];
  // Replace the raw country tags with the merged ones.
  collectionData.tags = collectionData.tags.filter(t => t.type !== 'country');
  collectionData.tags.push(...byName.values());
  console.log('Country tags merged:', byName.size, 'distinct countries');
}

// Dates: prefer the parseable year; otherwise show the free-text date as-is.
// year is null on ~45% of records — never render "null".
function displayDateOf(o) {
  if (!o) return '';
  if (o.year !== undefined && o.year !== null && o.year !== '') return String(o.year);
  return o.date || '';
}

// ---- Lazy search index (6 shards, ~27 MB total) ----
// Loaded once, on first search use — never on page load.
async function ensureSearchIndex() {
  if (searchIndex) return searchIndex;
  if (!searchIndexPromise) {
    searchIndexPromise = (async () => {
      const parts = await Promise.all(
        [0, 1, 2, 3, 4, 5].map(async n => {
          const r = await fetch(`./data/search/search_0${n}.json?v=1`);
          if (!r.ok) throw new Error('Failed to load search shard ' + n);
          return r.json();
        })
      );
      searchIndex = parts.flat();
      console.log('Search index loaded:', searchIndex.length, 'entries');
      return searchIndex;
    })();
  }
  return searchIndexPromise;
}

// ---- Lazy Navigart slug lookup ----
// Manifest: {ids: sorted id strings, shard: parallel shard numbers, shardCounts: [...]}
// Slug shards: {id: slug} objects, one per shard.
async function ensureSlugManifest() {
  if (slugManifest) return slugManifest;
  if (!slugManifestPromise) {
    slugManifestPromise = (async () => {
      const r = await fetch('./data/slug-manifest.json?v=1');
      if (!r.ok) throw new Error('Failed to load slug manifest');
      slugManifest = await r.json();
      return slugManifest;
    })();
  }
  return slugManifestPromise;
}

// Binary search the sorted manifest id array. Returns shard number or -1.
function findShardForId(id) {
  const ids = slugManifest.ids;
  let lo = 0, hi = ids.length - 1;
  const key = String(id);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ids[mid] === key) return slugManifest.shard[mid];
    if (ids[mid] < key) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}

async function loadSlugShard(n) {
  if (slugShardCache.has(n)) return slugShardCache.get(n);
  const r = await fetch(`./data/slugs/slug_${String(n).padStart(2, '0')}.json?v=1`);
  if (!r.ok) throw new Error('Failed to load slug shard ' + n);
  const slugs = await r.json();
  slugShardCache.set(n, slugs);
  return slugs;
}

// Navigart record URL for one id: manifest -> shard -> slug. Null if absent.
async function getNavigartUrl(id) {
  try {
    await ensureSlugManifest();
    const shard = findShardForId(id);
    if (shard < 0) return null;
    const slugs = await loadSlugShard(shard);
    const slug = slugs[String(id)];
    return slug ? `https://collection.centrepompidou.fr/artworks/${slug}` : null;
  } catch (e) {
    console.warn('Navigart link unavailable for', id, e);
    return null;
  }
}

// Escape HTML for attribute/text interpolation
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Open the panel for an artist by name
function openContributor(name) {
  if (!name || !collectionData) return;
  if (window._setPanelNavigating) window._setPanelNavigating();
  const artist = collectionData.artists.find(a => a.name === name);
  showArtistPanel(artist ? artist.id : name);
}

// ---- Object card builder (shared by tag / artist / multi-select panels) ----
// Compact rows carry title, artistName, date, medium, country, inventory,
// hasImage, imageUrl. Clicking a card opens the full artwork panel.
function buildObjectCard(obj, opts) {
  opts = opts || {};
  const card = document.createElement('div');
  card.className = 'object-card';
  if (opts.clickToArtwork !== false) {
    card.addEventListener('click', () => showArtworkPanel(obj.id));
  }

  if (obj.hasImage && obj.imageUrl) {
    const img = document.createElement('img');
    img.className = 'object-thumb';
    img.src = obj.imageUrl;
    img.alt = obj.title || '';
    img.loading = 'lazy';
    card.appendChild(img);
  } else {
    const ph = document.createElement('div');
    ph.className = 'object-thumb object-thumb--empty';
    ph.textContent = 'No image';
    card.appendChild(ph);
  }

  const title = document.createElement('div');
  title.className = 'object-title';
  title.textContent = obj.title || 'Untitled';
  card.appendChild(title);

  const meta = document.createElement('div');
  meta.className = 'object-meta';

  const dateVal = displayDateOf(obj);
  if (dateVal) {
    const row = document.createElement('div');
    row.className = 'object-meta-row';
    row.innerHTML = `<span class="object-meta-label">Date:</span><span>${escapeHtml(dateVal)}</span>`;
    meta.appendChild(row);
  }

  if (obj.artistName) {
    const row = document.createElement('div');
    row.className = 'object-meta-row';
    const matchedArtist = collectionData.artists.find(a => a.name === obj.artistName);
    if (matchedArtist) {
      row.innerHTML = `<span class="object-meta-label">Artist:</span><a class="artist-link" data-artist-id="${escapeHtml(matchedArtist.id)}">${escapeHtml(obj.artistName)}</a>`;
      row.querySelector('.artist-link').addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (window._setPanelNavigating) window._setPanelNavigating();
        showArtistPanel(matchedArtist.id);
      });
    } else {
      row.innerHTML = `<span class="object-meta-label">Artist:</span><span>${escapeHtml(obj.artistName)}</span>`;
    }
    meta.appendChild(row);
  }

  if (obj.medium) {
    const row = document.createElement('div');
    row.className = 'object-meta-row';
    row.innerHTML = `<span class="object-meta-label">Medium:</span><span>${escapeHtml(obj.medium)}</span>`;
    meta.appendChild(row);
  }

  const countryVal = displayCountry(obj.country);
  if (countryVal) {
    const row = document.createElement('div');
    row.className = 'object-meta-row';
    row.innerHTML = `<span class="object-meta-label">Country:</span><span>${escapeHtml(countryVal)}</span>`;
    meta.appendChild(row);
  }

  if (obj.inventory) {
    const row = document.createElement('div');
    row.className = 'object-meta-row';
    row.innerHTML = `<span class="object-meta-label">Inventory:</span><span>${escapeHtml(obj.inventory)}</span>`;
    meta.appendChild(row);
  }

  const areas = obj.areas || (obj.area ? [obj.area] : []);
  if (areas.length > 0) {
    const row = document.createElement('div');
    row.className = 'object-meta-row';
    row.innerHTML = `<span class="object-meta-label">Department:</span><span>${escapeHtml(areas.join(', '))}</span>`;
    meta.appendChild(row);
  }

  card.appendChild(meta);
  return card;
}

// Initialize graph
function initGraph(data) {
  const container = document.getElementById('graph');
  const width = container.clientWidth || window.innerWidth;
  const height = container.clientHeight || (window.innerHeight - 80);

  const countExtent = d3.extent(data.tags, d => d.count);
  const radiusScale = d3.scaleSqrt()
    .domain(countExtent)
    .range([8, 35]);

  const graphData = {
    nodes: data.tags.map(tag => ({
      id: tag.id,
      count: tag.count,
      type: tag.type,
      color: tagColors[tag.type] || '#888'
    })),
    links: data.links.map(link => ({
      source: link.source,
      target: link.target,
      weight: link.weight
    }))
  };

  currentGraph = window.TagGraph.createTagGraph(
    '#graph',
    graphData,
    { width, height }
  );

  customizeGraph(radiusScale);
}

// Customize graph with proper interactions (colors already set by graph.js via d.color)
function customizeGraph(radiusScale) {
  const svg = d3.select('#graph');
  const nodes = svg.selectAll('g.node');
  const links = svg.selectAll('path.link');

  links
    .attr('stroke', '#30363d')
    .attr('stroke-opacity', 0.3);

  const tooltip = d3.select('#tooltip');

  nodes
    .on('mouseover.tooltip', function(event, d) {
      tooltip
        .style('left', `${event.pageX + 12}px`)
        .style('top', `${event.pageY - 10}px`)
        .classed('show', true);

      const typeColor = tagColors[d.type] || '#888';
      d3.select('#tooltipTitle').text(d.id);
      d3.select('#tooltipDetail').html(`
        <span style="display: inline-block; padding: 2px 6px; background: ${typeColor}; color: #0d1117; border-radius: 4px; font-size: 10px; font-weight: 600; text-transform: uppercase; margin-right: 6px;">${d.type || 'unknown'}</span>
        ${(d.count || 0).toLocaleString()} objects
      `);
    })
    .on('mousemove.tooltip', function(event) {
      tooltip
        .style('left', `${event.pageX + 12}px`)
        .style('top', `${event.pageY - 10}px`);
    })
    .on('mouseout.tooltip', function() {
      tooltip.classed('show', false);
    })
    .on('click.panel', function(event, d) {
      event.stopPropagation();
      showSidePanel(d.id);
    });
}

// Show side panel with objects for a tag.
// objectsByTag is capped at 50 per tag; the tag count is the true total.
function showSidePanel(tagId) {
  const panel = document.getElementById('sidePanel');
  const currentData = getCurrentData();
  const objects = currentData.objectsByTag[tagId] || [];

  const tag = currentData.tags.find(t => t.id === tagId);
  const totalCount = tag ? tag.count : objects.length;
  const tagType = tag ? tag.type : 'unknown';
  const tagColor = tagColors[tagType] || '#888';

  document.getElementById('panelColorIndicator').style.background = tagColor;
  document.getElementById('panelTitle').textContent = tagId;
  document.getElementById('panelTypeLabel').textContent = tagType;
  document.getElementById('panelSummary').textContent =
    totalCount > objects.length
      ? `${tagId} · ${tagType} · showing ${objects.length} of ${totalCount.toLocaleString()} objects (sample)`
      : `${tagId} · ${tagType} · ${objects.length.toLocaleString()} objects`;

  const detailsBtn = document.getElementById('viewDetailsBtn');
  detailsBtn.href = `./viewByCategory.html?category=${encodeURIComponent(tagId)}`;
  detailsBtn.classList.remove('disabled');
  detailsBtn.style.display = 'block';

  const grid = document.getElementById('objectGrid');
  grid.innerHTML = '';
  objects.forEach(obj => grid.appendChild(buildObjectCard(obj)));

  panel.classList.add('open');
}

// Close side panel
function closeSidePanel() {
  document.getElementById('sidePanel').classList.remove('open');
}

// Find all objects by person name (primary artist) in the capped index.
// Note: objectsByTag caps at 50 per tag, so artists with large holdings show
// a sample here; the artist's true objectCount is shown in the header.
function findObjectsByArtist(artistName) {
  const currentData = getCurrentData();
  const results = [];
  const seen = new Set();
  for (const objects of Object.values(currentData.objectsByTag)) {
    for (const obj of objects) {
      if (obj.artistName === artistName && !seen.has(String(obj.id))) {
        seen.add(String(obj.id));
        results.push(obj);
      }
    }
  }
  return results;
}

// Show artist panel
function showArtistPanel(artistId) {
  const panel = document.getElementById('sidePanel');
  let artist = collectionData.artists.find(a => a.id === artistId);

  if (!artist) {
    // Fallback: name passed instead of an id — synthesize from works in the index.
    const key = String(artistId).toLowerCase().trim();
    const objs = [];
    const seenIds = new Set();
    for (const objects of Object.values(collectionData.objectsByTag)) {
      for (const o of objects) {
        const n = (o.artistName || '').toLowerCase().trim();
        if ((n === key || n === key + 's' || key === n + 's') && !seenIds.has(String(o.id))) {
          seenIds.add(String(o.id));
          objs.push(o);
        }
      }
    }
    if (!objs.length) {
      console.warn('Artist not found:', artistId);
      return;
    }
    artist = {
      id: artistId,
      name: objs[0].artistName.trim(),
      nationality: (objs.find(o => o.country) || {}).country || '',
      dates: '',
      objectCount: objs.length,
      slug: '',
      navigartUrl: ''
    };
  }

  const objects = findObjectsByArtist(artist.name);

  document.getElementById('panelColorIndicator').style.background = '#c084fc';
  document.getElementById('panelTitle').textContent = artist.name;
  document.getElementById('panelTypeLabel').textContent = 'Artist';
  const nat = displayCountry(artist.nationality);
  document.getElementById('panelSummary').textContent =
    `Artist · ${nat || 'Unknown'} · ${artist.objectCount.toLocaleString()} objects`;

  // Artist pages on the Centre Pompidou portal are not confirmed (slug and
  // navigartUrl are empty in the data) — no external artist link is offered.
  const detailsBtn = document.getElementById('viewDetailsBtn');
  detailsBtn.href = '#';
  detailsBtn.classList.add('disabled');
  detailsBtn.style.display = 'none';

  const grid = document.getElementById('objectGrid');
  grid.innerHTML = '';

  if (artist.dates) {
    const bioCard = document.createElement('div');
    bioCard.className = 'artist-bio';
    bioCard.innerHTML = `<div class="artist-bio-text">${escapeHtml(artist.dates)}</div>`;
    grid.appendChild(bioCard);
  }

  objects.forEach(obj => grid.appendChild(buildObjectCard(obj)));

  if (objects.length < artist.objectCount) {
    const note = document.createElement('div');
    note.className = 'object-card';
    note.innerHTML = `<div class="object-meta" style="text-align:center;">Showing ${objects.length} of ${artist.objectCount.toLocaleString()} works in this sample view</div>`;
    grid.appendChild(note);
  }

  panel.classList.add('open');
}

// Show artwork panel: compact row fields, then the Navigart record link
// once the slug shard containing the record loads.
async function showArtworkPanel(artworkId) {
  const panel = document.getElementById('sidePanel');
  const currentData = getCurrentData();

  let artwork = null;
  for (const objects of Object.values(currentData.objectsByTag)) {
    const found = objects.find(obj => String(obj.id) === String(artworkId));
    if (found) { artwork = found; break; }
  }
  if (!artwork) {
    console.warn('Artwork not found:', artworkId);
    return;
  }

  document.getElementById('panelColorIndicator').style.background = '#ff6b6b';
  document.getElementById('panelTitle').textContent = artwork.title || 'Untitled';
  document.getElementById('panelTypeLabel').textContent = artwork.artistName || 'Unknown Artist';

  const summaryParts = [];
  const dateVal = displayDateOf(artwork);
  if (dateVal) summaryParts.push(dateVal);
  if (artwork.medium) summaryParts.push(artwork.medium);
  document.getElementById('panelSummary').textContent = summaryParts.join(' · ') || 'No details available';

  const detailsBtn = document.getElementById('viewDetailsBtn');
  detailsBtn.href = '#';
  detailsBtn.classList.add('disabled');
  detailsBtn.style.display = 'block';
  detailsBtn.textContent = 'Loading…';

  const grid = document.getElementById('objectGrid');
  grid.innerHTML = '';

  const detailsCard = document.createElement('div');
  detailsCard.className = 'artwork-details';
  detailsCard.id = 'artworkDetailsCard';

  // Image first (400px grid image from the compact row, or no-image state)
  if (artwork.hasImage && artwork.imageUrl) {
    const imgWrap = document.createElement('div');
    imgWrap.className = 'artwork-image-wrap';
    imgWrap.innerHTML = `<img class="artwork-image" src="${escapeHtml(artwork.imageUrl)}" alt="${escapeHtml(artwork.title || '')}">`;
    detailsCard.appendChild(imgWrap);
  } else {
    const ph = document.createElement('div');
    ph.className = 'artwork-image-wrap artwork-image--empty';
    ph.textContent = 'No image available';
    detailsCard.appendChild(ph);
  }

  const detailsList = document.createElement('div');
  detailsList.id = 'artworkDetailsList';
  const rows = [];

  if (artwork.artistName) {
    const matchedArtist = collectionData.artists.find(a => a.name === artwork.artistName);
    const artistHtml = matchedArtist
      ? `<a class="contributor-link detail-value" data-name="${escapeHtml(artwork.artistName)}">${escapeHtml(artwork.artistName)}</a>`
      : escapeHtml(artwork.artistName);
    rows.push(`<div class="detail-row"><span class="detail-label">Artist:</span>${artistHtml}</div>`);
  }

  const countryVal = displayCountry(artwork.country);
  if (countryVal) {
    rows.push(`<div class="detail-row"><span class="detail-label">Country:</span><span class="detail-value">${escapeHtml(countryVal)}</span></div>`);
  }

  if (dateVal) {
    rows.push(`<div class="detail-row" id="artworkDateRow"><span class="detail-label">Date:</span><span class="detail-value">${escapeHtml(dateVal)}</span></div>`);
  }

  if (artwork.medium) {
    rows.push(`<div class="detail-row"><span class="detail-label">Medium:</span><span class="detail-value">${escapeHtml(artwork.medium)}</span></div>`);
  }

  const areas = artwork.areas || (artwork.area ? [artwork.area] : []);
  if (areas.length > 0) {
    rows.push(`<div class="detail-row"><span class="detail-label">Department:</span><span class="detail-value">${escapeHtml(areas.join(', '))}</span></div>`);
  }

  const categories = artwork.categories || (artwork.category ? [artwork.category] : []);
  if (categories.length > 0) {
    rows.push(`<div class="detail-row"><span class="detail-label">Category:</span><span class="detail-value">${escapeHtml(categories.join(', '))}</span></div>`);
  }

  if (artwork.inventory) {
    rows.push(`<div class="detail-row"><span class="detail-label">Inventory:</span><span class="detail-value">${escapeHtml(artwork.inventory)}</span></div>`);
  }

  detailsList.innerHTML = rows.join('');
  detailsCard.appendChild(detailsList);

  const loadingNote = document.createElement('div');
  loadingNote.className = 'detail-loading';
  loadingNote.id = 'artworkLoadingNote';
  loadingNote.textContent = 'Loading…';
  detailsCard.appendChild(loadingNote);

  detailsCard.querySelectorAll('.contributor-link').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openContributor(link.dataset.name);
    });
  });
  grid.appendChild(detailsCard);

  panel.classList.add('open');

  // Record link: look up the Navigart slug for this id (lazy, one small shard).
  const url = await getNavigartUrl(artworkId);
  const note = document.getElementById('artworkLoadingNote');
  if (note) note.remove();
  if (url) {
    detailsBtn.href = url;
    detailsBtn.classList.remove('disabled');
  }
  detailsBtn.textContent = 'View Full Details →';
}

// Filter graph by department (area). Relevance comes from the tag co-occurrence
// links, not the 50-capped per-tag samples, so no relevant tag is missed.
function filterByArea(area) {
  if (!collectionData) return;

  currentFilter = area;

  document.querySelectorAll('.filter-btn[data-area]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.area === area);
  });
  const areaSelect = document.getElementById('areaSelect');
  if (areaSelect) areaSelect.value = area;

  const currentData = getCurrentData();

  let filteredTags = currentData.tags;
  if (area !== 'all') {
    const relevant = new Set([area]);
    currentData.links.forEach(l => {
      if (l.source === area) relevant.add(l.target);
      if (l.target === area) relevant.add(l.source);
    });
    filteredTags = currentData.tags.filter(tag => relevant.has(tag.id));
  }

  const filteredLinks = currentData.links.filter(link => {
    const sourceExists = filteredTags.find(t => t.id === link.source);
    const targetExists = filteredTags.find(t => t.id === link.target);
    return sourceExists && targetExists;
  });

  rebuildGraph(filteredTags, filteredLinks);
}

function rebuildGraph(tags, links) {
  const countExtent = d3.extent(tags, d => d.count);
  const radiusScale = d3.scaleSqrt()
    .domain(countExtent)
    .range([8, 35]);

  const graphData = {
    nodes: tags.map(tag => ({
      id: tag.id,
      count: tag.count,
      type: tag.type,
      color: tagColors[tag.type] || '#888'
    })),
    links: links
  };

  if (currentGraph) {
    currentGraph.destroy();
    currentGraph = null;
  }

  const container = document.getElementById('graph');
  const width = container.clientWidth || window.innerWidth;
  const height = container.clientHeight || (window.innerHeight - 80);

  currentGraph = window.TagGraph.createTagGraph(
    '#graph',
    graphData,
    { width, height }
  );

  customizeGraph(radiusScale);
}

// Populate legend submenus with tags and handle expand/collapse
function setupLegendSubmenus() {
  if (!collectionData) return;

  const currentData = getCurrentData();
  const types = ['area', 'category', 'medium', 'country', 'decade'];

  types.forEach(type => {
    const subContainer = document.getElementById(`sub-${type}`);
    if (!subContainer) return;

    const tags = currentData.tags
      .filter(t => t.type === type)
      .sort((a, b) => b.count - a.count);

    subContainer.innerHTML = '';
    tags.forEach(tag => {
      const item = document.createElement('div');
      item.className = 'legend-sub-item';
      item.dataset.tagId = tag.id;
      const label = type === 'country' ? displayCountry(tag.id) : tag.id;
      item.innerHTML = `<span class="sub-checkbox">☐</span><span>${escapeHtml(label)}</span><span class="sub-count">${tag.count.toLocaleString()}</span>`;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleTagSelection(tag.id, item);
        focusNode(tag.id);
      });
      subContainer.appendChild(item);
    });
  });

  if (!setupLegendSubmenus._bound) {
    setupLegendSubmenus._bound = true;
    document.querySelectorAll('.legend-group').forEach(group => {
      const headerItem = group.querySelector('.legend-item');
      headerItem.addEventListener('click', (e) => {
        e.stopPropagation();
        const wasOpen = group.classList.contains('open');
        document.querySelectorAll('.legend-group').forEach(g => g.classList.remove('open'));
        if (!wasOpen) {
          group.classList.add('open');
        }
        if (selectedTags.size === 0) {
          filterByType(wasOpen ? 'all' : headerItem.dataset.type);
        }
      });
    });

    const allItem = document.querySelector('.legend-item[data-type="all"]');
    if (allItem) {
      allItem.addEventListener('click', () => {
        document.querySelectorAll('.legend-group').forEach(g => g.classList.remove('open'));
        clearTagSelection();
        filterByType('all');
      });
    }
  }
}

// Focus on a specific node: zoom to it, highlight it, open its panel
function focusNode(tagId) {
  const svg = d3.select('#graph');
  const nodes = svg.selectAll('g.node');

  let targetNode = null;
  nodes.each(function(d) {
    if (d.id === tagId) {
      targetNode = d;
    }
  });

  if (!targetNode || targetNode.x == null) {
    showSidePanel(tagId);
    return;
  }

  const svgNode = svg.node();
  const viewBox = svgNode.viewBox.baseVal;
  const vw = viewBox.width || svgNode.clientWidth || 800;
  const vh = viewBox.height || svgNode.clientHeight || 600;

  const scale = 1.8;
  const tx = vw / 2 - targetNode.x * scale;
  const ty = vh / 2 - targetNode.y * scale;

  const transform = d3.zoomIdentity.translate(tx, ty).scale(scale);

  svg.transition()
    .duration(600)
    .call(d3.zoom().scaleExtent([0.3, 4]).on('zoom', (event) => {
      svg.select('g.zoom-layer').attr('transform', event.transform);
    }).transform, transform);

  nodes.selectAll('circle')
    .transition().duration(400)
    .attr('opacity', d => d.id === tagId ? 1 : 0.15);
  nodes.selectAll('text')
    .transition().duration(400)
    .attr('opacity', d => d.id === tagId ? 1 : 0.15);

  setTimeout(() => {
    nodes.selectAll('circle').transition().duration(400).attr('opacity', 1);
    nodes.selectAll('text').transition().duration(400).attr('opacity', 1);
  }, 2000);

  showSidePanel(tagId);
}

// Toggle a specific tag in multi-select mode
function toggleTagSelection(tagId, itemEl) {
  if (selectedTags.has(tagId)) {
    selectedTags.delete(tagId);
    itemEl.classList.remove('selected');
    itemEl.querySelector('.sub-checkbox').textContent = '☐';
  } else {
    selectedTags.add(tagId);
    itemEl.classList.add('selected');
    itemEl.querySelector('.sub-checkbox').textContent = '☑';
  }

  if (selectedTags.size === 0) {
    filterByType(currentTypeFilter);
  } else {
    applyMultiFilter();
  }
}

// Clear all multi-select
function clearTagSelection() {
  selectedTags.clear();
  document.querySelectorAll('.legend-sub-item.selected').forEach(el => {
    el.classList.remove('selected');
    const cb = el.querySelector('.sub-checkbox');
    if (cb) cb.textContent = '☐';
  });
}

// Apply multi-select filter
function applyMultiFilter() {
  if (!collectionData || selectedTags.size === 0) return;

  d3.select('#graph').selectAll('g.node')
    .transition().duration(300)
    .style('opacity', d => selectedTags.has(d.id) ? 1 : 0.08);

  d3.select('#graph').selectAll('path.link')
    .transition().duration(300)
    .style('opacity', l => {
      const sId = typeof l.source === 'object' ? l.source.id : l.source;
      const tId = typeof l.target === 'object' ? l.target.id : l.target;
      return (selectedTags.has(sId) && selectedTags.has(tId)) ? 0.6
           : (selectedTags.has(sId) || selectedTags.has(tId)) ? 0.2
           : 0.02;
    });

  if (selectedTags.size >= 2) {
    showMultiSelectPanel();
  }
}

// Show combined info for multi-selected tags (intersection of the capped samples)
function showMultiSelectPanel() {
  const currentData = getCurrentData();
  const panel = document.getElementById('sidePanel');
  const title = document.getElementById('panelTitle');
  const typeLabel = document.getElementById('panelTypeLabel');
  const summary = document.getElementById('panelSummary');
  const grid = document.getElementById('objectGrid');
  const colorIndicator = document.getElementById('panelColorIndicator');

  const tags = [...selectedTags];
  const tagArrays = tags.map(id => {
    const objs = currentData.objectsByTag[id] || [];
    return new Set(objs.map(o => String(o.id)));
  });
  let commonIds = tagArrays[0] || new Set();
  for (let i = 1; i < tagArrays.length; i++) {
    commonIds = new Set([...commonIds].filter(x => tagArrays[i].has(x)));
  }
  const firstTag = tags[0];
  const allObjs = currentData.objectsByTag[firstTag] || [];
  const sharedObjs = allObjs.filter(o => commonIds.has(String(o.id)));

  title.textContent = tags.join(' + ');
  typeLabel.textContent = 'Multi-select';
  colorIndicator.style.background = '#fff';
  summary.textContent = `${tags.length} tags selected · ${sharedObjs.length.toLocaleString()} shared objects (sample)`;

  grid.innerHTML = '';
  if (sharedObjs.length > 0) {
    sharedObjs.slice(0, 50).forEach(obj => grid.appendChild(buildObjectCard(obj)));
  } else {
    grid.innerHTML = '<div class="object-card"><div class="object-title">No shared objects</div><div class="object-meta">These categories do not overlap in the sample</div></div>';
  }

  const detailsBtn = document.getElementById('viewDetailsBtn');
  const params = [...selectedTags].map(t => `tag=${encodeURIComponent(t)}`).join('&');
  detailsBtn.href = `./viewByCategory.html?${params}`;
  detailsBtn.classList.remove('disabled');
  detailsBtn.style.display = 'block';

  panel.classList.add('open');
}

// Filter graph by tag type (area/category/medium/country/decade)
function filterByType(type) {
  if (!collectionData) return;

  currentTypeFilter = type;

  document.querySelectorAll('.legend-item[data-type]').forEach(item => {
    item.classList.toggle('active', item.dataset.type === type);
  });

  if (type === 'all') {
    d3.select('#graph').selectAll('g.node')
      .transition().duration(300)
      .style('opacity', 1);
    d3.select('#graph').selectAll('path.link')
      .transition().duration(300)
      .style('opacity', null);
    return;
  }

  const currentData = getCurrentData();
  const matchingIds = new Set(
    currentData.tags.filter(t => t.type === type).map(t => t.id)
  );

  d3.select('#graph').selectAll('g.node')
    .transition().duration(300)
    .style('opacity', d => matchingIds.has(d.id) ? 1 : 0.08);

  d3.select('#graph').selectAll('path.link')
    .transition().duration(300)
    .style('opacity', l => {
      const sId = typeof l.source === 'object' ? l.source.id : l.source;
      const tId = typeof l.target === 'object' ? l.target.id : l.target;
      return (matchingIds.has(sId) || matchingIds.has(tId)) ? 0.4 : 0.02;
    });
}

// Search functionality — the search index loads lazily on first use.
function setupSearch() {
  const searchInput = document.getElementById('searchInput');
  const searchDropdown = document.getElementById('searchDropdown');
  let searchTimeout;
  let selectedIndex = -1;
  let currentResults = [];

  async function showSearchResults(query) {
    if (!query) {
      searchDropdown.classList.remove('show');
      searchDropdown.innerHTML = '';
      d3.select('#graph').selectAll('g.node')
        .style('opacity', 1);
      d3.select('#graph').selectAll('path.link')
        .style('opacity', 0.4);
      return;
    }

    const currentData = getCurrentData();

    // Tag matches come from the compact index (already loaded)
    const tagMatches = currentData.tags
      .filter(tag => tag.id.toLowerCase().includes(query))
      .sort((a, b) => b.count - a.count)
      .slice(0, 4)
      .map(tag => ({ ...tag, searchType: 'tag' }));

    // Artist + artwork matches need the lazily loaded search shards
    let artistMatches = [];
    let artworkMatches = [];
    try {
      searchDropdown.innerHTML = '<div style="padding: 12px 16px; color: var(--text-muted); text-align: center;">Loading search index…</div>';
      searchDropdown.classList.add('show');
      const idx = await ensureSearchIndex();
      // Stale query guard: the user may have typed more or cleared the box
      // while the shards were loading.
      if (searchInput.value.toLowerCase().trim() !== query) return;
      artistMatches = idx
        .filter(item => item.type === 'artist' && (
          (item.name || '').toLowerCase().includes(query)
        ))
        .sort((a, b) => b.objectCount - a.objectCount)
        .slice(0, 4)
        .map(item => ({ ...item, searchType: 'artist' }));

      artworkMatches = idx
        .filter(item => item.type === 'artwork' && (
          (item.title || '').toLowerCase().includes(query) ||
          (item.artistName && item.artistName.toLowerCase().includes(query))
        ))
        .slice(0, 4)
        .map(item => ({ ...item, searchType: 'artwork' }));
    } catch (e) {
      console.warn('Search index failed to load', e);
      searchDropdown.innerHTML = '<div style="padding: 12px 16px; color: var(--text-muted); text-align: center;">Search index could not be loaded</div>';
      searchDropdown.classList.add('show');
      return;
    }

    const allMatches = [...tagMatches, ...artistMatches, ...artworkMatches].slice(0, 12);
    currentResults = allMatches;
    selectedIndex = -1;

    if (allMatches.length === 0) {
      searchDropdown.innerHTML = '<div style="padding: 12px 16px; color: var(--text-muted); text-align: center;">No matches found</div>';
      searchDropdown.classList.add('show');
      return;
    }

    let html = '';
    let globalIndex = 0;
    const groups = [
      { type: 'tag', label: 'Tags', items: tagMatches },
      { type: 'artist', label: 'Artists', items: artistMatches },
      { type: 'artwork', label: 'Artworks', items: artworkMatches }
    ];

    groups.forEach(group => {
      if (group.items.length === 0) return;

      group.items.forEach(item => {
        if (item.searchType === 'tag') {
          const typeColor = tagColors[item.type] || '#888';
          html += `
            <div class="search-item" data-index="${globalIndex}" data-type="tag" data-id="${escapeHtml(item.id)}">
              <div class="search-item-info">
                <div class="search-item-name">${escapeHtml(item.id)}</div>
                <div class="search-item-meta">
                  <span class="search-type-badge" style="background: ${typeColor}; color: #0d1117;">${item.type}</span>
                  <span class="search-item-count">${item.count.toLocaleString()} objects</span>
                </div>
              </div>
            </div>
          `;
        } else if (item.searchType === 'artist') {
          html += `
            <div class="search-item" data-index="${globalIndex}" data-type="artist" data-id="${escapeHtml(item.id)}">
              <div class="search-item-icon">🎨</div>
              <div class="search-item-info">
                <div class="search-item-name">${escapeHtml(item.name)}</div>
                <div class="search-item-meta">
                  <span class="search-item-detail">${escapeHtml(displayCountry(item.nationality) || 'Unknown')}</span>
                  <span class="search-item-count">${item.objectCount.toLocaleString()} objects</span>
                </div>
              </div>
            </div>
          `;
        } else if (item.searchType === 'artwork') {
          html += `
            <div class="search-item" data-index="${globalIndex}" data-type="artwork" data-id="${escapeHtml(item.id)}">
              <div class="search-item-icon">🖼️</div>
              <div class="search-item-info">
                <div class="search-item-name">${escapeHtml(item.title)}</div>
                <div class="search-item-meta">
                  <span class="search-item-detail">${escapeHtml(item.artistName || 'Unknown Artist')}</span>
                  ${item.date ? `<span class="search-item-detail">${escapeHtml(item.date)}</span>` : ''}
                </div>
              </div>
            </div>
          `;
        }
        globalIndex++;
      });
    });

    searchDropdown.innerHTML = html;
    searchDropdown.classList.add('show');

    const matchingTagIds = new Set(tagMatches.map(t => t.id));
    if (matchingTagIds.size > 0) {
      d3.select('#graph').selectAll('g.node')
        .style('opacity', d => matchingTagIds.has(d.id) ? 1 : 0.2);
      d3.select('#graph').selectAll('path.link')
        .style('opacity', 0.1);
    }
  }

  searchInput.addEventListener('input', (e) => {
    clearTimeout(searchTimeout);
    const query = e.target.value.toLowerCase().trim();
    searchTimeout = setTimeout(() => showSearchResults(query), 150);
  });

  searchInput.addEventListener('keydown', (e) => {
    if (!searchDropdown.classList.contains('show')) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      searchInput.value = '';
      searchDropdown.classList.remove('show');
      d3.select('#graph').selectAll('g.node').style('opacity', 1);
      d3.select('#graph').selectAll('path.link').style('opacity', 0.4);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (currentResults.length > 0) {
        const result = currentResults[selectedIndex >= 0 ? selectedIndex : 0];
        if (result) {
          if (result.searchType === 'tag') {
            showSidePanel(result.id);
          } else if (result.searchType === 'artist') {
            showArtistPanel(result.id);
          } else if (result.searchType === 'artwork') {
            showArtworkPanel(result.id);
          }
          searchInput.value = '';
          searchDropdown.classList.remove('show');
          d3.select('#graph').selectAll('g.node').style('opacity', 1);
          d3.select('#graph').selectAll('path.link').style('opacity', 0.4);
        }
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedIndex = Math.min(selectedIndex + 1, currentResults.length - 1);
      updateSelectedItem();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedIndex = Math.max(selectedIndex - 1, -1);
      updateSelectedItem();
    }
  });

  function updateSelectedItem() {
    const items = searchDropdown.querySelectorAll('.search-item');
    items.forEach((item, index) => {
      item.classList.toggle('selected', index === selectedIndex);
    });
  }

  function handleDropdownSelect(e) {
    e.preventDefault();
    const item = e.target.closest('.search-item');
    if (!item) return;

    const type = item.dataset.type;
    const id = item.dataset.id;

    if (type === 'tag') {
      showSidePanel(id);
    } else if (type === 'artist') {
      showArtistPanel(id);
    } else if (type === 'artwork') {
      showArtworkPanel(id);
    }

    searchInput.value = '';
    searchDropdown.classList.remove('show');
    d3.select('#graph').selectAll('g.node').style('opacity', 1);
    d3.select('#graph').selectAll('path.link').style('opacity', 0.4);
  }
  searchDropdown.addEventListener('mousedown', handleDropdownSelect);
  searchDropdown.addEventListener('touchend', handleDropdownSelect);

  document.addEventListener('click', (e) => {
    if (!searchInput.contains(e.target) && !searchDropdown.contains(e.target)) {
      searchDropdown.classList.remove('show');
    }
  });
}

// ---- Browse Modal ----
function setupBrowseModal() {
  const modal = document.getElementById('browseModal');
  const browseBtn = document.getElementById('browseBtn');
  const closeBtn = document.getElementById('closeBrowse');
  const browseSearch = document.getElementById('browseSearch');
  const browseList = document.getElementById('browseList');
  const browseAlphabet = document.getElementById('browseAlphabet');
  const browseTabs = document.getElementById('browseTabs');

  browseBtn.addEventListener('click', () => {
    modal.classList.add('show');
    renderBrowseList('');
    browseSearch.value = '';
    browseSearch.focus();
  });

  closeBtn.addEventListener('click', () => modal.classList.remove('show'));
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.classList.remove('show');
  });

  let filterTimeout;
  browseSearch.addEventListener('input', () => {
    clearTimeout(filterTimeout);
    filterTimeout = setTimeout(() => {
      renderBrowseList(browseSearch.value.toLowerCase().trim());
    }, 150);
  });

  function renderBrowseList(filter) {
    const data = getCurrentData();
    let artists = data.artists || [];

    if (filter) {
      artists = artists.filter(a =>
        (a.name || '').toLowerCase().includes(filter)
      );
    }

    artists.sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    browseTabs.querySelector('[data-tab="all"]').textContent = `All (${(data.artists || []).length.toLocaleString()})`;

    const groups = {};
    artists.forEach(a => {
      const letter = (a.name || '?')[0].toUpperCase();
      if (!groups[letter]) groups[letter] = [];
      groups[letter].push(a);
    });

    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    browseAlphabet.innerHTML = letters.map(l =>
      `<a class="${groups[l] ? '' : 'disabled'}" data-letter="${l}">${l}</a>`
    ).join('');

    browseAlphabet.querySelectorAll('a:not(.disabled)').forEach(a => {
      a.addEventListener('click', () => {
        const el = browseList.querySelector(`[data-group="${a.dataset.letter}"]`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    let html = '';
    Object.keys(groups).sort().forEach(letter => {
      html += `<div class="browse-letter-group" data-group="${letter}">`;
      html += `<div class="browse-letter">${letter}</div>`;
      groups[letter].forEach(a => {
        html += `
          <div class="browse-artist" data-id="${escapeHtml(a.id)}">
            <div>
              <div class="browse-artist-name">${escapeHtml(a.name)}</div>
              ${a.nationality ? `<div class="browse-artist-name-tc">${escapeHtml(displayCountry(a.nationality))}</div>` : ''}
            </div>
            <div class="browse-artist-count">${a.objectCount.toLocaleString()} works</div>
          </div>`;
      });
      html += '</div>';
    });

    if (!html) {
      html = '<div style="padding: 40px 20px; text-align: center; color: var(--text-muted);">No artists found</div>';
    }

    browseList.innerHTML = html;
  }

  browseList.addEventListener('click', (e) => {
    const el = e.target.closest('.browse-artist');
    if (!el) return;
    e.stopPropagation();
    const id = el.dataset.id;
    if (window._setPanelNavigating) window._setPanelNavigating();
    showArtistPanel(id);
    modal.classList.remove('show');
  });
  browseList.addEventListener('touchend', (e) => {
    const el = e.target.closest('.browse-artist');
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    const id = el.dataset.id;
    if (window._setPanelNavigating) window._setPanelNavigating();
    showArtistPanel(id);
    modal.classList.remove('show');
  });
}

// Zoom controls
function setupZoomControls() {
  document.getElementById('zoomIn').addEventListener('click', () => {
    if (currentGraph && currentGraph.zoomIn) currentGraph.zoomIn();
  });

  document.getElementById('zoomOut').addEventListener('click', () => {
    if (currentGraph && currentGraph.zoomOut) currentGraph.zoomOut();
  });

  document.getElementById('resetZoom').addEventListener('click', () => {
    if (currentGraph && currentGraph.resetZoom) {
      currentGraph.resetZoom();
    }
  });
}

// Populate the department filter dropdown (10 departments — too many for buttons)
function setupAreaSelect() {
  const select = document.getElementById('areaSelect');
  if (!select || !collectionData) return;
  const areas = collectionData.tags
    .filter(t => t.type === 'area')
    .sort((a, b) => b.count - a.count);
  select.innerHTML = '<option value="all">All departments</option>' +
    areas.map(a => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.id)} (${a.count.toLocaleString()})</option>`).join('');
  select.addEventListener('change', () => filterByArea(select.value));
}

// Initialize app
async function init() {
  try {
    await loadData();

    // Country mapping first: the country-tag merge below needs it, and the
    // graph/legend must render English names on first paint, not French.
    await loadCountryMapping();
    normalizeCountryTags();

    const stats = collectionData.stats || {};
    const sub = document.getElementById('subtitle');
    if (sub && stats.totalObjects) {
      sub.textContent = `Musée national d'art moderne · Interactive visualization of ${stats.totalObjects.toLocaleString()} objects`;
    }
    const browseBtn = document.getElementById('browseBtn');
    if (browseBtn) browseBtn.style.display = '';

    document.getElementById('loading').style.display = 'none';
    document.getElementById('graph-container').style.display = 'block';

    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    initGraph(collectionData);

    setupSearch();
    setupZoomControls();
    setupBrowseModal();
    setupAreaSelect();

    document.querySelectorAll('.filter-btn[data-area]').forEach(btn => {
      btn.addEventListener('click', () => {
        filterByArea(btn.dataset.area);
      });
    });

    setupLegendSubmenus();

    document.getElementById('closePanel').addEventListener('click', closeSidePanel);

    window.addEventListener('tag:click', (e) => {
      if (e.detail && e.detail.tag) {
        showSidePanel(e.detail.tag);
      }
    });

    let panelNavigating = false;
    window._setPanelNavigating = () => { panelNavigating = true; setTimeout(() => { panelNavigating = false; }, 100); };
    document.addEventListener('click', (e) => {
      if (panelNavigating) return;
      const panel = document.getElementById('sidePanel');
      if (panel.classList.contains('open') &&
          !panel.contains(e.target) &&
          !e.target.closest('.node')) {
        closeSidePanel();
      }
    });

  } catch (error) {
    console.error('Failed to initialize app:', error);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
