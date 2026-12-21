# Enrolled PDA damaged lifecycle compatibility

Published Manager 1.0.15 prioritizes lifecycle over condition fallback. Previously an idle DAMAGED enrolled device projected AVAILABLE unless it had an actual repair intent. Return PENDING_REPAIR for idle damaged devices after existing priority checks, without creating repair intent or changing metadata/credentials. A bounded migration on DO activation bumps each affected snapshot revision once so incremental Managers receive corrected status even when device is offline. Recovery to INTACT returns AVAILABLE when no higher-priority state is active. Manual projection remains unchanged. No serials or private asset data in source. Local SQLite contract test passed. Exact CI, Owner release and live verification pending. No client/OTA/D172 changes.

CI source-routing PR #1059 merged at 202815da2032ca9a8a331fd3e0c677f6dc4925a1 after 38/38 complete, no failures. Exact runtime recheck pending.
