// The weight history is recorded with no trace in the interface: these
// checks are as much about what must NOT appear as about what is stored.
const { chromium } = require('playwright');
const { mkContext, check, report, BASE } = require('./helpers');

const E = (id, name, w) => ({ id, name, description: 'd', sides: 'together', sets: 3,
  workSec: 80, restSec: 90, weightKg: w, supersetWithNext: false });
const SEED = {
  activeWorkoutId: 'wk-a', soundEnabled: false, currentExerciseOverride: {}, workoutProgress: {},
  seededFacePull: true, rotationRepaired: true, seededKneeBlock: true, weightUnit: 'lb',
  workouts: [
    { id: 'wk-a', name: 'A', inRotation: true, exercises: [E('a1', 'Bench', 30), E('a2', 'Plank', null)] },
    { id: 'wk-b', name: 'B', inRotation: true, exercises: [E('b1', 'Squat', 40)] },
  ],
};
const logOf = (page, i) => page.evaluate(n =>
  JSON.parse(localStorage.getItem('fitnessApp.v1')).workouts[0].exercises[n].weightLog, i);

(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  const { ctx, page } = await mkContext(b, SEED);
  await page.goto(BASE);
  await page.waitForSelector('#root button', { timeout: 20000 });
  await page.waitForTimeout(400);

  const screenBefore = await page.textContent('#root');
  let log = await logOf(page, 0);
  check('today becomes the baseline entry', log.length === 1 && log[0].kg === 30 && log[0].at > 0, log);
  check('an exercise with no weight gets no entries', (await logOf(page, 1)).length === 0, await logOf(page, 1));

  // raise the weight the way the user would
  await page.click('.fixed.bottom-0 button:has-text("Workouts")');
  await page.locator('#root button[title="Exercise settings"]').first().click();
  await page.waitForSelector('input[type=number]');
  await page.fill('input[type=number]', '70');      // 70 lb
  await page.locator('button:has-text("Done")').last().click();
  await page.waitForTimeout(400);
  log = await logOf(page, 0);
  check('raising the weight appends an entry', log.length === 2, log);
  check('the new entry holds the new weight in kilograms', Math.abs(log[1].kg - 31.75) < 0.05, log[1]);
  check('and the earlier one is still there', log[0].kg === 30, log[0]);

  // an edit that leaves the weight alone must not pad the history
  await page.locator('#root button[title="Exercise settings"]').first().click();
  await page.waitForSelector('input[placeholder="Exercise name"]');
  await page.fill('input[placeholder="Exercise name"]', 'Bench Press');
  await page.locator('button:has-text("Done")').last().click();
  await page.waitForTimeout(400);
  check('renaming records nothing', (await logOf(page, 0)).length === 2, await logOf(page, 0));

  // reordering, reloading: the history must survive the shape-normalising paths
  await page.reload();
  await page.waitForSelector('#root button');
  await page.waitForTimeout(400);
  check('it survives a reload', (await logOf(page, 0)).length === 2, await logOf(page, 0));

  const screenAfter = await page.textContent('#root');
  check('nothing about it shows in the interface',
    !/weightLog|history|\bat\b:/i.test(screenAfter) && screenAfter.length - screenBefore.length < 40,
    { before: screenBefore.length, after: screenAfter.length });

  await ctx.close();
  await b.close();
  report();
})();
