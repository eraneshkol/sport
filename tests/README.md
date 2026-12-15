# tests/

Browser tests for the things that are easy to break without noticing, and
impossible to check by reading the code: whether Auto really walks every
exercise, and whether the app survives being interrupted.

```
npm install playwright          # once
node build.js                   # tests run against app.js, not app.jsx
python3 -m http.server 8323 &   # serve the app
node tests/smoke.js
node tests/auto-chain.js
node tests/interruptions.js
node tests/resume.js
node tests/weight-log.js
node tests/countdown.js
node tests/handover.js
node tests/knee-block.js
```

Every test cuts the network off entirely, so they also prove the app needs
nothing from outside itself.

| file | what it holds the line on |
|---|---|
| `smoke.js` | it starts, it is styled, weights convert without being altered, one Start runs a workout through to the next |
| `auto-chain.js` | five runs of a four-exercise workout at three sets each — the sets path, which a single-set test never walks — and that the first exercise runs its sets once rather than twice |
| `interruptions.js` | backgrounded mid-run, reloaded mid-run, and an exercise ticked off by hand mid-run |
| `resume.js` | a run picked back up after the page is rebuilt, and the two cases that must NOT resume: a stale run, and a paused one |
| `handover.js` | the checklist points at the next exercise during the rest that ends one, and stays put during the rests between sets |
| `countdown.js` | the get-ready countdown on Start, and the deliberate absence of one on every exercise Auto hands over to |
| `weight-log.js` | every weight change is recorded, an unchanged one is not, and none of it shows in the interface |
| `knee-block.js` | the knee block's switch takes its exercises out of the workout and puts them back, the timer never runs one that is switched off, and an existing device gains the block once without losing its weights |

Run `node build.js` first. The tests load `app.js`, so without it they test
the previous build and quietly pass.
