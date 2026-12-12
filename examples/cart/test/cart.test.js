import { test } from "node:test";
import assert from "node:assert/strict";
import { subtotal, applyCoupon, total } from "../cart.js";

const lines = [
  { price: 2500, quantity: 2 },
  { price: 1200, quantity: 1 },
];

test("subtotal", () => assert.equal(subtotal(lines), 6200));
test("percent coupon", () => assert.equal(applyCoupon(6200, { type: "percent", value: 10 }), 5580));
test("fixed coupon", () => assert.equal(applyCoupon(6200, { type: "fixed", value: 500 }), 5700));
test("fixed coupon never goes below zero", () => assert.equal(applyCoupon(300, { type: "fixed", value: 500 }), 0));
test("shipping is free from 9900 cents", () => assert.equal(total([{ price: 9900, quantity: 1 }]), 9900));
test("shipping is charged below 9900 cents", () => assert.equal(total(lines), 7000));
