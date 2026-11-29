package io.github.fenghanyue.listening;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 页面用到的几件原生小事，现成插件里没有的都放这里：
 * - 拔耳机 / 蓝牙耳机断开时通知页面暂停（系统广播 ACTION_AUDIO_BECOMING_NOISY）
 * - 查询、打开"允许在后台运行"（电池优化）设置：国产系统锁屏后最爱杀后台
 * - 用系统浏览器打开链接（下载新版 APK）
 * - 桌面挂件（PlayerWidget）：页面报来要显示的东西，挂件上的键转给页面（事件 widgetCommand）
 * - 本地音频 SAF 零复制播放桥（LocalAudioBridge）：系统文件/文件夹持久化选择、扫描、元数据解析与 Range 流注册
 */
@CapacitorPlugin(name = "AppShell")
public class AppShellPlugin extends Plugin {

    // 当前这个 App 界面里的插件实例：挂件靠它判断 App 开没开、把按键转给页面。每次打开 App 新建一个，关掉时清空
    private static volatile AppShellPlugin active;

    private BroadcastReceiver noisyReceiver;
    private ExecutorService ioExecutor;

    @Override
    public void load() {
        ioExecutor = Executors.newSingleThreadExecutor();
        noisyReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                    notifyListeners("audioBecomingNoisy", new JSObject());
                }
            }
        };
        // 系统广播，不需要别的 App 发进来，NOT_EXPORTED 就够（Android 14 起动态注册必须二选一）
        ContextCompat.registerReceiver(
            getContext(),
            noisyReceiver,
            new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
            ContextCompat.RECEIVER_NOT_EXPORTED
        );
        active = this;
        // 挂件上的键从"打开 App"换成直接控制
        PlayerWidget.renderAll(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        if (noisyReceiver != null) {
            try {
                getContext().unregisterReceiver(noisyReceiver);
            } catch (IllegalArgumentException ignored) {
                // 已经注销过
            }
            noisyReceiver = null;
        }
        if (ioExecutor != null) {
            ioExecutor.shutdownNow();
            ioExecutor = null;
        }
        if (active == this) {
            active = null;
            LocalAudioBridge.clearStreams();
            // App 关了：挂件改回"按了打开 App"，播放键显示成播放
            PlayerWidget.renderAll(getContext());
        }
    }

    static boolean isActive() {
        return active != null;
    }

    /** 挂件上的键：App 开着就交给页面，返回 true；App 没开返回 false */
    static boolean deliverWidgetCommand(String command) {
        AppShellPlugin plugin = active;
        if (plugin == null) return false;
        plugin.sendWidgetCommand(command);
        return true;
    }

    // 页面还没开始听（刚打开 App、页面还在加载）也不丢：先存着，页面一开始听就给它
    private void sendWidgetCommand(String command) {
        JSObject data = new JSObject();
        data.put("command", command);
        notifyListeners("widgetCommand", data, true);
    }

    /**
     * App 没开时按挂件上的键，打开 App 用的 Intent 里带着这个键，页面起来以后执行。Capacitor 在 App 启动
     * （和开着时又被打开）时会把 Intent 交到这里。从最近任务里重新打开时系统会重放当初那个 Intent，不能再执行一遍
     */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (intent == null || !PlayerWidget.ACTION_COMMAND.equals(intent.getAction())) return;
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        String command = intent.getStringExtra(PlayerWidget.EXTRA_COMMAND);
        intent.removeExtra(PlayerWidget.EXTRA_COMMAND);
        if (command != null) sendWidgetCommand(command);
    }

    /** 页面报来挂件要显示的东西：{ hasTrack, title, artist, album, playing, mode, lang }（lang 是 App 里选的语言 "zh" / "en"） */
    @PluginMethod
    public void updateWidget(PluginCall call) {
        PlayerWidget.saveState(
            getContext(),
            Boolean.TRUE.equals(call.getBoolean("hasTrack", false)),
            call.getString("title", ""),
            call.getString("artist", ""),
            call.getString("album", ""),
            Boolean.TRUE.equals(call.getBoolean("playing", false)),
            call.getInt("mode", 0),
            call.getString("lang", "")
        );
        call.resolve();
    }

    /** { ignoring: boolean }：是否已经放行"不受电池优化限制"（Android 6 以下没有这个限制，按已放行算） */
    @PluginMethod
    public void getBatteryOptimization(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ignoring", isIgnoringBatteryOptimizations());
        call.resolve(ret);
    }

    /**
     * 打开电池相关设置。target 为 "auto"（默认）时：还没放行就弹系统的"允许在后台运行"对话框，一步到位；
     * 已经放行了就打开应用详情页——小米的"省电策略"、华为的"应用启动管理"这类厂商开关都在那儿。
     * 有的系统把某个入口拦了，就按顺序试下一个。
     */
    @PluginMethod
    public void openBatterySettings(PluginCall call) {
        String pkg = getContext().getPackageName();
        String target = call.getString("target", "auto");
        boolean wantDialog = "dialog".equals(target) || ("auto".equals(target) && !isIgnoringBatteryOptimizations());

        Intent dialog = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + pkg));
        Intent details = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + pkg));
        Intent list = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
        Intent[] candidates = wantDialog ? new Intent[] { dialog, details, list } : new Intent[] { details, list };

        for (Intent intent : candidates) {
            try {
                getActivity().startActivity(intent);
                call.resolve();
                return;
            } catch (ActivityNotFoundException | SecurityException e) {
                // 这个入口被系统拦了，试下一个
            }
        }
        call.reject("打不开系统设置");
    }

    /** 用系统浏览器打开 http(s) 链接 */
    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
            call.reject("只支持 http(s) 链接");
            return;
        }
        try {
            getActivity().startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("没有能打开链接的应用");
        }
    }

    // ====================== 本地音频 SAF 零复制桥接 ======================

    /** 打开系统 SAF 多选文件选择器，支持音频与同名 .lrc，自动持久化读权限并在后台线程解析标签与封面 */
    @PluginMethod
    public void pickLocalFiles(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        try {
            startActivityForResult(call, intent, "onLocalFilesPicked");
        } catch (ActivityNotFoundException e) {
            call.reject("没有可用的系统文件选择器");
        }
    }

    @ActivityCallback
    private void onLocalFilesPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject ret = new JSObject();
            ret.put("canceled", true);
            call.resolve(ret);
            return;
        }
        Intent data = result.getData();
        List<Uri> uris = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }
        if (uris.isEmpty()) {
            JSObject ret = new JSObject();
            ret.put("canceled", true);
            call.resolve(ret);
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("上下文不可用");
            return;
        }
        for (Uri u : uris) {
            takePersistableReadPermission(u, data);
        }
        final Context appCtx = ctx.getApplicationContext();
        runOnIo(call, () -> {
            JSObject out = LocalAudioBridge.inspectPickedDocuments(appCtx, uris);
            out.put("canceled", false);
            call.resolve(out);
        });
    }

    /** 打开系统 SAF 目录选择器，持久化目录读权限并后台递归扫描音频和同目录同名 .lrc */
    @PluginMethod
    public void pickLocalFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION |
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION |
            Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
        );
        try {
            startActivityForResult(call, intent, "onLocalFolderPicked");
        } catch (ActivityNotFoundException e) {
            call.reject("没有可用的系统目录选择器");
        }
    }

    @ActivityCallback
    private void onLocalFolderPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject ret = new JSObject();
            ret.put("canceled", true);
            call.resolve(ret);
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("上下文不可用");
            return;
        }
        Intent data = result.getData();
        final Uri treeUri = data.getData();
        takePersistableReadPermission(treeUri, data);
        final Context appCtx = ctx.getApplicationContext();
        runOnIo(call, () -> {
            JSObject scanned = LocalAudioBridge.scanTreeUri(appCtx, treeUri);
            JSObject folder = new JSObject();
            folder.put("treeUri", treeUri.toString());
            folder.put("name", scanned.getString("folderName", "Music"));
            JSObject out = new JSObject();
            out.put("canceled", false);
            out.put("folder", folder);
            Object tracks = scanned.opt("tracks");
            out.put("tracks", tracks != null ? tracks : new JSArray());
            call.resolve(out);
        });
    }

    /** 为单首本地音频手动选择 .lrc 歌词文件 */
    @PluginMethod
    public void pickLocalLrc(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(call, intent, "onLocalLrcPicked");
        } catch (ActivityNotFoundException e) {
            call.reject("没有可用的系统文件选择器");
        }
    }

    @ActivityCallback
    private void onLocalLrcPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject ret = new JSObject();
            ret.put("canceled", true);
            call.resolve(ret);
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("上下文不可用");
            return;
        }
        final Uri lrcUri = result.getData().getData();
        final Context appCtx = ctx.getApplicationContext();
        runOnIo(call, () -> {
            JSObject out = LocalAudioBridge.readSingleLrcDocument(appCtx, lrcUri);
            out.put("canceled", false);
            call.resolve(out);
        });
    }

    /** 重新扫描已持久化的 SAF 目录，检查权限并返回最新音频清单 */
    @PluginMethod
    public void scanLocalFolder(PluginCall call) {
        String treeUriStr = call.getString("treeUri", "");
        if (treeUriStr == null || treeUriStr.isEmpty()) {
            call.reject("缺少 treeUri");
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("上下文不可用");
            return;
        }
        final Uri treeUri = Uri.parse(treeUriStr);
        final Context appCtx = ctx.getApplicationContext();
        runOnIo(call, () -> {
            if (!LocalAudioBridge.canAccessTree(appCtx, treeUri)) {
                JSObject denied = new JSObject();
                denied.put("permissionDenied", true);
                denied.put("tracks", new JSArray());
                call.resolve(denied);
                return;
            }
            call.resolve(LocalAudioBridge.scanTreeUri(appCtx, treeUri));
        });
    }

    /** 播放前校验 SAF URI 可读性并注册零复制同源流地址（/__local_audio__/<localId>） */
    @PluginMethod
    public void prepareLocalStream(PluginCall call) {
        String localId = call.getString("localId", "");
        String contentUriStr = call.getString("contentUri", "");
        String mimeType = call.getString("mimeType", "");
        String fileName = call.getString("fileName", "");
        if (localId == null || localId.isEmpty() || contentUriStr == null || contentUriStr.isEmpty()) {
            JSObject missing = new JSObject();
            missing.put("status", "missing");
            call.resolve(missing);
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("上下文不可用");
            return;
        }
        final Uri uri = Uri.parse(contentUriStr);
        final String resolvedMime = (mimeType != null && !mimeType.isEmpty())
            ? mimeType
            : (fileName != null && !fileName.isEmpty() ? LocalAudioBridge.mimeTypeForAudio(fileName, "") : "");
        final Context appCtx = ctx.getApplicationContext();
        runOnIo(call, () -> {
            String status = LocalAudioBridge.checkUriAccess(appCtx, uri);
            JSObject out = new JSObject();
            out.put("status", status);
            if ("ok".equals(status)) {
                String streamUrl = LocalAudioBridge.registerStream(localId, uri, resolvedMime);
                out.put("streamUrl", streamUrl);
            }
            call.resolve(out);
        });
    }

    /** 检查已保存的 SAF 文件夹与独立文件是否仍具备可读权限 */
    @PluginMethod
    public void checkLocalPermissions(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            JSObject out = new JSObject();
            out.put("needsPermission", false);
            call.resolve(out);
            return;
        }
        final List<String> treeUris = jsArrayToStrings(call.getArray("treeUris"));
        final List<String> fileUris = jsArrayToStrings(call.getArray("fileUris"));
        final Context appCtx = ctx.getApplicationContext();
        runOnIo(call, () -> {
            boolean needsTree = LocalAudioBridge.checkTreesPermissionNeeded(appCtx, treeUris);
            boolean needsFile = LocalAudioBridge.checkFilesPermissionNeeded(appCtx, fileUris);
            JSObject out = new JSObject();
            out.put("needsPermission", needsTree || needsFile);
            out.put("needsTreePermission", needsTree);
            out.put("needsFilePermission", needsFile);
            call.resolve(out);
        });
    }

    /** 移出单条或清空本地音频时注销已注册的流句柄 */
    @PluginMethod
    public void releaseLocalStreams(PluginCall call) {
        if (Boolean.TRUE.equals(call.getBoolean("clearAll", false))) {
            LocalAudioBridge.clearStreams();
        } else {
            LocalAudioBridge.unregisterStreams(jsArrayToStrings(call.getArray("localIds")));
        }
        call.resolve();
    }

    private void takePersistableReadPermission(Uri uri, Intent data) {
        if (uri == null) return;
        int flags = data != null ? (data.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) : Intent.FLAG_GRANT_READ_URI_PERMISSION;
        if (flags == 0) flags = Intent.FLAG_GRANT_READ_URI_PERMISSION;
        try {
            getContext().getContentResolver().takePersistableUriPermission(uri, flags);
        } catch (SecurityException ignored) {
            // 部分第三方文件管理器不支持持久授权，保留当前会话可读
        }
    }

    private void runOnIo(PluginCall call, Runnable task) {
        ExecutorService exec = ioExecutor;
        if (exec == null || exec.isShutdown()) {
            call.reject("插件已销毁");
            return;
        }
        exec.execute(() -> {
            try {
                task.run();
            } catch (Exception e) {
                call.reject("本地音频操作失败: " + e.getMessage());
            }
        });
    }

    private static List<String> jsArrayToStrings(JSArray arr) {
        List<String> list = new ArrayList<>();
        if (arr == null) return list;
        for (int i = 0; i < arr.length(); i++) {
            String s = arr.optString(i, "");
            if (s != null && !s.isEmpty()) list.add(s);
        }
        return list;
    }

    private boolean isIgnoringBatteryOptimizations() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }
}
