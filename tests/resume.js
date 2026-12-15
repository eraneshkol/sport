const { chromium } = require('playwright');
const fail = [];
function check(n, c, e) { console.log((c ? 'PASS  ' : 'FAIL  ') + n + (c ? '' : '  -> ' + JSON.stringify(e))); if (!c) fail.push(n); }
const E = (id, name) => ({ id, name, description: '', sides: 'together', sets: 2, workSec: 8, restSec: 2, weightKg: null, supersetWithNext: false });
const SEED = { activeWorkoutId: 'wk-a', soundEnabled: false, currentExerciseOverride: {}, workoutProgress: {},
  seededFacePull: true, rotationRepaired: true, seededKneeBlock: true, weightUnit: 'lb',
  workouts: [{ id: 'wk-a', name: 'A', inRotation: true, exercises: [E('a1','One'), E('a2','Two'), E('a3','Three')] },
             { id: 'wk-b', name: 'B', inRotation: true, exercises: [E('b1','B One')] }] };
const mk = async (b, seed) => {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.route('**', r => r.request().url().startsWith('http://127.0.0.1:8323/') ? r.continue() : r.abort('failed'));
  await ctx.addInitScript(s => { if (!localStorage.getItem('fitnessApp.v1')) localStorage.setItem('fitnessApp.v1', JSON.stringify(s)); }, seed || SEED);
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log('  [pageerror]', e.message.split('\n')[0]));
  await page.goto('http://127.0.0.1:8323/index.html');
  await page.waitForSelector('#root button', { timeout: 20000 });
  return { ctx, page };
};
const st = page => page.evaluate(() => {
  const t = document.querySelector('#root .text-\\[19px\\]');
  const clock = document.querySelector('#root .font-mono');
  const s = JSON.parse(localStorage.getItem('fitnessApp.v1'));
  return { ex: t && t.textContent, clock: clock && clock.textContent,
    phase: clock && clock.previousElementSibling ? clock.previousElementSibling.textContent : '',
    run: s.timerRun, done: Object.entries(s.workoutProgress['wk-a'] || {}).filter(([, v]) => v).map(([k]) => k) };
});

(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });

  // --- the workout is rebuilt mid-phase and carries on ---
  {
    const { ctx, page } = await mk(b);
    await page.click('button:has-text("Start")');
    await page.waitForTimeout(6500);                 // past the 5s countdown, inside work
    const before = await st(page);
    check('the phase under way is written down', before.run && (before.run.phase === 'work' || before.run.phase === 'rest'), before.run);

    await page.reload();                              // what iOS does to a backgrounded tab
    await page.waitForSelector('#root button');
    await page.waitForTimeout(900);
    const after = await st(page);
    check('it comes back still running, not at Ready', /Work|Rest/i.test(after.phase), after);
    check('on the same exercise', after.ex === before.ex, { before: before.ex, after: after.ex });
    // A restarted phase would read the full 8s; a resumed one keeps counting
    // down from where it was.
    const secs = c => Number(c.split(':')[1]);
    check('the phase picks up where it was, it does not restart', secs(after.clock) < 8 && secs(after.clock) <= secs(before.clock), { before: before.clock, after: after.clock });

    // and Auto still walks the rest of the workout from there
    const seen = [];
    for (let i = 0; i < 140; i++) {
      const s2 = await st(page);
      if (s2.ex && s2.ex !== seen[seen.length - 1]) seen.push(s2.ex);
      if (seen.includes('Three')) break;
      await page.waitForTimeout(400);
    }
    check('and Auto carries on to the following exercises', seen.includes('Two') && seen.includes('Three'), seen);
    await ctx.close();
  }

  // --- a run from long ago is NOT fast-forwarded ---
  {
    const stale = JSON.parse(JSON.stringify(SEED));
    stale.timerRun = { exerciseId: 'a1', phase: 'work', round: 1, memberIndex: 0, phaseEndAt: Date.now() - 10 * 60 * 1000 };
    const { ctx, page } = await mk(b, stale);
    await page.waitForTimeout(1200);
    const s = await st(page);
    check('a run from ten minutes ago stays put at Ready', /Ready/i.test(s.phase) && s.done.length === 0, s);
    await ctx.close();
  }

  // --- pausing must not come back running ---
  {
    const { ctx, page } = await mk(b);
    await page.click('button:has-text("Start")');
    await page.waitForTimeout(6500);   // past the 5s countdown
    await page.click('button:has-text("Pause")');
    await page.waitForTimeout(400);
    check('a paused timer writes nothing down', (await st(page)).run === null, (await st(page)).run);
    await page.reload();
    await page.waitForSelector('#root button');
    await page.waitForTimeout(900);
    check('and does not resume by itself', /Ready/i.test((await st(page)).phase), await st(page));
    await ctx.close();
  }

  await b.close();
  console.log(fail.length ? '\nFAILED: ' + fail.join(', ') : '\nAll checks passed.');
  process.exit(fail.length ? 1 : 0);
})();
