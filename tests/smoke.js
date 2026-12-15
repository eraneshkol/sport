// The core of the app, end to end, with the network cut off entirely.
const { chromium } = require('playwright');
const { mkContext, check, report, BASE } = require('./helpers');

const E = (id, name, w, sets) => ({ id, name, description: 'd', sides: 'together',
  sets: sets || 1, workSec: 2, restSec: 1, weightKg: w, supersetWithNext: false });
const SEED = {
  activeWorkoutId: 'wk-a', soundEnabled: false, currentExerciseOverride: {}, workoutProgress: {},
  seededFacePull: true, rotationRepaired: true, seededKneeBlock: true, weightUnit: 'lb',
  workouts: [
    { id: 'wk-a', name: 'A', inRotation: true, exercises: [E('a1', 'One', 22.5), E('a2', 'Two', 30)] },
    { id: 'wk-b', name: 'B', inRotation: true, exercises: [E('b1', 'B One', 40)] },
  ],
};

(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const { ctx, page, errors } = await mkContext(b, SEED);
  await page.goto(BASE);
  await page.waitForSelector('#root button', { timeout: 20000 });

  check('it starts with no network at all', (await page.locator('#root button').count()) > 10);
  check('nothing errored on the way up', errors.length === 0, errors.slice(0, 2));
  check('the failure panel is out of the way', (await page.evaluate(() =>
    getComputedStyle(document.getElementById('crash')).display)) === 'none');
  check('it is styled', (await page.evaluate(() => getComputedStyle(
    [...document.querySelectorAll('#root button')].find(x => /Start/.test(x.textContent))).backgroundColor)) === 'rgb(0, 122, 255)');

  // weights read in pounds, and the switch flips every screen at once
  check('weights show in pounds', /49\.6 lb/.test(await page.textContent('#root')));
  await page.click('.fixed.bottom-0 button:has-text("Workouts")');
  await page.click('#root button[title="Show weights in kilograms"]:visible');
  await page.waitForTimeout(250);
  check('one tap shows kilograms instead', /22\.5 kg/.test(await page.textContent('#root')));
  check('and the stored weight never moved', (await page.evaluate(() =>
    JSON.parse(localStorage.getItem('fitnessApp.v1')).workouts[0].exercises[0].weightKg)) === 22.5);

  // one Start, and the whole workout runs itself through to the next one
  await page.click('.fixed.bottom-0 button:has-text("Timer")');
  await page.click('button:has-text("Start")');
  await page.waitForTimeout(1500);
  await page.click('.fixed.bottom-0 button:has-text("Workouts")');
  await page.waitForTimeout(400);
  check('the running clock shows on the other screen', await page.evaluate(() => {
    const el = document.querySelector('button[title="Open the timer"]');
    return !!el && /Get Ready|Work|Rest/.test(el.textContent);
  }));

  let seen = [], active = null;
  for (let i = 0; i < 60; i++) {
    const s = await page.evaluate(() => {
      const t = document.querySelector('#root .text-\\[19px\\]');
      return { ex: t && t.textContent, wk: JSON.parse(localStorage.getItem('fitnessApp.v1')).activeWorkoutId };
    });
    if (s.ex && s.ex !== seen[seen.length - 1]) seen.push(s.ex);
    active = s.wk;
    if (active === 'wk-b') break;
    await page.waitForTimeout(400);
  }
  check('Auto walked every exercise from one Start', seen.includes('One') && seen.includes('Two'), seen);
  check('and the finish handed over to the next workout', active === 'wk-b', active);

  await ctx.close();
  await b.close();
  report();
})();
