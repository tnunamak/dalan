import test from 'node:test';
import assert from 'node:assert/strict';
import { checkout } from '../src/cart.js';

const mug = { price: 1299, quantity: 1 };
const pen = { price: 250, quantity: 3 };

test('adds up the cart', () => {
  assert.equal(checkout([mug, pen]), 2049);
});

test('a percent coupon gives whole cents', () => {
  assert.equal(checkout([mug], { type: 'percent', value: 15 }), 1104);
});

test('a coupon never makes the total negative', () => {
  assert.equal(checkout([pen], { type: 'amount', value: 1000 }), 0);
});
