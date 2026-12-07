// Run with: node --test tests/js/display-header.test.cjs
// Executes the production header-date and emergency-icon code against a
// synthetic school clock and a minimal DOM; no network, browser or DB.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sourcePath = path.join(__dirname, '../../static/js/display.js');
const source = fs.readFileSync(sourcePath, 'utf8');

// From a top-level declaration up to the end of the named function.
function block(startMarker, lastFunction) {
  const start = source.indexOf(startMarker);
  const fnStart = source.indexOf('  function ' + lastFunction + '(', start);
  const end = source.indexOf('\n  }', fnStart);
  assert(start >= 0 && fnStart > start && end > fnStart, 'Production block not found: ' + startMarker);
  return source.slice(start, end + 4);
}

const RIYADH_MIN = 180;

function clockHarness(iso, overrides = {}) {
  let now = Date.parse(iso);
  const dom = { clock: { textContent: '' }, dateG: { textContent: '' }, dateH: { textContent: '' } };
  const context = {
    Intl,
    Date,
    Object,
    dom,
    setNow: value => { now = Date.parse(value); },
    serverWallNowDate: () => new Date(now + RIYADH_MIN * 60000),
    fmtLocal12HM: () => '00:00',
    setTextIfChanged: (el, value) => { el.textContent = String(value == null ? '' : value); },
    safeText: value => String(value == null ? '' : value),
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(block('  const AR_WEEKDAYS = [', 'formatSchoolDateKey'), context, { filename: sourcePath });
  vm.runInContext(block('  let cachedDateInfo = null;', 'tickClock'), context, { filename: sourcePath });
  return { context, dom };
}

test('the header shows the Gregorian date with a month name and no stray spacing', () => {
  const { context, dom } = clockHarness('2026-12-07T09:56:00+03:00');
  context.tickClock(null);
  assert.equal(dom.dateG.textContent, 'الاثنين، 7 ديسمبر 2026م');
});

test('the Hijri date follows Umm al-Qura and is no longer left empty', () => {
  const { context, dom } = clockHarness('2026-12-07T09:56:00+03:00');
  context.tickClock(null);
  assert.equal(dom.dateH.textContent, '27 جمادى الآخرة 1448هـ');
});

test('both dates turn over at the school midnight, not at UTC midnight', () => {
  const { context, dom } = clockHarness('2026-12-07T23:59:00+03:00');
  context.tickClock(null);
  assert.equal(dom.dateG.textContent, 'الاثنين، 7 ديسمبر 2026م');
  assert.equal(dom.dateH.textContent, '27 جمادى الآخرة 1448هـ');
  context.setNow('2026-12-08T00:01:00+03:00');
  context.tickClock(null);
  assert.equal(dom.dateG.textContent, 'الثلاثاء، 8 ديسمبر 2026م');
  assert.equal(dom.dateH.textContent, '28 جمادى الآخرة 1448هـ');
});

test('an engine without the Umm al-Qura calendar hides the Hijri date rather than inventing one', () => {
  function GregorianOnly() {
    return {
      resolvedOptions: () => ({ calendar: 'gregory' }),
      formatToParts: () => [{ type: 'day', value: '7' }, { type: 'month', value: 'ديسمبر' }, { type: 'year', value: '2026' }],
    };
  }
  const { context, dom } = clockHarness('2026-12-07T09:56:00+03:00', { Intl: { DateTimeFormat: GregorianOnly } });
  context.tickClock(null);
  assert.equal(dom.dateH.textContent, '');
  assert.equal(dom.dateG.textContent, 'الاثنين، 7 ديسمبر 2026م');
});

test('a throwing Intl implementation never breaks the clock or the Gregorian date', () => {
  function Broken() { throw new RangeError('unsupported locale'); }
  const { context, dom } = clockHarness('2026-12-07T09:56:00+03:00', { Intl: { DateTimeFormat: Broken } });
  context.tickClock(null);
  assert.equal(dom.clock.textContent, '00:00');
  assert.equal(dom.dateG.textContent, 'الاثنين، 7 ديسمبر 2026م');
  assert.equal(dom.dateH.textContent, '');
});

test('server-provided calendar fields still take precedence when present', () => {
  const { context, dom } = clockHarness('2026-12-07T09:56:00+03:00');
  context.tickClock({ hijri: { day: 28, month_name: 'جمادى الآخرة', year: 1448 } });
  assert.equal(dom.dateH.textContent, '28 جمادى الآخرة 1448هـ');
});

// ---- Next school day ----

test('the next school day uses the header wording instead of an ISO date', () => {
  const { context } = clockHarness('2026-12-07T13:00:00+03:00');
  assert.equal(context.formatSchoolDateKey('2026-12-08', 'الثلاثاء'), 'الثلاثاء، 8 ديسمبر');
});

test('a missing weekday label is derived from the date itself', () => {
  const { context } = clockHarness('2026-12-07T13:00:00+03:00');
  assert.equal(context.formatSchoolDateKey('2026-12-13', ''), 'الأحد، 13 ديسمبر');
});

test('a next school day in another year names that year', () => {
  const { context } = clockHarness('2026-12-31T13:00:00+03:00');
  assert.equal(context.formatSchoolDateKey('2027-01-03', 'الأحد'), 'الأحد، 3 يناير 2027م');
});

test('an unrecognised date is shown unchanged rather than dropped', () => {
  const { context } = clockHarness('2026-12-07T13:00:00+03:00');
  assert.equal(context.formatSchoolDateKey('2026-13-01', 'X'), '2026-13-01');
  assert.equal(context.formatSchoolDateKey('next week', ''), 'next week');
});

// ---- Emergency icons ----

function fakeDocument() {
  function node(tag) {
    return {
      tag,
      attrs: {},
      children: [],
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      appendChild(child) { this.children.push(child); return child; },
      removeChild(child) { this.children.splice(this.children.indexOf(child), 1); return child; },
      get firstChild() { return this.children[0] || null; },
    };
  }
  return { node, document: { createElementNS: (_ns, tag) => node(tag) } };
}

function iconHarness() {
  const fake = fakeDocument();
  const context = { document: fake.document, Object };
  vm.createContext(context);
  vm.runInContext(block('  const EMERGENCY_ICON_PATHS = {', 'renderEmergencyIcon'), context, { filename: sourcePath });
  return { context, host: fake.node('div') };
}

test('every emergency kind renders an inline SVG instead of an emoji', () => {
  const { context, host } = iconHarness();
  for (const kind of ['evacuation', 'fire', 'weather', 'suspension', 'urgent']) {
    context.renderEmergencyIcon(host, kind);
    assert.equal(host.children.length, 1, kind);
    const svg = host.children[0];
    assert.equal(svg.tag, 'svg');
    assert.equal(svg.attrs.stroke, 'currentColor');
    assert.equal(svg.attrs['aria-hidden'], 'true');
    assert.ok(svg.children.length > 0 && svg.children.every(child => child.tag === 'path' && child.attrs.d), kind);
    assert.equal(host.getAttribute('data-icon'), kind);
  }
});

test('unknown or inherited kinds fall back to the warning icon', () => {
  const { context, host } = iconHarness();
  for (const kind of [undefined, '', 'earthquake', 'toString', '__proto__']) {
    context.renderEmergencyIcon(host, kind);
    assert.equal(host.getAttribute('data-icon'), 'urgent', String(kind));
  }
});

test('re-rendering the same kind keeps the existing icon node', () => {
  const { context, host } = iconHarness();
  context.renderEmergencyIcon(host, 'fire');
  const first = host.children[0];
  context.renderEmergencyIcon(host, 'fire');
  assert.equal(host.children[0], first);
  context.renderEmergencyIcon(host, 'weather');
  assert.notEqual(host.children[0], first);
  assert.equal(host.children.length, 1);
});

test('the production source no longer uses emoji for emergency symbols', () => {
  const start = source.indexOf('  function renderEmergencyAlerts(');
  const end = source.indexOf('\n  }', start);
  assert.doesNotMatch(source.slice(start, end), /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});
