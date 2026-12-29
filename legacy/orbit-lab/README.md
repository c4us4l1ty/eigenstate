# legacy/orbit-lab — the frozen v0.1 pilot

This directory is the **frozen** v0.1 orbit-lab crate: the first executable
test of the Eigenstate thesis (a narrow declarative runner over Helicity's
orbital kernel), kept exactly as it was when the repository reserved `.es`
for the one canonical v0.2 grammar.

- It is **never extended**. New work happens in the v0.2 language at the
  repository root (`src/`, `examples/`, `tests/`).
- It is **still CI-tested**: the `rust-1-83` job in
  `.github/workflows/eigenstate.yml` runs with `working-directory` set here,
  so `cargo test --locked`, the report-provenance assertions, the conformance
  corpus (`tests/conformance/`), and the Rust-only-baseline parity check all
  keep running against this crate.
- The v0.1 dialect files (`examples/*.es`, `tests/fixtures/*.es`,
  `tests/conformance/**`) moved here with the crate that parses them; the
  Node front end refuses the dialect by name with a pointer here
  (`ES0100`, "v0.1 orbit-lab").

From the repository root, the npm wrapper uses the installed `@rustbin`
Cargo/rustc/std packages (or falls back to system Cargo):

```sh
npm run cargo -- test --locked --manifest-path legacy/orbit-lab/Cargo.toml
npm run cargo -- run --locked --manifest-path legacy/orbit-lab/Cargo.toml -- legacy/orbit-lab/examples/kepler_period.es
```

With system Cargo, you can instead `cd legacy/orbit-lab` and run the usual
`cargo test --locked` and `cargo run --locked -- examples/kepler_period.es`.

What it is and why it is frozen: `docs/ARCHITECTURE-v1.md` §7 (Replace row 1)
and Appendix A. The README section at the repository root ("Frozen orbit-lab
v0.1") is the fuller description.
