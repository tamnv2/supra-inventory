package vn.supra.sessionlinktest;

import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.text.InputType;
import android.widget.*;
import com.google.android.gms.tasks.Tasks;
import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;
import com.google.firebase.auth.FirebaseAuth;
import org.json.JSONObject;
import java.net.HttpURLConnection;
import java.net.URL;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;

public final class MainActivity extends Activity {
    private static final String ORIGIN="https://inventory.supra.cc.cd";
    private final ExecutorService io=Executors.newSingleThreadExecutor();
    private TextView status;
    private EditText employee,password;
    private Button login,logout;
    private boolean busy;
    private FirebaseAuth auth;
    private String deviceId;
    private static boolean allowed(String value){
        if(!value.matches("[a-z0-9._-]{1,64}"))return false;
        for(String code:BuildConfig.QA_EMPLOYEES.split(","))if(value.equals(code.trim().toLowerCase(Locale.ROOT)))return true;
        return false;
    }
    private boolean launcherPresent(){
        try{getPackageManager().getPackageInfo("vn.supra.pdalauncher",0);return true;}
        catch(PackageManager.NameNotFoundException e){return false;}
        catch(RuntimeException e){return true;}
    }
    private boolean configured(){return !BuildConfig.FIREBASE_API_KEY.isEmpty()&&!BuildConfig.QA_EMPLOYEES.isEmpty();}
    @Override public void onCreate(Bundle state){
        super.onCreate(state);
        android.content.SharedPreferences p=getSharedPreferences("qa_device",MODE_PRIVATE);
        deviceId=p.getString("device_id","");
        if(deviceId.isEmpty()){
            deviceId="android:session-link-test:"+UUID.randomUUID();
            if(!p.edit().putString("device_id",deviceId).commit())deviceId="";
        }
        LinearLayout root=new LinearLayout(this);root.setOrientation(LinearLayout.VERTICAL);
        int pad=(int)(20*getResources().getDisplayMetrics().density);root.setPadding(pad,pad,pad,pad);
        TextView title=new TextView(this);title.setText("SUPRA Session Link Test");title.setTextSize(24);root.addView(title);
        TextView note=new TextView(this);note.setText("Kiểm thử xác thực thật • Không có nghiệp vụ Báo hàng/Picklist\nActive SSO chưa tích hợp trong bản nền này.");root.addView(note);
        employee=new EditText(this);employee.setHint("MNV kiểm thử");employee.setSingleLine(true);root.addView(employee);
        password=new EditText(this);password.setHint("Mật khẩu tài khoản kiểm thử");password.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD);root.addView(password);
        login=new Button(this);login.setText("Đăng nhập độc lập");root.addView(login);login.setOnClickListener(v->manualLogin());
        logout=new Button(this);logout.setText("Đăng xuất");root.addView(logout);logout.setOnClickListener(v->manualLogout());
        status=new TextView(this);status.setTextIsSelectable(true);root.addView(status);setContentView(root);
        if(configured()&&!deviceId.isEmpty()){
            try{
                FirebaseApp app;
                try{app=FirebaseApp.getInstance("session_link_qa");}
                catch(IllegalStateException absent){
                    app=FirebaseApp.initializeApp(this,new FirebaseOptions.Builder().setApiKey(BuildConfig.FIREBASE_API_KEY)
                        .setProjectId("supra-inventory-beta").setApplicationId("1:572322098890:android:3e483937876cbcc0400e33").build(),"session_link_qa");
                }
                auth=FirebaseAuth.getInstance(app);
            }catch(Exception e){auth=null;}
        }
        controls();
    }
    @Override public void onResume(){super.onResume();if(auth!=null&&auth.getCurrentUser()!=null&&!busy)verify();else controls();}
    private void controls(){
        if(login==null)return;
        boolean installed=launcherPresent(),signed=auth!=null&&auth.getCurrentUser()!=null;
        login.setEnabled(!busy&&!installed&&!signed&&auth!=null);
        logout.setEnabled(!busy&&signed);
        if(!busy&&!signed){
            if(auth==null)status.setText("Chưa cấu hình Firebase hoặc danh sách MNV QA.");
            else if(installed)status.setText("Đã phát hiện SUPRA Launcher. Chờ tích hợp SSO xác thực; không tự đăng nhập độc lập.");
        }
    }
    private interface Work{String run()throws Exception;}
    private void task(Work action){
        if(busy)return;busy=true;controls();status.setText("Đang xác minh với dịch vụ thật...");
        io.execute(()->{
            String message;
            try{message=action.run();}
            catch(Exception e){message="Chưa xác nhận: "+(e instanceof SafeError?e.getMessage():"Lỗi kết nối hoặc xác thực.");}
            final String result=message;
            runOnUiThread(()->{if(isDestroyed())return;busy=false;status.setText(result);controls();});
        });
    }
    private void manualLogin(){
        if(auth==null||launcherPresent()||busy||auth.getCurrentUser()!=null)return;
        String code=employee.getText().toString().trim().toLowerCase(Locale.ROOT);
        String secret=password.getText().toString();password.setText("");
        if(!allowed(code)||secret.isEmpty()){status.setText("Chỉ tài khoản QA đã cấu hình được phép thử.");return;}
        task(()->{
            if(launcherPresent())throw new SafeError("Launcher đang có mặt; không dùng login độc lập.");
            JSONObject response=request("POST","/api/auth/login",new JSONObject().put("username",code).put("password",secret)
                .put("client_type","ANDROID").put("device_id",deviceId).put("force",false),"");
            String workerToken=response.optString("id_token");
            try{
                JSONObject user=response.getJSONObject("user");
                long generation=response.getLong("session_generation");
                if(generation<=0||!"ANDROID".equals(response.optString("session_channel"))||!"PICKER".equals(user.optString("base_role"))||
                    !"PICKER".equals(user.optString("role"))||!code.equalsIgnoreCase(user.optString("employee_code")))
                    throw new SafeError("Không phải Picker QA hợp lệ.");
                String custom=response.getString("firebase_custom_token");
                Tasks.await(auth.signInWithCustomToken(custom),20,TimeUnit.SECONDS);
                return check(code,generation);
            }catch(Exception failure){
                // Exact existing session logout; never force another device.
                try{if(!workerToken.isEmpty())request("POST","/api/auth/logout",new JSONObject().put("device_id",deviceId),workerToken);}catch(Exception ignored){}
                auth.signOut();throw failure;
            }
        });
    }
    private String check(String expected,long generation)throws Exception{
        if(auth.getCurrentUser()==null)throw new SafeError("Không còn phiên Firebase.");
        com.google.firebase.auth.GetTokenResult token=Tasks.await(auth.getCurrentUser().getIdToken(false),15,TimeUnit.SECONDS);
        Map<String,Object> claims=token.getClaims();
        String code=String.valueOf(claims.get("employee_code")).toLowerCase(Locale.ROOT);
        Object gen=claims.get("app_session_generation");
        if(!allowed(code)||!"ANDROID".equals(claims.get("app_session_channel"))||!"PICKER".equals(claims.get("app_base_role"))||
            !"PICKER".equals(claims.get("app_role"))||!(gen instanceof Number)||((Number)gen).longValue()<=0||
            (expected!=null&&!expected.equals(code))||(generation>0&&((Number)gen).longValue()!=generation))
            throw new SafeError("Danh tính hoặc phiên không khớp.");
        JSONObject user=request("GET","/api/auth/me",null,token.getToken()).getJSONObject("user");
        if(!code.equalsIgnoreCase(user.optString("employee_code"))||!"PICKER".equals(user.optString("base_role"))||!"PICKER".equals(user.optString("role")))
            throw new SafeError("Inventory chưa xác nhận đúng Picker QA.");
        return "Inventory + Firebase xác thực thành công\nMNV: "+code+"\nPhiên Android: "+((Number)gen).longValue()+"\nNguồn: login độc lập";
    }
    private void verify(){task(()->{
        if(launcherPresent())return endSession();
        try{return check(null,0);}catch(Exception failure){auth.signOut();throw failure;}
    });}
    private void manualLogout(){if(auth!=null&&!busy)task(this::endSession);}
    private String endSession()throws Exception{
        boolean confirmed=false;
        try{
            if(auth.getCurrentUser()!=null){
                String token=Tasks.await(auth.getCurrentUser().getIdToken(false),12,TimeUnit.SECONDS).getToken();
                request("POST","/api/auth/logout",new JSONObject().put("device_id",deviceId),token);
                confirmed=true;
            }
        }finally{auth.signOut();}
        return confirmed?"Đã đăng xuất local và Inventory xác nhận.":"Đã đăng xuất local; chưa có xác nhận Inventory.";
    }
    private static final class SafeError extends Exception{SafeError(String m){super(m);}}
    private static JSONObject request(String method,String path,JSONObject data,String bearer)throws Exception{
        if(!Arrays.asList("/api/auth/login","/api/auth/logout","/api/auth/me").contains(path))throw new SafeError("Endpoint ngoài phạm vi QA.");
        HttpURLConnection c=(HttpURLConnection)new URL(ORIGIN+path).openConnection();
        c.setInstanceFollowRedirects(false);c.setConnectTimeout(8000);c.setReadTimeout(10000);c.setRequestMethod(method);
        c.setRequestProperty("Accept","application/json");c.setUseCaches(false);
        if(bearer!=null&&!bearer.isEmpty())c.setRequestProperty("Authorization","Bearer "+bearer);
        try{
            if(data!=null){byte[] bytes=data.toString().getBytes(StandardCharsets.UTF_8);c.setDoOutput(true);c.setRequestProperty("Content-Type","application/json");c.setFixedLengthStreamingMode(bytes.length);try(OutputStream out=c.getOutputStream()){out.write(bytes);}finally{Arrays.fill(bytes,(byte)0);}}
            int status=c.getResponseCode();
            if(status<200||status>=300)throw new SafeError("Inventory HTTP "+status+(status==409?" — không thay thế phiên PDA khác.":""));
            try(InputStream in=c.getInputStream();ByteArrayOutputStream out=new ByteArrayOutputStream()){
                byte[] buffer=new byte[2048];int n;while((n=in.read(buffer))!=-1){if(out.size()+n>65536)throw new SafeError("Phản hồi vượt giới hạn.");out.write(buffer,0,n);}
                return new JSONObject(new String(out.toByteArray(),StandardCharsets.UTF_8));
            }
        }finally{c.disconnect();}
    }
    @Override public void onDestroy(){super.onDestroy();io.shutdown();}
}
