package com.zjr.baoxiao;

import com.getcapacitor.BridgeActivity;
import android.webkit.WebView;
import android.webkit.ValueCallback;

public class MainActivity extends BridgeActivity {
    @Override
    public void onBackPressed() {
        WebView wv = (getBridge() != null) ? getBridge().getWebView() : null;
        if (wv == null) {
            MainActivity.this.finishAffinity();
            return;
        }
        wv.evaluateJavascript(
            "(function(){try{return window.__handleBack?String(window.__handleBack()):'false'}catch(e){return 'false'}})()",
            new ValueCallback<String>() {
                @Override
                public void onReceiveValue(String value) {
                    boolean handled = value != null && value.contains("true");
                    if (!handled) {
                        MainActivity.this.finishAffinity();
                    }
                }
            });
    }
}