package vn.supra.sessionlinktest;

import android.content.*;
import android.content.pm.*;
import android.net.Uri;
import android.os.Bundle;
import com.google.android.gms.tasks.Tasks;
import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;
import com.google.firebase.auth.FirebaseAuth;
import org.json.JSONObject;
import java.security.MessageDigest;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;

/** Isolated test client. Only authenticated Binder calls can start a linked login.
 * No token is written to our journal or sent via broadcast; no business API. */
final class QaLink {
    static final String LAUNCHER="vn.supra.pdalauncher";
    private static final String AUTHORITY=LAUNCHER+".sessionlink.qa";
    private static final Uri URI=Uri.parse("content://"+AUTHORITY);
    static final ExecutorService IO=Executors.newSingleThreadExecutor();
    private static FirebaseAuth firebase;
    private static String runningGrant="";
    private QaLink(){}
    static synchronized FirebaseAuth auth(Context context){
        if(firebase!=null)return firebase;
        if(BuildConfig.FIREBASE_API_KEY.isEmpty()||BuildConfig.QA_EMPLOYEES.isEmpty())return null;
        Context c=context.getApplicationContext();
        try{
            FirebaseApp app;
            try{app=FirebaseApp.getInstance("session_link_qa");}
            catch(IllegalStateException absent){
                app=FirebaseApp.initializeApp(c,new FirebaseOptions.Builder().setApiKey(BuildConfig.FIREBASE_API_KEY)
                    .setProjectId("supra-inventory-beta").setApplicationId("1:572322098890:android:3e483937876cbcc0400e33").build(),"session_link_qa");
            }
            firebase=FirebaseAuth.getInstance(app);return firebase;
        }catch(Exception e){return null;}
    }
    private static String hex(byte[] b){StringBuilder s=new StringBuilder();for(byte v:b)s.append(String.format(Locale.ROOT,"%02x",v&255));return s.toString();}
    static boolean trustedLauncher(Context c){
        if(!BuildConfig.LAUNCHER_CERT.matches("[a-f0-9]{64}"))return false;
        try{
            PackageInfo p=c.getPackageManager().getPackageInfo(LAUNCHER,PackageManager.GET_SIGNING_CERTIFICATES);
            Signature[] signers=p.signingInfo==null?null:p.signingInfo.getApkContentsSigners();
            if(signers==null||signers.length==0)return false;
            List<String> hashes=new ArrayList<>();
            for(Signature s:signers)hashes.add(hex(MessageDigest.getInstance("SHA-256").digest(s.toByteArray())));
            Collections.sort(hashes);
            String actual=hashes.size()==1?hashes.get(0):hex(MessageDigest.getInstance("SHA-256").digest(String.join(":",hashes).getBytes(StandardCharsets.US_ASCII)));
            return BuildConfig.LAUNCHER_CERT.equals(actual);
        }catch(Exception e){return false;}
    }
    private static Bundle launcher(Context c,String op){
        if(!trustedLauncher(c))return null;
        try{
            ProviderInfo p=c.getPackageManager().resolveContentProvider(AUTHORITY,0);
            if(p==null||!LAUNCHER.equals(p.packageName))return null;
            return c.getContentResolver().call(URI,op,null,null);
        }catch(Exception e){return null;}
    }
    private static SharedPreferences prefs(Context c){return c.getSharedPreferences("qa_link_v1",Context.MODE_PRIVATE);}
    static synchronized Bundle state(Context c){
        SharedPreferences p=prefs(c);Bundle b=new Bundle();
        b.putString("state",p.getString("state","NONE"));b.putString("grant_id",p.getString("grant_id",""));
        b.putString("loan_id",p.getString("loan_id",""));b.putLong("loan_rev",p.getLong("loan_rev",-1));
        b.putLong("generation",p.getLong("generation",0));b.putString("employee_code",p.getString("employee_code",""));
        b.putString("device_id",p.getString("device_id",""));
        // A process death after accepting a one-time token cannot silently
        // recreate it. Report uncertainty/failure, then revoke the exact claim.
        if("PENDING".equals(b.getString("state"))&&!b.getString("grant_id","").equals(runningGrant)){
            if(p.edit().putString("state","FAILED").commit())b.putString("state","FAILED");
        }
        return b;
    }
    private static boolean exact(Bundle a,Bundle b){
        return a!=null&&b!=null&&a.getString("grant_id","").equals(b.getString("grant_id",""))&&
            a.getString("loan_id","").equals(b.getString("loan_id",""))&&a.getLong("generation",-1)==b.getLong("generation",-2);
    }
    private static boolean validLoan(Bundle link,Bundle current){
        return current!=null&&current.getBoolean("managed")&&current.getBoolean("active")&&current.getBoolean("verified")&&
            link.getString("loan_id","").equals(current.getString("loan_id",""))&&link.getLong("loan_rev",-1)==current.getLong("loan_rev",-2)&&
            link.getString("employee_code","").equalsIgnoreCase(current.getString("employee_code",""));
    }
    private static synchronized boolean transition(Context c,Bundle link,String status){
        if(!exact(state(c),link))return false;
        return prefs(c).edit().putString("state",status).commit();
    }
    private static synchronized boolean transitionFrom(Context c,Bundle link,String expected,String next){
        Bundle actual=state(c);if(!exact(actual,link)||!expected.equals(actual.getString("state")))return false;
        return prefs(c).edit().putString("state",next).commit();
    }
    private static void changed(Context c){launcher(c,"changed");}
    private static Bundle result(String state){Bundle b=new Bundle();b.putString("state",state);return b;}
    static synchronized Bundle start(Context context,Bundle grant){
        Context c=context.getApplicationContext();if(grant==null||auth(c)==null)return result("FAILED");
        String loan=grant.getString("loan_id",""),id=grant.getString("grant_id",""),employee=grant.getString("employee_code",""),token=grant.getString("firebase_custom_token","");
        long rev=grant.getLong("loan_rev",-1),gen=grant.getLong("generation",0);
        if(loan.isEmpty()||loan.length()>100||!id.matches("[a-f0-9-]{36}")||rev<1||gen<1||
            !MainActivity.allowed(employee.toLowerCase(Locale.ROOT))||token.isEmpty()||token.length()>16384||grant.getString("device_id","").isEmpty())return result("FAILED");
        Bundle old=state(c);
        if(exact(old,grant))return result(old.getString("state","FAILED"));
        if(old.getLong("loan_rev",-1)>rev||
            (old.getLong("loan_rev",-1)==rev&&!old.getString("loan_id","").isEmpty()))return result("STALE");
        Bundle link=new Bundle(grant);link.remove("firebase_custom_token");
        if(!prefs(c).edit().putString("state","PENDING").putString("grant_id",id).putString("loan_id",loan).putLong("loan_rev",rev)
            .putLong("generation",gen).putString("employee_code",employee).putString("device_id",link.getString("device_id")).commit())return result("FAILED");
        runningGrant=id;
        IO.execute(()->signIn(c,link,token));return result("PENDING");
    }
    private static boolean pending(Context c,Bundle link){Bundle now=state(c);return exact(now,link)&&"PENDING".equals(now.getString("state"));}
    private static void signIn(Context c,Bundle link,String token){
        FirebaseAuth auth=auth(c);
        try{
            if(auth==null||!pending(c,link)||!validLoan(link,launcher(c,"loan")))throw new IllegalStateException("STALE_LOAN");
            auth.signOut();
            Tasks.await(auth.signInWithCustomToken(token),20,TimeUnit.SECONDS);
            validate(c,auth,link);
            if(!pending(c,link)||!validLoan(link,launcher(c,"loan"))||!transitionFrom(c,link,"PENDING","LINKED"))throw new IllegalStateException("STALE_LOAN");
        }catch(Exception e){
            // Auth mutations are serialized by IO, so this cannot sign out a
            // newer Firebase login that is already running on that executor.
            if(auth!=null)auth.signOut();
            transitionFrom(c,link,"PENDING","FAILED");
        }finally{synchronized(QaLink.class){if(link.getString("grant_id","").equals(runningGrant))runningGrant="";}changed(c);}
    }
    private static void validate(Context c,FirebaseAuth auth,Bundle link)throws Exception{
        if(auth==null||auth.getCurrentUser()==null)throw new IllegalStateException("NO_FIREBASE_SESSION");
        com.google.firebase.auth.GetTokenResult tok=Tasks.await(auth.getCurrentUser().getIdToken(false),15,TimeUnit.SECONDS);
        Map<String,Object> claims=tok.getClaims();Object gen=claims.get("app_session_generation");
        String code=link.getString("employee_code","");long expected=link.getLong("generation");
        if(!Boolean.TRUE.equals(claims.get("pda_session_link_qa"))||!code.equalsIgnoreCase(String.valueOf(claims.get("employee_code")))||
            !"PICKER".equals(claims.get("app_role"))||!"PICKER".equals(claims.get("app_base_role"))||!"ANDROID".equals(claims.get("app_session_channel"))||
            !(gen instanceof Number)||((Number)gen).longValue()!=expected)throw new IllegalStateException("SSO_IDENTITY_MISMATCH");
        JSONObject user=MainActivity.request("GET","/api/auth/me",null,tok.getToken()).getJSONObject("user");
        if(!code.equalsIgnoreCase(user.optString("employee_code"))||!"PICKER".equals(user.optString("base_role"))||!"PICKER".equals(user.optString("role")))
            throw new IllegalStateException("INVENTORY_NOT_VERIFIED");
    }
    static synchronized Bundle end(Context context,Bundle expected){
        Context c=context.getApplicationContext();Bundle current=state(c);
        if(!exact(current,expected))return result("STALE");
        String prior=current.getString("state","");
        if("NONE".equals(prior))return result("NONE");
        if(!"SUPPRESSED".equals(prior)&&!transition(c,current,"ENDED"))return result("FAILED");
        // Persist the fence immediately; the worker performs local sign-out,
        // and any in-flight Firebase result must recheck the same fence.
        IO.execute(()->{Bundle latest=state(c);if(exact(latest,current)&&!"PENDING".equals(latest.getString("state"))){FirebaseAuth a=auth(c);if(a!=null)a.signOut();}});
        return result("ENDED");
    }
    // If Launcher was removed, do not reinterpret a previously linked
    // Firebase session as standalone. End only its exact old device session.
    static void clearFormerLink(Context c){
        Bundle link=state(c);if(link.getString("grant_id","").isEmpty())return;
        FirebaseAuth a=auth(c);
        try{
            if(a!=null&&a.getCurrentUser()!=null){
                com.google.firebase.auth.GetTokenResult tok=Tasks.await(a.getCurrentUser().getIdToken(false),10,TimeUnit.SECONDS);
                Object gen=tok.getClaims().get("app_session_generation");
                if(Boolean.TRUE.equals(tok.getClaims().get("pda_session_link_qa"))&&gen instanceof Number&&((Number)gen).longValue()==link.getLong("generation"))
                    MainActivity.request("POST","/api/auth/logout",new JSONObject().put("device_id",link.getString("device_id")),tok.getToken());
            }
        }catch(Exception ignored){/* No network: local sign-out is still mandatory. */}
        finally{if(a!=null)a.signOut();synchronized(QaLink.class){if(exact(state(c),link))prefs(c).edit().clear().commit();}}
    }
    static String manualEnd(Context c){
        Bundle current=state(c);transition(c,current,"SUPPRESSED");
        FirebaseAuth a=auth(c);if(a!=null)a.signOut();changed(c);
        return "Đã đăng xuất local. Không tự đăng nhập lại trong phiên mượn này.";
    }
    static String verify(Context c)throws Exception{
        Bundle link=state(c);String status=link.getString("state","NONE");FirebaseAuth a=auth(c);
        Bundle local=launcher(c,"loan");
        if(!validLoan(link,local)){
            if(!"NONE".equals(status)&&!"SUPPRESSED".equals(status))transitionFrom(c,link,status,"ENDED");
            if(a!=null)a.signOut();return "Không có phiên Launcher hợp lệ. Đã dọn phiên local.";
        }
        if("LINKED".equals(status)){
            try{validate(c,a,link);if(!validLoan(link,launcher(c,"loan"))||!exact(state(c),link)||!"LINKED".equals(state(c).getString("state")))throw new IllegalStateException("STALE_LOAN");}
            catch(Exception e){transitionFrom(c,link,"LINKED","FAILED");if(a!=null)a.signOut();changed(c);throw e;}
            return "Inventory + Firebase xác thực thành công\nMNV: "+link.getString("employee_code")+"\nPhiên Android: "+link.getLong("generation")+"\nNguồn: Active SSO";
        }
        if(a!=null)a.signOut();
        return "Trạng thái SSO: "+status;
    }
}
