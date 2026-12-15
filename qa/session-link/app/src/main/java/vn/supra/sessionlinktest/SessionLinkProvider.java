package vn.supra.sessionlinktest;

import android.content.*;
import android.database.Cursor;
import android.net.Uri;
import android.os.Binder;
import android.os.Bundle;

/** Explicit, mutually certificate-pinned IPC; no public credential endpoint. */
public final class SessionLinkProvider extends ContentProvider {
    @Override public boolean onCreate(){return true;}
    @Override public Bundle call(String method,String arg,Bundle extras){
        Context c=getContext();
        if(c==null||!QaLink.LAUNCHER.equals(getCallingPackage())||!QaLink.trustedLauncher(c))throw new SecurityException("Launcher identity not trusted");
        int uid=Binder.getCallingUid();
        try{if(c.getPackageManager().getPackageInfo(QaLink.LAUNCHER,0).applicationInfo.uid!=uid)throw new SecurityException("Launcher UID mismatch");}
        catch(android.content.pm.PackageManager.NameNotFoundException e){throw new SecurityException("Launcher missing");}
        long identity=Binder.clearCallingIdentity();
        try{
            if("state".equals(method))return QaLink.state(c);
            if("start".equals(method))return QaLink.start(c,extras);
            if("end".equals(method))return QaLink.end(c,extras);
            throw new SecurityException("Unsupported operation");
        }finally{Binder.restoreCallingIdentity(identity);}
    }
    @Override public Cursor query(Uri u,String[] p,String s,String[] a,String o){throw new SecurityException();}
    @Override public String getType(Uri u){return null;}
    @Override public Uri insert(Uri u,ContentValues v){throw new SecurityException();}
    @Override public int update(Uri u,ContentValues v,String s,String[] a){throw new SecurityException();}
    @Override public int delete(Uri u,String s,String[] a){throw new SecurityException();}
}
