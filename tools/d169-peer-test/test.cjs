const fs = require("node:fs");
const assert = require("node:assert/strict");
const {initializeTestEnvironment,assertSucceeds,assertFails}=require("@firebase/rules-unit-testing");
const {doc,setDoc,getDoc,updateDoc,collection,getDocs,query,where,orderBy,serverTimestamp,Timestamp}=require("firebase/firestore");

(async()=>{
  const rules=fs.readFileSync("firebase/firestore.rules","utf8");
  if(!rules.includes("match /d169_diag_sessions/{sid}"))throw new Error("Missing isolated test namespace");
  const env=await initializeTestEnvironment({projectId:"demo-d169-isolated",firestore:{rules}});
  const sid="a1".repeat(16),adminId="test_admin",pickerId="test_picker",strangerId="test_stranger";
  const admin=env.authenticatedContext(adminId,{app_role:"ADMIN",app_base_role:"ADMIN",app_user_id:"admin_x",app_session_channel:"AGENT"}).firestore();
  const agentB=env.authenticatedContext("test_agent_b",{app_role:"ADMIN",app_base_role:"ADMIN",app_user_id:"agent_b",app_session_channel:"AGENT"}).firestore();
  const picker=env.authenticatedContext(pickerId,{app_role:"PICKER",app_user_id:"picker_x",app_session_generation:1,app_session_channel:"ANDROID",picker_shift_logout_at_ms:Date.now()+3600000}).firestore();
  const expiredPicker=env.authenticatedContext("expired_picker",{app_role:"PICKER",app_user_id:"expired_x",app_session_generation:1,app_session_channel:"ANDROID",picker_shift_logout_at_ms:Date.now()-60000}).firestore();
  const stranger=env.authenticatedContext(strangerId,{app_role:"PICKER",app_user_id:"stranger_x",app_session_generation:1}).firestore();
  const secondPicker=env.authenticatedContext("second_picker",{app_role:"PICKER",app_user_id:"picker_y",app_session_generation:1}).firestore();
  const unauth=env.unauthenticatedContext().firestore();
  const root=`d169_diag_sessions/${sid}`;
  const future=Timestamp.fromDate(new Date(Date.now()+60*60*1000));
  const shortFuture=Timestamp.fromDate(new Date(Date.now()+30*1000));
  try{
    // Firestore missing-session GET is an authorized nonexistence result, not a network failure.

    // E140 real Rules: Picker sees its OWN lock, cannot list/modify fleet;
    // the signed deadline revokes all Picker access even after offline reboot.
    const lockDoc = `relay_poc_rate_limits/${pickerId}`;
    const activeCallDoc = "picker_active_calls/picker_x";
    await env.withSecurityRulesDisabled(async ctx => {
      await setDoc(doc(ctx.firestore(),lockDoc), {
        picker_uid:pickerId,picker_user_id:"picker_x",
        locked_until_ms:Date.now()+60000,status:"LOCKED"
      });
      await setDoc(doc(ctx.firestore(),activeCallDoc), {
        status:"ACTIVE",target_user_id:"picker_x",sender_agent_id:"sender-agent-12345",
        sender_user_id:"admin_x",lock_until_ms:Date.now()+60000
      });
    });
    await assertSucceeds(getDoc(doc(picker,lockDoc)));
    await assertFails(getDoc(doc(stranger,lockDoc)));
    await assertFails(getDoc(doc(expiredPicker,lockDoc)));
    await assertFails(getDocs(collection(picker,"relay_poc_rate_limits")));
    await assertSucceeds(getDocs(collection(admin,"relay_poc_rate_limits")));

    // E541: no role fallback for a signed Lite-scoped token, even if an
    // issuer accidentally carries over the legacy administrative role.
    for (const role of ["ADMIN", "PICKPACK_ADMIN"]) {
      const lite = env.authenticatedContext(adminId, {
        app_role:role, app_base_role:role, app_user_id:"admin_x",
        app_session_channel:"AGENT_LITE"
      }).firestore();
      const job = "relay_poc_jobs/e541_security_test";
      await env.withSecurityRulesDisabled(async ctx => {
        await setDoc(doc(ctx.firestore(),job), {
          source:"ANDROID_CONFIRM_V1", status:"PENDING", picker_uid:pickerId
        });
      });
      await assertFails(getDoc(doc(lite,job)));
      await assertFails(getDocs(collection(lite,"relay_poc_jobs")));
      await assertFails(updateDoc(doc(lite,job), {
        status:"ACK", agent_admin_user_id:"admin_x"
      }));
      await assertFails(setDoc(doc(lite,"relay_poc_coordination/roles"),{generation:"forbidden"}));
      await assertFails(setDoc(doc(lite,"relay_poc_agents/e541-forbidden"),{wms_ready:true}));
      await assertFails(setDoc(doc(lite,"relay_poc_confirm_guards/e541-forbidden"),{status:"PENDING"}));
      await assertFails(setDoc(doc(lite,"relay_poc_agent_sessions/"+adminId),{
        firebase_uid:adminId, agent_admin_user_id:"admin_x",
        agent_instance_id:"e541-forbidden", machine:"test", claimed_at_ms:Date.now()
      }));
      await assertFails(getDocs(collection(lite,"picker_presence_projection")));
      await assertFails(getDocs(collection(lite,"relay_poc_rate_limits")));
    }
    // E541: exact own-doc observation, server-only creation, fenced PRIMARY ACK.
    const liteUid="e541_lite_uid", liteInstance="lite-"+"a".repeat(32);
    const liteClient=env.authenticatedContext(liteUid,{
      app_role:"AGENT_LITE",app_base_role:"AGENT_LITE",app_user_id:"lite_user",
      app_session_channel:"AGENT_LITE",lite_operator_role:"ADMIN",lite_agent_instance_id:liteInstance
    }).firestore();
    const liteJob="relay_poc_jobs/lite-1797000000000-"+"b".repeat(32);
    const otherJob="relay_poc_jobs/lite-1797000000000-"+"c".repeat(32);
    const sessionPath="relay_poc_agent_sessions/"+liteUid;
    const primaryInstance="stable-e541-primary";
    const litePayload={source:"AGENT_LITE_CONFIRM_V1",request_id:liteJob.split("/")[1],status:"PENDING",
      sender_uid:liteUid,sender_user_id:"lite_user",sender_agent_instance_id:liteInstance,suffix:"12345",recovery_protocol:1};
    await env.withSecurityRulesDisabled(async ctx=>{
      const db=ctx.firestore();
      await setDoc(doc(db,sessionPath),{firebase_uid:liteUid,agent_admin_user_id:"lite_user",agent_instance_id:liteInstance});
      await setDoc(doc(db,"relay_poc_agent_sessions/"+adminId),{firebase_uid:adminId,agent_admin_user_id:"admin_x",agent_instance_id:primaryInstance});
      await setDoc(doc(db,"relay_poc_coordination/roles"),{primary_agent_instance_id:primaryInstance,generation:"f".repeat(32)});
      await setDoc(doc(db,liteJob),litePayload);
      await setDoc(doc(db,"relay_poc_coordination/lite_roster_signal"),{schema_version:1,revision:"fixture",changed_at_ms:Date.now()});
      await setDoc(doc(db,otherJob),{...litePayload,request_id:otherJob.split("/")[1],sender_uid:"other"});
    });
    await assertSucceeds(getDoc(doc(liteClient,liteJob)));
    await assertSucceeds(getDoc(doc(liteClient,"relay_poc_coordination/lite_roster_signal")));
    await assertFails(getDoc(doc(liteClient,"relay_poc_coordination/agent_sync")));
    await assertFails(getDoc(doc(liteClient,"relay_poc_coordination/roles")));
    await assertFails(getDoc(doc(liteClient,"picker_presence_projection/current")));
    await assertFails(getDocs(collection(liteClient,"relay_poc_coordination")));
    await assertFails(updateDoc(doc(liteClient,"relay_poc_coordination/lite_roster_signal"),{revision:"spoof"}));
    await assertFails(updateDoc(doc(admin,"relay_poc_coordination/lite_roster_signal"),{revision:"spoof"}));
    await assertFails(getDoc(doc(liteClient,otherJob)));
    await assertFails(getDocs(collection(liteClient,"relay_poc_jobs")));
    await assertFails(setDoc(doc(liteClient,"relay_poc_jobs/lite-spoof"),litePayload));
    await assertFails(updateDoc(doc(liteClient,liteJob),{status:"ACK",agent_instance_id:primaryInstance,agent_admin_user_id:"lite_user"}));
    await assertFails(updateDoc(doc(agentB,liteJob),{status:"ACK",agent_instance_id:primaryInstance,agent_admin_user_id:"agent_b"}));
    await assertSucceeds(updateDoc(doc(admin,liteJob),{status:"ACK",agent_instance_id:primaryInstance,agent_admin_user_id:"admin_x",lookup_status:"CONFIRMED"}));
    await assertSucceeds(getDoc(doc(liteClient,liteJob)));
    await env.withSecurityRulesDisabled(async ctx=>{
      await updateDoc(doc(ctx.firestore(),sessionPath),{agent_instance_id:"lite-"+"d".repeat(32)});
    });
    await assertFails(getDoc(doc(liteClient,liteJob)));
    await assertFails(getDoc(doc(liteClient,"relay_poc_coordination/lite_roster_signal")));
    // Compatibility: direct existing Agent sign-in tokens may omit channel.
    const legacy = env.authenticatedContext("legacy_admin", {
      app_role:"ADMIN", app_base_role:"ADMIN", app_user_id:"legacy_admin"
    }).firestore();
    await assertSucceeds(getDoc(doc(legacy,"relay_poc_jobs/e541_security_test")));
    await assertSucceeds(getDoc(doc(admin,"relay_poc_jobs/e541_security_test")));
    await assertFails(updateDoc(doc(picker,lockDoc),{locked_until_ms:0}));
    await assertSucceeds(getDoc(doc(picker,"relay_poc_coordination/operating_schedule")));
    await assertFails(getDoc(doc(expiredPicker,"relay_poc_coordination/operating_schedule")));

    // E140 authorized fleet bulk dismissal can resolve a call initiated by a
    // different Agent; a Picker cannot resolve it and stale double-close fails.
    await assertFails(updateDoc(doc(picker,activeCallDoc),{status:"RESOLVED"}));
    await assertSucceeds(updateDoc(doc(agentB,activeCallDoc),{
      status:"RESOLVED",resolved_by_user_id:"agent_b",
      resolved_by_agent_id:"second-agent-12345",resolved_at_ms:Date.now()
    }));
    await assertFails(updateDoc(doc(admin,activeCallDoc),{
      status:"RESOLVED",resolved_by_user_id:"admin_x",
      resolved_by_agent_id:"third-agent-12345",resolved_at_ms:Date.now()
    }));
    const missing=await assertSucceeds(getDoc(doc(agentB,`d169_diag_sessions/${"ee".repeat(16)}`)));
    assert.equal(missing.exists(),false);
    await assertSucceeds(setDoc(doc(admin,root),{schema:"D169_DIAG_V1",owner_uid:adminId,paired_picker_uid:"",created_at:serverTimestamp(),expires_at:future,leader_uid:adminId,leader_node:"a3".repeat(16),leader_epoch:1,lease_until:shortFuture}));
    await assertSucceeds(setDoc(doc(admin,`${root}/members/${adminId}`),{uid:adminId,role:"ADMIN",joined_at:serverTimestamp()}));
    await assertSucceeds(updateDoc(doc(picker,root),{paired_picker_uid:pickerId}));
    await assertSucceeds(setDoc(doc(picker,`${root}/members/${pickerId}`),{uid:pickerId,role:"PICKER",joined_at:serverTimestamp()}));
    // Three-party phase readiness: each authenticated member may update only own ephemeral fields.
    await assertSucceeds(setDoc(doc(agentB,`${root}/members/test_agent_b`),{uid:"test_agent_b",role:"ADMIN",joined_at:serverTimestamp()}));
    await assertSucceeds(updateDoc(doc(admin,`${root}/members/${adminId}`),
      {ready_phase:0,ready_network:"NORMAL",ready_at:serverTimestamp()}));
    await assertSucceeds(updateDoc(doc(agentB,`${root}/members/test_agent_b`),
      {ready_phase:0,ready_network:"NORMAL",ready_at:serverTimestamp()}));
    await assertSucceeds(updateDoc(doc(picker,`${root}/members/${pickerId}`),
      {ready_phase:0,ready_network:"NORMAL",ready_at:serverTimestamp()}));
    await assertSucceeds(updateDoc(doc(admin,`${root}/members/${adminId}`),
      {ready_phase:1,ready_network:"OFFICE",ready_at:serverTimestamp()}));
    await assertFails(updateDoc(doc(picker,`${root}/members/${pickerId}`),
      {ready_phase:1,ready_network:"OFFICE",ready_at:serverTimestamp()}));
    await assertFails(updateDoc(doc(admin,`${root}/members/test_agent_b`),
      {ready_phase:1,ready_network:"NORMAL",ready_at:serverTimestamp()}));
    await assertFails(updateDoc(doc(admin,`${root}/members/${adminId}`),
      {role:"PICKER",ready_phase:1,ready_at:serverTimestamp()}));
    await assertFails(updateDoc(doc(admin,`${root}/members/${adminId}`),
      {ready_phase:5,ready_network:"OFFICE",ready_at:serverTimestamp()}));
    await assertFails(getDoc(doc(secondPicker,root)));
    // E140: Firebase Rules must deny an expired Picker independently of PDA uptime.
    await assertFails(getDoc(doc(expiredPicker,root)));
    await assertFails(setDoc(doc(secondPicker,`${root}/members/second_picker`),{uid:"second_picker",role:"PICKER",joined_at:serverTimestamp()}));
    await assertFails(getDocs(collection(unauth,`${root}/messages`)));
    await assertFails(setDoc(doc(stranger,`${root}/members/${pickerId}`),{uid:pickerId,role:"PICKER",joined_at:serverTimestamp()}));
    await assertFails(setDoc(doc(picker,"relay_poc_coordination/primary_handoff"),{test:true}));
    const msgid="d2".repeat(16);
    const msg={request_id:msgid,sender_uid:pickerId,sender_role:"PICKER",target_uid:adminId,
      kind:"PICKLIST_SIM",payload:"1234",created_at:serverTimestamp(),expires_at:future};
    // 5-minute maximum: reject the hour-long message.
    await assertFails(setDoc(doc(picker,`${root}/messages/${msgid}`),msg));
    await assertSucceeds(setDoc(doc(picker,`${root}/messages/${msgid}`),{...msg,expires_at:Timestamp.fromDate(new Date(Date.now()+3*60*1000))}));
    await assertSucceeds(getDoc(doc(admin,`${root}/messages/${msgid}`)));
    // The low-read polling path must be compatible with production-equivalent
    // scoped Rules and a server-side created_at filter (no all-day rescan).
    const recent=Timestamp.fromDate(new Date(Date.now()-60*1000));
    const bounded=query(collection(admin,`${root}/messages`),
      where("created_at",">=",recent),orderBy("created_at","asc"));
    const boundedResult=await assertSucceeds(getDocs(bounded));
    assert(boundedResult.docs.some(x=>x.id===msgid),"D171_WINDOWED_QUERY_LOST_CURRENT_MESSAGE");

    await assertFails(setDoc(doc(stranger,`${root}/messages/${"bb".repeat(16)}`),
      {...msg,request_id:"bb".repeat(16),sender_uid:strangerId,expires_at:Timestamp.fromDate(new Date(Date.now()+60*1000))}));
    await assertFails(setDoc(doc(picker,`${root}/messages/${"ee".repeat(16)}`),
      {...msg,request_id:"ee".repeat(16),sender_uid:adminId,expires_at:Timestamp.fromDate(new Date(Date.now()+60*1000))}));
    const ackId=msgid+"_"+adminId;
    await assertSucceeds(setDoc(doc(admin,`${root}/receipts/${ackId}`),
      {request_id:msgid,receiver_uid:adminId,receiver_role:"ADMIN",payload_echo:"1234",result:"ACK",created_at:serverTimestamp(),elapsed_ms:10,network_epoch:"test-1"}));
    await assertFails(setDoc(doc(picker,`${root}/receipts/${msgid+"_"+pickerId}`),
      {request_id:msgid,receiver_uid:pickerId,receiver_role:"PICKER",payload_echo:"1234",result:"ACK",created_at:serverTimestamp(),elapsed_ms:10,network_epoch:"test-1"}));
    await assertSucceeds(updateDoc(doc(admin,root),{lease_until:Timestamp.fromDate(new Date(Date.now()+55*1000))}));
    await assertFails(updateDoc(doc(admin,root),{leader_node:"b4".repeat(16),leader_epoch:2,
      lease_until:Timestamp.fromDate(new Date(Date.now()+50*1000))}));
    await env.withSecurityRulesDisabled(async context=> {
      await updateDoc(doc(context.firestore(),root),{lease_until:Timestamp.fromDate(new Date(Date.now()-1000))});
    });
    await assertSucceeds(updateDoc(doc(admin,root),{leader_node:"b4".repeat(16),leader_epoch:2,
      lease_until:Timestamp.fromDate(new Date(Date.now()+35*1000))}));
    // Two Test Agent instances signed in under the same Admin account must still
    // exchange simulated messages via unique node identities, not a production HA lease.
    const nodeA="a3".repeat(16),nodeB="b4".repeat(16),sameUidMsg="a5".repeat(16);
    await assertSucceeds(setDoc(doc(admin,`${root}/messages/${sameUidMsg}`),{
      ...msg,request_id:sameUidMsg,sender_uid:adminId,sender_role:"ADMIN",
      sender_node:nodeA,target_uid:adminId,
      expires_at:Timestamp.fromDate(new Date(Date.now()+3*60*1000))
    }));
    await assertSucceeds(setDoc(doc(admin,`${root}/receipts/${sameUidMsg+"_"+adminId+"_"+nodeB}`),{
      request_id:sameUidMsg,receiver_uid:adminId,receiver_role:"ADMIN",receiver_node:nodeB,payload_echo:"1234",
      result:"ACK",created_at:serverTimestamp(),elapsed_ms:12,network_epoch:"agent-1"
    }));
    await assertFails(setDoc(doc(admin,`${root}/receipts/${sameUidMsg+"_"+adminId+"_"+nodeA}`),{
      request_id:sameUidMsg,receiver_uid:adminId,receiver_role:"ADMIN",receiver_node:nodeA,payload_echo:"1234",
      result:"ACK",created_at:serverTimestamp(),elapsed_ms:12,network_epoch:"agent-1"
    }));
    // A second, non-paired Picker cannot impersonate the Agent as the ACK receiver.
    await assertFails(setDoc(doc(secondPicker,`${root}/receipts/${msgid}_second_picker`),{
      request_id:msgid,receiver_uid:"second_picker",receiver_role:"PICKER",payload_echo:"1234",
      result:"ACK",created_at:serverTimestamp(),elapsed_ms:10,network_epoch:"picker-2"
    }));
    // When Picker login generation is revoked, test traffic must also stop.
    await env.withSecurityRulesDisabled(async context=> {
      await setDoc(doc(context.firestore(),`picker_session_controls/${pickerId}`),{revoked_generation:1});
    });
    await assertFails(setDoc(doc(picker,`${root}/messages/${"bc".repeat(16)}`),{
      ...msg,request_id:"bc".repeat(16),expires_at:Timestamp.fromDate(new Date(Date.now()+60*1000))
    }));
    await assertFails(setDoc(doc(unauth,`${root}/messages/${"dd".repeat(16)}`),{...msg}));
    console.log("D171_THREE_PARTY_RULES_EMULATOR_PASS: scoped authenticated peers + immutable messages + anti-spoof receipts + production isolation");
  }finally{await env.cleanup();}
})().catch(e=>{console.error("D169_RULES_TEST_FAILED",e);process.exit(1)});
