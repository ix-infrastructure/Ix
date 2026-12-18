# Test-output fixtures

Real output of failing (and one passing) test runs, used by
`src/cli/__tests__/compact-test-output.test.ts`. Each was captured from a
small throwaway project mounted at `/work` in a container, running the
runner as an agent would, with stdout and stderr together:

| File | Command | Runner |
|---|---|---|
| `vitest.txt`, `vitest-many.txt` | `npx vitest run vt` | vitest 4.1 |
| `jest.txt` | `npx jest test/calc.test.js` | jest 30 |
| `mocha.txt` | `npx mocha mt/calc.spec.js` | mocha 11 |
| `node-test-tap.txt` | `node --test test/calc.node.test.js` (not a terminal: TAP) | Node 22 |
| `pytest.txt`, `pytest-pass.txt` | `python -m pytest`, `python -m pytest -v -k ...` | pytest 9.2 |
| `go-test.txt`, `go-test-v.txt` | `go test ./...`, `go test -v ./...` | Go 1.27 |
| `cargo.txt` | `RUST_BACKTRACE=1 cargo test` | Rust stable |
| `mvn.txt` | `mvn -B test` | Maven 3, Surefire 3.5, JUnit 5 |
| `gradle.txt` | `gradle --console=plain test` | Gradle 8.14, JUnit 5 |

Each project had one function with a deliberate bug (`add` is off by one
above 100), one that throws inside a library call (JSON parsing, string
splitting), about a hundred passing tests and two failing ones;
`vitest-many.txt` has more failing tests than the compaction shows.
