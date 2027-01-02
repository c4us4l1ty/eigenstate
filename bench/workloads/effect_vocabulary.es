// The three effects only the interpreter performs, in one program — and the
// effect a service method contributes to its caller.
//
// `observe`, `fit` and `provide` are the vocabulary's record-only entries: the
// interpreter executes them and records the effect, and no compiled backend runs
// them at all (`docs/SYNTAX-v0.2.md` §6, §4.13). They used to be exercised by no
// program in the repository either — `node bench/effects_sweep.mjs` reported
// `unexercised: [admit, fit, observe, par, provide, race, refuse, replay]` — so
// their derivation was tested by nothing. This file is the program that
// performs them; the sweep's coverage gate (docs/ESIR-v0.2.md §1.37) fails
// without it.
//
// Two things here are deliberate:
//
//   * `observe` is performed **only inside the service method**. A caller of
//     `bench_db.note` observes, so `main`'s derived closure has to fold the
//     method's effects — before §1.38 it did not, and a body could print (or
//     observe) through a service call while its closure said nothing.
//   * `main` **declares** its effect set (`! {observe, fit, provide, print}`),
//     so the declaration has to be right: drop `observe` from it and the
//     checker refuses the program with ES0801, because the effect arrives
//     through the call and not through the body.
//
// Nothing carries the observation table, the fit record or the provision out of
// the run, which is why the three are marked `recordOnly` in `src/effects.mjs`
// rather than described as evidence.
service bench_db {
  fn note(k: int) -> int {
    observe run: amp = k
    return k
  }
}

fn main ! {observe, fit, provide, print} {
  let x: int = bench_db.note(4)
  // `fit` reads the observation table for the names it declares; the pairs it
  // sees come from the method, one call above.
  fit damping from amp
  // `provide` records the intent to replace `bench_db`'s implementation and
  // returns. No engine provisions.
  provide bench_db
  print "recorded"
}
