'use strict';

function adPolicy(rand) {
  const x = typeof rand === 'function' ? rand() : Math.random();
  if (x < 0.55) return { mode: 'skip_after', secs: 5 };
  if (x < 0.85) return { mode: 'watch', secs: 12 + Math.floor((typeof rand === 'function' ? rand() : Math.random()) * 19) };
  if (x < 0.98) return { mode: 'full' };
  return { mode: 'click', dwell: 25 + Math.floor((typeof rand === 'function' ? rand() : Math.random()) * 70) };
}

function midRollTargets(duration) {
  if (!duration || duration < 480) return [];
  const count = Math.min(3, Math.floor(duration / 300));
  const out = [];
  for (let i = 1; i <= count; i++) {
    out.push(Math.floor((duration / (count + 1)) * i));
  }
  return out;
}

module.exports = { adPolicy, midRollTargets };