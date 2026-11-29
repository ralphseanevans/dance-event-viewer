#!/usr/bin/env node
// Build the per-event landing pages (e/<key>.html) and sitemap.xml.
//
// For each event in dance_events.json, writes e/<key>.html with event-specific
// title/description/Open Graph tags, a self-referencing canonical, schema.org Event
// JSON-LD (next occurrence for recurring events), the flyer when the event has one,
// a link to the full calendar, the organizer link when public, related-event links,
// and the public GA4 tag. A page with no real flyer shows the details only.
// Open Graph and JSON-LD still use the site card for that preview.
// Canceled events and canceled occurrences get the same yellow cancel bar as the
// viewer (docs/cancel-banners.md) and eventStatus EventCancelled in the JSON-LD.
// The bar is drawn on a real flyer; a canceled event with no flyer keeps the note only.
//
// tools/e-page-redirects.json lists retired /e/<key>.html URLs. The stale-page wipe
// below deletes those stubs; they are written again afterward. They are not sitemap
// URLs. A live event key that collides with a redirect is left as the real page.
//
// Usage (from the repo root):
//   node tools/build_share_pages.mjs [--root .] [--out <dir>]
// --root is where dance_events.json, dance-event-viewer/logo-map.json and e/img live.
// --out is where event/hub pages, sitemap.xml and the marked viewer index are written.
// For a dry run, pass --out to a temp dir so committed pages are untouched.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync, existsSync } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { eventWhere, eventMapsUrl } from './lib.mjs';
import { readConfig } from './export_supabase_public.mjs';
import { nextOccurrence as nextEventOccurrence, isPast as eventIsPast, cancellationFor, cancelLabelText } from './event_schedule.mjs';
import { buildHubPages, sitemapFor } from './build_hub_pages.mjs';
import { loadRedirects, emitRedirectStubs } from './e_page_redirects.mjs';
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const root = opt('--root') || (args[0] && !args[0].startsWith('--') ? args[0] : '.');
const out = opt('--out') || root;
const SITE = 'https://danceeventviewer.net';
const GA_ID = 'G-HC9F04RL9D';
const FALLBACK_IMAGE = SITE + '/dance-event-viewer/assets/og-card.png';
const data = JSON.parse(readFileSync(join(root, 'dance_events.json'), 'utf8'));
const lm = JSON.parse(readFileSync(join(root, 'dance-event-viewer', 'logo-map.json'), 'utf8'));
const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const DAYS_FMT = { weekday:'short', month:'short', day:'numeric', year:'numeric' };
const ENDED_FMT = { month:'short', day:'numeric', year:'numeric' };
// SHARE_PAGES_TODAY=YYYY-MM-DD pins "today" (used by the tests).
const today = process.env.SHARE_PAGES_TODAY ? new Date(process.env.SHARE_PAGES_TODAY + 'T12:00:00') : new Date();
today.setHours(12, 0, 0, 0);
const todayIso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

function fmtTime(x){ const [h,m] = x.split(':'); const H = +h; return `${((H+11)%12)+1}:${m} ${H<12?'AM':'PM'}`; }
// Same build date as "This event has passed": an end_date before today means the series is over.
function endedSeriesNote(ev){
  if (!/recurring$/.test(ev.type || '') || !ev.end_date || ev.end_date >= todayIso) return '';
  return ` (ended ${new Date(ev.end_date + 'T12:00:00').toLocaleDateString('en-US', ENDED_FMT)})`;
}
function sched(ev){
  const t = ev.start_time ? ' · ' + [ev.start_time, ev.end_time].filter(Boolean).map(fmtTime).join('–') : '';
  const ended = endedSeriesNote(ev);
  // "Every Thursday" reads as ongoing. A finished series is "Thursdays (ended Oct 29, 2026)".
  if (ev.type === 'weekly_recurring' && ev.day_of_week) return (ended ? `${ev.day_of_week}s${ended}` : `Every ${ev.day_of_week}`) + t;
  if (ev.type === 'monthly_recurring' && ev.monthly_rule) return `${ev.monthly_rule}${ended}${t}`;
  if (ev.start_date) { const d = new Date(ev.start_date + 'T12:00:00'); return d.toLocaleDateString('en-US', DAYS_FMT) + t; }
  return t.slice(3);
}
// Cache-bust stamp for local flyer images (graphics/logos, e/img are browser-cached for a
// week via _headers): first 8 hex chars of the file's sha1, same scheme as the css/js ?v=.
// A replaced flyer gets a new ?v= so browsers fetch it at once.
const IMAGE_DIRS = ['graphics/logos', 'e/img'];
const sha8 = file => createHash('sha1').update(readFileSync(file)).digest('hex').slice(0, 8);
function imageVersions(){
  const versions = {};
  for (const dir of IMAGE_DIRS) {
    const abs = join(root, ...dir.split('/'));
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs).sort()) {
      if (!/\.(png|jpe?g|webp|gif|svg|avif)$/i.test(name)) continue;
      versions[`${dir}/${name}`] = sha8(join(abs, name));
    }
  }
  return versions;
}
const IMAGE_VERSIONS = imageVersions();
// Append ?v=<sha1-8> to a same-site image URL when we know the file; others pass through.
function versioned(url){
  const u = new URL(url);
  if (u.origin !== SITE || u.search) return url;
  const v = IMAGE_VERSIONS[decodeURIComponent(u.pathname.slice(1))];
  return v ? `${url}?v=${v}` : url;
}
function logoFor(key){
  const first = value => Array.isArray(value)
    ? value.find(item => typeof item === 'string' && item)
    : (typeof value === 'string' && value ? value : null);
  if (lm.logos && lm.logos[key]) return first(lm.logos[key]);
  for (const p of lm.patterns || []) if (key.includes(p.contains)) return first(p.logo);
  return null;
}
// flyer_url is public but INTERNAL_FIELDS, so it stays out of dance_events.json.
// Read it here, and only when this root has the viewer config (fixture builds do not).
async function loadPublicFlyerUrls(rootDir) {
  const configPath = join(rootDir, 'dance-event-viewer', 'js', 'supabase-config.js');
  if (!existsSync(configPath)) return new Map();
  const { url, publishableKey, table } = readConfig(readFileSync(configPath, 'utf8'), configPath);
  const map = new Map();
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const endpoint = `${url}/rest/v1/${encodeURIComponent(table)}?select=key,flyer_url&order=key.asc&offset=${offset}&limit=${pageSize}`;
    const response = await fetch(endpoint, { method: 'GET', headers: { apikey: publishableKey } });
    if (response.status === 400 && offset === 0) return new Map();
    if (!response.ok) throw new Error(`flyer_url read failed (${response.status}): ${await response.text()}`);
    const page = await response.json();
    if (!Array.isArray(page)) throw new Error('flyer_url read did not return an array.');
    for (const row of page) {
      if (row && typeof row.key === 'string' && typeof row.flyer_url === 'string' && row.flyer_url.trim())
        map.set(row.key, row.flyer_url.trim());
    }
    if (page.length < pageSize) break;
  }
  return map;
}
// Logo-map paths are relative to dance-event-viewer/index.html. Absolute URLs pass through.
function absoluteFlyer(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  try {
    const absolute = /^https?:\/\//i.test(trimmed) ? trimmed
      : trimmed.startsWith('/') ? new URL(trimmed, SITE).href
      : new URL(trimmed, `${SITE}/dance-event-viewer/`).href;
    return versioned(absolute);
  } catch { return null; }
}
// A same-site image is visible only when the file is in this root. External URLs are.
function flyerFileExists(absolute) {
  let url;
  try { url = new URL(absolute); } catch { return false; }
  if (url.origin !== SITE) return true;
  const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  return !!rel && existsSync(join(root, rel));
}
// Only parse comma-separated city/state tails and numbered street addresses.
// Keep uncertain venues intact as the Place name rather than guessing a city.
function placeFor(ev){
  const state = String(ev.state || '').trim().toUpperCase();
  let venue = String(ev.venue || '').trim();
  if (/^[A-Z]{2}$/.test(state)) {
    const duplicate = new RegExp(`,\\s*${state},\\s*${state}(?=\\s*(?:\\d{5}(?:-\\d{4})?)?$)`, 'i');
    while (duplicate.test(venue)) venue = venue.replace(duplicate, `, ${state}`);
  }
  const parts = venue.split(',').map(p => p.trim());
  const tail = /^([A-Z]{2})(?:\s+(\d{5}(?:-\d{4})?))?$/.exec(parts.at(-1));
  const city = parts.at(-2);
  const parsed = parts.length >= 2 && tail && tail[1] === state && /^[\p{L} .'-]+$/u.test(city);
  const address = { '@type': 'PostalAddress', ...(state ? { addressRegion: state } : {}), addressCountry: 'US' };
  if (parsed) {
    address.addressLocality = city;
    if (tail[2]) address.postalCode = tail[2];
    const street = parts.length >= 3 ? parts.at(-3) : '';
    if (/^\d+[\w-]*\s+\S/.test(street)) address.streetAddress = street;
  }
  const name = parsed && parts.length >= 3 ? parts.slice(0, -2).join(', ').replace(/,\s*\d+[\w-]*\s+.*$/, '') : venue;
  const where = venue && state && !new RegExp(`\\b${state}(?:\\s+\\d{5}(?:-\\d{4})?)?$`, 'i').test(venue)
    ? `${venue}, ${state}` : venue;
  return { venue, where, city: parsed ? city : '', state, place: { '@type': 'Place', name: name || 'See event details', address } };
}

// Split-zone states (including AK and NV) are deliberately absent. AZ uses the
// requested fixed -07:00. Intl supplies date-specific DST for the other zones.
const STATE_ZONES = {};
for (const [zone, states] of [
  ['America/New_York', 'CT DE DC GA MA MD ME NH NJ NY NC OH PA RI SC VA VT WV'],
  ['America/Chicago', 'AL AR IA IL LA MN MO MS OK WI'],
  ['America/Denver', 'CO MT NM UT WY'],
  ['America/Los_Angeles', 'CA WA'],
  ['Pacific/Honolulu', 'HI'],
]) for (const state of states.split(' ')) STATE_ZONES[state] = zone;
function timezoneOffset(state, day, time){
  if (state === 'AZ') return '-07:00';
  const zone = STATE_ZONES[state];
  if (!zone) return '';
  const local = Date.parse(`${day}T${time}:00Z`);
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'shortOffset' });
  const offsetAt = instant => {
    const label = formatter.formatToParts(new Date(instant)).find(p => p.type === 'timeZoneName').value;
    const m = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(label);
    return m ? (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +(m[3] || 0)) : 0;
  };
  let minutes = offsetAt(local);
  for (let i = 0; i < 3; i++) {
    const actual = offsetAt(local - minutes * 60000);
    if (actual === minutes) return `${minutes < 0 ? '-' : '+'}${String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0')}:${String(Math.abs(minutes) % 60).padStart(2, '0')}`;
    minutes = actual;
  }
  return ''; // A nonexistent local time during the spring clock change.
}
function datedTime(ev, day, time){
  return time ? `${day}T${time}:00${timezoneOffset(String(ev.state || '').toUpperCase(), day, time)}` : day;
}
function descriptionFor(ev){
  const { city, state, place } = placeFor(ev);
  const location = [city, state].filter(Boolean).join(', ');
  const lead = `${ev.style ? `${ev.style} dance` : ev.name}${location ? ` in ${location}` : ''}`;
  const description = [lead + (sched(ev) ? `: ${sched(ev)}` : ''), ev.venue ? place.name : '', ev.cost]
    .filter(Boolean).map(s => String(s).trim().replace(/[.]+$/, '') + '.').join(' ').replace(/\s+/g, ' ');
  if (description.length <= 155) return description;
  const cut = description.slice(0, 155);
  return (/\s/.test(description[155]) ? cut : cut.slice(0, Math.max(0, cut.lastIndexOf(' ')))).trimEnd();
}

const nextOccurrence = ev => nextEventOccurrence(ev, today);
const isPast = ev => eventIsPast(ev, today);
// Ongoing multi-day events remain discoverable until their published end date.
const upcoming = data.events.filter(ev => !isPast(ev) && nextOccurrence(ev)).sort((a, b) =>
  nextOccurrence(a).localeCompare(nextOccurrence(b)) || a.key.localeCompare(b.key));

function upcomingSection(events){
  const groups = new Map();
  for (const ev of events.slice(0, 60)) {
    const state = ev.state || 'State not listed';
    if (!groups.has(state)) groups.set(state, []);
    groups.get(state).push(ev);
  }
  return `  <section class="upcoming-events" aria-labelledby="upcoming-events-heading">
    <h2 id="upcoming-events-heading">Upcoming dance events</h2>
${[...groups].map(([state, events]) => `    <h3>${esc(state)}</h3>\n    <ul>\n${events.map(ev => `      <li><a href="/e/${esc(ev.key)}.html">${esc(ev.name)}</a> — ${esc(nextOccurrence(ev))}</li>`).join('\n')}\n    </ul>`).join('\n')}
  </section>`;
}
function eventJsonLd(ev, pageUrl, imgUrl, desc){
  const startDay = nextOccurrence(ev);
  if (!startDay) return null;
  const startDate = datedTime(ev, startDay, ev.start_time);
  const endDay = (['one_time', 'tentative'].includes(ev.type) && ev.end_date) ? ev.end_date : startDay;
  const endDate = ev.end_time ? datedTime(ev, endDay, ev.end_time) : (endDay !== startDay ? endDay : undefined);
  const obj = {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: ev.name,
    startDate,
    ...(endDate ? { endDate } : {}),
    eventStatus: 'https://schema.org/EventScheduled',
    eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
    location: placeFor(ev).place,
    image: [imgUrl],
    description: desc,
    url: pageUrl,
  };
  if (ev.cost) {
    const m = /(?:\$\s*|\bUSD\s+)(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*USD\b|^(\d+(?:\.\d{1,2})?)$/.exec(String(ev.cost).trim());
    const free = /\bfree\b/i.test(String(ev.cost));
    if (free || m) obj.offers = { '@type': 'Offer', price: free ? '0' : (m[1] || m[2] || m[3]), priceCurrency: 'USD',
      description: String(ev.cost), url: pageUrl, availability: 'https://schema.org/InStock' };
  }
  return obj;
}
function relatedLinks(ev, all, past){
  const pool = all.filter(o => o.key !== ev.key);
  const sameState = pool.filter(o => o.state && o.state === ev.state);
  const sameStyle = pool.filter(o => o.style && o.style === ev.style && (!o.state || o.state !== ev.state));
  const others = past ? pool.filter(o => !sameState.includes(o) && !sameStyle.includes(o)) : [];
  const picks = [...sameState, ...sameStyle, ...others].slice(0, 6);
  if (!picks.length) return '';
  const items = picks.map(o =>
    `<li><a href="/e/${esc(o.key)}.html">${esc(o.name)}</a>${o.venue ? ` — ${esc(String(o.venue).split(',')[0])}` : ''}</li>`).join('\n      ');
  return `\n  <section class="related"><h2>${past ? 'Upcoming dances nearby' : 'More dances nearby'}</h2>\n    <ul>\n      ${items}\n    </ul>\n  </section>`;
}

const redirects = loadRedirects();
mkdirSync(join(out, 'e'), { recursive: true });
for (const f of readdirSync(join(out,'e'))) if (f.endsWith('.html')) unlinkSync(join(out,'e',f)); // stale pages; redirect stubs are rewritten below
let n = 0;
const urls = [];
const flyerUrls = await loadPublicFlyerUrls(root);
for (const ev of data.events) {
  // Real flyer, in order: composed e/img/<key>.jpg, then flyer_url, then logo-map.
  // The visible <img> needs a file we can serve (or an external URL). Preview tags
  // still use the first source, and the site card when there is none.
  const sources = [];
  const composed = join(root, 'e', 'img', ev.key + '.jpg');
  if (existsSync(composed)) sources.push(versioned(`${SITE}/e/img/${ev.key}.jpg`));
  const fromTable = flyerUrls.get(ev.key);
  const flyerRaw = (typeof fromTable === 'string' && fromTable.trim()) ? fromTable
    : (typeof ev.flyer_url === 'string' ? ev.flyer_url : '');
  const fromUrl = absoluteFlyer(flyerRaw);
  if (fromUrl && !sources.includes(fromUrl)) sources.push(fromUrl);
  const fromLogo = absoluteFlyer(logoFor(ev.key));
  if (fromLogo && !sources.includes(fromLogo)) sources.push(fromLogo);
  const imgUrl = sources[0] || FALLBACK_IMAGE;
  const visibleFlyer = sources.find(flyerFileExists) || null;
  const desc = descriptionFor(ev);
  const past = isPast(ev);
  const title = esc(ev.name) + ' — Dance Event Viewer';
  const pageUrl = `${SITE}/e/${ev.key}.html`;
  const cancel = cancellationFor(ev, nextOccurrence(ev));
  const ld = eventJsonLd(ev, pageUrl, imgUrl, desc);
  if (ld && cancel) ld.eventStatus = 'https://schema.org/EventCancelled';
  const sentence = cancel ? cancelLabelText(cancel.label.charAt(0) + cancel.label.slice(1).toLowerCase()) : '';
  const cancelNote = cancel ? `<p class="meta cancel-note"><strong>${esc(cancel.whole ? sentence : `${sentence}: ${nextOccurrence(ev)}`)}</strong></p>` : '';
  const flyer = !visibleFlyer ? '' : cancel
    ? `<div class="flyer-frame is-canceled cancel-banner--${cancel.status}"><img class="flyer" src="${esc(visibleFlyer)}" alt="${esc(ev.name)} flyer"><span class="cancel-banner-sr">${esc(sentence)}.</span></div>`
    : `<img class="flyer" src="${esc(visibleFlyer)}" alt="${esc(ev.name)} flyer">`;
  const cancelReason = cancel && cancel.reason ? `<p class="cancel-reason">${esc(cancel.reason)}</p>` : '';
  const srcLink = (typeof ev.source_url === 'string' && /^https?:\/\//i.test(ev.source_url.trim()))
    ? `<p class="src"><a href="${esc(ev.source_url.trim())}" rel="noopener nofollow" target="_blank">Event details from the organizer</a></p>` : '';
  writeFileSync(join(out, 'e', ev.key + '.html'),
`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${pageUrl}">
<meta property="og:image" content="${esc(imgUrl)}">
<meta property="og:image:alt" content="${esc(ev.name)} flyer">
<meta name="twitter:card" content="summary_large_image">
<link rel="canonical" href="${pageUrl}">
${visibleFlyer && cancel ? '<link rel="stylesheet" href="/dance-event-viewer/css/cancel-banner.css">\n' : ''}${ld ? `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>\n` : ''}<script async src="https://www.googletagmanager.com/gtag/js?id=${GA_ID}"></script>
<script>
window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('js', new Date());
gtag('config', '${GA_ID}');
gtag('event', 'share_page_landing', { event_key: '${esc(ev.key)}' });
</script>
<style>
  body{margin:0;font-family:system-ui,Segoe UI,Roboto,sans-serif;background:#101418;color:#e8edf2;line-height:1.5}
  main{max-width:640px;margin:0 auto;padding:24px 16px 48px}
  h1{font-size:1.5rem;margin:.25rem 0 .75rem}
  .meta{color:#a9b7c2;margin:.25rem 0}
  .meta.where{overflow-wrap:anywhere}
  img.flyer{max-width:100%;height:auto;border-radius:12px;margin:12px 0}
  .flyer-frame{margin:12px 0}
  .flyer-frame img.flyer{display:block;width:100%;margin:0}
  .cancel-note{color:#ffd54a}
  .flyer-frame + .cancel-reason{margin-top:-4px}
  .cta{display:inline-block;background:#2dd4a7;color:#062019;font-weight:600;padding:12px 22px;border-radius:999px;text-decoration:none;margin:16px 0}
  .cta:hover{filter:brightness(1.1)}
  a{color:#7fd8c0}
  .related{margin-top:32px;border-top:1px solid #26313a;padding-top:16px}
  .related h2{font-size:1.05rem}
  .related ul{padding-left:18px}
  footer{margin-top:40px;font-size:.85rem;color:#7c8892}
</style>
</head><body>
<main>
  <p class="meta"><a href="/dance-event-viewer/">&larr; Dance Event Viewer — dance events across the South</a></p>
  <h1>${esc(ev.name)}</h1>
  ${past ? '<p class="meta"><strong>This event has passed</strong></p>' : ''}
  ${sched(ev) ? `<p class="meta"><strong>When:</strong> ${esc(sched(ev))}</p>` : ''}
  ${eventWhere(ev.venue, ev.state) ? `<p class="meta where"><strong>Where:</strong> ${esc(eventWhere(ev.venue, ev.state))} · <a href="${esc(eventMapsUrl(ev.venue, ev.state))}" target="_blank" rel="noopener noreferrer">Directions / map</a></p>` : ''}
  ${ev.cost ? `<p class="meta"><strong>Cost:</strong> ${esc(ev.cost)}</p>` : ''}
  ${ev.style ? `<p class="meta"><strong>Style:</strong> ${esc(ev.style)}</p>` : ''}
  ${cancelNote}${flyer}${cancelReason}
  <p><a class="cta" href="/dance-event-viewer/">Open the full calendar</a></p>
  ${srcLink}${relatedLinks(ev, past ? upcoming : data.events, past)}
  <footer>Listed on <a href="/dance-event-viewer/">Dance Event Viewer</a> — West Coast Swing and partner dance events across the South.</footer>
</main>
</body></html>
`); n++;
  if (!past) urls.push({ pageUrl, verified: /^\d{4}-\d{2}-\d{2}$/.test(ev.verified_on || '') ? ev.verified_on : null });
}
const redirectStubs = emitRedirectStubs(out, redirects, data.events.map(ev => ev.key));

// Build supported hubs and include them alongside upcoming event pages.
// Redirect stubs stay out of this sitemap; sitemapFor only lists live pages.
const hubs = buildHubPages(data.events, today, out);
writeFileSync(join(out, 'sitemap.xml'), sitemapFor(data.events, today));

// Image version manifest the viewers read at render time (see versioned() above).
mkdirSync(join(out, 'dance-event-viewer'), { recursive: true });
writeFileSync(join(out, 'dance-event-viewer', 'image-versions.json'), JSON.stringify(IMAGE_VERSIONS, null, 1) + '\n');

// Preserve all viewer markup outside the opt-in block; --out never changes root.
const viewerPath = join(root, 'dance-event-viewer', 'index.html');
if (existsSync(viewerPath)) {
  const viewer = readFileSync(viewerPath, 'utf8');
  const block = /<!-- upcoming-events:start -->[\s\S]*?<!-- upcoming-events:end -->/;
  if (block.test(viewer)) {
    mkdirSync(join(out, 'dance-event-viewer'), { recursive: true });
    writeFileSync(join(out, 'dance-event-viewer', 'index.html'), viewer.replace(block,
      () => `<!-- upcoming-events:start -->\n${upcomingSection(upcoming)}\n  <!-- upcoming-events:end -->`));
  }
}
console.log(`built ${n} event pages and ${redirectStubs} redirect stubs in ${join(out, 'e')}/ and sitemap.xml with ${urls.length + hubs.length + 1} URLs`);
