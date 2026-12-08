# Registry release checks: v1 to merged main

The release containing PRs #9 and #10 (in this project's history before its public release) was checked against the deployed v1 runtime on a masked `crew-4` mirror. The Git integration base, `2326cd0`, already includes both fixes. The negative control uses the deployed runtime instead, not a claim that those fixes are missing from Git `main`.

| Declared check | Live v1 runtime with the merged check | Merged main |
| --- | --- | --- |
| `buf registry login's device flow answers the CLI in OAuth's own shape` | `step 2: expected 400 or 423, got 200` | The bodyless `POST /oauth2/device/registration` returned `400`; all five steps passed. |
| `a fresh registry has a module after startup` | `1 violating row: id=‹text›` | `no violations`; a mirror query also confirmed the seeded `hello` module had a commit. |

The runtime and migrations at `1f1da74` match the deployed v1 snapshot retrieved with `agc pull --fresh`. For the negative control, the live `[app]` binding and `AGENTS.md` were kept, as were the two check changes above. After `agc up crew-4 --detach`, `agc check crew-4` exited 11 and named both failures. Then `main` was restored, its existing `0015_hello_seed_state` migration was applied to the mirror with `agc migrate crew-4`, and startup and checks were run again. `agc check crew-4` returned `ok: true` for all checks, including migration row preservation.

`AGENTS.md` and the complete `[app]` table still match live v1. No production data was used directly or changed by these runs.
