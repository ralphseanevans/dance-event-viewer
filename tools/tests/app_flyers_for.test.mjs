// flyersFor() dedupe in dance-event-viewer/js/app.js.
// Run from the repo root:  node --test tools/tests/
// app.js is a browser script, so the flyer helpers are sliced out of the source and
// evaluated in a vm sandbox. No network. Mirrors the simple-core flyers test in
// experience_2_simple.test.mjs: an absolute flyer_url with ?v= and a relative logo-map
// path to the same file are one page, and different files stay separate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../../dance-event-viewer/js/app.js', import.meta.url), 'utf8');
function slice(from, to) {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `block ${from} not found in app.js`);
  return src.slice(a, b);
}
const ctx = vm.createContext({
  state: { logos: {}, logoPatterns: [], imageVersions: {} },
  document: { baseURI: 'https://danceeventviewer.net/dance-event-viewer/index.html' },
  location: { origin: 'https://danceeventviewer.net' },
  URL,
});
vm.runInContext(
  slice('function versionedImage(', '/* Optional overlay') +
  slice('function logoListFor(', '/* ---------- Cancel banners') +
  '\nthis.flyersFor = flyersFor;',
  ctx);

// app.js reads the logo map from state; this wrapper matches simple-core's flyersFor(ev, map).
function flyersFor(ev, map) {
  ctx.state.logos = map?.logos || {};
  ctx.state.logoPatterns = map?.patterns || [];
  ctx.state.imageVersions = {};
  // Copy out of the vm realm so deepEqual compares host strings, not a sandbox array.
  return Array.from(ctx.flyersFor(ev));
}

test('flyers: flyer_url first, then logo-map pages, deduped', () => {
  const map = { logos: { k: ['a.png', 'b.png'] }, patterns: [{ contains: 'x', logo: 'p.png' }] };
  assert.deepEqual(flyersFor({ key: 'k', flyer_url: 'a.png' }, map), ['a.png', 'b.png']);
  assert.deepEqual(flyersFor({ key: 'zxz' }, map), ['p.png']);
  const dec = 'https://danceeventviewer.net/graphics/logos/twym-wcs-wednesdays-december-2026.jpg?v=ab18a77e';
  const stamped = { logos: { k: '../graphics/logos/twym-wcs-wednesdays-december-2026.jpg?v=ab18a77e' }, patterns: [] };
  const bare = { logos: { k: '../graphics/logos/twym-wcs-wednesdays-december-2026.jpg' }, patterns: [] };
  assert.deepEqual(flyersFor({ key: 'k', flyer_url: dec }, stamped), [dec], 'absolute ?v= and relative ?v= are one page');
  assert.deepEqual(flyersFor({ key: 'k', flyer_url: dec }, bare), [dec], 'absolute ?v= and relative without ?v= are one page');
  assert.deepEqual(flyersFor({ key: 'k', flyer_url: 'a.png' }, { logos: { k: 'a.png?v=abc' }, patterns: [] }), ['a.png']);
  assert.deepEqual(flyersFor({ key: 'k', flyer_url: 'https://example.test/other.jpg?v=1' }, { logos: { k: ['../graphics/logos/other.jpg', 'b.png'] }, patterns: [] }), ['https://example.test/other.jpg?v=1', '../graphics/logos/other.jpg', 'b.png']);
});
