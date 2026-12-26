import test from 'node:test';
import assert from 'node:assert/strict';
import { shippingMinorToUsd, shippingUsdToMinor } from '../src/lib/shipping-zone-input';
import { freshConfig, validateConfig } from '../src/lib/resourceSchemas';

test('shipping dollar text converts to exact canonical minor strings, including ordinary typing', () => {
  for (const [text, minor] of [
    ['0', '0'], ['0.00', '0'], ['5', '500'], ['5.', '500'], ['5.9', '590'],
    ['5.99', '599'], ['0.10', '10'], ['.1', '10'], ['.10', '10'],
    ['50.00', '5000'], ['00050.00', '5000'], ['000.01', '1'],
    ['9007199254740993123.45', '900719925474099312345'],
  ]) assert.equal(shippingUsdToMinor(text), minor, text);
});

test('blank, negative, overprecision, exponent and non-money text cannot become a valid minor value', () => {
  for (const text of ['', '.', '-1', '-0.00', '1.234', '1e2', '1E2', 'abc', '+1', '$1.00', '1,000.00', ' 1.00', '1.00 ', '1.00\n', 'NaN', 'Infinity', '0x10']) {
    assert.equal(shippingUsdToMinor(text), null, text);
    assert.match(validateConfig('shipping', { currency: 'usd', zones: [{ country: 'US', rateMinor: shippingUsdToMinor(text) ?? '', freeOverMinor: '0' }] })!, /non-negative USD amounts.*0\.00/);
  }
});

test('stored minor values format as two decimal dollars without float rounding', () => {
  for (const [minor, dollars] of [['0', '0.00'], ['500', '5.00'], ['10', '0.10'], ['5000', '50.00'], ['000500', '5.00'], ['900719925474099312345', '9007199254740993123.45']]) {
    assert.equal(shippingMinorToUsd(minor), dollars);
    assert.equal(shippingUsdToMinor(dollars), BigInt(minor).toString());
  }
});

test('invalid saved amounts stay visible instead of being silently replaced with zero', () => {
  for (const value of ['', '-1', '5.00', 'abc', '1e2', '500\n']) assert.equal(shippingMinorToUsd(value), value);
});

test('shipping defaults and duplicate-country validation keep their existing contract', () => {
  assert.deepEqual(freshConfig('shipping'), { currency: 'usd', zones: [] });
  const zone = { country: 'US', rateMinor: '500', freeOverMinor: '0' };
  assert.equal(validateConfig('shipping', { currency: 'usd', zones: [zone] }), null);
  assert.equal(validateConfig('shipping', { currency: 'usd', zones: [zone, { ...zone }] }), 'Use one shipping zone per country.');
});
