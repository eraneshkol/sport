// The checklist's "Now" during the rest that ends an exercise: it should
// already point at what comes next, while the Timer is still resting on the
// exercise it just finished.
const { chromium } = require('playwright');
const { mkContext, check, report, BASE } = require('./helpers');

// Two sets, so there is a rest between sets (which must NOT move the marker)
// and a rest that ends the exercise (which must).
const E = (id, name) => ({ id, name, description: '', sides: 'together', sets: 2,
  workSec: 2, restSec: 4, weightKg: null, supersetWithNext: false });
const SEED = { activeWorkoutId: 'wk-a', soundEnabled: false, currentExerciseOverride: {}, workoutProgress: {},
  seededFacePull: true, rotationRepaired: true, seededKneeBlock: true, weightUnit: 'lb',
  workouts: [{ id: 'wk-a', name: 'A', inRotation: true, exercises: [E('a1', 'One'), E('a2', 'Two'), E('a3', 'Three')] },
             { id: 'wk-b', name: 'B', inRotation: true, exercises: [E('b1', 'B One')] }] };

(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const { ctx, page } = await mkContext(b, SEED);
  await page.goto(BASE);
  await page.waitForSelector('#root button', { timeout: 20000 });

  await page.click('button:has-text("Start")');
  await page.click('.fixed.bottom-0 button:has-text("Workouts")');

  // Watch which card carries the "Now" badge, against the phase the timer
  // is in. Read off the badge element itself rather than a text pattern:
  // the card also holds a description and a times line.
  const look = () => page.evaluate(() => {
    const badge = [...document.querySelectorAll('#root .text-iosblue')]
      .find(e => e.textContent.trim() === 'Now');
    const card = badge && badge.parentElement;
    const strip = document.querySelector('button[title="Open the timer"]');
    const s = JSON.parse(localStorage.getItem('fitnessApp.v1'));
    return {
      now: card ? card.textContent.replace(/\s+/g, ' ').trim().replace(/^Now/, '').split(/[0-9]/)[0].trim() : null,
      strip: strip ? strip.textContent.replace(/\s+/g, ' ').trim() : '',
      done: Object.entries(s.workoutProgress['wk-a'] || {}).filter(([, v]) => v).map(([k]) => k),
    };
  });

  const seen = [];
  for (let i = 0; i < 70; i++) {
    const v = await look();
    if (v.now) seen.push({ now: v.now, rest: /Rest/i.test(v.strip), done: v.done.length });
    if (v.done.length >= 1 && v.now === 'Two' && !/Rest/i.test(v.strip)) break;
    await page.waitForTimeout(250);
  }

  // Between sets, the exercise is not finished: the marker must stay put.
  const midSetRest = seen.filter(x => x.rest && x.done === 0 && x.now === 'One');
  check('a rest between sets leaves the marker where it is', midSetRest.length > 0, seen.slice(0, 8));

  // During the rest that ends the exercise, it should already read Two,
  // while nothing has been ticked off yet.
  const handover = seen.filter(x => x.rest && x.done === 0 && x.now === 'Two');
  check('the rest that ends the exercise already points at the next one', handover.length > 0,
    seen.map(x => `${x.now}${x.rest ? '/rest' : ''}:${x.done}`).join(' '));

  check('and the exercise is only ticked off when that rest runs out',
    seen.some(x => x.done === 1 && x.now === 'Two'),
    { samples: seen.length, trail: seen.map(x => `${x.now}${x.rest ? '/rest' : ''}:${x.done}`).join(' ') });

  await ctx.close();
  await b.close();
  report();
})();
