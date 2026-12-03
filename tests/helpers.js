// Shared rig: a browser context with the network cut off, seeded storage, and
// a tiny pass/fail tally.
const BASE = process.env.APP_URL || 'http://127.0.0.1:8323/index.html';
const origin = BASE.replace(/\/[^/]*$/, '/');
const failures = [];

function check(name, ok, detail) {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  -> ' + JSON.stringify(detail)));
  if (!ok) failures.push(name);
}

function report() {
  console.log(failures.length ? '\nFAILED: ' + failures.join(', ') : '\nAll checks passed.');
  process.exit(failures.length ? 1 : 0);
}

// Seeds storage ONCE: an init script runs on every navigation, so an
// unconditional write would wipe an in-progress run on reload and fake the
// very failures these tests look for.
async function mkContext(browser, seed) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.route('**', r => r.request().url().startsWith(origin) ? r.continue() : r.abort('failed'));
  if (seed) {
    await ctx.addInitScript(s => {
      if (!localStorage.getItem('fitnessApp.v1')) localStorage.setItem('fitnessApp.v1', JSON.stringify(s));
    }, seed);
  }
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message.split('\n')[0]));
  return { ctx, page, errors };
}

module.exports = { BASE, check, report, mkContext };
