const { chromium } = require('playwright');
// The user's real shape: several exercises, THREE sets each, so every
// exercise runs work/rest/work/rest/work/rest before it is done. Every Auto
// test so far used a single set and never walked that path.
const E = (id, name) => ({ id, name, description: '', sides: 'together', sets: 3, workSec: 1, restSec: 1, weightKg: null, supersetWithNext: false });
const SEED = { activeWorkoutId: 'wk-a', soundEnabled: false, currentExerciseOverride: {}, workoutProgress: {},
  seededFacePull: true, rotationRepaired: true, seededKneeBlock: true, weightUnit: 'lb',
  workouts: [{ id: 'wk-a', name: 'A', inRotation: true, exercises: [E('a1','One'), E('a2','Two'), E('a3','Three'), E('a4','Four')] },
             { id: 'wk-b', name: 'B', inRotation: true, exercises: [E('b1','B One'), E('b2','B Two')] }] };

(async () => {
  const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  let stalls = 0;
  for (let run = 1; run <= 5; run++) {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.route('**', r => r.request().url().startsWith('http://127.0.0.1:8323/') ? r.continue() : r.abort('failed'));
    await ctx.addInitScript(s => { localStorage.setItem('fitnessApp.v1', JSON.stringify(s)); }, SEED);
    const page = await ctx.newPage();
    page.on('pageerror', e => console.log('  [pageerror]', e.message.split('\n')[0]));
    await page.goto('http://127.0.0.1:8323/index.html');
    await page.waitForSelector('#root button', { timeout: 20000 });
    await page.click('button:has-text("Start")');

    const seen = [];
    let lastChange = Date.now(), stalled = null;
    for (let i = 0; i < 160; i++) {
      const snap = await page.evaluate(() => {
        const t = document.querySelector('#root .text-\\[19px\\]');
        const clock = document.querySelector('#root .font-mono');
        const label = clock && clock.previousElementSibling ? clock.previousElementSibling.textContent : '';
        return { ex: t && t.textContent, phase: label, clock: clock && clock.textContent };
      });
      if (snap.ex && snap.ex !== seen[seen.length - 1]) { seen.push(snap.ex); lastChange = Date.now(); }
      // a timer sitting at 0:00 / Done for over 4s with work left = stalled
      if (/Done/i.test(snap.phase) && Date.now() - lastChange > 4000 && !stalled) {
        stalled = { at: seen[seen.length - 1], phase: snap.phase, clock: snap.clock };
      }
      if (seen.includes('B One')) break;   // workout A finished and handed over
      await page.waitForTimeout(250);
    }
    const complete = ['One', 'Two', 'Three', 'Four'].every(n => seen.includes(n));
    if (!complete || stalled) stalls++;
    console.log(`run ${run}: ${complete ? 'walked all four' : '*** STOPPED ***'}${stalled ? ' STALLED at ' + JSON.stringify(stalled) : ''}  seen=${JSON.stringify(seen)}`);
    await ctx.close();
  }
  // Count the work phases the first exercise actually runs. A manual Start
  // that does not claim its exercise makes Auto restart it at the end, so
  // every set runs twice before the workout moves on - invisible in a trail
  // of exercise names, which is how it survived this long.
  {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.route('**', r => r.request().url().startsWith('http://127.0.0.1:8323/') ? r.continue() : r.abort('failed'));
    await ctx.addInitScript(s => { localStorage.setItem('fitnessApp.v1', JSON.stringify(s)); }, SEED);
    const page = await ctx.newPage();
    await page.goto('http://127.0.0.1:8323/index.html');
    await page.waitForSelector('#root button', { timeout: 20000 });
    await page.click('button:has-text("Start")');
    const phases = [];
    for (let i = 0; i < 120; i++) {
      const v = await page.evaluate(() => {
        const t = document.querySelector('#root .text-\\[19px\\]');
        const c = document.querySelector('#root .font-mono');
        return { ex: t && t.textContent, phase: c && c.previousElementSibling ? c.previousElementSibling.textContent : '' };
      });
      const k = `${v.ex}/${v.phase}`;
      if (k !== phases[phases.length - 1]) phases.push(k);
      if (v.ex === 'Two') break;
      await page.waitForTimeout(200);
    }
    const works = phases.filter(k => /^One\/Work/.test(k)).length;
    const ok = works === 3;  // three sets, three work phases, not six
    console.log((ok ? 'PASS  ' : 'FAIL  ') + 'the first exercise runs its sets once, not twice' + (ok ? '' : '  -> ' + JSON.stringify(phases)));
    if (!ok) stalls++;
    await ctx.close();
  }

  await b.close();
  console.log(stalls ? `\n*** ${stalls} failure(s) ***` : '\n5/5 runs walked every exercise, and the first ran its sets once');
  process.exit(stalls ? 1 : 0);
})();
