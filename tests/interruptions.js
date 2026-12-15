const { chromium } = require('playwright');
const fail = [];
function check(n, c, e) { console.log((c ? 'PASS  ' : 'FAIL  ') + n + (c ? '' : '  -> ' + JSON.stringify(e))); if (!c) fail.push(n); }
const E = (id, name) => ({ id, name, description: '', sides: 'together', sets: 2, workSec: 2, restSec: 2, weightKg: null, supersetWithNext: false });
const SEED = { activeWorkoutId: 'wk-a', soundEnabled: false, currentExerciseOverride: {}, workoutProgress: {},
  seededFacePull: true, rotationRepaired: true, seededKneeBlock: true, weightUnit: 'lb',
  workouts: [{ id: 'wk-a', name: 'A', inRotation: true, exercises: [E('a1','One'), E('a2','Two'), E('a3','Three')] },
             { id: 'wk-b', name: 'B', inRotation: true, exercises: [E('b1','B One')] }] };
const mk = async (b) => {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.route('**', r => r.request().url().startsWith('http://127.0.0.1:8323/') ? r.continue() : r.abort('failed'));
  // Seed ONCE: an init script runs on every navigation, so an unconditional
  // write would wipe the in-progress run on reload and fake the very failure
  // this is testing.
  await ctx.addInitScript(s => { if (!localStorage.getItem('fitnessApp.v1')) localStorage.setItem('fitnessApp.v1', JSON.stringify(s)); }, SEED);
  const page = await ctx.newPage();
  page.on('pageerror', e => console.log('  [pageerror]', e.message.split('\n')[0]));
  await page.goto('http://127.0.0.1:8323/index.html');
  await page.waitForSelector('#root button', { timeout: 20000 });
  return { ctx, page };
};
const state = page => page.evaluate(() => {
  const t = document.querySelector('#root .text-\\[19px\\]');
  const clock = document.querySelector('#root .font-mono');
  const s = JSON.parse(localStorage.getItem('fitnessApp.v1'));
  return { ex: t && t.textContent, clock: clock && clock.textContent,
    phase: clock && clock.previousElementSibling ? clock.previousElementSibling.textContent : '',
    done: Object.entries(s.workoutProgress['wk-a'] || {}).filter(([, v]) => v).map(([k]) => k) };
});

(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });

  // ---- A: the phone goes in a pocket: the page is backgrounded mid-run ----
  {
    const { ctx, page } = await mk(b);
    await page.click('button:has-text("Start")');
    await page.waitForTimeout(3500);
    const other = await ctx.newPage();          // this backgrounds the app's page
    await other.goto('about:blank');
    await other.bringToFront();
    await page.waitForTimeout(14000);           // a whole exercise's worth, in the background
    await page.bringToFront();
    await page.waitForTimeout(1500);
    const s = await state(page);
    check('backgrounded, the chain still advanced', s.done.length >= 1, s);
    check('and it is not stuck at Done', !/Done/i.test(s.phase) || s.ex === 'No exercise selected', s);
    await ctx.close();
  }

  // ---- B: iOS discards the tab; coming back reloads it mid-workout ----
  {
    const { ctx, page } = await mk(b);
    await page.click('button:has-text("Start")');
    await page.waitForTimeout(13000);           // exercise one done, into exercise two
    const before = await state(page);
    await page.reload();
    await page.waitForSelector('#root button');
    await page.waitForTimeout(2500);
    const after = await state(page);
    // Progress must never go backwards; it may well have moved on, since a
    // resumed run keeps counting through the reload.
    check('a reload never loses progress', after.done.length >= before.done.length, { before, after });
    check('and it comes back running rather than at Ready', /Work|Rest/i.test(after.phase), after);
    console.log(`      after a reload: exercise "${after.ex}", phase "${after.phase}", clock ${after.clock}`);
    // Carrying on means another exercise gets completed without anyone
    // touching the phone - give it a full exercise's worth of time.
    let later = after;
    for (let i = 0; i < 40; i++) {
      later = await state(page);
      if (later.done.length > after.done.length) break;
      await page.waitForTimeout(500);
    }
    check('*** does it carry on by itself after a reload? ***', later.done.length > after.done.length, { after, later });
    await ctx.close();
  }

  // ---- C: ticking an exercise off by hand while the timer runs ----
  {
    const { ctx, page } = await mk(b);
    await page.click('button:has-text("Start")');
    await page.waitForTimeout(4500);            // mid exercise one
    await page.click('.fixed.bottom-0 button:has-text("Workouts")');
    await page.locator('button[aria-label="Mark done"]').first().click();  // tick off exercise one by hand
    await page.click('.fixed.bottom-0 button:has-text("Timer")');
    // Wait for the chain to complete a SECOND exercise rather than for a
    // fixed stretch of time: the arithmetic shifts whenever a work, rest or
    // countdown length changes, and what matters is that it keeps going.
    let s = await state(page);
    for (let i = 0; i < 60; i++) {
      s = await state(page);
      if (s.done.length >= 2) break;
      await page.waitForTimeout(500);
    }
    check('ticking one off by hand does not derail the chain', s.done.length >= 2, s);
    console.log(`      after a manual tick: ${JSON.stringify(s)}`);
    await ctx.close();
  }

  await b.close();
  console.log(fail.length ? '\nFAILED: ' + fail.join(', ') : '\nAll checks passed.');
})();
