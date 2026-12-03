import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deductJob, humidityAdvice, mergeAms, parseAms, profileFor, slotLabel } from '../../electron/inventoryCore.ts';
import { DEFAULT_SELLER, feesFor, friendlyPrice, quote } from '../../electron/seller.ts';
import type { Spool } from '../../shared/types.ts';

const report = {
  ams: {
    ams: [
      {
        id: '0',
        humidity: '4',
        humidity_raw: '48',
        temp: '24.5',
        tray: [
          { id: '0', tray_type: 'PLA', tray_sub_brands: 'PLA Basic', tray_info_idx: 'GFA00', tray_color: 'FF0000FF', remain: 80, tray_weight: '1000', tray_uuid: 'A1B2C3D4E5F60718293A4B5C6D7E8F90' },
          { id: '1' },
          { id: '2', tray_type: 'PETG', tray_color: '00FF00FF', remain: -1, tray_weight: '0', tray_uuid: '00000000000000000000000000000000' },
        ],
      },
    ],
  },
  vt_tray: { id: '254', tray_type: 'TPU', tray_color: '000000FF', remain: 0 },
};

test('AMS report: slots, colours, RFID remaining, humidity percent only', () => {
  const a = parseAms(report);
  assert.equal(a.units[0].humidityPct, 48);
  assert.deepEqual(a.units[0].trays.map((t) => t.slot), [1, 3]);
  assert.equal(a.units[0].trays[0].color, '#FF0000');
  assert.equal(a.units[0].trays[0].remainPct, 80);
  assert.equal(a.units[0].trays[1].remainPct, undefined, 'unknown remaining without an RFID tag');
  assert.equal(a.units[0].trays[1].uuid, undefined, 'an all-zero uuid is no tag');
  assert.equal(a.external?.slot, 255);
  // a later partial report keeps the units
  const b = parseAms({ vt_tray: { id: '254', tray_type: 'PLA', tray_color: 'FFFFFFFF' } }, a);
  assert.equal(b.units.length, 1);
  assert.equal(b.external?.type, 'PLA');
});

test('profiles and slot labels', () => {
  assert.equal(profileFor({ type: 'PLA', subBrand: 'PLA Basic', infoIdx: 'GFA00' }), 'Bambu PLA Basic');
  assert.equal(profileFor({ type: 'PETG' }), 'Generic PETG');
  assert.equal(slotLabel(6), 'AMS B2');
  assert.equal(slotLabel(255), 'external spool');
});

test('AMS sync adds new spools once and follows RFID remaining', () => {
  const ams = parseAms(report);
  const first = mergeAms([], ams, 1);
  assert.equal(first.added, 3);
  const red = first.spools.find((s) => s.name === 'Bambu PLA Basic')!;
  assert.equal(red.remainingG, 800);
  assert.equal(red.amsSlot, 1);
  const again = mergeAms(first.spools, ams, 2);
  assert.equal(again.added, 0);
  // the RFID spool moved to slot 4 and dropped to 50 %
  const moved = parseAms({ ams: { ams: [{ id: '0', tray: [{ id: '3', tray_type: 'PLA', tray_sub_brands: 'PLA Basic', tray_info_idx: 'GFA00', tray_color: 'FF0000FF', remain: 50, tray_weight: '1000', tray_uuid: 'A1B2C3D4E5F60718293A4B5C6D7E8F90' }] }] } });
  const m = mergeAms(again.spools, moved, 3);
  const r2 = m.spools.find((s) => s.trayUuid)!;
  assert.equal(r2.amsSlot, 4);
  assert.equal(r2.remainingG, 500);
  assert.equal(m.spools.filter((s) => s.trayUuid).length, 1, 'same spool, not a new one');
});

test('a finished print comes off the spool it used; RFID spools are left to the AMS', () => {
  const spools: Spool[] = [
    { id: 'a', name: 'Generic PETG', color: '#00FF00', remainingG: 400, pricePerKg: 22, amsSlot: 3 },
    { id: 'b', name: 'Bambu PLA Basic', color: '#FF0000', remainingG: 800, pricePerKg: 20, amsSlot: 1, trayUuid: 'X' },
  ];
  const job = { file: 'x', startedAt: 0, grams: [30, 12], filaments: ['Generic PETG', 'Bambu PLA Basic'], slots: [3, 1] };
  const full = deductJob(spools, job, 1);
  assert.equal(full.spools.find((s) => s.id === 'a')!.remainingG, 370);
  assert.equal(full.spools.find((s) => s.id === 'b')!.remainingG, 800);
  const half = deductJob(spools, job, 0.5);
  assert.equal(half.spools.find((s) => s.id === 'a')!.remainingG, 385);
});

test('drying advice from the AMS humidity', () => {
  const ams = parseAms(report); // 48 %
  assert.ok(humidityAdvice(ams, ['Generic PETG']), 'PETG wants < 35 %');
  assert.equal(humidityAdvice(ams, ['Bambu PLA Basic']), null, 'PLA is fine at 48 %');
  const noPct = parseAms({ ams: { ams: [{ id: '0', humidity: '1', tray: [{ id: '0', tray_type: 'PETG' }] }] } });
  assert.equal(humidityAdvice(noPct, ['Generic PETG']), null, 'the 1-5 index alone is never interpreted');
});

test('seller quote: costs, Etsy fees and a margin that holds', () => {
  const q = quote({ filamentCost: 1.2, electricityCost: 0.15, hours: 3, currency: 'USD' }, { ...DEFAULT_SELLER, marginPct: 40 });
  assert.ok(q.suggestedPrice > q.breakEvenPrice);
  assert.ok(q.profit >= q.costPerItem * 0.4 - 0.01, `profit ${q.profit} vs cost ${q.costPerItem}`);
  // break-even really breaks even
  const be = q.breakEvenPrice;
  assert.ok(Math.abs(be - feesFor(be, DEFAULT_SELLER) - q.costPerItem) < 0.02);
  // Etsy on $30 + $5 shipping: 6.5 % + 3 % of 35 + 0.45
  assert.ok(Math.abs(feesFor(30, { ...DEFAULT_SELLER, shippingCharged: 5 }) - (0.095 * 35 + 0.45)) < 1e-9);
  // direct sale has no fees; several items per plate share the plate's costs
  const d = quote({ filamentCost: 4, electricityCost: 0.4, hours: 4, items: 4, currency: 'USD' }, { ...DEFAULT_SELLER, marketplace: 'direct' });
  assert.equal(d.fees, 0);
  assert.equal(d.lines[0].amount, 1);
});

test('friendly prices', () => {
  assert.equal(friendlyPrice(4.3), 4.49);
  assert.equal(friendlyPrice(12.6), 12.99);
  assert.equal(friendlyPrice(31), 31.49);
});
