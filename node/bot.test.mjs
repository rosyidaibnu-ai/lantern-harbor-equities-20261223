import assert from 'node:assert';
import { BASE_WEIGHTS, exposureScale, marketOpen, mppm, targetWeights, trendMultiplier } from './bot.mjs';

const flat = Array.from({ length: 60 }, () => 100);
const rising = Array.from({ length: 60 }, (_, i) => 100 + i * 0.4);
const falling = Array.from({ length: 60 }, (_, i) => 160 - i * 0.8);

assert.ok(Math.abs(Object.values(BASE_WEIGHTS).reduce((a, b) => a + b, 0) - 0.64) < 1e-9, 'cash ballast kept');
assert.ok(trendMultiplier(rising) > trendMultiplier(flat), 'trend leans into strength');
assert.ok(trendMultiplier(falling) < 0.8, 'trend fades weakness');
assert.ok(
  exposureScale({ spyCloses: falling, equity: 100000, startingCash: 100000 })
    < exposureScale({ spyCloses: rising, equity: 100000, startingCash: 100000 }),
  'regime scale cuts exposure in a downtrend',
);
assert.ok(
  exposureScale({ spyCloses: rising, equity: 103000, startingCash: 100000 })
    < exposureScale({ spyCloses: rising, equity: 100000, startingCash: 100000 }),
  'profit lock de-risks',
);
const hist = Object.fromEntries(Object.keys(BASE_WEIGHTS).map((s) => [s, rising]));
const w = targetWeights(hist, 100000, 100000);
const invested = Object.values(w).reduce((a, b) => a + b, 0);
assert.ok(invested > 0.2 && invested < 0.85, `invested fraction sane: ${invested}`);
// MPPM gamma=10: steady small gains beat a volatile path with the same mean
const steady = mppm([0.001, 0.001, 0.001, 0.001, 0.001]);
const volatile = mppm([0.03, -0.028, 0.03, -0.028, 0.001]);
assert.ok(steady > 0 && steady > volatile, 'gamma=10 prefers steady returns');
assert.equal(marketOpen(new Date('2026-12-26T15:00:00Z')), false, 'Saturday closed');
assert.equal(marketOpen(new Date('2026-12-23T15:00:00Z')), true, 'Wednesday session open');
assert.equal(marketOpen(new Date('2026-12-24T19:00:00Z')), false, 'Dec 24 early close');
console.log('all bot tests passed, invested target', invested.toFixed(3));
