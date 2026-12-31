# Private R2 log archive Beta release guard

`SUPRA_R2_LOG_BETA_20270101` authorizes one guarded Beta resource: the private Cloudflare R2 bucket `supra-inventory-runtime-logs-r2`, attached to the existing `supra-inventory-beta` Worker only as `R2_LOG_ARCHIVE`.

The manual GitHub Actions workflow [deploy-r2-log-beta.yml](../.github/workflows/deploy-r2-log-beta.yml) refuses to run unless it is dispatched on protected `main` and the Owner enters `DUYET SUPRA R2 LOG BETA <exact protected main SHA>`. The gate also requires the resource registration in `ops/project-scope.json` and this authorization file to agree.

The workflow verifies an active Cloudflare token, reads the exact bucket, creates it only on a `404`, then reads it again. It never lists buckets, configures a public domain, enables an `r2.dev` endpoint, or creates an object listing. It validates the exact `R2_LOG_ARCHIVE` binding in `service/wrangler.beta.toml`, deploys the existing Beta Worker, and reads back the exact Worker health SHA plus the private bucket identity.

No Stable resource, D172 business resource, client release, public endpoint, field acceptance, or Owner PASS follows from this technical workflow. The bucket is content-private by design; application authorization remains the Worker contract.
