// A named block of exercises that a session can be run with or without.
const { chromium } = require('playwright');
const { mkContext, check, report, BASE } = require('./helpers');

const E = (id, name, block) => ({ id, name, description: 'd', sides: 'together', sets: 1,
  workSec: 2, restSec: 1, weightKg: null, supersetWithNext: false, block: block || null });
const SEED = {
  activeWorkoutId: 'wk-a', soundEnabled: false, currentExerciseOverride: {}, workoutProgress: {},
  seededFacePull: true, rotationRepaired: true, seededKneeBlock: true, weightUnit: 'lb', blocksOff: [],
  workouts: [
    { id: 'wk-a', name: 'A', inRotation: true, exercises: [
      E('a1', 'Press'), E('a2', 'Row'), E('k1', 'Wall Sit', 'Knees'), E('k2', 'Calf Raise', 'Knees')] },
    { id: 'wk-b', name: 'B', inRotation: true, exercises: [E('b1', 'B One')] },
  ],
};
const shown = page => page.evaluate(() =>
  [...document.querySelectorAll('#root .rounded-2xl')]
    .map(c => (c.textContent.match(/^(?:Now)?([A-Za-z ]+?)(?:d$|Work)/) || [])[1])
    .filter(Boolean));

(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const { ctx, page } = await mkContext(b, SEED);
  await page.goto(BASE);
  await page.waitForSelector('#root button', { timeout: 20000 });
  await page.click('.fixed.bottom-0 button:has-text("Workouts")');
  await page.waitForTimeout(300);

  const sw = () => page.locator('#root button[role="switch"][title*="Knees"]');
  check('the block announces itself in the list', (await page.textContent('#root')).includes('Knees'));
  check('with a switch of its own', (await sw().count()) === 1, await sw().count());
  check('and it starts on', (await sw().getAttribute('aria-checked')) === 'true');
  let text = await page.textContent('#root');
  check('its exercises are listed', /Wall Sit/.test(text) && /Calf Raise/.test(text));
  check('the count includes them', /0 of 4 done/.test(text), (text.match(/\d+ of \d+ done/) || [])[0]);

  // switch it off
  await sw().click();
  await page.waitForTimeout(300);
  text = await page.textContent('#root');
  check('switched off, its exercises leave the list', !/Wall Sit/.test(text) && !/Calf Raise/.test(text));
  check('the header stays, so it can be switched back', /Knees/.test(text) && /2 skipped/.test(text));
  check('and the count drops to what is in play', /0 of 2 done/.test(text), (text.match(/\d+ of \d+ done/) || [])[0]);
  check('the choice is saved', (await page.evaluate(() =>
    JSON.parse(localStorage.getItem('fitnessApp.v1')).blocksOff)).join() === 'Knees');

  // the timer must not run what is switched off, and the workout must finish
  await page.click('.fixed.bottom-0 button:has-text("Timer")');
  await page.click('button:has-text("Start")');
  let active = null;
  for (let i = 0; i < 60; i++) {
    const v = await page.evaluate(() => {
      const t = document.querySelector('#root .text-\\[19px\\]');
      return { ex: t && t.textContent, wk: JSON.parse(localStorage.getItem('fitnessApp.v1')).activeWorkoutId };
    });
    if (v.ex === 'Wall Sit' || v.ex === 'Calf Raise') { check('the timer never runs a skipped exercise', false, v); break; }
    active = v.wk;
    if (active === 'wk-b') break;
    await page.waitForTimeout(300);
  }
  check('the workout still finishes and hands over', active === 'wk-b', active);

  // back on
  await page.click('.fixed.bottom-0 button:has-text("Workouts")');
  // The A/B control, not any button whose text contains an "A" (the hidden
  // Timer tab has several).
  await page.locator('#root div.rounded-xl.bg-iosseparator > button').first().click();
  await page.waitForTimeout(300);
  await sw().click();
  await page.waitForTimeout(300);
  check('switching it back on restores the exercises', /Wall Sit/.test(await page.textContent('#root')));

  // editing still sees everything, switched off or not
  await sw().click();
  await page.waitForTimeout(200);
  const card = page.locator('#root div[role="button"]:has-text("Press")').first();
  const box = await card.boundingBox();
  await page.mouse.move(box.x + 10, box.y + 5);
  await page.mouse.down(); await page.waitForTimeout(700); await page.mouse.up();
  await page.waitForTimeout(400);
  check('a switched-off exercise is still there to edit', /Wall Sit/.test(await page.textContent('#root')));

  // the one-time migration: a device already carrying A and B gets the block
  // appended, once, with its own weights and progress untouched.
  await ctx.close();
  const OLD = {
    activeWorkoutId: 'wk-a', soundEnabled: false, currentExerciseOverride: {},
    workoutProgress: { 'wk-a': { a1: true } },
    seededFacePull: true, rotationRepaired: true, weightUnit: 'lb',
    workouts: [
      { id: 'wk-a', name: 'A', inRotation: true, exercises: [{ ...E('a1', 'Press'), weightKg: 22.5 }] },
      { id: 'wk-b', name: 'B', inRotation: true, exercises: [E('b1', 'B One')] },
    ],
  };
  const two = await mkContext(b, OLD);
  await two.page.goto(BASE);
  await two.page.waitForSelector('#root button', { timeout: 20000 });
  const stored = () => two.page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem('fitnessApp.v1'));
    const sig = e => e.name + '|' + (e.block || '-') + '|' + e.workSec + '/' + e.restSec + 'x' + e.sets;
    return { a: s.workouts[0].exercises.map(sig), b: s.workouts[1].exercises.map(sig),
      weight: s.workouts[0].exercises[0].weightKg, progress: Object.keys(s.workoutProgress['wk-a'] || {}) };
  });
  let m = await stored();
  check('an existing device gets the block in both workouts',
    m.a.filter(x => x.includes('|Knees|')).length === 3 && m.b.filter(x => x.includes('|Knees|')).length === 3, m);
  check('A standing, B seated, at the times they were written with',
    m.a.includes('Standing Calf Raise|Knees|60/60x3') && m.b.includes('Seated Calf Raise|Knees|60/60x3')
    && m.a.includes('Wall Sit|Knees|45/45x3') && m.a.includes('Single-Leg Balance|Knees|60/20x2'), m);
  check('weights and progress come through it untouched',
    m.weight === 22.5 && m.progress.join() === 'a1', m);
  await two.page.reload();
  await two.page.waitForSelector('#root button', { timeout: 20000 });
  m = await stored();
  check('and it only ever happens once', m.a.length === 4, m.a);

  await two.ctx.close();
  await b.close();
  report();
})();
