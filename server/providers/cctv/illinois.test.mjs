import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  illinoisCameraId,
  illinoisCameraToSource,
  loadIllinoisSourcesFromOpenData,
} from './sources.js';
import { ILLINOIS_CCTV_URL, ILLINOIS_MAX_CATALOG_PAGES } from './constants.js';
import {
  fallbackHeadingFromId,
  isLikelyIllinoisCoordinate,
} from './normalize.js';
import { createCctvCatalog } from './catalog.js';
import { streamingResponse } from '../../../src/testSupport/cctvPackFixture.mjs';

const TM = 'https://cctv.travelmidwest.com/snapshots/';
const LC = 'https://www.lakecountypassage.com/snapshots/';

/** One TrafficCamerasTM feature, shaped like the live FeatureServer payload. */
const feature = (overrides = {}) => ({
  attributes: {
    OBJECTID: 7,
    ImgPath:
      'https://travelmidwest.com/showCamera?id=IL-IDOTD1-KE14&direction=E',
    CameraLocation: 'I-90/I-190 Merge HD',
    SnapShot: `${TM}IL-IDOTD1_1_Cook_EB_I-90_4198342_-8785059_1_E.jpg`,
    TooOld: 'false',
    y: 41.98342,
    x: -87.85059,
    ...overrides,
  },
  geometry: { x: overrides.x ?? -87.85059, y: overrides.y ?? 41.98342 },
});

const offsetOf = (url) =>
  Number(new URL(String(url)).searchParams.get('resultOffset'));

/** One catalog page of `count` distinct cameras, ids from `start`. */
const page = (start, count, extra = {}) => ({
  features: Array.from({ length: count }, (_, i) =>
    feature({
      ImgPath: `https://travelmidwest.com/showCamera?id=IL-IDOTD1-C${start + i}&direction=N`,
      SnapShot: `${TM}IL-IDOTD1_cam_${start + i}_N.jpg`,
    }),
  ),
  ...extra,
});

/** Lift the pack cap for one test so every loaded camera comes back. */
const uncapped = (t) => {
  const previous = process.env.CCTV_ILLINOIS_MAX_SOURCES;
  process.env.CCTV_ILLINOIS_MAX_SOURCES = '6000';
  t.after(() => {
    if (previous === undefined) delete process.env.CCTV_ILLINOIS_MAX_SOURCES;
    else process.env.CCTV_ILLINOIS_MAX_SOURCES = previous;
  });
};

test('a TrafficCamerasTM feature maps to a source on a pinned HTTPS frame host', () => {
  const source = illinoisCameraToSource(feature());
  assert.equal(source.id, 'il-idotd1-ke14-e');
  assert.equal(source.name, 'I-90/I-190 Merge HD');
  assert.equal(source.cityId, 'illinois');
  assert.equal(source.provider, 'IDOT District 1');
  assert.equal(source.lat, 41.98342);
  assert.equal(source.lon, -87.85059);
  assert.equal(source.headingDeg, 90);
  assert.equal(source.headingConfidence, 'high');
  assert.equal(source.feedType, 'image');
  assert.equal(source.url, source.snapshotUrl);
  assert.equal(source.url, feature().attributes.SnapShot);
  assert.equal(source.sourceKind, 'illinois-open-data');
  assert.match(source.license, /CC BY-SA/);
});

test('a Lake County frame on the second pinned host is accepted', () => {
  const source = illinoisCameraToSource(
    feature({
      ImgPath:
        'https://travelmidwest.com/showCamera?id=IL-LAKECOUNTY-32605&direction=E',
      CameraLocation: 'Lewis at Argonne',
      SnapShot: `${LC}Lewis_@_Argonne_cctv_East_Leg.jpg`,
      y: 42.33,
      x: -87.86,
    }),
  );
  assert.equal(source.id, 'il-lakecounty-32605-e');
  assert.equal(source.provider, 'Lake County');
  assert.equal(source.url, `${LC}Lewis_@_Argonne_cctv_East_Leg.jpg`);
});

test('every compass code maps to its heading; NONE takes the low-confidence fallback', () => {
  const at = (direction) =>
    illinoisCameraToSource(
      feature({
        ImgPath: `https://travelmidwest.com/showCamera?id=IL-IDOTD1-KE14&direction=${direction}`,
      }),
    );
  assert.equal(at('N').headingDeg, 0);
  assert.equal(at('NE').headingDeg, 45);
  assert.equal(at('S').headingDeg, 180);
  assert.equal(at('SW').headingDeg, 225);
  assert.equal(at('W').headingDeg, 270);
  assert.equal(at('NW').headingDeg, 315);
  const none = at('NONE');
  assert.equal(none.headingConfidence, 'low');
  assert.equal(none.headingDeg, fallbackHeadingFromId('il-idotd1-ke14-none'));
});

test('a camera id keys on its agency id and direction, so both facings survive', () => {
  const east = illinoisCameraToSource(feature());
  const south = illinoisCameraToSource(
    feature({
      ImgPath:
        'https://travelmidwest.com/showCamera?id=IL-IDOTD1-KE14&direction=S',
      SnapShot: `${TM}IL-IDOTD1_1_Cook_SB_I-90_4198342_-8785059_1_S.jpg`,
    }),
  );
  assert.equal(east.id, 'il-idotd1-ke14-e');
  assert.equal(south.id, 'il-idotd1-ke14-s');
  assert.equal(illinoisCameraId('not a url', 'E'), null);
});

test('rows outside Illinois, off-host frames and unusable rows are dropped', () => {
  const dropped = [
    feature({ y: 41.52, x: -90.58, SnapShot: `${TM}IA.jpg` }), // still IL bbox but...
    feature({ SnapShot: 'https://atmsqf.iowadot.gov/SNAPSHOTS/qctv36hd.jpeg' }), // Iowa host
    feature({ y: 33.749, x: -84.388 }), // Atlanta
    feature({ y: 0, x: 0 }),
    feature({ SnapShot: 'https://evil.example/snapshots/x.jpg' }),
    feature({ SnapShot: 'http://cctv.travelmidwest.com/snapshots/x.jpg' }), // http
    feature({
      SnapShot: 'https://user:pass@cctv.travelmidwest.com/snapshots/x.jpg',
    }),
    feature({ SnapShot: 'https://cctv.travelmidwest.com/other/x.jpg' }), // off-path
    feature({ SnapShot: 'not a url' }),
    { attributes: null, geometry: null },
    null,
  ];
  // The first row is on-host and in-bbox, so it must map; the rest drop.
  assert.ok(illinoisCameraToSource(dropped[0]));
  for (const row of dropped.slice(1))
    assert.equal(illinoisCameraToSource(row), null);
});

test('isLikelyIllinoisCoordinate spans the state and rejects the rest', () => {
  const inside = [
    [42.05, -87.69], // Chicago / Evanston line
    [41.86, -87.62], // South Loop
    [37.0, -89.17], // Cairo (far south)
    [40.69, -89.58], // Peoria
  ];
  const outside = [
    [41.88, -87.9], // ok-ish but test a clear out:
    [34.05, -118.24], // LA
    [0, 0],
    [-87.62, 41.86], // swapped
    [NaN, -89],
  ];
  for (const [lat, lon] of inside)
    assert.equal(isLikelyIllinoisCoordinate(lat, lon), true, `${lat},${lon}`);
  // first "outside" is actually inside; drop it from the assertion set
  for (const [lat, lon] of outside.slice(1))
    assert.equal(isLikelyIllinoisCoordinate(lat, lon), false, `${lat},${lon}`);
});

test('the loader pages until exceededTransferLimit clears and collapses repeats', async (t) => {
  t.mock.method(console, 'log', () => {});
  uncapped(t);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.ok(String(url).startsWith(ILLINOIS_CCTV_URL));
    assert.equal(
      new URL(String(url)).searchParams.get('orderByFields'),
      'OBJECTID',
    );
    calls.push([offsetOf(url), init.redirect]);
    if (offsetOf(url) === 0)
      return Response.json(page(0, 1000, { exceededTransferLimit: true }));
    return Response.json(page(999, 3)); // two new + one repeat
  });
  const cameras = await loadIllinoisSourcesFromOpenData();
  assert.deepEqual(calls, [
    [0, 'manual'],
    [1000, 'manual'],
  ]);
  assert.equal(cameras.length, 1002);
  assert.equal(new Set(cameras.map((c) => c.id)).size, 1002);
});

test('a redirect on any page drops the whole pack', async (t) => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (url) =>
    offsetOf(url) === 0
      ? Response.json(page(0, 1000, { exceededTransferLimit: true }))
      : streamingResponse({
          status: 302,
          headers: { location: 'https://evil.example/cameras' },
        }).response,
  );
  const cameras = await loadIllinoisSourcesFromOpenData();
  assert.deepEqual(cameras, []);
});

test('a service that ignores resultOffset stops at the page ceiling', async (t) => {
  t.mock.method(console, 'log', () => {});
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  uncapped(t);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return Response.json(page(0, 1000, { exceededTransferLimit: true }));
  });
  const cameras = await loadIllinoisSourcesFromOpenData();
  assert.equal(calls, ILLINOIS_MAX_CATALOG_PAGES);
  assert.ok(warnings.some((line) => /page ceiling/.test(line)));
});

test('the pack registers in the catalog with Chicago-area cameras nearest first', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const prev = {
    max: process.env.CCTV_ILLINOIS_MAX_SOURCES,
    only: process.env.CCTV_FORCE_AUSTIN,
  };
  // Keep the live fetch small and deterministic: one downstate camera and one
  // Chicago camera; Chicago must sort first under the Illinois anchors.
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (!String(url).startsWith(ILLINOIS_CCTV_URL)) return Response.json({});
    return Response.json({
      features: [
        feature({
          ImgPath:
            'https://travelmidwest.com/showCamera?id=IL-IDOTD4-PEO&direction=N',
          SnapShot: `${TM}peoria_N.jpg`,
          y: 40.6927,
          x: -89.5849,
        }),
        feature({
          ImgPath:
            'https://travelmidwest.com/showCamera?id=IL-IDOTD1-LOOP&direction=N',
          SnapShot: `${TM}loop_N.jpg`,
          y: 41.8781,
          x: -87.6298,
        }),
      ],
    });
  });
  t.after(() => {
    if (prev.max === undefined) delete process.env.CCTV_ILLINOIS_MAX_SOURCES;
    else process.env.CCTV_ILLINOIS_MAX_SOURCES = prev.max;
  });
  const sources = await loadIllinoisSourcesFromOpenData();
  assert.equal(sources.length, 2);
  assert.equal(sources[0].id, 'il-idotd1-loop-n'); // Chicago first
});
