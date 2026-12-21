# PDA Manager manual asset compatibility — Owner scope (2026-12-21)

Backend only; published Manager 1.0.15 and Launcher 0.4.12 unchanged. Owner records nine new assets (eight screen-broken, one intact), excludes an existing registered asset, and requests Available status, 0% battery as display placeholder, no invented device metadata. Raw serials are private runtime import data. No public source seed.

- Owner-authenticated batch publication validates all serials and rejects duplicates/enrolled assets. Separate Manager snapshot identities are not enrollment credentials or managed device rows.
- The existing Manager delta feed supplies read-only asset snapshots; remote actions on placeholders are rejected. A real authenticated setup ticket binds the matching serial, carries forward condition and publishes a retirement marker for the placeholder, avoiding duplicate rows. Serial-only discovery is not authentication. Real telemetry replaces the 0% display placeholder only after enrollment.
- Worker-only release via protected PR, exact CI and explicit exact merge SHA Owner dispatch. Existing D172, Stable and other release scopes unchanged. Production import is a separate authenticated operation after health readback; verify nine displayed serials and totals without double-counting.

Current PR #1056, initial code head 7e650be832937d11f7162d76b9cf052c6d871582. Local SQLite scenario passed; GitHub CI blocked by continuity and historical routing. No release, data mutation or field PASS yet.

CI routing #1057 merged at 0fac6e4e21cc82554747758745974cd4478cfd4c after 38 completed checks with no failures; exact runtime recheck required.
