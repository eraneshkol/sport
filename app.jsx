const { useState, useEffect, useLayoutEffect, useRef, useReducer, useCallback } = React;

// ===================== Storage / data model =====================

const STORAGE_KEY = 'fitnessApp.v1';

function uid(prefix) {
  return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// An exercise carries its own complete set of parameters — there is no
// category (or any other shared timing profile) sitting behind it anymore.
// That is the whole point of this model: adding, removing or reordering an
// exercise can never change how any *other* exercise runs, and what the
// Timer counts down is always exactly what the exercise itself says.
//
// sides: 'together' (both arms/legs work at once, e.g. a squat or bench
// press) or 'alternating' (you work one side, then the other, e.g. a
// one-arm row or reverse lunges). It labels the exercise and seeds the
// default work/rest times of a new one — nothing reads it at runtime.
// sets: how many work/rest rounds this exercise runs before it's done.
// workSec/restSec: the length of the work and rest halves of one round.
const DEFAULT_WORK_SEC = 80;
const DEFAULT_REST_SEC = 30;
// One side at a time takes longer to work through and needs less rest
// afterwards, so a new 'alternating' exercise starts from these instead.
const DEFAULT_ALT_WORK_SEC = 105;
const DEFAULT_ALT_REST_SEC = 20;
const DEFAULT_SETS = 3;

function defaultWorkSecFor(sides) { return sides === 'alternating' ? DEFAULT_ALT_WORK_SEC : DEFAULT_WORK_SEC; }
function defaultRestSecFor(sides) { return sides === 'alternating' ? DEFAULT_ALT_REST_SEC : DEFAULT_REST_SEC; }

function ex(name, description, sides = 'together', sets = DEFAULT_SETS, workSec = null, restSec = null, weightKg = null, supersetWithNext = false) {
  return {
    id: uid('ex'),
    name,
    description,
    sides,
    sets,
    workSec: workSec != null ? workSec : defaultWorkSecFor(sides),
    restSec: restSec != null ? restSec : defaultRestSecFor(sides),
    weightKg,
    supersetWithNext,
  };
}

// Every read of an exercise's parameters goes through these, so a
// half-filled exercise still runs with something sane instead of NaN.
function exWorkSec(e) { return e && e.workSec != null ? e.workSec : DEFAULT_WORK_SEC; }
function exRestSec(e) { return e && e.restSec != null ? e.restSec : DEFAULT_REST_SEC; }
function exSets(e) { return e && e.sets != null ? e.sets : DEFAULT_SETS; }

// The one place an exercise is turned back into a fully-shaped, in-range
// object — used by the settings sheet, the workout editor and the state
// migration alike, so every path into storage produces the same shape.
function normalizeExercise(e) {
  const sides = e.sides === 'alternating' ? 'alternating' : 'together';
  // Number(null) is 0, not NaN, so absent/blank has to be caught before the
  // conversion — otherwise a missing rest time would silently become "no rest".
  const work = e.workSec == null || e.workSec === '' ? NaN : Number(e.workSec);
  const rest = e.restSec == null || e.restSec === '' ? NaN : Number(e.restSec);
  return {
    id: e.id || uid('ex'),
    name: (e.name || '').trim(),
    description: (e.description || '').trim(),
    sides,
    sets: clamp(Number(e.sets) || DEFAULT_SETS, 1, 50),
    workSec: clamp(Number.isFinite(work) && work > 0 ? work : defaultWorkSecFor(sides), 1, 3599),
    restSec: clamp(Number.isFinite(rest) && rest >= 0 ? rest : defaultRestSecFor(sides), 0, 3599),
    weightKg: e.weightKg == null || Number.isNaN(Number(e.weightKg)) ? null : Number(e.weightKg),
    supersetWithNext: !!e.supersetWithNext,
    // The optional block this exercise belongs to, if any. A block can be
    // switched off for a session, and everything that walks a workout - what
    // is listed, what the Timer runs next, what counts as finished - then
    // behaves as though those exercises were not in it.
    block: typeof e.block === 'string' && e.block ? e.block : null,
    // Carried through rather than rebuilt: this function returns a fixed
    // shape, so anything it forgets to copy is destroyed on the next edit.
    weightLog: Array.isArray(e.weightLog) ? e.weightLog : [],
  };
}

// Every weight this exercise has been set to, oldest first: [{ at, kg }].
// Nothing displays it yet, on purpose — it is recorded now so that there is
// something to show later. Six months of training are already unrecoverable
// because the app only ever kept the current number and overwrote it.
const WEIGHT_LOG_MAX = 200;

function appendWeightLog(exercise, kg) {
  const log = Array.isArray(exercise.weightLog) ? exercise.weightLog : [];
  const last = log[log.length - 1];
  if (kg == null || (last && last.kg === kg)) return log;
  return log.concat({ at: Date.now(), kg }).slice(-WEIGHT_LOG_MAX);
}

// One-line "what this exercise does" recap, shown wherever an exercise is
// listed but not opened — the checklist card and the workout editor.
function exerciseSummary(e, unit) {
  const parts = [`Work ${fmtTime(exWorkSec(e))}`, `Rest ${fmtTime(exRestSec(e))}`, `${exSets(e)} sets`];
  if (e.sides === 'alternating') parts.push('One side');
  if (e.weightKg != null) parts.push(formatWeight(e.weightKg, unit));
  return parts.join(' · ');
}

// Weight is always stored in kg — entry can happen in kg or lb, converted
// on the way in, so the plan only ever needs to display one unit.
const LB_PER_KG = 2.20462262185;
function kgToLb(kg) { return kg * LB_PER_KG; }
function lbToKg(lb) { return lb / LB_PER_KG; }
// Weight is stored in kilograms and shown in whichever unit is selected, so
// switching units never touches a single saved number — it is a lens, not a
// conversion. Shown to one decimal: 49.6 lb reads as a weight, 49.60351 lb
// reads as a bug, and the exact kilograms are what's kept either way.
const WEIGHT_UNITS = ['lb', 'kg'];
const WeightUnitContext = React.createContext('lb');
function useWeightUnit() { return React.useContext(WeightUnitContext); }

function formatWeight(kg, unit) {
  if (kg == null) return '';
  const n = unit === 'kg' ? kg : kgToLb(kg);
  return `${Math.round(n * 10) / 10} ${unit}`;
}

function formatWeightKg(kg) {
  return (Math.round(kg * 100) / 100).toString();
}

// A superset is a run of consecutive exercises chained by `supersetWithNext`
// (exercise N sets it to link itself to exercise N+1): they run back-to-back
// with no rest in between, sharing the round count of the first (leader)
// exercise, with rest only after the last member of each round. Grouping
// exercises this way (instead of a separate group-id field) means chain
// length falls out of a single boolean per exercise with no extra state to
// keep in sync when exercises are added, removed, or reordered.
function computeExerciseGroups(exercises) {
  const groups = [];
  let i = 0;
  while (i < exercises.length) {
    const start = i;
    while (i < exercises.length && exercises[i].supersetWithNext) i++;
    if (i < exercises.length) i++; // include the member that ends the chain
    groups.push(exercises.slice(start, i));
  }
  return groups;
}
function findGroupFor(exercises, exerciseId) {
  return computeExerciseGroups(exercises).find(g => g.some(e => e.id === exerciseId)) || null;
}

// Maps each exercise name to its old Hebrew cue and new English cue, so we
// can both seed fresh installs in English and migrate already-saved Hebrew
// descriptions (from earlier versions of this app) without touching any
// custom text a user typed in themselves.
const EXERCISE_DESCRIPTIONS = {
  'Dumbbell RDL': ['כיפוף מפרק הירך בלבד, דחיפת הישבן אחורה והורדת משקולות צמוד לשוקיים.', 'Hinge at the hips only, push your hips back, and lower the dumbbells close to your shins.'],
  'Dumbbell Bench Press': ['שכיבה על ספסל שטוח ודחיפת משקולות ישר למעלה.', 'Lie on a flat bench and press the dumbbells straight up.'],
  'Lat Pulldown': ['ישיבה במכונה ומשיכת מוט רחב מלמעלה למטה אל קו החזה.', 'Sit at the machine and pull a wide bar down from overhead to chest level.'],
  'Seated DB Shoulder Press': ['ישיבה על ספסל זקוף ודחיפת משקולות מגובה הכתפיים מעל הראש.', 'Sit upright on a bench and press the dumbbells overhead from shoulder height.'],
  'Dumbbell Bicep Curls': ['עמידה והרמת משקולות אל הכתפיים על ידי כיפוף המרפקים.', 'Stand and curl the dumbbells toward your shoulders by bending your elbows.'],
  'Plank Mountain Climbers': ['מצב פלאנק על האמות והבאת ברכיים חלופיות לכיוון החזה.', 'Hold a forearm plank and drive alternating knees toward your chest.'],
  'Goblet Squat': ['ירידה לסקוואט כששתי הידיים מחזיקות משקולת אחת צמודה לחזה.', 'Squat down while holding a single dumbbell with both hands close to your chest.'],
  'Incline Dumbbell Press': ['לחיצת משקולות למעלה כשהספסל בשיפוע אלכסוני (חצי ישיבה).', 'Press the dumbbells upward on a bench set to an incline (half-seated position).'],
  'One-Arm Dumbbell Row': ['ברך ויד אחת נשענות על ספסל, והיד השנייה מושכת משקולת אל האגן.', 'One knee and hand rest on a bench while the other hand pulls a dumbbell toward your hip.'],
  'Dumbbell Reverse Lunges': ['עמידה עם משקולות בידיים ולקיחת צעד גדול אחורה תוך ירידה לברך.', 'Stand holding dumbbells and take a big step backward while lowering into a lunge.'],
  'Tricep Pushdown': ['עמידה מול הפולי עליון ודחיפת החבל למטה עד יישור הזרועות.', 'Stand facing the high pulley and push the rope down until your arms are fully extended.'],
  'Side Plank Dips': ['פלאנק על הצד והרמה/הורדה של האגן באוויר.', 'Hold a side plank and raise/lower your hips in the air.'],
};
const LEGACY_DESCRIPTION_TO_ENGLISH = Object.fromEntries(
  Object.values(EXERCISE_DESCRIPTIONS).map(([legacy, english]) => [legacy, english])
);

// Best-effort default `sides` for the seeded exercise names, used only to
// backfill installs saved before that field existed (see migrateState) —
// exercises the user has actually set (or created themselves) always keep
// their real value.
const DEFAULT_SIDES_BY_NAME = {
  'One-Arm Dumbbell Row': 'alternating',
  'Dumbbell Reverse Lunges': 'alternating',
  'Side Plank Dips': 'alternating',
};

// Added after three months of running this program: every cycle had three
// presses (bench, shoulder press, incline) against two pulls, and nothing at
// all for the rear delts or the mid-back. That is the imbalance that creeps
// up over months rather than announcing itself. One light, controlled pull
// balances it — short work interval, since it is an accessory and the point
// is control, not load.
function facePullExercise() {
  return ex('Face Pull', 'Pull a rope from the high pulley toward your face, elbows high and wide, squeezing your shoulder blades together.', 'together', 3, 60, 30);
}

// Joints, not muscle: tendons answer to heavy, slow load and answer slowly.
// Kept as a named block so a session can be run with or without it in one
// tap, without editing the workout.
const KNEE_BLOCK = 'Knees';

function kneeBlock(seatedCalf) {
  const calf = seatedCalf
    ? ex('Seated Calf Raise', 'Sit with the balls of your feet on a step and a dumbbell on your thigh above the knee. Three seconds up, three down, heels below the step at the bottom.', 'together', 3, 60, 60)
    : ex('Standing Calf Raise', 'Stand with the balls of your feet on a step, legs straight. Three seconds up, three seconds down, heels below the step at the bottom.', 'together', 3, 60, 60);
  return [
    // Bent knee takes the gastrocnemius out of it and leaves the soleus,
    // which is what absorbs landing force - and what nobody trains.
    calf,
    ex('Wall Sit', 'Back against the wall, knees at about 90 degrees, and hold. Add a dumbbell on your lap, or one leg, once 45 seconds is easy.', 'together', 3, 45, 45),
    ex('Single-Leg Balance', 'Thirty seconds on each leg, then again with your eyes closed. Finish with knee-to-wall: drive the knee past your toes without lifting the heel.', 'alternating', 2, 60, 20),
  ].map(e => ({ ...e, block: KNEE_BLOCK }));
}

function defaultWorkouts() {
  return [
    {
      id: 'wk-a',
      name: 'Workout A',
      inRotation: true,
      exercises: [
        ex('Dumbbell RDL', EXERCISE_DESCRIPTIONS['Dumbbell RDL'][1]),
        ex('Dumbbell Bench Press', EXERCISE_DESCRIPTIONS['Dumbbell Bench Press'][1]),
        ex('Lat Pulldown', EXERCISE_DESCRIPTIONS['Lat Pulldown'][1]),
        ex('Seated DB Shoulder Press', EXERCISE_DESCRIPTIONS['Seated DB Shoulder Press'][1]),
        facePullExercise(),
        ex('Dumbbell Bicep Curls', EXERCISE_DESCRIPTIONS['Dumbbell Bicep Curls'][1]),
        ex('Plank Mountain Climbers', EXERCISE_DESCRIPTIONS['Plank Mountain Climbers'][1]),
        ...kneeBlock(false),
      ],
    },
    {
      id: 'wk-b',
      name: 'Workout B',
      inRotation: true,
      exercises: [
        ex('Goblet Squat', EXERCISE_DESCRIPTIONS['Goblet Squat'][1]),
        ex('Incline Dumbbell Press', EXERCISE_DESCRIPTIONS['Incline Dumbbell Press'][1]),
        ex('One-Arm Dumbbell Row', EXERCISE_DESCRIPTIONS['One-Arm Dumbbell Row'][1], 'alternating'),
        ex('Dumbbell Reverse Lunges', EXERCISE_DESCRIPTIONS['Dumbbell Reverse Lunges'][1], 'alternating'),
        ex('Tricep Pushdown', EXERCISE_DESCRIPTIONS['Tricep Pushdown'][1]),
        ex('Side Plank Dips', EXERCISE_DESCRIPTIONS['Side Plank Dips'][1], 'alternating'),
        ...kneeBlock(true),
      ],
    },
  ];
}

function defaultState() {
  const workouts = defaultWorkouts();
  return {
    workouts,
    workoutProgress: {},
    activeWorkoutId: workouts[0].id,
    soundEnabled: true,
    currentExerciseOverride: {},
    autoRun: true,
    weightUnit: 'lb',
    timerRun: null,
    blocksOff: [],
  };
}

function loadRawState() {
  let raw = null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {
    // Saved state that won't parse is the one path here that can cost real
    // data: the app falls back to defaults, and the very first save then
    // writes those straight over whatever was there — months of recorded
    // weights gone, with nothing left to recover from. So keep the original
    // bytes under their own key first. Unreadable to the app, but readable
    // by hand, which is the difference between damaged and lost.
    console.error('Failed to load state', e);
    try {
      if (raw) localStorage.setItem(STORAGE_KEY + '.unreadable-' + Date.now(), raw);
    } catch (e2) { /* storage full or blocked — nothing further we can do */ }
  }
  return null;
}

// Fills in anything missing so older saved states (or a first-ever visit)
// always end up with a fully-shaped, usable object.
function migrateState(loaded) {
  const state = loaded ? { ...loaded } : defaultState();
  // Categories are gone: an exercise that used to borrow its timing from one
  // now owns that timing outright. Which category to bake in is decided the
  // same way Auto mode used to pick one — the one with alternating-sides
  // timing configured (the weights profile this app is actually used with),
  // else whatever was selected last — so a saved install keeps running with
  // the exact numbers it ran with before this refactor.
  const legacyCats = Array.isArray(state.categories) ? state.categories : [];
  const legacyCat = legacyCats.find(c => c.altWorkSec != null)
    || legacyCats.find(c => c.id === state.selectedCategoryId)
    || legacyCats[0]
    || null;
  delete state.categories;
  delete state.selectedCategoryId;
  if (!state.workouts || state.workouts.length === 0) state.workouts = defaultWorkouts();
  // Translate any leftover Hebrew exercise cues from earlier versions of
  // this app into English, without touching text the user typed themselves.
  // Also backfill `sides`/`sets` on exercises saved before those fields existed.
  state.workouts = state.workouts.map(w => ({
    ...w,
    // Only the two original workouts auto-advance into each other after a
    // finish; any other workout (imported, duplicated, or otherwise added)
    // defaults to manual-only — you switch to it yourself when you want it.
    inRotation: typeof w.inRotation === 'boolean' ? w.inRotation : (w.id === 'wk-a' || w.id === 'wk-b'),
    exercises: w.exercises.map(e => {
      const translated = LEGACY_DESCRIPTION_TO_ENGLISH[e.description];
      // Only ever backfill when the field is truly absent (pre-migration
      // data) — once `sides` exists, it's the user's real choice and is
      // never second-guessed by name again.
      const sides = e.sides == null ? (DEFAULT_SIDES_BY_NAME[e.name] || 'together') : e.sides;
      const alt = sides === 'alternating';
      // null work/rest used to mean "inherit from the category" — that's
      // what gets resolved into a real number here, once.
      const inheritedWork = legacyCat ? ((alt && legacyCat.altWorkSec != null) ? legacyCat.altWorkSec : legacyCat.workSec) : null;
      const inheritedRest = legacyCat ? ((alt && legacyCat.altRestSec != null) ? legacyCat.altRestSec : legacyCat.restSec) : null;
      return normalizeExercise({
        ...e,
        description: translated || e.description,
        sides,
        sets: e.sets != null ? e.sets : (legacyCat && legacyCat.rounds) || DEFAULT_SETS,
        workSec: e.workSec != null ? e.workSec : inheritedWork,
        restSec: e.restSec != null ? e.restSec : inheritedRest,
        weightKg: e.weightKg === undefined ? null : e.weightKg,
      });
    }),
  }));
  // Changing defaultWorkouts() only ever reaches a fresh install, so an
  // exercise the program is missing has to be added to the saved workout
  // itself — once. Guarded three ways: a flag so it never runs twice, a name
  // check so it is never duplicated, and a scope of exactly one insertion, so
  // nothing else in the workout is touched.
  // The joint block, appended once to each of the two seeded workouts: the
  // standing calf raise in one, the seated one in the other, so the soleus
  // gets its own day. Never twice, never if a wall sit is already there, and
  // nothing else in the workout is touched.
  if (!state.seededKneeBlock) {
    state.workouts = state.workouts.map(w => {
      if (w.id !== 'wk-a' && w.id !== 'wk-b') return w;
      if (w.exercises.some(e => /wall sit/i.test(e.name || ''))) return w;
      return { ...w, exercises: insertExercisesAt(w.exercises, w.exercises.length, kneeBlock(w.id === 'wk-b')) };
    });
    state.seededKneeBlock = true;
  }
  if (!state.seededFacePull) {
    state.workouts = state.workouts.map(w => {
      if (w.id !== 'wk-a') return w;
      if (w.exercises.some(e => sameExerciseName(e.name, 'Face Pull'))) return w;
      const afterPress = w.exercises.findIndex(e => sameExerciseName(e.name, 'Seated DB Shoulder Press'));
      const at = afterPress === -1 ? w.exercises.length : afterPress + 1;
      return { ...w, exercises: insertExercisesAt(w.exercises, at, [facePullExercise()]) };
    });
    state.seededFacePull = true;
  }
  // Finishing a workout hands over to the next one in rotation, so a rotation
  // holding fewer than two workouts means a finish goes nowhere — which is
  // felt as "it stopped switching between A and B at the end". That is easy
  // to end up with by accident: a workout rebuilt from scratch starts out of
  // rotation. Put the first two back in, once, when the hand-off has nowhere
  // to go. Anything beyond those two keeps whatever it was set to.
  if (!state.rotationRepaired) {
    if (state.workouts.filter(w => w.inRotation !== false).length < 2 && state.workouts.length >= 2) {
      const pair = state.workouts.slice(0, 2).map(w => w.id);
      state.workouts = state.workouts.map(w => pair.includes(w.id) ? { ...w, inRotation: true } : w);
    }
    state.rotationRepaired = true;
  }
  if (!state.workoutProgress) state.workoutProgress = {};
  if (!state.activeWorkoutId || !state.workouts.find(w => w.id === state.activeWorkoutId)) {
    state.activeWorkoutId = state.workouts[0].id;
  }
  if (typeof state.soundEnabled !== 'boolean') state.soundEnabled = true;
  if (!state.currentExerciseOverride) state.currentExerciseOverride = {};
  // Auto is on every time the app opens, whatever it was left at. Turning it
  // off is for the session in front of you — one odd workout you want to
  // step through by hand — and should never quietly follow you into the next
  // one, where its being off is invisible until the timer fails to advance.
  // It is deliberately NOT remembered: this line overwrites whatever was
  // saved, and the saved value only carries the choice across a reload
  // mid-session.
  state.autoRun = true;
  delete state.autoRunWorkoutId;
  // Pounds unless you have picked otherwise. Unlike Auto, this one IS
  // remembered: it is how you read your own numbers, not a per-session mode.
  if (WEIGHT_UNITS.indexOf(state.weightUnit) === -1) state.weightUnit = 'lb';
  if (state.timerRun === undefined) state.timerRun = null;
  // Blocks switched off right now. Remembered, so the choice holds until it
  // is changed back.
  if (!Array.isArray(state.blocksOff)) state.blocksOff = [];
  // Whatever each exercise is set to right now becomes entry one, dated
  // today. It is not the real starting weight — that is gone — but it makes
  // today a fixed point, so the next few months are measurable.
  state.workouts = state.workouts.map(w => ({
    ...w,
    exercises: w.exercises.map(e => (
      e.weightKg != null && (!Array.isArray(e.weightLog) || e.weightLog.length === 0)
        ? { ...e, weightLog: [{ at: Date.now(), kg: e.weightKg }] }
        : { ...e, weightLog: Array.isArray(e.weightLog) ? e.weightLog : [] }
    )),
  }));
  return state;
}

function fmtTime(totalSec) {
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ===================== Icons (thin line, SF-Symbol style) =====================

function Icon({ children, className = 'w-5 h-5', ...rest }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" className={className} {...rest}>
      {children}
    </svg>
  );
}
const PlayIcon = (p) => <Icon {...p} fill="currentColor" stroke="none"><path d="M8 5v14l11-7L8 5Z" /></Icon>;
const PauseIcon = (p) => <Icon {...p} fill="currentColor" stroke="none"><path d="M7 5h4v14H7zM13 5h4v14h-4z" /></Icon>;
const ResetIcon = (p) => <Icon {...p}><path d="M4 4v6h6" /><path d="M20 20a9 9 0 1 0-3-16.7L4 10" /></Icon>;
const SkipIcon = (p) => <Icon {...p}><path d="M5 4v16l10-8-10-8Z" /><path d="M18 5v14" /></Icon>;
const VolumeIcon = (p) => <Icon {...p}><path d="M4 9v6h4l5 4V5L8 9H4Z" /><path d="M17 8a5 5 0 0 1 0 8M19.5 5.5a9 9 0 0 1 0 13" /></Icon>;
const MuteIcon = (p) => <Icon {...p}><path d="M4 9v6h4l5 4V5L8 9H4Z" /><path d="M17 9l4 6M21 9l-4 6" /></Icon>;
const PlusIcon = (p) => <Icon {...p}><path d="M12 5v14M5 12h14" /></Icon>;
const TrashIcon = (p) => <Icon {...p}><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" /></Icon>;
const GearIcon = (p) => <Icon {...p}><circle cx="12" cy="12" r="3" /><path d="M19.4 13.5c.04-.5.04-1 0-1.5l1.9-1.5-2-3.4-2.3.9a7.6 7.6 0 0 0-1.3-.8L15.3 5h-4l-.4 2.2c-.5.2-.9.5-1.3.8l-2.3-.9-2 3.4L7.2 12c-.04.5-.04 1 0 1.5l-1.9 1.5 2 3.4 2.3-.9c.4.3.8.6 1.3.8L11.3 20h4l.4-2.2c.5-.2.9-.5 1.3-.8l2.3.9 2-3.4-1.9-1.5Z" /></Icon>;
const ChevronLeftIcon = (p) => <Icon {...p}><path d="M15 18l-6-6 6-6" /></Icon>;
const CheckIcon = (p) => <Icon {...p} fill="none" strokeWidth="2.4"><path d="M5 13l4 4L19 7" /></Icon>;
const ClockIcon = (p) => <Icon {...p}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.5 2" /></Icon>;
const ChecklistIcon = (p) => <Icon {...p}><path d="M9 6h11M9 12h11M9 18h11" /><path d="m3.5 6 1.2 1.2L6.8 5" /><path d="m3.5 12 1.2 1.2L6.8 11" /><path d="m3.5 18 1.2 1.2L6.8 17" /></Icon>;

// ===================== Small shared UI =====================

function SegmentedControl({ options, value, onChange }) {
  return (
    <div className="flex bg-iosseparator rounded-xl p-1 gap-1">
      {options.map(opt => (
        <button key={opt.value} onClick={() => onChange(opt.value)}
          className={`flex-1 py-1.5 text-[13px] font-medium rounded-lg transition-all ${
            value === opt.value ? 'bg-white text-ioslabel shadow-sm' : 'text-iossecondary'
          }`}>
          {opt.label}
        </button>
      ))}
    </div>
  );
}

// The running timer, reduced to the two things worth glancing at from
// another screen: how long is left, and whether that's work or rest.
//
// It sits at the top of the screen, above everything. That is what makes it
// survive the places you actually lose sight of the clock — editing a
// workout, an exercise's settings, a time picker — because every one of
// those is a sheet that slides up from the bottom and covers the bottom
// chrome. Nothing in this app opens downward, so up here it never collides
// with anything, and it stays in one fixed place instead of dodging sheets.
const MINI_TIMER_HEIGHT = 32; // h-8 — fixed, so the page can offset by it exactly

function MiniTimerBar({ status, onOpen }) {
  const color = status.phase === 'rest' ? '#007AFF' : status.phase === 'countdown' ? '#8E8E93' : '#33A34F';
  return (
    <div className="fixed top-0 left-0 right-0 z-[60] bg-white/90 backdrop-blur-md border-b border-iosseparator"
      style={{ paddingTop: 'env(safe-area-inset-top)' }}>
    <button onClick={onOpen} title="Open the timer"
      className={`w-full max-w-md mx-auto h-8 flex items-center justify-center gap-2.5 transition-opacity ${
        status.running ? '' : 'opacity-60'
      }`}>
      <span className="w-2 h-2 rounded-full shrink-0" style={{ background: color }} />
      <span className="text-[12px] font-semibold uppercase tracking-wide" style={{ color }}>
        {PHASE_LABELS[status.phase]}
      </span>
      <span className="text-[15px] font-bold font-mono tabular-nums">{fmtTime(status.remaining)}</span>
      {!status.running && <span className="text-[11px] text-iossecondary font-medium">Paused</span>}
    </button>
    </div>
  );
}

// One tap to read every weight in the app the other way round. Both units
// are on it with the live one lit, so it says what it is set to as well as
// what it does — the same reason the Auto control is a switch.
function UnitToggle({ unit, onChange }) {
  return (
    <div className="flex items-center bg-iosseparator rounded-full p-0.5 shrink-0">
      {WEIGHT_UNITS.map(u => (
        <button key={u} onClick={() => onChange(u)} aria-pressed={unit === u}
          title={`Show weights in ${u === 'lb' ? 'pounds' : 'kilograms'}`}
          className={`px-2.5 py-1 rounded-full text-[12px] font-semibold transition-colors ${
            unit === u ? 'bg-white text-ioslabel shadow-sm' : 'text-iossecondary'
          }`}>
          {u}
        </button>
      ))}
    </div>
  );
}

function TabBar({ tab, onChange }) {
  const items = [
    { value: 'workouts', label: 'Workouts', Icon: ChecklistIcon },
    { value: 'timer', label: 'Timer', Icon: ClockIcon },
  ];
  return (
    <div className="fixed bottom-0 left-0 right-0 z-40 bg-white/85 backdrop-blur-md border-t border-iosseparator"
      style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
      <div className="max-w-md mx-auto flex">
        {items.map(({ value, label, Icon }) => {
          const active = tab === value;
          return (
            <button key={value} onClick={() => onChange(value)}
              className="flex-1 flex flex-col items-center gap-1 pt-2 pb-1.5">
              <Icon className={`w-6 h-6 ${active ? 'text-iosblue' : 'text-iossecondary'}`} strokeWidth={active ? '2' : '1.6'} />
              <span className={`text-[10px] font-medium ${active ? 'text-iosblue' : 'text-iossecondary'}`}>{label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function CompletionOverlay({ celebration }) {
  if (!celebration) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 backdrop-blur-sm px-10">
      <div className="bg-white rounded-3xl shadow-2xl px-8 py-9 flex flex-col items-center gap-2.5 text-center max-w-xs w-full animate-[popIn_0.28s_cubic-bezier(0.34,1.56,0.64,1)]">
        <div className="w-16 h-16 rounded-full bg-[#34C75926] flex items-center justify-center mb-1">
          <CheckIcon className="w-8 h-8 text-iosgreen" strokeWidth="2.8" />
        </div>
        <div className="text-[20px] font-bold">Great job!</div>
        <div className="text-[14px] text-iossecondary">You finished {celebration.finishedName}.</div>
        {celebration.nextName && (
          <div className="text-[13px] text-iosblue font-medium mt-1">Switching to {celebration.nextName}…</div>
        )}
      </div>
    </div>
  );
}

function Card({ children, className = '' }) {
  return (
    <div className={`bg-ioscard rounded-2xl shadow-[0_4px_20px_rgba(0,0,0,0.04)] ${className}`}>
      {children}
    </div>
  );
}

function IconButton({ onClick, children, className = '', title }) {
  return (
    <button onClick={onClick} title={title}
      className={`min-w-[44px] min-h-[44px] flex items-center justify-center rounded-full text-iossecondary hover:bg-iosseparator active:scale-95 transition ${className}`}>
      {children}
    </button>
  );
}

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

// iOS pops its "Undo Typing" alert whenever the phone is jostled (a pocket,
// a gym bag) while a text field still holds focus and an undo stack. A web
// page cannot turn that gesture off — only iOS Settings > Accessibility >
// Touch > Shake to Undo can — but the alert has nothing to offer once
// nothing is focused, so every path that leaves an editing surface drops
// focus explicitly instead of leaving a field live behind it.
function blurActiveInput() {
  const el = document.activeElement;
  if (!el || typeof el.blur !== 'function') return;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable) el.blur();
}

// ---- iOS-style scrolling wheel picker (like the alarm clock time picker) ----
const WHEEL_ITEM_HEIGHT = 40;
const WHEEL_VISIBLE_COUNT = 5;

function WheelColumn({ values, value, onChange, formatItem }) {
  const containerRef = useRef(null);
  const settleTimer = useRef(null);
  const readyRef = useRef(false);
  const padding = (WHEEL_ITEM_HEIGHT * (WHEEL_VISIBLE_COUNT - 1)) / 2;

  // Positioning is entirely JS-driven (no CSS scroll-snap) so there is only
  // one system ever setting scrollTop — CSS scroll-snap fighting a JS-set
  // position (especially while an ancestor is mid CSS-animation) is what
  // caused this to silently reset back to 0 before.
  useLayoutEffect(() => {
    if (containerRef.current) {
      containerRef.current.scrollTop = values.indexOf(value) * WHEEL_ITEM_HEIGHT;
    }
    readyRef.current = true;
    // eslint-disable-next-line
  }, []);

  function handleScroll() {
    if (!readyRef.current) return;
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      const el = containerRef.current;
      if (!el) return;
      const idx = clamp(Math.round(el.scrollTop / WHEEL_ITEM_HEIGHT), 0, values.length - 1);
      el.scrollTo({ top: idx * WHEEL_ITEM_HEIGHT, behavior: 'smooth' });
      if (values[idx] !== value) onChange(values[idx]);
    }, 120);
  }

  return (
    <div ref={containerRef} onScroll={handleScroll}
      className="overflow-y-scroll no-scrollbar w-24"
      style={{ height: WHEEL_ITEM_HEIGHT * WHEEL_VISIBLE_COUNT, paddingTop: padding, paddingBottom: padding }}>
      {values.map(v => (
        <div key={v} className="flex items-center justify-center text-[22px] font-semibold tabular-nums transition-colors"
          style={{ height: WHEEL_ITEM_HEIGHT, color: v === value ? '#1C1C1E' : '#C7C7CC' }}>
          {formatItem(v)}
        </div>
      ))}
    </div>
  );
}

function TimePickerSheet({ title, sec, onCancel, onDone }) {
  const [min, setMin] = useState(Math.floor(sec / 60));
  const [s, setS] = useState(sec % 60);
  const minutes = Array.from({ length: 60 }, (_, i) => i);
  const seconds = Array.from({ length: 60 }, (_, i) => i);

  function handleDone() {
    let total = min * 60 + s;
    if (total === 0) total = 1;
    onDone(total);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end" onClick={onCancel}>
      <div className="absolute inset-0 bg-black/30" />
      <div onClick={e => e.stopPropagation()}
        className="relative w-full max-w-md mx-auto bg-white rounded-t-3xl shadow-2xl animate-[slideUp_0.25s_ease]"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-iosseparator">
          <button onClick={onCancel} className="text-iosblue text-[16px] px-1">Cancel</button>
          <div className="font-semibold text-[16px]">{title}</div>
          <button onClick={handleDone} className="text-iosblue font-semibold text-[16px] px-1">Done</button>
        </div>
        <div className="relative flex items-center justify-center py-3">
          <div className="absolute inset-x-8 top-1/2 -translate-y-1/2 h-10 bg-iosbg rounded-xl pointer-events-none" />
          <div className="flex items-center relative">
            <WheelColumn values={minutes} value={min} onChange={setMin} formatItem={v => `${v} min`} />
            <WheelColumn values={seconds} value={s} onChange={setS} formatItem={v => `${String(v).padStart(2, '0')} sec`} />
          </div>
        </div>
      </div>
    </div>
  );
}

function TimeRow({ label, sec, onCommit }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}
        className="flex flex-col gap-1.5 items-center bg-iosbg rounded-xl px-2 py-2.5 active:bg-iosseparator transition-colors">
        <span className="text-[11px] text-iossecondary font-medium">{label}</span>
        <span className="text-[15px] font-semibold tabular-nums">{fmtTime(sec)}</span>
      </button>
      {open && (
        <TimePickerSheet title={label} sec={sec}
          onCancel={() => setOpen(false)}
          onDone={v => { onCommit(v); setOpen(false); }} />
      )}
    </>
  );
}

// Single-wheel counter picker (rounds, sets, etc.) — same sheet chrome as
// TimePickerSheet, but one column of plain integers instead of min/sec.
function CountPickerSheet({ title, value, max, onCancel, onDone }) {
  const [v, setV] = useState(value);
  const values = Array.from({ length: max }, (_, i) => i + 1);

  return (
    <div className="fixed inset-0 z-50 flex items-end" onClick={onCancel}>
      <div className="absolute inset-0 bg-black/30" />
      <div onClick={e => e.stopPropagation()}
        className="relative w-full max-w-md mx-auto bg-white rounded-t-3xl shadow-2xl animate-[slideUp_0.25s_ease]"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-iosseparator">
          <button onClick={onCancel} className="text-iosblue text-[16px] px-1">Cancel</button>
          <div className="font-semibold text-[16px]">{title}</div>
          <button onClick={() => onDone(v)} className="text-iosblue font-semibold text-[16px] px-1">Done</button>
        </div>
        <div className="relative flex items-center justify-center py-3">
          <div className="absolute inset-x-8 top-1/2 -translate-y-1/2 h-10 bg-iosbg rounded-xl pointer-events-none" />
          <WheelColumn values={values} value={v} onChange={setV} formatItem={n => `${n}`} />
        </div>
      </div>
    </div>
  );
}

function CountRow({ label, value, max, onCommit }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}
        className="flex flex-col gap-1.5 items-center bg-iosbg rounded-xl px-2 py-2.5 active:bg-iosseparator transition-colors">
        <span className="text-[11px] text-iossecondary font-medium">{label}</span>
        <span className="text-[15px] font-semibold tabular-nums">{value}</span>
      </button>
      {open && (
        <CountPickerSheet title={label} value={value} max={max}
          onCancel={() => setOpen(false)}
          onDone={v => { onCommit(v); setOpen(false); }} />
      )}
    </>
  );
}

// ===================== Timer Tab =====================

const PHASE_LABELS = { idle: 'Ready', countdown: 'Get Ready', work: 'Work', rest: 'Rest', done: 'Done! 🎉' };
// How stale a written-down run may be and still be picked up where it left
// off. Two minutes covers a tab iOS threw away and a reload; beyond it the
// session has moved on without the app and should not be fast-forwarded.
const RESUME_GRACE_MS = 120000;
// The one countdown in a session: pressing Start. Every exercise after it is
// handed over by Auto straight into work, since the rest before it already
// served as the get-ready. Five seconds, not three - long enough to put the
// phone down and get into position.
const COUNTDOWN_SEC = 5;

function TimerTab({ soundEnabled, onToggleSound, currentExercise, workoutName, activeWorkoutId, workoutUntouched,
  currentGroup, nextExercise, autoRun, onAutoExerciseComplete, onStopAuto, onStatus, weightUnit, onSetWeightUnit,
  savedRun, onRunState }) {
  const phaseRef = useRef('idle'); // idle | countdown | work | rest | done
  const roundRef = useRef(1);
  const remainingRef = useRef(DEFAULT_WORK_SEC);
  const phaseTotalRef = useRef(DEFAULT_WORK_SEC);
  const phaseEndAtRef = useRef(0);
  const runningRef = useRef(false);
  const intervalRef = useRef(null);
  const audioCtxRef = useRef(null);
  const compressorRef = useRef(null);
  const audioElRef = useRef(null);
  const wakeLockRef = useRef(null);
  const effectiveRef = useRef({ workSec: DEFAULT_WORK_SEC, restSec: DEFAULT_REST_SEC, rounds: DEFAULT_SETS });
  // Which member of a superset group is currently in its work phase — always
  // 0 for a plain single exercise. Reset to 0 whenever a fresh round begins.
  const groupMemberIndexRef = useRef(0);
  const groupRef = useRef([]);
  const autoStartedForRef = useRef(null); // id of the exercise the current Auto cycle was started for
  const autoCompletedForRef = useRef(null); // guards against double-firing completion for the same 'done' state
  const autoFirstDoneRef = useRef(false); // true once this Auto *run* has done its one countdown
  const [, forceRender] = useReducer(x => x + 1, 0);

  // Auto being on must never mean the app starts a workout by itself. It
  // only ever chains onward *within* a run you began: this stays armed until
  // a manual Start, and re-arms whenever you land on a different workout
  // (opening the app, switching workouts, or rolling into the next one after
  // a finish) — see the effect on activeWorkoutId below.
  const autoSuppressedRef = useRef(true);

  // The current exercise (or, for a superset, the active member of the
  // current group) can change mid-phase (e.g. you tap a different exercise
  // on the checklist while resting) — that must NOT interrupt a running
  // phase. So this is just a plain assignment on every render (not a
  // useEffect), and every phase-transition function below reads from these
  // refs at the moment it fires rather than closing over props directly.
  // That means: a running phase always finishes with whatever timing it
  // started with, and only the *next* phase transition picks up whatever is
  // newly current.
  groupRef.current = (currentGroup && currentGroup.length) ? currentGroup : (currentExercise ? [currentExercise] : []);
  // Every number the engine runs on comes straight off the exercise itself.
  function effectiveFor(member) {
    return { workSec: exWorkSec(member), restSec: exRestSec(member) };
  }
  const activeMember = groupRef.current[groupMemberIndexRef.current] || groupRef.current[0] || currentExercise;
  effectiveRef.current = {
    ...effectiveFor(activeMember),
    // A superset takes its round count from the exercise that leads it.
    rounds: exSets(groupRef.current[0] || activeMember),
  };

  useEffect(() => {
    return () => clearInterval(intervalRef.current);
  }, []);

  // Moving to a different exercise (you tapped another one, checked this one
  // off, or edited which exercise leads the group) rewinds the timer to the
  // start of that exercise — but never mid-phase: a phase that is actually
  // running always finishes on the numbers it started with, and only the
  // next phase picks up anything new. That is what keeps editing an exercise
  // from breaking a run already in progress.
  const leaderId = (groupRef.current[0] && groupRef.current[0].id) || null;
  useEffect(() => {
    if (runningRef.current) return;
    clearInterval(intervalRef.current);
    phaseRef.current = 'idle';
    roundRef.current = 1;
    groupMemberIndexRef.current = 0;
    phaseTotalRef.current = effectiveRef.current.workSec;
    remainingRef.current = effectiveRef.current.workSec;
    forceRender();
    // eslint-disable-next-line
  }, [leaderId]);

  const phase = phaseRef.current;
  const round = roundRef.current;
  const remaining = phase === 'idle' ? effectiveRef.current.workSec : remainingRef.current;
  const total = phase === 'idle' ? effectiveRef.current.workSec : phaseTotalRef.current;
  const running = runningRef.current;

  async function acquireWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try { wakeLockRef.current = await navigator.wakeLock.request('screen'); } catch (e) { /* not visible / unsupported */ }
  }
  function releaseWakeLock() {
    if (wakeLockRef.current) { wakeLockRef.current.release().catch(() => {}); wakeLockRef.current = null; }
  }
  useEffect(() => {
    if (running) acquireWakeLock(); else releaseWakeLock();
  }, [running]);
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState !== 'visible') return;
      if (runningRef.current) acquireWakeLock();
      // Coming back to the app is the one moment iOS reliably lets audio
      // restart: it parks the context while another app is in front, and
      // nothing else would ever ask for it back, so the rest of the workout
      // would run silently. Uses the refs directly — this listener is
      // registered once and must not depend on anything it captured then.
      const ctx = audioCtxRef.current;
      if (ctx && ctx.state !== 'running' && ctx.state !== 'closed') {
        const r = ctx.resume();
        if (r && r.catch) r.catch(() => {});
      }
      const el = audioElRef.current;
      if (el && el.paused) {
        const p = el.play();
        if (p && p.catch) p.catch(() => {});
      }
    }
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  // Auto mode resets its "first exercise of this run" tracking at the exact
  // moment a new Auto run begins (autoRun going false -> true), so stopping
  // and starting it again later still gets one fresh countdown for whatever
  // exercise it resumes on.
  useEffect(() => {
    if (autoRun) autoFirstDoneRef.current = false;
  }, [autoRun]);

  function rearmAuto() {
    autoSuppressedRef.current = true;
    autoStartedForRef.current = null;
    autoCompletedForRef.current = null;
    autoFirstDoneRef.current = false;
  }
  // A different workout is a different session: whatever Auto was in the
  // middle of does not carry over, and the new one waits for a real Start.
  // eslint-disable-next-line
  useEffect(() => { rearmAuto(); }, [activeWorkoutId]);
  // So is standing at the start of one — untouched, or finished and cleared.
  // This is what stops a finish from looping: completing the last exercise
  // wipes the checkmarks, which makes the first exercise current again, and
  // that is indistinguishable from "a new exercise became current" — so
  // without re-arming here Auto would start the workout over, forever.
  // eslint-disable-next-line
  useEffect(() => { if (workoutUntouched) rearmAuto(); }, [workoutUntouched]);

  // iOS discards a backgrounded tab, and any reload does the same thing: the
  // page is rebuilt from storage. The workout then came back sitting at
  // Ready, waiting for a Start nobody knew to press — which from the floor
  // looks exactly like "it stopped moving to the next exercise", because it
  // did. So a phase that was genuinely under way moments ago is resumed
  // where it was, countdown included, and Auto carries on from there.
  //
  // Only moments ago, though: RESUME_GRACE_MS is the line between "the app
  // blinked" and "that workout is over". Past it the timer stays idle rather
  // than racing through phases nobody was there for.
  const resumeDoneRef = useRef(false);
  useEffect(() => {
    if (resumeDoneRef.current) return;
    resumeDoneRef.current = true;
    const leader = groupRef.current[0];
    if (!savedRun || !leader || savedRun.exerciseId !== leader.id) return;
    if (Date.now() - savedRun.phaseEndAt > RESUME_GRACE_MS) return;
    const member = groupRef.current[savedRun.memberIndex] || leader;
    const eff = effectiveFor(member);
    phaseRef.current = savedRun.phase;
    roundRef.current = savedRun.round;
    groupMemberIndexRef.current = savedRun.memberIndex;
    phaseEndAtRef.current = savedRun.phaseEndAt;
    phaseTotalRef.current = savedRun.phase === 'rest' ? eff.restSec : eff.workSec;
    remainingRef.current = Math.max(0, Math.round((savedRun.phaseEndAt - Date.now()) / 1000));
    runningRef.current = true;
    // It was already running, so Auto is mid-run: it carries straight on
    // rather than waiting for the Start that re-arming would demand, and the
    // exercise it is on does not get a second 3-2-1.
    autoSuppressedRef.current = false;
    autoFirstDoneRef.current = true;
    autoStartedForRef.current = leader.id;
    clearInterval(intervalRef.current);
    intervalRef.current = setInterval(tick, 200);
    forceRender();
    // eslint-disable-next-line
  }, []);

  // Auto mode, part 1: whenever a new exercise becomes current while nothing
  // is actively running (idle, or just finished), kick off its work/rest
  // cycle on its own — no Start tap needed. Only the very first exercise of
  // an Auto run gets the 3-2-1 countdown; every exercise after that jumps
  // straight into work (see beginWorkDirectly). Guarded so it only fires
  // once per exercise (never interrupts a phase already in progress).
  useEffect(() => {
    if (!autoRun || !currentExercise) return;
    if (autoSuppressedRef.current) return; // nothing has been started by hand yet on this workout
    if (currentExercise.id === autoStartedForRef.current) return;
    if (phase !== 'idle' && phase !== 'done') return;
    autoStartedForRef.current = currentExercise.id;
    autoCompletedForRef.current = null;
    if (autoFirstDoneRef.current) {
      beginWorkDirectly();
    } else {
      autoFirstDoneRef.current = true;
      start();
    }
    // eslint-disable-next-line
  }, [autoRun, currentExercise && currentExercise.id, phase]);

  // Auto mode, part 2: once an exercise's sets are all done, check it off —
  // which advances the App's "current exercise" to the next one, which part
  // 1 above then picks up automatically.
  useEffect(() => {
    // Reads phaseRef (not the `phase` snapshot from this render) because Auto
    // mode's part-1 effect above can run in the same pass and immediately
    // move the ref off 'done' (e.g. Auto gets switched on while a previous
    // *manual* run had been left sitting at 'done') — checking the stale
    // snapshot here would otherwise mark the exercise complete without it
    // ever actually having run under Auto.
    if (!autoRun || phaseRef.current !== 'done' || !currentExercise) return;
    if (autoCompletedForRef.current === currentExercise.id) return;
    autoCompletedForRef.current = currentExercise.id;
    onAutoExerciseComplete(currentExercise.id);
    // eslint-disable-next-line
  }, [autoRun, phase]);

  // Keeps the tone pipeline routed through a real, continuously-playing <audio>
  // element (via a MediaStream) instead of straight to ctx.destination, since
  // mobile browsers are far more lenient about background execution/audio for
  // tabs that are actively playing an <audio>/<video> element than for raw
  // Web Audio oscillators, which are normally treated as "ambient" and can be
  // throttled or silenced once the app is minimized.
  // Every tone in this app is scheduled from inside a phase transition, so a
  // throw on the way to the speaker abandons that transition half-finished:
  // the countdown freezes and the workout stops moving between exercises.
  // iOS throws here for reasons that have nothing to do with this app —
  // another app seizing the audio session, a context the system closed while
  // we were in the background. A silent workout is a nuisance; a stopped one
  // ends the session. So sound is wrapped, and a failed context is thrown
  // away rather than kept: the next tone builds a fresh one, which is how
  // the sound comes back at all instead of staying dead until a reload.
  const soundBrokenRef = useRef(false);
  function soundFailed(e) {
    if (!soundBrokenRef.current) {
      soundBrokenRef.current = true;
      console.error('Sound failed; the timer carries on without it', e);
    }
    const dead = audioCtxRef.current;
    audioCtxRef.current = null;
    compressorRef.current = null;
    // Close it, or iOS keeps counting it against the handful of audio
    // contexts a page is allowed before it refuses to create any more.
    if (dead && dead.close) { try { dead.close(); } catch (e2) { /* already gone */ } }
  }

  function ensureAudio() {
    if (!soundEnabled) return null;
    // A closed context can never be resumed, only replaced — without this the
    // app stays silent for the rest of the session with sound still showing
    // as on.
    if (audioCtxRef.current && audioCtxRef.current.state === 'closed') {
      audioCtxRef.current = null;
      compressorRef.current = null;
    }
    if (!audioCtxRef.current) {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const compressor = ctx.createDynamicsCompressor();
      audioCtxRef.current = ctx;
      compressorRef.current = compressor;
      let streamed = false;
      try {
        if (ctx.createMediaStreamDestination) {
          const dest = ctx.createMediaStreamDestination();
          compressor.connect(dest);
          if (!audioElRef.current) audioElRef.current = new Audio();
          audioElRef.current.srcObject = dest.stream;
          audioElRef.current.playsInline = true;
          const p = audioElRef.current.play();
          if (p && p.catch) p.catch(() => {});
          streamed = true;
        }
      } catch (e) { /* fall back below */ }
      if (!streamed) compressor.connect(ctx.destination);
      // 'playback' is exclusive on iOS: activating it PAUSES Spotify/Music
      // outright, immediately, not just a brief duck — confirmed too
      // disruptive to keep. 'transient' is the category actually meant for
      // sounds that layer on top of other audio without taking it over.
      // The real tradeoff this leaves unsolved: the web platform has no
      // category that is both non-exclusive AND guaranteed to keep running
      // once another app is frontmost, so under 'transient' iOS can suspend
      // this page while backgrounded and a missed round-end only plays (in
      // a burst) once you switch back. Not pausing your music is the
      // priority for now — see the reply in chat for the full tradeoff.
      try { if ('audioSession' in navigator) navigator.audioSession.type = 'transient'; } catch (e) {}
    }
    // 'suspended' is the standard idle state; Safari also parks a context at
    // 'interrupted' when a call or another app takes the audio session. Both
    // come back with resume(), so ask whenever it isn't actually running.
    if (audioCtxRef.current.state !== 'running') {
      const r = audioCtxRef.current.resume();
      if (r && r.catch) r.catch(() => {});
    }
    if (audioElRef.current && audioElRef.current.paused) {
      const p = audioElRef.current.play();
      if (p && p.catch) p.catch(() => {});
    }
    return audioCtxRef.current;
  }

  // Every sound in the app is built from this one block: two oscillators of
  // the same waveform, a few Hz apart, both with a near-instant attack. The
  // slight detuning creates an audible "beating" edge — the same trick
  // sports watches and alarms use to make a tone impossible to tune out —
  // and reusing one engine everywhere is what keeps the very different
  // sounds below (a piercing countdown tick, a clean medical-monitor beep,
  // high alert chimes, a low buzzer) feeling like one consistent voice
  // instead of unrelated noises bolted together.
  function playBeep(ctx, freq, startTime, duration, volume = 1, type = 'square', detuneHz = 8) {
    const dest = compressorRef.current;
    [freq, freq + detuneHz].forEach((f, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.value = f;
      const v = i === 0 ? volume : volume * 0.75;
      gain.gain.setValueAtTime(0, startTime);
      gain.gain.linearRampToValueAtTime(v, startTime + 0.003);
      gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);
      osc.connect(gain);
      gain.connect(dest);
      osc.start(startTime);
      osc.stop(startTime + duration + 0.05);
    });
  }

  const TICK_DURATION = 0.10;

  function playChime(type) {
    try {
      const ctx = ensureAudio();
      if (!ctx) return;
      const t0 = ctx.currentTime;
      if (type === 'rest') {
        // Descending pair, same high "sports watch" register as the ticks.
        playBeep(ctx, 2349, t0, 0.11, 1, 'square', 8);
        playBeep(ctx, 1760, t0 + 0.14, 0.15, 1, 'square', 8);
      } else if (type === 'work') {
        // Ascending pair — mirror image of 'rest' so the two are easy to tell apart by ear.
        playBeep(ctx, 1760, t0, 0.11, 1, 'square', 8);
        playBeep(ctx, 2349, t0 + 0.14, 0.15, 1, 'square', 8);
      } else if (type === 'finish') {
        // The exact same voice as the countdown ticks (same pitch/waveform/
        // detune) so finishing all rounds is instantly recognizable as
        // "that countdown sound again" — just 4 pulses instead of 3, and
        // each one held a bit longer.
        for (let i = 0; i < 4; i++) {
          playBeep(ctx, 2637, t0 + i * 0.24, 0.16, 1, 'square', 10);
        }
      }
    } catch (e) { soundFailed(e); }
  }

  // Sharp, piercing, high-pitched countdown tick — deliberately far higher
  // than the chimes below so it reads unmistakably as "counting down."
  function playTick(n) {
    try {
      const ctx = ensureAudio();
      if (!ctx) return;
      playBeep(ctx, 2637, ctx.currentTime, TICK_DURATION, 1, 'square', 10);
    } catch (e) { soundFailed(e); }
  }

  // Fires once, right as the countdown hits zero and work actually begins.
  // Deliberately built differently from the tick/chime family — a clean,
  // lower, sine-based tone (closer to a hospital heart-monitor beep) held
  // twice as long as a tick — so the "go" moment is unmistakable. Driven at
  // 3x the gain used everywhere else (the compressor absorbs the extra
  // headroom as loudness rather than clipping), plus a quieter octave-up
  // layer so it still cuts through on small phone speakers, not just louder
  // on paper.
  function playGoSignal() {
    try {
      const ctx = ensureAudio();
      if (!ctx) return;
      const t0 = ctx.currentTime;
      playBeep(ctx, 900, t0, TICK_DURATION * 2, 3, 'sine', 4);
      playBeep(ctx, 1800, t0, TICK_DURATION * 2, 1.4, 'sine', 4);
    } catch (e) { soundFailed(e); }
  }

  function finishRoundOrDone() {
    if (roundRef.current >= effectiveRef.current.rounds) {
      playChime('finish');
      phaseRef.current = 'done';
      runningRef.current = false;
      clearInterval(intervalRef.current);
      remainingRef.current = 0;
    } else {
      playChime('work');
      roundRef.current += 1;
      groupMemberIndexRef.current = 0;
      const eff = effectiveFor(groupRef.current[0]);
      phaseRef.current = 'work';
      phaseTotalRef.current = eff.workSec;
      remainingRef.current = eff.workSec;
      phaseEndAtRef.current = Date.now() + eff.workSec * 1000;
    }
  }

  function advancePhase() {
    if (phaseRef.current === 'work') {
      const group = groupRef.current;
      // Superset members run back-to-back with no rest between them — only
      // the last member of the group in this round triggers a rest (or, if
      // there's no rest configured, the next round directly).
      if (groupMemberIndexRef.current < group.length - 1) {
        groupMemberIndexRef.current += 1;
        const eff = effectiveFor(group[groupMemberIndexRef.current]);
        playChime('work');
        phaseRef.current = 'work';
        phaseTotalRef.current = eff.workSec;
        remainingRef.current = eff.workSec;
        phaseEndAtRef.current = Date.now() + eff.workSec * 1000;
        return;
      }
      if (effectiveRef.current.restSec > 0) {
        playChime('rest');
        phaseRef.current = 'rest';
        phaseTotalRef.current = effectiveRef.current.restSec;
        remainingRef.current = effectiveRef.current.restSec;
        phaseEndAtRef.current = Date.now() + effectiveRef.current.restSec * 1000;
      } else {
        finishRoundOrDone();
      }
    } else if (phaseRef.current === 'rest') {
      finishRoundOrDone();
    }
  }

  function tick() {
    const now = Date.now();
    if (phaseRef.current === 'countdown') {
      const n = Math.max(0, Math.round((phaseEndAtRef.current - now) / 1000));
      if (n !== remainingRef.current) {
        remainingRef.current = n;
        if (n > 0) {
          playTick(n);
        } else {
          phaseRef.current = 'work';
          phaseTotalRef.current = effectiveRef.current.workSec;
          remainingRef.current = effectiveRef.current.workSec;
          phaseEndAtRef.current = now + effectiveRef.current.workSec * 1000;
          playGoSignal();
        }
      }
      forceRender();
      return;
    }
    remainingRef.current = Math.max(0, Math.round((phaseEndAtRef.current - now) / 1000));
    if (remainingRef.current <= 0) advancePhase();
    forceRender();
  }

  function start() {
    blurActiveInput(); // the phone is about to go down (or into a pocket)
    autoSuppressedRef.current = false; // a manual Start is what hands the run over to Auto
    // A manual Start while Auto is active (e.g. resuming after a reload)
    // IS this run's one countdown — later exercises still shouldn't get
    // another one just because the auto-effect itself never fired here.
    if (autoRun) autoFirstDoneRef.current = true;
    // Record which exercise this run is for. Without it, Auto never learns
    // that this one was started by hand: when it finishes, part 1 below sees
    // an exercise it has never started, and starts it — so the first
    // exercise of every session silently ran twice, all its sets over again,
    // before the workout moved on. From the floor that reads as the timer
    // refusing to advance, which is exactly what it was reported as.
    const startingLeader = groupRef.current[0];
    autoStartedForRef.current = startingLeader ? startingLeader.id : null;
    if (phaseRef.current === 'idle' || phaseRef.current === 'done') {
      autoCompletedForRef.current = null;
      phaseRef.current = 'countdown';
      roundRef.current = 1;
      groupMemberIndexRef.current = 0;
      phaseTotalRef.current = COUNTDOWN_SEC;
      remainingRef.current = COUNTDOWN_SEC;
      phaseEndAtRef.current = Date.now() + COUNTDOWN_SEC * 1000;
      runningRef.current = true;
      clearInterval(intervalRef.current);
      intervalRef.current = setInterval(tick, 200);
      ensureAudio();
      playTick(COUNTDOWN_SEC);
      forceRender();
      return;
    }
    runningRef.current = true;
    phaseEndAtRef.current = Date.now() + remainingRef.current * 1000;
    clearInterval(intervalRef.current);
    intervalRef.current = setInterval(tick, 200);
    ensureAudio();
    forceRender();
  }

  // Used only by Auto mode's exercise-to-exercise handoff: goes straight
  // into round 1's work phase, skipping the 3-2-1 countdown. The rest
  // period at the end of the previous exercise already served as the
  // transition buffer, so a second "get ready" pause would just be extra
  // dead time in an otherwise hands-free run. Only the very first exercise
  // of an Auto run still gets the full countdown (called via start()).
  function beginWorkDirectly() {
    if (phaseRef.current !== 'idle' && phaseRef.current !== 'done') return;
    blurActiveInput();
    phaseRef.current = 'work';
    roundRef.current = 1;
    groupMemberIndexRef.current = 0;
    const eff = effectiveFor(groupRef.current[0]);
    phaseTotalRef.current = eff.workSec;
    remainingRef.current = eff.workSec;
    phaseEndAtRef.current = Date.now() + eff.workSec * 1000;
    runningRef.current = true;
    clearInterval(intervalRef.current);
    intervalRef.current = setInterval(tick, 200);
    ensureAudio();
    playChime('work');
    forceRender();
  }

  function pause() {
    if (phaseRef.current === 'countdown') return; // the countdown is atomic and can't be paused
    runningRef.current = false;
    clearInterval(intervalRef.current);
    forceRender();
  }

  function reset() {
    clearInterval(intervalRef.current);
    runningRef.current = false;
    phaseRef.current = 'idle';
    roundRef.current = 1;
    groupMemberIndexRef.current = 0;
    phaseTotalRef.current = effectiveRef.current.workSec;
    remainingRef.current = effectiveRef.current.workSec;
    forceRender();
  }

  function skip() {
    if (phaseRef.current === 'idle' || phaseRef.current === 'done') return;
    clearInterval(intervalRef.current);
    if (phaseRef.current === 'countdown') {
      phaseRef.current = 'work';
      phaseTotalRef.current = effectiveRef.current.workSec;
      remainingRef.current = effectiveRef.current.workSec;
      phaseEndAtRef.current = Date.now() + effectiveRef.current.workSec * 1000;
      playGoSignal();
    } else {
      advancePhase();
    }
    if (runningRef.current) intervalRef.current = setInterval(tick, 200);
    forceRender();
  }

  // A phase that is actually under way is written down, so that a run can be
  // picked up again if the page goes away mid-workout (see the resume effect
  // below). Only on a real change of phase, round or superset member — this
  // ends up in storage, so not once a second.
  const memberIdx = groupMemberIndexRef.current;
  useEffect(() => {
    if (!onRunState) return;
    const leader = groupRef.current[0];
    const live = runningRef.current && (phase === 'work' || phase === 'rest') && leader;
    onRunState(live ? {
      exerciseId: leader.id,
      phase,
      round: roundRef.current,
      memberIndex: groupMemberIndexRef.current,
      phaseEndAt: phaseEndAtRef.current,
    } : null);
    // eslint-disable-next-line
  }, [phase, round, running, memberIdx]);

  // Hand the phase and the whole-second countdown up to the App so it can
  // show them from any screen (see MiniTimerBar). The engine itself renders
  // five times a second for a smooth ring; this only fires when one of the
  // three values a glance can actually read has changed.
  // The rest that ends the exercise, as opposed to the ones between sets:
  // once it runs out the exercise is done and the next one takes over.
  const finalRest = phase === 'rest' && round >= effectiveRef.current.rounds;
  useEffect(() => {
    if (onStatus) onStatus({ phase, remaining, running, finalRest });
    // eslint-disable-next-line
  }, [phase, remaining, running, finalRest]);

  const CIRC = 2 * Math.PI * 90;
  // Uses continuous elapsed time (not the rounded whole-second `remaining`)
  // so the ring sweeps smoothly instead of snapping once per second.
  const msRemaining = phase === 'idle' ? total * 1000 : Math.max(0, Math.min(total * 1000, phaseEndAtRef.current - Date.now()));
  const fraction = total > 0 ? msRemaining / (total * 1000) : 0;
  const ringColor = phase === 'work' ? '#33A34F' : phase === 'rest' ? '#007AFF' : phase === 'done' ? '#34C759' : '#33A34F';
  const phaseLabel = PHASE_LABELS[phase];

  function nextUpLabel() {
    const isLastRound = round >= effectiveRef.current.rounds;
    if (phase === 'work') {
      if (groupMemberIndexRef.current < groupRef.current.length - 1) {
        const upNext = groupRef.current[groupMemberIndexRef.current + 1];
        const weight = upNext.weightKg != null ? ` (${formatWeight(upNext.weightKg, weightUnit)} ea)` : '';
        return `Next · ${upNext.name}${weight}`;
      }
      if (effectiveRef.current.restSec > 0) return `Next · Rest ${fmtTime(effectiveRef.current.restSec)}`;
      return isLastRound ? 'Last set' : `Next · Work ${fmtTime(effectiveRef.current.workSec)}`;
    }
    if (phase === 'rest') return isLastRound ? 'Almost there' : `Next · Work ${fmtTime(effectiveRef.current.workSec)}`;
    if (phase === 'idle') return `Starts with Work ${fmtTime(effectiveRef.current.workSec)}`;
    return '';
  }

  const isSuperset = groupRef.current.length > 1;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between">
        <h1 className="text-[28px] font-bold">Timer</h1>
        <div className="flex items-center gap-2">
          <UnitToggle unit={weightUnit} onChange={onSetWeightUnit} />
          <IconButton onClick={onToggleSound} title="Toggle sound">
            {soundEnabled ? <VolumeIcon className="w-5 h-5" /> : <MuteIcon className="w-5 h-5" />}
          </IconButton>
        </div>
      </div>

      <div className="flex flex-col items-center gap-0.5">
        <div className="text-[19px] font-bold text-center">
          {activeMember ? activeMember.name : 'No exercise selected'}
        </div>
        <div className="text-[12px] text-iossecondary">
          {activeMember ? (workoutName || '') : 'Pick one in the Workouts tab'}
        </div>
      </div>

      <div className="flex items-center justify-center gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 bg-ioscard shadow-[0_4px_20px_rgba(0,0,0,0.04)] rounded-full px-3.5 py-1.5">
          <span className="text-[11px] text-iossecondary font-medium">Work</span>
          <span className="text-[13px] font-semibold tabular-nums">{fmtTime(effectiveRef.current.workSec)}</span>
        </div>
        <div className="flex items-center gap-1.5 bg-ioscard shadow-[0_4px_20px_rgba(0,0,0,0.04)] rounded-full px-3.5 py-1.5">
          <span className="text-[11px] text-iossecondary font-medium">Rest</span>
          <span className="text-[13px] font-semibold tabular-nums">{fmtTime(effectiveRef.current.restSec)}</span>
        </div>
        <div className="flex items-center gap-1.5 bg-ioscard shadow-[0_4px_20px_rgba(0,0,0,0.04)] rounded-full px-3.5 py-1.5">
          <span className="text-[11px] text-iossecondary font-medium">Sets</span>
          <span className="text-[13px] font-semibold tabular-nums">{effectiveRef.current.rounds}</span>
        </div>
      </div>
      {isSuperset ? (
        <div className="text-center text-[12px] text-iosorange font-medium -mt-4">
          Superset · {groupMemberIndexRef.current + 1} of {groupRef.current.length} · {groupRef.current.map(m => m.name).join(' + ')}
        </div>
      ) : activeMember ? (
        <div className="text-center text-[12px] text-iossecondary -mt-4">
          {activeMember.sides === 'alternating' ? 'One side at a time' : 'Both sides together'}
          {activeMember.weightKg != null && ` · ${formatWeight(activeMember.weightKg, weightUnit)} ea`}
        </div>
      ) : (
        <div className="text-center text-[11px] text-iossecondary -mt-4">Tap the ⚙ next to an exercise to set its times</div>
      )}
      {!autoRun && phase === 'done' && (
        <div className="flex items-center justify-center gap-2 -mt-2">
          <span className="text-[12px] text-iossecondary">
            Auto is off — this exercise is done and nothing follows on its own.
          </span>
        </div>
      )}
      {autoRun && (
        <div className="flex items-center justify-center gap-2 -mt-2">
          <span className="text-[11px] font-bold uppercase tracking-wide text-iosorange bg-[#FF950026] px-2.5 py-1 rounded-full">Auto</span>
          {nextExercise && (
            <span className="text-[12px] text-iossecondary">
              Up next: {nextExercise.name}
              {nextExercise.weightKg != null && ` (${formatWeight(nextExercise.weightKg, weightUnit)} ea)`}
            </span>
          )}
          <button onClick={onStopAuto} className="text-[12px] text-iosred font-medium">Stop</button>
        </div>
      )}

      <div className="flex flex-col items-center justify-center py-2 relative">
        <div className="relative w-[260px] h-[260px]">
          <svg viewBox="0 0 200 200" className="w-full h-full -rotate-90">
            <circle cx="100" cy="100" r="90" fill="none" stroke="#F2F2F7" strokeWidth="16" />
            <circle cx="100" cy="100" r="90" fill="none" stroke={ringColor} strokeWidth="16"
              strokeLinecap="round" strokeDasharray={CIRC}
              strokeDashoffset={CIRC * (1 - fraction)} className="progress-ring-fg" />
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1">
            <div className="text-[13px] font-semibold uppercase tracking-wide text-iossecondary">{phaseLabel}</div>
            <div className="text-[56px] font-bold font-mono tabular-nums leading-none">{fmtTime(remaining)}</div>
            <div className="text-[13px] text-iossecondary mt-1">Set {round} of {effectiveRef.current.rounds}</div>
            <div className="text-[12px] text-iossecondary mt-2">{nextUpLabel()}</div>
          </div>
          {phase === 'countdown' && (
            <div className="absolute inset-0 z-50 flex items-center justify-center">
              <div className="text-white text-[140px] font-extrabold leading-none tabular-nums drop-shadow-2xl">{remaining}</div>
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <button onClick={start} disabled={running}
            className={`flex-1 flex items-center justify-center gap-2 py-4 min-h-[44px] rounded-full font-semibold text-[16px] active:scale-95 transition ${
              !running ? 'bg-iosblue text-white shadow-lg' : 'bg-iosseparator text-iossecondary'
            }`}>
            <PlayIcon className="w-5 h-5" /> {phase === 'idle' || phase === 'done' ? 'Start' : 'Resume'}
          </button>
          <button onClick={pause} disabled={!running || phase === 'countdown'}
            className={`flex-1 flex items-center justify-center gap-2 py-4 min-h-[44px] rounded-full font-semibold text-[16px] active:scale-95 transition ${
              running && phase !== 'countdown' ? 'bg-iosblue text-white shadow-lg' : 'bg-iosseparator text-iossecondary'
            }`}>
            <PauseIcon className="w-5 h-5" /> Pause
          </button>
        </div>
        <div className="flex items-center gap-3">
          <button onClick={reset}
            className="flex-1 flex items-center justify-center gap-1.5 py-3 min-h-[44px] rounded-full bg-iosseparator text-ioslabel font-medium text-[14px] active:scale-95 transition">
            <ResetIcon className="w-4 h-4" /> Reset
          </button>
          <button onClick={skip}
            className="flex-1 flex items-center justify-center gap-1.5 py-3 min-h-[44px] rounded-full bg-iosseparator text-ioslabel font-medium text-[14px] active:scale-95 transition">
            <SkipIcon className="w-4 h-4" /> Skip
          </button>
        </div>
      </div>

      {phase === 'countdown' && (
        <div className="fixed inset-0 z-[45] bg-black/40 pointer-events-none" />
      )}
    </div>
  );
}

// ===================== Workouts Tab =====================

// Press-and-hold detection shared by the checklist cards (hold to enter
// reorder mode) — a plain tap still fires onClick, and any real finger
// movement cancels the hold so scrolling the list never triggers it.
function useLongPress(onLongPress, onClick) {
  const pressTimer = useRef(null);
  const longPressFired = useRef(false);
  const startPos = useRef({ x: 0, y: 0 });

  function clearPressTimer() {
    clearTimeout(pressTimer.current);
    pressTimer.current = null;
  }
  return {
    onClick: () => {
      // Swallow the click the browser fires after a long press.
      if (longPressFired.current) { longPressFired.current = false; return; }
      if (onClick) onClick();
    },
    onPointerDown: (e) => {
      longPressFired.current = false;
      startPos.current = { x: e.clientX, y: e.clientY };
      pressTimer.current = setTimeout(() => {
        pressTimer.current = null;
        longPressFired.current = true;
        if (onLongPress) onLongPress();
      }, 500);
    },
    onPointerMove: (e) => {
      if (!pressTimer.current) return;
      const dx = e.clientX - startPos.current.x;
      const dy = e.clientY - startPos.current.y;
      if (Math.hypot(dx, dy) > 10) clearPressTimer();
    },
    onPointerUp: clearPressTimer,
    onPointerCancel: clearPressTimer,
    onPointerLeave: clearPressTimer,
  };
}

// The single place an exercise is edited, opened by the ⚙ next to it
// wherever exercises are listed. Everything that decides how this exercise
// looks and how the Timer runs it lives in here — there is no second screen
// (and no category) holding some of it.
function ExerciseSettingsSheet({ exercise, showSuperset, otherWorkouts, onCopyTo, onCancel, onSave, onDelete }) {
  const [draft, setDraft] = useState(() => ({ ...exercise }));
  // Entry starts in whichever unit the app is currently showing — typing 45
  // into a box labelled lb while every card reads kg is how a wrong weight
  // gets saved. Still only a reading of the box: the exercise stores kg.
  const shownUnit = useWeightUnit();
  const [weightUnit, setWeightUnit] = useState(shownUnit);

  function patch(p) { setDraft(d => ({ ...d, ...p })); }

  const weightDisplay = draft.weightKg == null ? ''
    : formatWeightKg(weightUnit === 'kg' ? draft.weightKg : kgToLb(draft.weightKg));

  function handleWeightChange(raw) {
    if (raw.trim() === '') { patch({ weightKg: null }); return; }
    const n = Number(raw);
    if (Number.isNaN(n)) return;
    patch({ weightKg: weightUnit === 'kg' ? n : lbToKg(n) });
  }

  // Switching sides re-seeds the times only while they are still the
  // untouched defaults of the other mode, so an exercise whose times you
  // already dialled in never silently loses them.
  function handleSides(sides) {
    setDraft(d => {
      const untouched = exWorkSec(d) === defaultWorkSecFor(d.sides) && exRestSec(d) === defaultRestSecFor(d.sides);
      return untouched
        ? { ...d, sides, workSec: defaultWorkSecFor(sides), restSec: defaultRestSecFor(sides) }
        : { ...d, sides };
    });
  }

  function handleDone() {
    const clean = normalizeExercise(draft);
    if (!clean.name) { alert('Please give the exercise a name'); return; }
    blurActiveInput();
    onSave(clean);
  }
  function handleCancel() {
    blurActiveInput();
    onCancel();
  }

  return (
    <div className="fixed inset-0 z-[45] flex items-end" onClick={handleCancel}>
      <div className="absolute inset-0 bg-black/30" />
      <div onClick={e => e.stopPropagation()}
        className="relative w-full max-w-md mx-auto bg-white rounded-t-3xl shadow-2xl animate-[slideUp_0.25s_ease] flex flex-col max-h-[88vh]"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-iosseparator shrink-0">
          <button onClick={handleCancel} className="text-iosblue text-[16px] px-1">Cancel</button>
          <div className="font-semibold text-[16px]">Exercise</div>
          <button onClick={handleDone} className="text-iosblue font-semibold text-[16px] px-1">Done</button>
        </div>

        <div className="overflow-y-auto px-4 py-4 flex flex-col gap-3">
          <input value={draft.name} placeholder="Exercise name" autoFocus={!draft.name}
            onChange={e => patch({ name: e.target.value })}
            className="font-semibold text-[16px] bg-iosbg rounded-xl px-3 py-2.5 outline-none focus:ring-2 focus:ring-iosblue" />
          <input value={draft.description || ''} placeholder="How to identify (optional)"
            onChange={e => patch({ description: e.target.value })}
            className="text-[15px] bg-iosbg rounded-xl px-3 py-2.5 outline-none focus:ring-2 focus:ring-iosblue text-iossecondary" />

          <SegmentedControl
            options={[{ value: 'together', label: 'Both sides together' }, { value: 'alternating', label: 'One side at a time' }]}
            value={draft.sides === 'alternating' ? 'alternating' : 'together'}
            onChange={handleSides}
          />

          <div className="grid grid-cols-3 gap-2">
            <TimeRow label="Work Time" sec={exWorkSec(draft)} onCommit={v => patch({ workSec: v })} />
            <TimeRow label="Rest Time" sec={exRestSec(draft)} onCommit={v => patch({ restSec: v })} />
            <CountRow label="Sets" value={exSets(draft)} max={50} onCommit={v => patch({ sets: v })} />
          </div>
          <div className="text-[11px] text-iossecondary text-center -mt-1">
            {exSets(draft)} × ({fmtTime(exWorkSec(draft))} work + {fmtTime(exRestSec(draft))} rest)
          </div>

          <div className="flex items-center justify-between gap-2 bg-iosbg rounded-xl px-3 py-2.5">
            <span className="text-[14px] font-medium">Weight (per dumbbell)</span>
            <div className="flex items-center gap-1.5">
              <input type="number" min="0" step="0.5" placeholder="—" value={weightDisplay}
                onChange={e => handleWeightChange(e.target.value)}
                className="w-20 text-center bg-white rounded-lg py-1.5 text-[15px] font-semibold outline-none focus:ring-2 focus:ring-iosblue" />
              <button type="button" onClick={() => setWeightUnit(u => u === 'kg' ? 'lb' : 'kg')}
                className="text-[12px] font-semibold text-iosblue px-2 py-1.5 rounded-lg bg-white">
                {weightUnit}
              </button>
            </div>
          </div>

          {showSuperset && (
            <label className="flex items-center justify-between gap-2 bg-iosbg rounded-xl px-3 py-2.5">
              <span className="text-[14px] font-medium">
                Superset with next exercise
                <span className="block text-[11px] text-iossecondary font-normal">Run them back-to-back, rest only after the last one</span>
              </span>
              <input type="checkbox" checked={!!draft.supersetWithNext}
                onChange={e => patch({ supersetWithNext: e.target.checked })}
                className="w-5 h-5 accent-iosblue shrink-0" />
            </label>
          )}

          {otherWorkouts && otherWorkouts.length > 0 && onCopyTo && (
            <select value="" onChange={e => { if (e.target.value) onCopyTo(normalizeExercise(draft), e.target.value); }}
              className="bg-iosbg rounded-xl px-3 py-2.5 text-[14px] text-iossecondary outline-none focus:ring-2 focus:ring-iosblue">
              <option value="" disabled>Duplicate to another workout…</option>
              {otherWorkouts.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          )}

          {onDelete && (
            <button onClick={onDelete}
              className="flex items-center justify-center gap-2 py-3 rounded-xl bg-[#FF3B3014] text-iosred font-semibold text-[15px]">
              <TrashIcon className="w-4 h-4" /> Delete Exercise
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function WorkoutEditView({ workout, workouts, onCancel, onSave, onCopyExercise }) {
  const [name, setName] = useState(workout ? workout.name : '');
  const [exercises, setExercises] = useState(workout ? workout.exercises.map(e => ({ ...e })) : []);
  const [importText, setImportText] = useState('');
  const [settingsId, setSettingsId] = useState(null); // exercise whose settings sheet is open

  function parseWorkoutText(text) {
    const lines = text.split(/\r?\n/)
      .map(raw => ({ indent: (raw.match(/^(\s*)/) || ['', ''])[1].length, content: raw.trim().replace(/^[-*•]\s*/, '') }))
      .filter(l => l.content);
    if (lines.length === 0) return [];

    // Nested/bulleted format: exercise names sit at the lowest indentation
    // level, recurring more than once, with one or more indented description
    // line(s) folded underneath each one.
    const minIndent = Math.min(...lines.map(l => l.indent));
    const lowIndentCount = lines.filter(l => l.indent === minIndent).length;
    const looksNested = lowIndentCount >= 2 && lowIndentCount < lines.length;

    if (looksNested) {
      const parsed = [];
      lines.forEach(({ indent, content }) => {
        if (indent === minIndent) {
          parsed.push(ex(content, ''));
        } else if (parsed.length > 0) {
          const m = content.match(/(?:how to identify|איך מזהים):\s*(.*)/i);
          const descText = (m ? m[1] : content).trim();
          const last = parsed[parsed.length - 1];
          last.description = last.description ? last.description + ' ' + descText : descText;
        }
      });
      return parsed;
    }

    // Flat text with no indentation/bullets to lean on (e.g. pasted straight
    // from an AI chat): if every consecutive pair of lines looks like a short
    // name followed by a longer, sentence-like description, treat it as
    // alternating name/description pairs instead of one exercise per line.
    if (lines.length % 2 === 0) {
      const pairsLookRight = lines.every((l, i) => {
        if (i % 2 === 1) return true; // checked together with its preceding name line
        const name = l, desc = lines[i + 1];
        const nameWords = name.content.split(/\s+/).length;
        const descWords = desc.content.split(/\s+/).length;
        const descLooksLikeSentence = /[.,]/.test(desc.content) || descWords >= 5;
        return nameWords <= 6 && descWords > nameWords && descLooksLikeSentence;
      });
      if (pairsLookRight) {
        const parsed = [];
        for (let i = 0; i < lines.length; i += 2) parsed.push(ex(lines[i].content, lines[i + 1].content));
        return parsed;
      }
    }

    // Otherwise: a plain list, one exercise per line, no description.
    return lines.map(l => ex(l.content, ''));
  }

  function doImport() {
    const parsed = parseWorkoutText(importText);
    if (parsed.length === 0) { alert("Couldn't find any exercises in that text."); return; }
    setExercises(prev => prev.concat(parsed));
    setImportText('');
  }

  function save() {
    blurActiveInput();
    const cleanName = name.trim();
    if (!cleanName) { alert('Please give the workout a name'); return; }
    const clean = exercises.filter(e => e.name && e.name.trim()).map(normalizeExercise);
    if (clean.length === 0) { alert('Add at least one exercise'); return; }
    // A brand-new workout defaults to manual-only (not in rotation); editing
    // an existing one preserves whatever it already had.
    const inRotation = workout ? workout.inRotation !== false : false;
    onSave({ id: workout ? workout.id : uid('wk'), name: cleanName, exercises: clean, inRotation });
  }

  const settingsIndex = exercises.findIndex(e => e.id === settingsId);
  const settingsEx = settingsIndex === -1 ? null : exercises[settingsIndex];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <IconButton onClick={() => { blurActiveInput(); onCancel(); }}><ChevronLeftIcon className="w-5 h-5" /></IconButton>
        <input value={name} onChange={e => setName(e.target.value)} placeholder="Workout name (e.g. Workout C)"
          className="text-[20px] font-bold bg-transparent outline-none flex-1" />
      </div>

      <Card className="p-4 flex flex-col gap-2">
        <label className="text-[13px] text-iossecondary">Paste an exercise list — either a bulleted/indented list, or plain alternating lines of name then description</label>
        <textarea rows="5" value={importText} onChange={e => setImportText(e.target.value)}
          placeholder={'* Exercise name\n   * How to identify: ...\n\n— or —\n\nExercise name\nHow to identify it'}
          className="bg-iosbg rounded-xl p-3 text-[16px] outline-none focus:ring-2 focus:ring-iosblue resize-y" />
        <button onClick={doImport} className="self-start px-4 py-2 rounded-full bg-iosseparator text-[13px] font-medium">
          Import to list
        </button>
      </Card>

      <Card className="p-4">
        {exercises.length === 0 && <div className="text-iossecondary text-[13px] py-2">No exercises yet.</div>}
        {exercises.map((exr, i) => (
          <ExerciseListRow key={exr.id} exercise={exr}
            isGroupContinuation={i > 0 && !!exercises[i - 1].supersetWithNext}
            onOpenSettings={() => setSettingsId(exr.id)} />
        ))}
        <button onClick={() => { const created = ex('', ''); setExercises(prev => insertExercisesAt(prev, prev.length, [created])); setSettingsId(created.id); }}
          className="mt-3 w-full py-2.5 rounded-full bg-iosbg text-[14px] font-medium text-iosblue">
          + Add exercise manually
        </button>
      </Card>

      <button onClick={save} className="w-full py-3.5 rounded-2xl bg-iosblue text-white font-semibold text-[16px]">
        Save Workout
      </button>

      {settingsEx && (
        <ExerciseSettingsSheet
          exercise={settingsEx}
          showSuperset={settingsIndex < exercises.length - 1}
          otherWorkouts={(workouts || []).filter(w => w.id !== (workout && workout.id))}
          onCopyTo={(copied, targetId) => {
            const target = (workouts || []).find(w => w.id === targetId);
            if (!target) return;
            onCopyExercise(copied, targetId);
            alert(`Copied "${copied.name || 'exercise'}" to ${target.name}.`);
          }}
          onCancel={() => {
            // Backing out of a brand-new, still-empty exercise drops it
            // again, so cancelling never leaves a blank row behind.
            if (!settingsEx.name) setExercises(prev => prev.filter(e => e.id !== settingsId));
            setSettingsId(null);
          }}
          onSave={(updated) => {
            setExercises(prev => prev.map(e => e.id === settingsId ? updated : e));
            setSettingsId(null);
          }}
          onDelete={() => {
            setExercises(prev => prev.filter(e => e.id !== settingsId));
            setSettingsId(null);
          }}
        />
      )}
    </div>
  );
}

function WorkoutManageView({ workouts, onBack, onEdit, onAdd, onDelete, onToggleRotation }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <IconButton onClick={onBack}><ChevronLeftIcon className="w-5 h-5" /></IconButton>
        <h2 className="text-[20px] font-bold flex-1">Manage Workouts</h2>
        <IconButton onClick={onAdd} className="bg-iosblue text-white"><PlusIcon className="w-5 h-5" /></IconButton>
      </div>
      <div className="flex flex-col gap-3">
        {workouts.map(wk => (
          <Card key={wk.id} className="p-4 flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <div>
                <div className="font-semibold text-[16px]">{wk.name}</div>
                <div className="text-[13px] text-iossecondary">{wk.exercises.length} exercises</div>
              </div>
              <div className="flex items-center gap-1">
                <IconButton onClick={() => onEdit(wk.id)} title="Edit workout"><GearIcon className="w-4 h-4" /></IconButton>
                <IconButton onClick={() => onDelete(wk.id)} className="text-iosred" title="Delete workout"><TrashIcon className="w-4 h-4" /></IconButton>
              </div>
            </div>
            <label className="flex items-center justify-between gap-2 text-[13px] font-medium text-iossecondary pt-2 border-t border-iosseparator">
              <span>Switch to it automatically after a finish</span>
              <input type="checkbox" checked={wk.inRotation !== false}
                onChange={e => onToggleRotation(wk.id, e.target.checked)}
                className="w-5 h-5 accent-iosblue shrink-0" />
            </label>
          </Card>
        ))}
      </div>
      {/* Which copy of the app is actually running. Without it, "did the
          update reach the phone?" cannot be answered from the phone. */}
      <div className="text-center text-[11px] text-iossecondary">
        build {(typeof window !== 'undefined' && window.__BUILD__) || 'dev'}
      </div>
    </div>
  );
}

// Dropping exercises into a workout must never join them to a superset that
// was already there: whatever they land behind must not keep a
// supersetWithNext pointing at them. (On the last exercise that flag is
// dangling — it had nothing to link to and reads as "chain ends here" — so
// appending after it would silently chain it into the new exercise.)
function insertExercisesAt(exercises, index, added) {
  const head = exercises.slice(0, index).map((e, i, arr) =>
    (i === arr.length - 1 && e.supersetWithNext) ? { ...e, supersetWithNext: false } : e);
  return head.concat(added, exercises.slice(index));
}

function sameExerciseName(a, b) {
  return (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();
}

// Everything this workout could pull in: every exercise that lives in another
// workout and isn't already here, one entry per name (the same exercise in
// two workouts is still one thing to add).
function candidatesForWorkout(workout, workouts) {
  const taken = workout.exercises.map(e => e.name);
  const picked = [];
  (workouts || []).forEach(w => {
    if (w.id === workout.id) return;
    w.exercises.forEach(e => {
      if (!e.name || !e.name.trim()) return;
      if (taken.some(n => sameExerciseName(n, e.name))) return;
      if (picked.some(p => sameExerciseName(p.name, e.name))) return;
      picked.push({ ...e, fromWorkout: w.name });
    });
  });
  return picked;
}

// Opened by the round + on the workout screen: pick exercises you already
// have elsewhere and drop them into this workout, or start a brand-new one.
function AddExerciseSheet({ workout, workouts, onCancel, onAdd, onCreateNew }) {
  const unit = useWeightUnit();
  const [selectedIds, setSelectedIds] = useState([]);
  const candidates = candidatesForWorkout(workout, workouts);

  function toggle(id) {
    setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : prev.concat(id));
  }
  function handleAdd() {
    const chosen = candidates.filter(c => selectedIds.includes(c.id));
    if (chosen.length === 0) return;
    onAdd(chosen);
  }

  return (
    <div className="fixed inset-0 z-[45] flex items-end" onClick={onCancel}>
      <div className="absolute inset-0 bg-black/30" />
      <div onClick={e => e.stopPropagation()}
        className="relative w-full max-w-md mx-auto bg-white rounded-t-3xl shadow-2xl animate-[slideUp_0.25s_ease] flex flex-col max-h-[88vh]"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-iosseparator shrink-0">
          <button onClick={onCancel} className="text-iosblue text-[16px] px-1">Cancel</button>
          <div className="font-semibold text-[16px]">Add to {workout.name}</div>
          <span className="w-12" />
        </div>

        <div className="overflow-y-auto px-4 py-3 flex flex-col gap-2">
          <button onClick={onCreateNew}
            className="flex items-center gap-3 px-3 py-3 rounded-xl bg-iosbg text-left active:bg-iosseparator transition-colors">
            <span className="w-7 h-7 rounded-full bg-iosblue text-white flex items-center justify-center shrink-0">
              <PlusIcon className="w-4 h-4" strokeWidth="2.4" />
            </span>
            <span className="font-semibold text-[15px] text-iosblue">Create a new exercise</span>
          </button>

          {candidates.length === 0 ? (
            <div className="text-[13px] text-iossecondary text-center py-6 px-4">
              {(workouts || []).length > 1
                ? 'Every exercise from your other workouts is already in this one.'
                : 'Exercises from your other workouts show up here once you have more than one workout.'}
            </div>
          ) : (
            <>
              <div className="text-[12px] text-iossecondary px-1 pt-2">From your other workouts</div>
              {candidates.map(c => {
                const checked = selectedIds.includes(c.id);
                return (
                  <button key={c.id} onClick={() => toggle(c.id)}
                    className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-left transition-colors ${checked ? 'bg-[#007AFF14]' : 'bg-iosbg'}`}>
                    <CheckCircle checked={checked} />
                    <span className="flex-1 min-w-0">
                      <span className="block font-semibold text-[15px] truncate">{c.name}</span>
                      <span className="block text-[11px] text-iossecondary truncate tabular-nums">{exerciseSummary(c, unit)}</span>
                    </span>
                    <span className="text-[11px] text-iossecondary shrink-0">{c.fromWorkout}</span>
                  </button>
                );
              })}
            </>
          )}
        </div>

        {candidates.length > 0 && (
          <div className="px-4 py-3 border-t border-iosseparator shrink-0">
            <button onClick={handleAdd} disabled={selectedIds.length === 0}
              className={`w-full py-3.5 rounded-2xl font-semibold text-[16px] transition ${
                selectedIds.length ? 'bg-iosblue text-white' : 'bg-iosseparator text-iossecondary'
              }`}>
              {selectedIds.length === 0 ? 'Select exercises to add'
                : `Add ${selectedIds.length} exercise${selectedIds.length > 1 ? 's' : ''}`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// Compact, read-only summary of one exercise with a ⚙ that opens its
// settings — the shape every list of exercises uses outside the checklist.
function ExerciseListRow({ exercise, isGroupContinuation, onOpenSettings }) {
  const unit = useWeightUnit();
  return (
    <div className="flex items-center gap-2 py-2.5 border-b border-iosseparator last:border-0">
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5">
          <span className={`font-semibold text-[15px] truncate ${exercise.name ? '' : 'text-iossecondary'}`}>
            {exercise.name || 'Untitled exercise'}
          </span>
          {(exercise.supersetWithNext || isGroupContinuation) && (
            <span className="text-[10px] font-bold uppercase tracking-wide text-iosorange bg-[#FF950026] px-2 py-0.5 rounded-full shrink-0">Superset</span>
          )}
        </div>
        <div className="text-[11px] text-iossecondary truncate tabular-nums">{exerciseSummary(exercise, unit)}</div>
      </div>
      <IconButton onClick={onOpenSettings} title="Exercise settings" className="shrink-0">
        <GearIcon className="w-5 h-5" />
      </IconButton>
    </div>
  );
}

// Sits in the list, where the block it names begins: it labels those
// exercises and switches them off in the same place, so the decision is
// made where you can see what it affects, and costs nothing in screen
// space when there is no block.
function BlockHeader({ name, on, count, onToggle }) {
  return (
    <div className="flex items-center gap-2.5 pt-2">
      <span className="text-[11px] font-bold uppercase tracking-wide text-iossecondary shrink-0">{name}</span>
      <span className="flex-1 h-px bg-iosseparator" />
      {!on && <span className="text-[11px] text-iossecondary shrink-0">{count} skipped</span>}
      <button onClick={() => onToggle(!on)} role="switch" aria-checked={on}
        title={on ? `${name} are part of this workout` : `${name} are skipped`}
        className={`relative w-9 h-5 rounded-full shrink-0 transition-colors ${on ? 'bg-iosgreen' : 'bg-[#C7C7CC]'}`}>
        <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
      </button>
    </div>
  );
}

function CheckCircle({ checked }) {
  return (
    <div className={`w-7 h-7 rounded-full border-2 flex items-center justify-center shrink-0 transition-colors ${
        checked ? 'bg-iosblue border-iosblue' : 'border-iosseparator bg-white'
      }`}>
      {checked && <CheckIcon className="w-4 h-4 text-white" />}
    </div>
  );
}

// Two gestures and a button on one card: tap the circle to mark it done,
// tap the card to make it the current exercise (the one the Timer runs),
// tap ⚙ to open everything about it, hold the card to reorder the list.
function ExerciseCard({ exercise, checked, isCurrent, isGroupContinuation, onToggle, onSetCurrent, onLongPress, onOpenSettings }) {
  const press = useLongPress(onLongPress, onSetCurrent);
  const unit = useWeightUnit();

  return (
    <Card className={`overflow-hidden ${isCurrent ? 'ring-2 ring-iosblue' : ''}`}>
      <div className={`w-full flex items-center gap-3 pl-4 pr-1 py-3.5 transition-colors ${checked ? 'opacity-50' : ''}`}>
        <button onClick={onToggle} aria-label={checked ? 'Mark not done' : 'Mark done'} className="shrink-0">
          <CheckCircle checked={checked} />
        </button>
        <div role="button" tabIndex={0}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSetCurrent(); } }}
          {...press}
          className="flex-1 min-w-0 text-left cursor-pointer select-none active:bg-iosbg -my-3.5 py-3.5 rounded-lg transition-colors">
          <div className="flex items-center gap-1.5">
            {isCurrent && <span className="text-iosblue text-[10px] font-bold uppercase tracking-wide shrink-0">Now</span>}
            <div className={`font-semibold text-[15px] truncate ${checked ? 'line-through text-iossecondary' : ''}`}>{exercise.name}</div>
            {exercise.weightKg != null && (
              <span className="text-[12px] text-iossecondary font-medium shrink-0">{formatWeight(exercise.weightKg, unit)} ea</span>
            )}
            {(exercise.supersetWithNext || isGroupContinuation) && (
              <span className="text-[10px] font-bold uppercase tracking-wide text-iosorange bg-[#FF950026] px-2 py-0.5 rounded-full shrink-0">Superset</span>
            )}
          </div>
          {exercise.description && <div className="text-[13px] text-iossecondary mt-0.5">{exercise.description}</div>}
          <div className="text-[11px] text-iossecondary mt-0.5 tabular-nums">{exerciseSummary(exercise, unit)}</div>
        </div>
        <IconButton onClick={onOpenSettings} title="Exercise settings" className="shrink-0">
          <GearIcon className="w-5 h-5" />
        </IconButton>
      </div>
    </Card>
  );
}

function WorkoutRunView({ workout, progress, currentExercise, onToggleExercise, onSetCurrentExercise, onResetProgress,
  onSwitchWorkout, workouts, onManage, onSaveWorkout, autoOn, onToggleAuto, onCopyExercise, weightUnit, onSetWeightUnit,
  blocksOff, onToggleBlock }) {
  const isOff = (e) => !!e.block && (blocksOff || []).indexOf(e.block) !== -1;
  // Counted on what is actually in play, so "4 of 6 done" means what it says
  // when a block is switched off.
  const inPlay = workout.exercises.filter(e => !isOff(e));
  const doneCount = inPlay.filter(e => progress[e.id]).length;
  const total = inPlay.length;
  const [editList, setEditList] = useState(null); // non-null = reorder/edit mode is active
  const [settingsId, setSettingsId] = useState(null); // exercise whose settings sheet is open
  const [addOpen, setAddOpen] = useState(false); // the round + picker
  const sortableContainerRef = useRef(null);
  const sortableInstanceRef = useRef(null);

  useEffect(() => {
    if (!editList || !sortableContainerRef.current || typeof Sortable === 'undefined') return;
    sortableInstanceRef.current = Sortable.create(sortableContainerRef.current, {
      animation: 150,
      // Dragging is limited to the ⠿ grip so the rest of the row stays free
      // for tapping ⚙ and for scrolling a list longer than the screen.
      handle: '.drag-handle',
      onEnd: (evt) => {
        setEditList(prev => {
          if (!prev || evt.oldIndex === evt.newIndex) return prev;
          const next = prev.slice();
          const [moved] = next.splice(evt.oldIndex, 1);
          next.splice(evt.newIndex, 0, moved);
          return next;
        });
      },
    });
    return () => { if (sortableInstanceRef.current) { sortableInstanceRef.current.destroy(); sortableInstanceRef.current = null; } };
    // eslint-disable-next-line
  }, [!!editList]);

  // Where a newly added exercise belongs. Once a workout is under way (you
  // have checked something off), you are adding it because you want to do it
  // *now* — so it goes in right after the exercise you are on, becoming the
  // next one up, rather than at the end behind everything still to come. A
  // superset is one unit, so it lands after the whole group. On a workout
  // that hasn't started there is no "now", and it goes at the end.
  function insertionIndex(list) {
    const started = list.some(e => progress[e.id]);
    if (!started || !currentExercise) return list.length;
    const group = findGroupFor(list, currentExercise.id);
    const lastOfGroup = group ? group[group.length - 1] : currentExercise;
    const idx = list.findIndex(e => e.id === lastOfGroup.id);
    return idx === -1 ? list.length : idx + 1;
  }
  function withAdded(list, added) {
    return insertExercisesAt(list, insertionIndex(list), added);
  }

  // In edit mode the sheet edits the pending draft (saved together with the
  // new order); outside it, it writes straight through to the workout.
  const listForSettings = editList || workout.exercises;
  const settingsIndex = listForSettings.findIndex(e => e.id === settingsId);
  const settingsEx = settingsIndex === -1 ? null : listForSettings[settingsIndex];

  function applySettings(updated) {
    if (editList) setEditList(prev => prev.map(e => e.id === updated.id ? updated : e));
    else onSaveWorkout({ ...workout, exercises: workout.exercises.map(e => e.id === updated.id ? updated : e) });
    setSettingsId(null);
  }
  function deleteFromSettings() {
    if (!confirm('Delete this exercise?')) return;
    if (editList) setEditList(prev => prev.filter(e => e.id !== settingsId));
    else onSaveWorkout({ ...workout, exercises: workout.exercises.filter(e => e.id !== settingsId) });
    setSettingsId(null);
  }
  function cancelSettings() {
    // Backing out of a brand-new, never-named exercise drops it again, so
    // cancelling never leaves a blank row behind.
    if (settingsEx && !settingsEx.name) {
      if (editList) setEditList(prev => prev.filter(e => e.id !== settingsId));
      else onSaveWorkout({ ...workout, exercises: workout.exercises.filter(e => e.id !== settingsId) });
    }
    setSettingsId(null);
  }
  // A brand-new exercise goes straight into the list it was added from (the
  // draft in edit mode, the workout itself otherwise) and opens its settings
  // — so writing one down never detours through a mode you then have to
  // confirm your way out of. Cancelling removes it again (see cancelSettings).
  function addExercise() {
    const created = ex('', '');
    setAddOpen(false);
    if (editList) setEditList(prev => withAdded(prev, [created]));
    else onSaveWorkout({ ...workout, exercises: withAdded(workout.exercises, [created]) });
    setSettingsId(created.id);
  }
  // Pulling in exercises you already have elsewhere: each one arrives as its
  // own copy (fresh id, no superset link) carrying its times and weight, so
  // editing it here never reaches back into the workout it came from.
  function addFromOtherWorkouts(chosen) {
    const copies = chosen.map(c => ({ ...normalizeExercise(c), id: uid('ex'), supersetWithNext: false, weightLog: [] }));
    if (editList) setEditList(prev => withAdded(prev, copies));
    else onSaveWorkout({ ...workout, exercises: withAdded(workout.exercises, copies) });
    setAddOpen(false);
  }
  function confirmEdits() {
    onSaveWorkout({ ...workout, exercises: editList.filter(e => e.name) });
    setEditList(null);
  }

  const settingsSheet = settingsEx ? (
    <ExerciseSettingsSheet
      exercise={settingsEx}
      showSuperset={settingsIndex < listForSettings.length - 1}
      otherWorkouts={(workouts || []).filter(w => w.id !== workout.id)}
      onCopyTo={(copied, targetId) => {
        const target = (workouts || []).find(w => w.id === targetId);
        if (!target || !onCopyExercise) return;
        onCopyExercise(copied, targetId);
        alert(`Copied "${copied.name || 'exercise'}" to ${target.name}.`);
      }}
      onCancel={cancelSettings}
      onSave={applySettings}
      onDelete={deleteFromSettings}
    />
  ) : null;

  const addSheet = addOpen ? (
    <AddExerciseSheet
      workout={workout}
      workouts={workouts}
      onCancel={() => setAddOpen(false)}
      onAdd={addFromOtherWorkouts}
      onCreateNew={addExercise}
    />
  ) : null;

  // Floating add button. It is pinned to the viewport but kept inside the
  // app's own column on wider screens by an invisible full-width track, and
  // it clears the tab bar (and the home indicator) rather than sitting on it.
  const addButton = (
    <div className="fixed left-1/2 -translate-x-1/2 w-full max-w-md px-4 flex justify-end pointer-events-none z-30"
      style={{ bottom: 'calc(var(--bottom-chrome) - 8px)' }}>
      <button onClick={() => setAddOpen(true)} aria-label="Add exercise" title="Add exercise"
        className="pointer-events-auto w-14 h-14 rounded-full bg-iosblue text-white shadow-[0_8px_24px_rgba(0,122,255,0.4)] flex items-center justify-center active:scale-95 transition">
        <PlusIcon className="w-7 h-7" strokeWidth="2.4" />
      </button>
    </div>
  );

  if (editList) {
    return (
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <h1 className="text-[28px] font-bold">Edit List</h1>
          <IconButton onClick={confirmEdits} className="bg-iosblue text-white" title="Done editing">
            <CheckIcon className="w-5 h-5" />
          </IconButton>
        </div>
        <div className="text-center text-[13px] text-iossecondary -mt-2">Drag ⠿ to reorder · tap ⚙ to set times, sets and weight</div>

        <div ref={sortableContainerRef} className="flex flex-col gap-2.5">
          {editList.map((exr, i) => (
            <div key={exr.id}
              className="flex items-center gap-1 bg-ioscard rounded-2xl pl-1 pr-1 py-2.5 shadow-[0_4px_20px_rgba(0,0,0,0.04)]">
              <span className="drag-handle shrink-0 min-w-[44px] min-h-[44px] flex items-center justify-center text-iossecondary text-[18px] leading-none select-none cursor-grab active:cursor-grabbing"
                style={{ touchAction: 'none' }} aria-hidden="true">⠿</span>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className={`font-semibold text-[15px] truncate ${exr.name ? '' : 'text-iossecondary'}`}>
                    {exr.name || 'Untitled exercise'}
                  </span>
                  {(exr.supersetWithNext || (i > 0 && !!editList[i - 1].supersetWithNext)) && (
                    <span className="text-[10px] font-bold uppercase tracking-wide text-iosorange bg-[#FF950026] px-2 py-0.5 rounded-full shrink-0">Superset</span>
                  )}
                </div>
                <div className="text-[11px] text-iossecondary truncate tabular-nums">{exerciseSummary(exr, weightUnit)}</div>
              </div>
              <IconButton onClick={() => setSettingsId(exr.id)} title="Exercise settings" className="shrink-0">
                <GearIcon className="w-5 h-5" />
              </IconButton>
            </div>
          ))}
        </div>

        <button onClick={() => setAddOpen(true)}
          className="w-full py-2.5 rounded-full bg-ioscard text-[14px] font-medium text-iosblue shadow-[0_4px_20px_rgba(0,0,0,0.04)]">
          + Add exercise
        </button>

        <button onClick={confirmEdits}
          className="w-full py-3.5 rounded-2xl bg-iosblue text-white font-semibold text-[16px] flex items-center justify-center gap-2">
          <CheckIcon className="w-5 h-5" /> Done
        </button>

        {settingsSheet}
        {addSheet}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-[28px] font-bold">Workouts</h1>
        <div className="flex items-center gap-1">
          {/* Drawn as a switch rather than a button with an icon on it: with a
              play icon it reads as "start the workout", so pressing it — when
              it is already on, which is how every session begins — silently
              turns off the very thing it looks like it starts, and the timer
              then stops after one exercise. A switch can only be read one
              way, and it says which way it is set. */}
          <button onClick={onToggleAuto} role="switch" aria-checked={autoOn}
            title={autoOn ? 'Auto-advance is on' : 'Auto-advance is off'}
            className="flex items-center gap-2 pl-3.5 pr-1.5 py-1 rounded-full bg-iosseparator">
            <span className="text-[13px] font-semibold text-ioslabel">Auto</span>
            <span className={`text-[11px] font-bold uppercase tracking-wide ${autoOn ? 'text-iosgreen' : 'text-iossecondary'}`}>
              {autoOn ? 'On' : 'Off'}
            </span>
            <span className={`relative w-9 h-5 rounded-full shrink-0 transition-colors ${autoOn ? 'bg-iosgreen' : 'bg-[#C7C7CC]'}`}>
              <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${autoOn ? 'left-[18px]' : 'left-0.5'}`} />
            </span>
          </button>
          <IconButton onClick={onManage} title="Manage workouts"><GearIcon className="w-5 h-5" /></IconButton>
        </div>
      </div>

      {workouts.length > 1 ? (
        <SegmentedControl
          options={workouts.map(w => ({ value: w.id, label: w.name }))}
          value={workout.id}
          onChange={onSwitchWorkout}
        />
      ) : (
        <div className="text-center text-[15px] font-semibold text-iosblue">{workout.name}</div>
      )}

      <div className="flex items-center justify-between gap-2 -mt-1">
        <span className="text-[13px] text-iossecondary truncate">{doneCount} of {total} done · long-press to reorder</span>
        <UnitToggle unit={weightUnit} onChange={onSetWeightUnit} />
      </div>

      <div className="flex flex-col gap-2.5">
        {workout.exercises.map((exr, i) => {
          const prev = workout.exercises[i - 1];
          const opensBlock = !!exr.block && (!prev || prev.block !== exr.block);
          const off = isOff(exr);
          return (
            <React.Fragment key={exr.id}>
              {opensBlock && (
                <BlockHeader name={exr.block} on={!off}
                  count={workout.exercises.filter(e => e.block === exr.block).length}
                  onToggle={(on) => onToggleBlock(exr.block, on)} />
              )}
              {!off && (
                <ExerciseCard exercise={exr} checked={!!progress[exr.id]}
                  isCurrent={!!currentExercise && currentExercise.id === exr.id}
                  isGroupContinuation={i > 0 && !!workout.exercises[i - 1].supersetWithNext}
                  onToggle={() => onToggleExercise(exr.id, !progress[exr.id])}
                  onSetCurrent={() => onSetCurrentExercise(exr.id)}
                  onOpenSettings={() => setSettingsId(exr.id)}
                  onLongPress={() => setEditList(workout.exercises.map(e => ({ ...e })))} />
              )}
            </React.Fragment>
          );
        })}
      </div>

      {total > 0 && (
        <button onClick={onResetProgress} className="w-full py-3 rounded-2xl bg-iosseparator text-[15px] font-medium text-ioslabel">
          Reset Checkmarks
        </button>
      )}
      {/* The floating + overlaps the end of the list, so leave it room. */}
      <div className="h-16 shrink-0" aria-hidden="true" />

      {addButton}
      {settingsSheet}
      {addSheet}
    </div>
  );
}

function WorkoutsTab({ workouts, workoutProgress, activeWorkoutId, currentExercise, onToggleExercise, onResetProgress, onSetActiveWorkout,
  onSaveWorkout, onDeleteWorkout, onSetCurrentExercise, autoOn, onToggleAuto, onCopyExercise, onToggleRotation,
  weightUnit, onSetWeightUnit, blocksOff, onToggleBlock }) {
  const [view, setView] = useState('run'); // run | manage | edit
  const [editingId, setEditingId] = useState(null);

  const activeWorkout = workouts.find(w => w.id === activeWorkoutId) || workouts[0];

  if (workouts.length === 0 || !activeWorkout) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-[28px] font-bold">My Workouts</h1>
        <Card className="p-8 text-center flex flex-col items-center gap-3">
          <div className="text-iossecondary text-[14px]">No workouts yet.</div>
          <button onClick={() => { setEditingId(null); setView('edit'); }}
            className="px-5 py-2.5 rounded-full bg-iosblue text-white font-medium text-[14px]">
            + Create your first workout
          </button>
        </Card>
      </div>
    );
  }

  if (view === 'edit') {
    const wk = editingId ? workouts.find(w => w.id === editingId) : null;
    return (
      <WorkoutEditView
        workout={wk}
        workouts={workouts}
        onCancel={() => setView('manage')}
        onSave={(saved) => { onSaveWorkout(saved); setView('manage'); }}
        onCopyExercise={onCopyExercise}
      />
    );
  }

  if (view === 'manage') {
    return (
      <WorkoutManageView
        workouts={workouts}
        onBack={() => setView('run')}
        onEdit={(id) => { setEditingId(id); setView('edit'); }}
        onAdd={() => { setEditingId(null); setView('edit'); }}
        onDelete={(id) => { if (confirm('Delete this workout?')) onDeleteWorkout(id); }}
        onToggleRotation={onToggleRotation}
      />
    );
  }

  return (
    <WorkoutRunView
      workout={activeWorkout}
      progress={workoutProgress[activeWorkout.id] || {}}
      currentExercise={currentExercise}
      onToggleExercise={(exId, checked) => onToggleExercise(activeWorkout.id, exId, checked)}
      onSetCurrentExercise={(exId) => onSetCurrentExercise(activeWorkout.id, exId)}
      onResetProgress={() => { if (confirm(`Reset all checkmarks for "${activeWorkout.name}"?`)) onResetProgress(activeWorkout.id); }}
      onSwitchWorkout={onSetActiveWorkout}
      workouts={workouts}
      onManage={() => setView('manage')}
      onSaveWorkout={onSaveWorkout}
      autoOn={autoOn}
      onToggleAuto={onToggleAuto}
      onCopyExercise={onCopyExercise}
      weightUnit={weightUnit}
      onSetWeightUnit={onSetWeightUnit}
      blocksOff={blocksOff}
      onToggleBlock={onToggleBlock}
    />
  );
}

// ===================== App =====================

function App() {
  const [state, setState] = useState(() => migrateState(loadRawState()));

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }, [state]);

  // Backgrounding the app is exactly when the phone goes into a pocket, so
  // make sure no text field is left focused behind it (see blurActiveInput).
  useEffect(() => {
    function onHide() { if (document.visibilityState === 'hidden') blurActiveInput(); }
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, []);

  const [tab, setTab] = useState('timer');
  const [celebration, setCelebration] = useState(null);
  const [timerStatus, setTimerStatus] = useState(null);
  // Read once, at startup: the Timer republishes as soon as it runs, so the
  // value that came off disk has to be held aside for it to resume from.
  const savedRunRef = useRef(state.timerRun);

  // The mini bar is only worth the space while something is actually
  // counting down, and never on the Timer tab itself — the real thing is
  // already there.
  const miniTimer = (timerStatus && tab !== 'timer'
    && ['countdown', 'work', 'rest'].includes(timerStatus.phase)) ? timerStatus : null;
  // One number for everything that has to clear the bottom chrome: the
  // page's own padding and the floating + inside the Workouts tab.
  const bottomChrome = 'calc(env(safe-area-inset-bottom) + 84px)';
  // ...and one for the strip at the top, so the page starts below it rather
  // than under it. Exact, not a guess: the bar's height is fixed.
  const topChrome = miniTimer ? `calc(env(safe-area-inset-top) + ${MINI_TIMER_HEIGHT}px)` : '0px';

  // The exercise the Timer should adapt its timing to: a manual override (if
  // still unchecked) takes priority, otherwise it's simply the first
  // unchecked exercise in the active workout — so it advances on its own as
  // you check things off, with zero extra taps.
  // A switched-off block is invisible to everything that walks a workout:
  // what gets listed, what the Timer runs next, and what counts as finished.
  // Editing still sees the whole workout — you cannot fix what is hidden.
  const blocksOff = Array.isArray(state.blocksOff) ? state.blocksOff : [];
  function isBlockOff(e) { return !!e.block && blocksOff.indexOf(e.block) !== -1; }
  function inPlay(workout) { return workout ? workout.exercises.filter(e => !isBlockOff(e)) : []; }
  function toggleBlock(name, on) {
    setState(s => {
      const off = (Array.isArray(s.blocksOff) ? s.blocksOff : []).filter(b => b !== name);
      return { ...s, blocksOff: on ? off : off.concat(name) };
    });
  }

  function getCurrentExercise(workoutId) {
    const workout = state.workouts.find(w => w.id === workoutId);
    if (!workout) return null;
    const exercises = inPlay(workout);
    const progress = state.workoutProgress[workoutId] || {};
    const overrideId = state.currentExerciseOverride[workoutId];
    if (overrideId) {
      const overrideEx = exercises.find(e => e.id === overrideId);
      // Tapping any member of a superset always resumes the group from its
      // leader — the engine only knows how to run a group start-to-finish.
      if (overrideEx && !progress[overrideEx.id]) {
        const group = findGroupFor(exercises, overrideEx.id);
        return (group && group[0]) || overrideEx;
      }
    }
    return exercises.find(e => !progress[e.id]) || null;
  }
  const currentExercise = getCurrentExercise(state.activeWorkoutId);
  const activeWorkoutForGroup = state.workouts.find(w => w.id === state.activeWorkoutId);
  const currentGroup = currentExercise && activeWorkoutForGroup
    ? (findGroupFor(inPlay(activeWorkoutForGroup), currentExercise.id) || [currentExercise])
    : null;

  // The exercise Auto mode (and the Timer's "up next" preview) will move to
  // once the current one's sets are done — the next not-yet-checked
  // exercise after the current *group* (a superset advances as one unit).
  function getNextExercise(workoutId, currentEx) {
    if (!currentEx) return null;
    const workout = state.workouts.find(w => w.id === workoutId);
    if (!workout) return null;
    const progress = state.workoutProgress[workoutId] || {};
    const exercises = inPlay(workout);
    const group = findGroupFor(exercises, currentEx.id) || [currentEx];
    const lastMember = group[group.length - 1];
    const idx = exercises.findIndex(e => e.id === lastMember.id);
    if (idx === -1) return null;
    return exercises.slice(idx + 1).find(e => !progress[e.id]) || null;
  }
  const nextExercise = getNextExercise(state.activeWorkoutId, currentExercise);

  // That last rest is the handover, and the checklist is what you look at to
  // see where you are walking next — so it moves its "Now" to the coming
  // exercise as the rest starts, rather than at the end of it. Display only:
  // the Timer is still resting on the exercise it just finished, still
  // counting that exercise's rest, and only ticks it off when the rest runs
  // out, which is also when this stops being needed.
  const listCurrentExercise = (timerStatus && timerStatus.finalRest && nextExercise)
    ? nextExercise : currentExercise;
  const autoRun = state.autoRun !== false;
  const weightUnit = WEIGHT_UNITS.indexOf(state.weightUnit) === -1 ? 'lb' : state.weightUnit;
  // "Nothing ticked off yet" — a workout you haven't started, or one that just
  // finished and cleared itself. The Timer uses it to know when Auto has to
  // wait for a manual Start again (see rearmAuto).
  const workoutUntouched = !Object.values(state.workoutProgress[state.activeWorkoutId] || {}).some(Boolean);

  function setAutoRun(on) {
    setState(s => ({ ...s, autoRun: on }));
  }
  function setWeightUnit(unit) {
    setState(s => ({ ...s, weightUnit: unit }));
  }
  // The phase the Timer is in the middle of, written down so a page that is
  // rebuilt (an iOS tab thrown away, a reload) can pick the workout back up
  // instead of standing at Ready. Only ever set on a change of phase, so
  // this is not a once-a-second write.
  function setTimerRun(run) {
    setState(s => (JSON.stringify(s.timerRun || null) === JSON.stringify(run || null) ? s : { ...s, timerRun: run || null }));
  }
  function completeAutoExercise(exerciseId) {
    toggleExercise(state.activeWorkoutId, exerciseId, true);
  }

  function setCurrentExercise(workoutId, exerciseId) {
    setState(s => {
      const workout = s.workouts.find(w => w.id === workoutId);
      const group = workout ? findGroupFor(workout.exercises, exerciseId) : null;
      const leaderId = (group && group[0].id) || exerciseId;
      return { ...s, currentExerciseOverride: { ...s.currentExerciseOverride, [workoutId]: leaderId } };
    });
  }
  function clearCurrentExerciseOverride(workoutId) {
    setState(s => {
      if (!(workoutId in s.currentExerciseOverride)) return s;
      const currentExerciseOverride = { ...s.currentExerciseOverride };
      delete currentExerciseOverride[workoutId];
      return { ...s, currentExerciseOverride };
    });
  }

  function toggleExercise(workoutId, exerciseId, checked) {
    setState(s => {
      const workout = s.workouts.find(w => w.id === workoutId);
      // A superset is done or not as one unit — check/uncheck every member
      // together, since they're never run separately.
      const group = findGroupFor(workout.exercises.filter(e => !(e.block && (s.blocksOff || []).indexOf(e.block) !== -1)), exerciseId) || [{ id: exerciseId }];
      const nextProgress = { ...(s.workoutProgress[workoutId] || {}) };
      group.forEach(e => { nextProgress[e.id] = checked; });
      // Only what is in play: with a block switched off, its exercises must
      // not keep the workout from ever finishing.
      const inPlayNow = workout.exercises.filter(e => !(e.block && (s.blocksOff || []).indexOf(e.block) !== -1));
      const allDone = inPlayNow.length > 0 && inPlayNow.every(e => nextProgress[e.id]);
      const currentExerciseOverride = { ...s.currentExerciseOverride };
      // Checking off the exercise that was manually set as "current" clears
      // the override, so the next unchecked exercise takes over automatically.
      if (checked && group.some(e => currentExerciseOverride[workoutId] === e.id)) delete currentExerciseOverride[workoutId];
      // Finishing a workout doesn't switch Auto off any more: the Timer
      // stops chaining because it lands on a different workout (which waits
      // for a manual Start), not because the preference was flipped.
      const next = { ...s, workoutProgress: { ...s.workoutProgress, [workoutId]: nextProgress }, currentExerciseOverride };

      if (checked && allDone) {
        // Auto-advance only cycles within the workouts marked "in rotation"
        // (Workout A/B by default) — a workout outside that set (e.g. one
        // you imported) is never switched into automatically; you pick it
        // yourself when you actually want it.
        const rotation = s.workouts.filter(w => w.inRotation !== false);
        const idxInRotation = rotation.findIndex(w => w.id === workoutId);
        const nextWorkout = (idxInRotation !== -1 && rotation.length > 1)
          ? rotation[(idxInRotation + 1) % rotation.length]
          : null;
        celebrate(workout.name, nextWorkout ? nextWorkout.name : null);
        setTimeout(() => {
          setState(s2 => {
            const override2 = { ...s2.currentExerciseOverride };
            delete override2[workoutId];
            return {
              ...s2,
              workoutProgress: { ...s2.workoutProgress, [workoutId]: {} },
              activeWorkoutId: nextWorkout ? nextWorkout.id : s2.activeWorkoutId,
              currentExerciseOverride: override2,
            };
          });
          setCelebration(null);
        }, 2200);
      }
      return next;
    });
  }

  function resetProgress(workoutId) {
    setState(s => {
      const currentExerciseOverride = { ...s.currentExerciseOverride };
      delete currentExerciseOverride[workoutId];
      return { ...s, workoutProgress: { ...s.workoutProgress, [workoutId]: {} }, currentExerciseOverride };
    });
  }

  function setActiveWorkout(id) {
    setState(s => ({ ...s, activeWorkoutId: id }));
  }

  function saveWorkout(workout) {
    setState(s => {
      const exists = s.workouts.find(w => w.id === workout.id);
      // Every path that changes an exercise — the settings sheet, edit mode,
      // the workout editor — ends up here, so this is the one place a weight
      // change can be noticed without the rest of the app knowing about it.
      const logged = {
        ...workout,
        exercises: workout.exercises.map(e => {
          const before = exists && exists.exercises.find(x => x.id === e.id);
          const carried = Array.isArray(e.weightLog) && e.weightLog.length ? e.weightLog
            : (before && Array.isArray(before.weightLog) ? before.weightLog : []);
          const changed = !before || before.weightKg !== e.weightKg;
          return { ...e, weightLog: changed ? appendWeightLog({ weightLog: carried }, e.weightKg) : carried };
        }),
      };
      const workouts = exists ? s.workouts.map(w => w.id === workout.id ? logged : w) : [...s.workouts, logged];
      return { ...s, workouts, activeWorkoutId: exists ? s.activeWorkoutId : logged.id };
    });
  }

  function copyExerciseToWorkout(exercise, targetWorkoutId) {
    setState(s => ({
      ...s,
      workouts: s.workouts.map(w => w.id === targetWorkoutId
        // supersetWithNext is reset — the exercise it was paired with lives
        // in the source workout, not this one, so pairing it here by default
        // would silently (and wrongly) merge it with whatever ends up next.
        ? { ...w, exercises: insertExercisesAt(w.exercises, w.exercises.length, [{ ...exercise, id: uid('ex'), supersetWithNext: false }]) }
        : w),
    }));
  }

  function toggleWorkoutRotation(workoutId, inRotation) {
    setState(s => ({
      ...s,
      workouts: s.workouts.map(w => w.id === workoutId ? { ...w, inRotation } : w),
    }));
  }

  function deleteWorkout(id) {
    setState(s => {
      const workouts = s.workouts.filter(w => w.id !== id);
      const workoutProgress = { ...s.workoutProgress };
      delete workoutProgress[id];
      const currentExerciseOverride = { ...s.currentExerciseOverride };
      delete currentExerciseOverride[id];
      const activeWorkoutId = s.activeWorkoutId === id ? (workouts[0] ? workouts[0].id : null) : s.activeWorkoutId;
      return { ...s, workouts, workoutProgress, currentExerciseOverride, activeWorkoutId };
    });
  }

  function celebrate(finishedName, nextName) {
    setCelebration({ finishedName, nextName });
    if (typeof confetti !== 'function') return;
    confetti({ particleCount: 100, spread: 90, origin: { y: 0.5 }, colors: ['#007AFF', '#34C759', '#FF9500', '#FF3B30'] });
    setTimeout(() => confetti({ particleCount: 60, angle: 60, spread: 70, origin: { x: 0, y: 0.6 } }), 150);
    setTimeout(() => confetti({ particleCount: 60, angle: 120, spread: 70, origin: { x: 1, y: 0.6 } }), 150);
  }

  return (
    <WeightUnitContext.Provider value={weightUnit}>
    <div className="max-w-md mx-auto min-h-screen flex flex-col px-4 gap-5"
      style={{
        '--bottom-chrome': bottomChrome,
        paddingTop: `calc(1.5rem + ${topChrome})`,
        paddingBottom: 'var(--bottom-chrome)',
      }}>
      <div className={tab === 'timer' ? 'contents' : 'hidden'}>
        <TimerTab
          soundEnabled={state.soundEnabled}
          onToggleSound={() => setState(s => ({ ...s, soundEnabled: !s.soundEnabled }))}
          currentExercise={currentExercise}
          workoutName={activeWorkoutForGroup ? activeWorkoutForGroup.name : null}
          activeWorkoutId={state.activeWorkoutId}
          workoutUntouched={workoutUntouched}
          currentGroup={currentGroup}
          nextExercise={nextExercise}
          autoRun={autoRun}
          onAutoExerciseComplete={completeAutoExercise}
          onStopAuto={() => setAutoRun(false)}
          onStatus={setTimerStatus}
          weightUnit={weightUnit}
          onSetWeightUnit={setWeightUnit}
          savedRun={savedRunRef.current}
          onRunState={setTimerRun}
        />
      </div>

      <div className={tab === 'workouts' ? 'contents' : 'hidden'}>
        <WorkoutsTab
          workouts={state.workouts}
          workoutProgress={state.workoutProgress}
          activeWorkoutId={state.activeWorkoutId}
          currentExercise={listCurrentExercise}
          onToggleExercise={toggleExercise}
          onResetProgress={resetProgress}
          onSetActiveWorkout={setActiveWorkout}
          onSaveWorkout={saveWorkout}
          onDeleteWorkout={deleteWorkout}
          onSetCurrentExercise={setCurrentExercise}
          autoOn={autoRun}
          onToggleAuto={() => setAutoRun(!autoRun)}
          weightUnit={weightUnit}
          onSetWeightUnit={setWeightUnit}
          onCopyExercise={copyExerciseToWorkout}
          blocksOff={blocksOff}
          onToggleBlock={toggleBlock}
          onToggleRotation={toggleWorkoutRotation}
        />
      </div>

      {miniTimer && (
        <MiniTimerBar status={miniTimer} onOpen={() => { blurActiveInput(); setTab('timer'); }} />
      )}
      <TabBar tab={tab} onChange={(t) => { blurActiveInput(); setTab(t); }} />
      <CompletionOverlay celebration={celebration} />
    </div>
    </WeightUnitContext.Provider>
  );
}

// A component that throws tears down the whole tree and leaves the page
// blank — the same white screen as a failed load, with nothing to report.
// This hands the failure to the panel in index.html instead, which names it
// and says which build it happened on.
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error) {
    if (window.__appCrash) window.__appCrash(String((error && error.message) || error));
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <ErrorBoundary><App /></ErrorBoundary>
);
