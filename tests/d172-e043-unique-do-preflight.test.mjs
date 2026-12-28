import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const read=p=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
const core=read("service/src/obpp1291-core.ts");
const app=read("obpp1291/android/app/src/main/java/cd/cc/supra/obpp1291/MainActivity.kt");
const workflow=read(".github/workflows/release-obpp1291.yml");
const gate=read("tools/d172_release_gate.py");

test("E043 DO uniqueness compares only DO across every active record",()=>{
 const f=core.slice(core.indexOf("function duplicateDo("),core.indexOf("function parcel("));
 assert.ok(f.includes("deleted=0 AND do_code=? AND id<>? LIMIT 1"));
 for(const extra of ["store_code=?","raw_scan=?","parcel_index","total_parcels","location=?","note=?","date_vn=?"])
   assert.ok(!f.includes(extra),extra);
 assert.ok(core.includes("CREATE INDEX IF NOT EXISTS obpp_do_lookup_idx ON obpp_records(do_code,deleted)"));
});

test("E043 default duplicate guard stays atomic; E053 needs explicit acknowledgement",()=>{
 assert.ok(core.includes("state.storage.transactionSync"));
 assert.ok(core.includes("if(duplicateFound && b.allow_duplicate_do!==true){duplicate=true;return;}"));
 assert.ok(core.includes("p.do_code!==String(before.do_code) && duplicateDo(state,p.do_code,id)"));
  assert.ok(core.includes('if(duplicate)return reply({error:"DUPLICATE_RECORD",do_code:duplicateCode,duplicate_count:duplicateCount},409);'));
  assert.ok(core.includes("if(!conflict && !duplicate && !clearing && !legacyRenameRequiresUpdate)writeResult(state,op,response)"));
  assert.ok(core.includes("duplicateDoCount(state,p.do_code)"));
  assert.ok(!core.includes("/obpp1291/records/do-check"));
 assert.ok(!core.includes("duplicateRecord(state,p"));
});

test("E053 new OBPP APK handles the existing 409 with explicit confirmation",()=>{
 assert.ok(app.includes('safeError!="DUPLICATE_RECORD" || onFailure==null'));
 assert.ok(app.includes("private fun saveRecord(confirmedDuplicate: Boolean = false)"));
 assert.ok(app.includes("ObppDraftStore.clear(this)"));
 assert.ok(!app.includes("checkScannedDo"));
 assert.ok(!app.includes("checkTypedDo"));
 assert.ok(!app.includes("records/do-check"));
});

test("E043 legacy Worker-only marker is retired in favour of exact-source Owner dispatch",()=>{
 assert.ok(workflow.includes("D172-E043_WORKER_ONLY:"));
 assert.ok(!gate.includes("D172_E043_OWNER_PINNED_DO_UNIQUE_WORKER_ONLY_PASS"));
 assert.ok(!gate.includes("8f3b691abd1c3c1ea96d84d3c819e0b152f48c5e"));
 assert.match(gate, /D172_RELEASE_DENIED/);
 assert.match(gate, /D172_RELEASE_CONFIRMATION/);
 assert.match(gate, /workflow_dispatch/);
 assert.match(gate, /approved_source_sha/);
});
