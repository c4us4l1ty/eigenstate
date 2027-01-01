// The three effects only the interpreter performs, in one program.
//
// `observe`, `fit` and `provide` are the vocabulary's record-only entries: the
// interpreter executes them and records the effect, and no compiled backend runs
// them at all (`docs/SYNTAX-v0.2.md` §6). They used to be exercised by no
// program in the repository either — `node bench/effects_sweep.mjs` reported
// `unexercised: [admit, fit, observe, par, provide, race, refuse, replay]` — so
// their derivation was tested by nothing. This file is the program that
// performs them; the sweep's coverage gate (docs/ESIR-v0.2.md §1.37) fails
// without it.
//
// It is also the only place the observation table is written and read: `observe`
// records named values under an id, `fit` reads back the pairs whose names it
// declares as inputs. Nothing carries the table out of the run yet, which is why
// these three are marked `recordOnly` in `src/effects.mjs` rather than described
// as evidence.
fn main {
  observe run: amp = 4, phase = 1
  observe slow: amp = 2, phase = 3
  // `fit` returns what a fit would consider; the statement form discards it.
  fit damping from amp, phase
  // `provide` records the intent to replace `db`'s implementation and returns.
  provide db
  print "recorded"
}
