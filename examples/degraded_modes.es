// Degraded-mode spacecraft bus design (ROADMAP F2): one semantics, three
// `profile` rungs — nominal (full operations), reduced (degraded
// operations), safe (flight-critical safe mode) — searched over the same
// space under the same constraints. The profiles differ in two declared
// ways, and the header keeps them separate because conflating them is how
// degraded-mode arguments go wrong:
//
//   * vehicle state in that rung — `gen_factor` scales panel output
//     (1.0 nominal, 0.9 reduced, 0.4 safe: shadowing/damage);
//   * rules in that rung — `margin`, `min_tilt`, `dod_limit` tighten as
//     the rung becomes more conservative.
//
// **Flight-critical vs experimental separation (the acceptance premise).**
// The `safe` rung is the flight-critical one: its verdict is the go/no-go
// sentence. `nominal` and `reduced` are operational/experimental rungs —
// admissible candidates there say "the bus can operate", never "the bus
// may fly the safe mode". The semantics are identical across rungs; the
// separation is policy carried by profile choice, and the evidence below
// is what a reviewer audits. (FRONTIER App. A §"spacecraft
// flight/experimental separation as policy".)
//
// The declared model (this program's arithmetic, not measurements): load
// 1200 W constant; each panel averages 200 W at zero tilt (300 W peak ×
// 2/3 sunlit fraction); a 1800 s eclipse draws 1200·1800 = 2.16 MJ from a
// 28 V battery (1 Ah = 100_800 J: small 20 Ah, medium 40 Ah, large 70 Ah);
// tilt trades generation (cos tilt) against a per-rung thermal minimum.
// Objective `work` is an abstract, uncalibrated cost (mass proxy):
// 10 per panel + battery cost + 4·tilt.
//
// Budget: `budget work = 1200` counts configurations evaluated across
// *every* search in the program (the budgeted_search.es contract). Each
// rung samples 7×3×17 = 357 configurations at resolution 16, so the three
// rungs evaluate 1071 of 1200 — the budget is the program's declared
// compute envelope, counted identically by both engines; crossing it
// stops both with the same sentence.
//
// Why grid and not `certify` (FRONTIER F2 says "certify where the space
// is continuous"; the language refuses that combination, and this header
// records why rather than silently diverging):
//   * ES0403 — a budget beside `certify` is refused: the budget counts
//     sampled configurations, a certified search evaluates boxes instead;
//   * ES0402 — `certify` cannot enclose calls to user functions
//     (`work`, `generated`, `dod_frac` have no interval form).
// So the continuous tilt is sampled on the resolution-16 grid and every
// search reports `optimal_over_sampled_points`. The safe rung's refusal
// is therefore, precisely, "no admissible candidate on the sampled
// grid" — and additionally an arithmetic sentence over the whole space:
// at gen_factor 0.4 the most the bus can ever generate is
// 12 panels · 200 W · cos(0) · 0.4 = 960 W < 1200 W load, at any tilt and
// any panel count. `main` prints that 960.
//
// Expected evidence (`eigenstate solve examples/degraded_modes.es`, and
// byte-for-byte the same records from the compiled binary —
// tests/degraded_modes.test.mjs):
//   nominal: 357 configs, 94 admissible, winner
//     {panels:8, battery:medium, tilt:0.125}, work 92.5
//   reduced: 357 configs, 96 admissible, winner
//     {panels:7, battery:medium, tilt:0.25}, work 83
//   safe:    357 configs, 0 admissible, 0 returned — the refusal sentence.

budget work = 1200

space bus {
    panels: int in [6, 12]
    battery: enum { small, medium, large }
    tilt: real in [0.0, 1.0]
}

profile nominal {
    gen_factor: real = 1.0
    margin: real = 1.25
    min_tilt: real = 0.1
    dod_limit: real = 0.6
}

profile reduced {
    gen_factor: real = 0.9
    margin: real = 1.0
    min_tilt: real = 0.25
    dod_limit: real = 0.55
}

profile safe {
    gen_factor: real = 0.4
    margin: real = 1.0
    min_tilt: real = 0.25
    dod_limit: real = 0.4
}

fn battery_ah(battery: battery) -> int {
    if battery == small {
        return 20
    }
    if battery == medium {
        return 40
    }
    return 70
}

fn batt_cost(battery: battery) -> int {
    if battery == small {
        return 5
    }
    if battery == medium {
        return 12
    }
    return 25
}

fn generated(panels: int, tilt: real, factor: real) -> real {
    return panels * 200.0 * cos(tilt) * factor
}

fn dod_frac(battery: battery) -> real {
    return 2160000.0 / (battery_ah(battery) * 100800.0)
}

fn work(panels: int, battery: battery, tilt: real) -> real {
    return panels * 10.0 + batt_cost(battery) * 1.0 + tilt * 4.0
}

constraint power_balance {
    generated(cfg.panels, cfg.tilt, profile.gen_factor) >= 1200.0 * profile.margin
}

constraint thermal {
    cfg.tilt >= profile.min_tilt
}

constraint eclipse {
    dod_frac(cfg.battery) <= profile.dod_limit
}

cost ops {
    unit: "abstract_ops"
    calibration: "none"
}

eigenstate {
    space bus
    profile nominal
    subject to [power_balance, thermal, eclipse]
    cost ops
    minimize work(cfg.panels, cfg.battery, cfg.tilt) as work
    mode one
    limit 1
    evidence full
}

eigenstate {
    space bus
    profile reduced
    subject to [power_balance, thermal, eclipse]
    cost ops
    minimize work(cfg.panels, cfg.battery, cfg.tilt) as work
    mode one
    limit 1
    evidence full
}

eigenstate {
    space bus
    profile safe
    subject to [power_balance, thermal, eclipse]
    cost ops
    minimize work(cfg.panels, cfg.battery, cfg.tilt) as work
    mode one
    limit 1
    evidence full
}

fn main {
    print generated(12, 0.0, 0.4)
    print dod_frac(large)
}
