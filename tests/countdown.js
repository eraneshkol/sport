// The get-ready countdown on Start, and the deliberate absence of one on
// every exercise Auto hands over to afterwards.
const { chromium } = require('playwright');
const { mkContext, check, report, BASE } = require('./helpers');

const E = (id, name) => ({ id, name, description: '', sides: 'together', sets: 1,
  workSec: 3, restSec: 1, weightKg: null, supersetWithNext: false });
const SEED = { activeWorkoutId: 'wk-a', soundEnabled: false, currentExerciseOverride: {}, workoutProgress: {},
  seededFacePull: true, rotationRepaired: true, seededKneeBlock: true, weightUnit: 'lb',
  workouts: [{ id: 'wk-a', name: 'A', inRotation: true, exercises: [E('a1', 'One'), E('a2', 'Two')] },
             { id: 'wk-b', name: 'B', inRotation: true, exercises: [E('b1', 'B One')] }] };

(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const { ctx, page } = await mkContext(b, SEED);
  await page.goto(BASE);
  await page.waitForSelector('#root button', { timeout: 20000 });

  const read = () => page.evaluate(() => {
    const clock = document.querySelector('#root .font-mono');
    return { phase: clock && clock.previousElementSibling ? clock.previousElementSibling.textContent : '',
      clock: clock && clock.textContent };
  });

  await page.click('button:has-text("Start")');
  await page.waitForTimeout(150);
  let r = await read();
  check('Start opens with a countdown', /Get Ready/i.test(r.phase), r);
  check('and it is five seconds, not three', r.clock === '0:05', r);

  // it really counts all five down before work begins
  await page.waitForTimeout(3200);
  r = await read();
  check('still counting at three seconds in', /Get Ready/i.test(r.phase), r);
  await page.waitForTimeout(2200);
  r = await read();
  check('work starts once it runs out', /Work/i.test(r.phase), r);

  // the exercise Auto hands over to gets none: the rest was the get-ready
  let sawCountdownAgain = false, reachedTwo = false;
  for (let i = 0; i < 40; i++) {
    const s = await page.evaluate(() => {
      const t = document.querySelector('#root .text-\\[19px\\]');
      const clock = document.querySelector('#root .font-mono');
      return { ex: t && t.textContent,
        phase: clock && clock.previousElementSibling ? clock.previousElementSibling.textContent : '' };
    });
    if (s.ex === 'Two') {
      reachedTwo = true;
      if (/Get Ready/i.test(s.phase)) sawCountdownAgain = true;
      if (/Rest/i.test(s.phase)) break;
    }
    await page.waitForTimeout(200);
  }
  check('Auto reached the second exercise', reachedTwo);
  check('and handed it straight into work, with no second countdown', !sawCountdownAgain);

  await ctx.close();
  await b.close();
  report();
})();
