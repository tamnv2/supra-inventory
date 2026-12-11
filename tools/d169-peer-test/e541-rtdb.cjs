const fs=require("node:fs");
const {initializeTestEnvironment,assertSucceeds,assertFails}=require("@firebase/rules-unit-testing");
const {ref,get,set}=require("firebase/database");
(async()=>{
 const env=await initializeTestEnvironment({projectId:"demo-e541-rtdb",database:{rules:fs.readFileSync("firebase/database.rules.json","utf8")}});
 const path="relay_poc/coordination/ha_liveness";
 const value={agent_instance_id:"stable-fixture",agent_admin_user_id:"admin-fixture",generation:"f".repeat(32),heartbeat_at_ms:Date.now(),wms_ready:true};
 try{
  const admin=env.authenticatedContext("admin-fixture",{app_role:"ADMIN",app_base_role:"ADMIN",app_user_id:"admin-fixture",app_session_channel:"AGENT"}).database();
  await assertSucceeds(set(ref(admin,path),value));await assertSucceeds(get(ref(admin,path)));
  for(const role of ["ADMIN","PICKPACK_ADMIN","AGENT_LITE","PICKER"]){
    const lite=env.authenticatedContext("admin-fixture",{app_role:role,app_base_role:role,app_user_id:"admin-fixture",app_session_channel:"AGENT_LITE",lite_operator_role:"ADMIN"}).database();
    for(const target of [path,"relay_poc/coordination/leader","relay_poc/coordination/agents","relay_poc/jobs","relay_poc/rate_limits/test"]){
      await assertFails(get(ref(lite,target)));await assertFails(set(ref(lite,target),value));
    }
  }
  const legacy=env.authenticatedContext("legacy-fixture",{app_role:"ADMIN",app_base_role:"ADMIN",app_user_id:"legacy-fixture"}).database();
  await assertSucceeds(get(ref(legacy,"relay_poc/jobs")));
  const picker=env.authenticatedContext("picker-fixture",{app_role:"PICKER",app_user_id:"picker-fixture",app_session_channel:"ANDROID"}).database();
  await env.withSecurityRulesDisabled(async c=>{await set(ref(c.database(),"relay_poc/jobs/job"),{picker_uid:"picker-fixture",status:"PENDING"});});
  await assertSucceeds(get(ref(picker,"relay_poc/jobs/job")));await assertFails(get(ref(picker,"relay_poc/jobs")));
  console.log("E541_RTDB_REAL_EMULATOR_PASS");
 }finally{await env.cleanup();}
})().catch(e=>{console.error("E541_RTDB_REAL_EMULATOR_FAIL",e.message);process.exit(1);});
