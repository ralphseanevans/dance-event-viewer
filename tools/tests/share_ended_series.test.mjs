// Share-page time line for a finished recurring series vs one that is still running.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLS = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tmp = () => mkdtempSync(join(tmpdir(), 'share-ended-'));
const when = html => (/<strong>When:<\/strong> ([^<]+)/.exec(html) || [])[1];
const desc = html => (/<meta name="description" content="([^"]*)"/.exec(html) || [])[1];

function shareEvent(key, extra = {}) {
  return {
    key, name: key, style: 'West Coast Swing', type: 'one_time',
    day_of_week: null, monthly_rule: null, exclude_monthly_rules: null, exclude_dates: null,
    start_date: '2026-12-03', end_date: null, start_time: '19:00', end_time: '21:00',
    venue: 'Fixture Hall, Pensacola, FL', state: 'FL', cost: '$10', source_url: null,
    unverified: false, verified_on: null, ...extra,
  };
}

function build(events, today, check) {
  const root = tmp(); const out = tmp();
  try {
    mkdirSync(join(root, 'dance-event-viewer'));
    writeFileSync(join(root, 'dance-event-viewer', 'logo-map.json'), JSON.stringify({ logos: {}, patterns: [] }));
    writeFileSync(join(root, 'dance_events.json'), JSON.stringify({ events }));
    execFileSync(process.execPath, [join(TOOLS, 'build_share_pages.mjs'), '--root', root, '--out', out],
      { stdio: 'ignore', env: { ...process.env, SHARE_PAGES_TODAY: today, TZ: 'UTC' } });
    check(key => readFileSync(join(out, 'e', `${key}.html`), 'utf8'));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
}

test('ended recurring series name the end date; ongoing series and one-offs stay unchanged', () => {
  build([
    shareEvent('ended-thursday', {
      type: 'weekly_recurring', day_of_week: 'Thursday', start_date: null, end_date: '2026-10-29',
      start_time: '19:00', end_time: '22:00', style: 'Line Dance',
      name: 'Line Dancing with Bree at Moonshine Saloon', cost: '$5 per person',
    }),
    shareEvent('ongoing-thursday', {
      type: 'weekly_recurring', day_of_week: 'Thursday', start_date: null, end_date: '2026-12-31',
      start_time: '19:00', end_time: '22:00',
    }),
    shareEvent('open-thursday', {
      type: 'weekly_recurring', day_of_week: 'Thursday', start_date: null, end_date: null,
      start_time: '19:00', end_time: '22:00',
    }),
    shareEvent('one-off', { start_date: '2026-12-03', end_date: '2026-12-03' }),
    shareEvent('past-one-off', { start_date: '2026-10-06', end_date: '2026-10-07' }),
    shareEvent('ended-monthly', {
      type: 'monthly_recurring', monthly_rule: 'First Friday of the month', start_date: null,
      end_date: '2026-11-06', start_time: '20:30', end_time: '23:30',
    }),
    shareEvent('ongoing-monthly', {
      type: 'monthly_recurring', monthly_rule: 'First Friday of the month', start_date: null,
      end_date: null, start_time: '20:30', end_time: '23:30',
    }),
  ], '2026-11-29', page => {
    const ended = page('ended-thursday');
    assert.equal(when(ended), 'Thursdays (ended Oct 29, 2026) · 7:00 PM–10:00 PM');
    assert.match(ended, /This event has passed/);
    assert.match(desc(ended), /Thursdays \(ended Oct 29, 2026\) · 7:00 PM–10:00 PM/);
    assert.doesNotMatch(ended, /Every Thursday/);

    const ongoing = page('ongoing-thursday');
    assert.equal(when(ongoing), 'Every Thursday · 7:00 PM–10:00 PM');
    assert.match(desc(ongoing), /Every Thursday · 7:00 PM–10:00 PM/);
    assert.doesNotMatch(ongoing, /This event has passed|\(ended/);

    const open = page('open-thursday');
    assert.equal(when(open), 'Every Thursday · 7:00 PM–10:00 PM');
    assert.doesNotMatch(open, /This event has passed|\(ended/);

    const one = page('one-off');
    assert.equal(when(one), 'Thu, Dec 3, 2026 · 7:00 PM–9:00 PM');
    assert.doesNotMatch(one, /This event has passed|\(ended/);

    const past = page('past-one-off');
    assert.equal(when(past), 'Tue, Oct 6, 2026 · 7:00 PM–9:00 PM');
    assert.match(past, /This event has passed/);
    assert.doesNotMatch(past, /\(ended|Every /);

    const endedMonth = page('ended-monthly');
    assert.equal(when(endedMonth), 'First Friday of the month (ended Nov 6, 2026) · 8:30 PM–11:30 PM');
    assert.match(endedMonth, /This event has passed/);
    assert.doesNotMatch(endedMonth, /Every /);

    const ongoingMonth = page('ongoing-monthly');
    assert.equal(when(ongoingMonth), 'First Friday of the month · 8:30 PM–11:30 PM');
    assert.doesNotMatch(ongoingMonth, /This event has passed|\(ended/);
  });
});
