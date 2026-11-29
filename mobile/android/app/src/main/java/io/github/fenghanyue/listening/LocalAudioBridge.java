package io.github.fenghanyue.listening;

import android.content.ContentResolver;
import android.content.Context;
import android.content.UriPermission;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.Charset;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 安卓原生 SAF 本地音频零复制播放桥：
 * 1. 通过 WebViewClient.shouldInterceptRequest 拦截同源 https://localhost/__local_audio__/<id>，
 *    直接基于 ContentResolver + FileChannel.position() 提供标准 HTTP Range (206 Partial Content) 流式读取，
 *    零复制、零明文 HTTP、不走混杂内容，大体积 FLAC/M4A/WAV 拖拽进度秒响应。
 * 2. 提供 SAF 文件夹递归扫描（DocumentsContract，无额外依赖）、MediaMetadataRetriever 元数据与封面抽取、
 *    以及同目录同名 .lrc 多编码（UTF-8 / BOM / UTF-16 / GB18030）自动配对。
 */
public final class LocalAudioBridge {

    static final String AUDIO_PATH_PREFIX = "/__local_audio__/";
    private static final int MAX_SCAN_DEPTH = 4;
    private static final int MAX_SCAN_FILES = 500;
    private static final int MAX_LRC_BYTES = 512 * 1024;
    private static final int MAX_COVER_EDGE_PX = 512;
    private static final int MAX_COVER_RAW_BYTES = 128 * 1024;
    private static final Pattern FILENAME_SPLIT = Pattern.compile("^(.+?)\\s+[-–—]\\s+(.+)$");

    private static final Set<String> AUDIO_EXTS = new HashSet<>(
        Arrays.asList("mp3", "flac", "m4a", "aac", "wav", "ogg", "opus", "webm")
    );

    private static final Map<String, RegisteredAudio> STREAMS = new ConcurrentHashMap<>();

    private LocalAudioBridge() {}

    static final class RegisteredAudio {
        final Uri uri;
        final String mimeType;

        RegisteredAudio(Uri uri, String mimeType) {
            this.uri = uri;
            this.mimeType = mimeType;
        }
    }

    static final class RangeSpec {
        final boolean valid;
        final boolean partial;
        final long start;
        final long end;
        final long totalSize;

        RangeSpec(boolean valid, boolean partial, long start, long end, long totalSize) {
            this.valid = valid;
            this.partial = partial;
            this.start = start;
            this.end = end;
            this.totalSize = totalSize;
        }

        long length() {
            if (!valid || totalSize <= 0 || end < start) return 0;
            return end - start + 1;
        }
    }

    static final class FilenameMeta {
        final String title;
        final String artist;

        FilenameMeta(String title, String artist) {
            this.title = title;
            this.artist = artist;
        }
    }

    private static final class DocEntry {
        final Uri uri;
        final String name;
        final String mimeType;
        final long size;
        final long lastModified;
        final String relDir;
        final String relPath;

        DocEntry(Uri uri, String name, String mimeType, long size, long lastModified, String relDir, String relPath) {
            this.uri = uri;
            this.name = name;
            this.mimeType = mimeType;
            this.size = size;
            this.lastModified = lastModified;
            this.relDir = relDir;
            this.relPath = relPath;
        }
    }

    /** 仅允许通过插件注册的 localId 暴露给 WebView，不接受 URL 里透传任意路径或 content:// URI */
    public static String registerStream(String localId, Uri contentUri, String mimeType) {
        if (localId == null || localId.isEmpty() || contentUri == null) return null;
        String safeMime = (mimeType != null && !mimeType.isEmpty()) ? mimeType : "application/octet-stream";
        STREAMS.put(localId, new RegisteredAudio(contentUri, safeMime));
        return AUDIO_PATH_PREFIX + Uri.encode(localId);
    }

    public static void unregisterStreams(Collection<String> localIds) {
        if (localIds == null) return;
        for (String id : localIds) {
            if (id != null) STREAMS.remove(id);
        }
    }

    public static void clearStreams() {
        STREAMS.clear();
    }

    /** 在 MainActivity 的 BridgeWebViewClient.shouldInterceptRequest 中优先调用 */
    public static WebResourceResponse interceptRequest(Context context, WebResourceRequest request) {
        if (context == null || request == null || request.getUrl() == null) return null;
        Uri url = request.getUrl();
        String scheme = url.getScheme();
        String host = url.getHost();
        String encodedPath = url.getEncodedPath();
        boolean validScheme = "https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme);
        if (!validScheme || host == null || !"localhost".equalsIgnoreCase(host) || url.getPort() != -1
            || encodedPath == null || !encodedPath.startsWith(AUDIO_PATH_PREFIX)) {
            return null;
        }

        String method = request.getMethod();
        boolean isHead = "HEAD".equalsIgnoreCase(method);
        if (!isHead && !"GET".equalsIgnoreCase(method)) {
            return emptyResponse(405, "Method Not Allowed", null);
        }

        String encodedId = encodedPath.substring(AUDIO_PATH_PREFIX.length());
        String localId = Uri.decode(encodedId);
        RegisteredAudio entry = localId != null ? STREAMS.get(localId) : null;
        if (entry == null) {
            return emptyResponse(404, "Not Found", null);
        }

        ContentResolver resolver = context.getContentResolver();
        AssetFileDescriptor afd = null;
        try {
            afd = resolver.openAssetFileDescriptor(entry.uri, "r");
            if (afd == null) {
                return emptyResponse(404, "Not Found", null);
            }
            long totalSize = resolveAssetSize(context, entry.uri, afd);
            String rangeHeader = findHeaderIgnoreCase(request.getRequestHeaders(), "Range");
            RangeSpec range = totalSize < 0
                ? new RangeSpec(true, false, 0, -1, -1)
                : parseRangeHeader(rangeHeader, totalSize);

            if (!range.valid) {
                closeQuietly(afd);
                Map<String, String> headers = new HashMap<>();
                headers.put("Accept-Ranges", "bytes");
                headers.put("Content-Range", "bytes */" + Math.max(0L, totalSize));
                headers.put("Content-Length", "0");
                headers.put("Cache-Control", "no-store");
                return emptyResponse(416, "Range Not Satisfiable", headers);
            }

            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            if (totalSize >= 0) {
                headers.put("Accept-Ranges", "bytes");
                headers.put("Content-Length", String.valueOf(range.length()));
            }
            int statusCode = range.partial ? 206 : 200;
            String reason = range.partial ? "Partial Content" : "OK";
            if (range.partial) {
                headers.put("Content-Range", "bytes " + range.start + "-" + range.end + "/" + range.totalSize);
            }

            String mime = entry.mimeType;
            if (mime == null || mime.isEmpty() || "application/octet-stream".equalsIgnoreCase(mime)) {
                String resolved = resolver.getType(entry.uri);
                if (resolved != null && !resolved.isEmpty()) mime = resolved;
            }
            if (mime == null || mime.isEmpty()) mime = "audio/mpeg";

            if (isHead || totalSize == 0) {
                closeQuietly(afd);
                return new WebResourceResponse(mime, null, statusCode, reason, headers, new ByteArrayInputStream(new byte[0]));
            }

            long baseOffset = Math.max(0L, afd.getStartOffset());
            FileInputStream fis = afd.createInputStream();
            // createInputStream() 接管了底层 ParcelFileDescriptor 的关闭权；此后再失败只关 fis
            afd = null;
            try {
                if (range.start > 0) {
                    seekStream(fis, baseOffset, range.start);
                }
                InputStream body = (totalSize > 0) ? new BoundedInputStream(fis, range.length()) : fis;
                return new WebResourceResponse(mime, null, statusCode, reason, headers, body);
            } catch (IOException e) {
                closeQuietly(fis);
                return emptyResponse(500, "Internal Server Error", null);
            }
        } catch (SecurityException e) {
            closeQuietly(afd);
            return emptyResponse(403, "Forbidden", null);
        } catch (FileNotFoundException e) {
            closeQuietly(afd);
            return emptyResponse(404, "Not Found", null);
        } catch (Exception e) {
            closeQuietly(afd);
            return emptyResponse(500, "Internal Server Error", null);
        }
    }

    /** 校验某个 content:// URI 当前是否可读，区分 ok / permission-needed / missing */
    public static String checkUriAccess(Context context, Uri uri) {
        if (context == null || uri == null) return "missing";
        try (AssetFileDescriptor afd = context.getContentResolver().openAssetFileDescriptor(uri, "r")) {
            return afd != null ? "ok" : "missing";
        } catch (SecurityException e) {
            return "permission-needed";
        } catch (Exception e) {
            return "missing";
        }
    }

    /** 批量检查已持久化的文件夹与独立文件是否仍具备可读权限 */
    public static boolean checkAnyPermissionNeeded(Context context, List<String> treeUris, List<String> fileUris) {
        return checkTreesPermissionNeeded(context, treeUris) || checkFilesPermissionNeeded(context, fileUris);
    }

    public static boolean checkTreesPermissionNeeded(Context context, List<String> treeUris) {
        if (context == null || treeUris == null || treeUris.isEmpty()) return false;
        Set<String> grantedUris = getGrantedReadUris(context);
        for (String s : treeUris) {
            if (s == null || s.isEmpty()) continue;
            if (grantedUris.contains(s)) continue;
            if (!canQueryTree(context, Uri.parse(s))) return true;
        }
        return false;
    }

    public static boolean checkFilesPermissionNeeded(Context context, List<String> fileUris) {
        if (context == null || fileUris == null || fileUris.isEmpty()) return false;
        Set<String> grantedUris = getGrantedReadUris(context);
        for (String s : fileUris) {
            if (s == null || s.isEmpty()) continue;
            if (grantedUris.contains(s)) continue;
            if ("permission-needed".equals(checkUriAccess(context, Uri.parse(s)))) {
                return true;
            }
        }
        return false;
    }

    private static Set<String> getGrantedReadUris(Context context) {
        Set<String> grantedUris = new HashSet<>();
        try {
            for (UriPermission perm : context.getContentResolver().getPersistedUriPermissions()) {
                if (perm.isReadPermission() && perm.getUri() != null) {
                    grantedUris.add(perm.getUri().toString());
                }
            }
        } catch (Exception ignored) {}
        return grantedUris;
    }

    /** 检查是否已获得指定 treeUri 的持久读权限 */
    public static boolean hasTreeReadPermission(Context context, Uri treeUri) {
        if (context == null || treeUri == null) return false;
        String target = treeUri.toString();
        try {
            for (UriPermission perm : context.getContentResolver().getPersistedUriPermissions()) {
                if (perm.isReadPermission() && perm.getUri() != null && target.equals(perm.getUri().toString())) {
                    return true;
                }
            }
        } catch (Exception ignored) {}
        return false;
    }

    /** 检查是否可读取目录（持久权限或当前会话临时授权均可） */
    public static boolean canAccessTree(Context context, Uri treeUri) {
        if (context == null || treeUri == null) return false;
        if (hasTreeReadPermission(context, treeUri)) return true;
        return canQueryTree(context, treeUri);
    }

    private static boolean canQueryTree(Context context, Uri treeUri) {
        if (context == null || treeUri == null) return false;
        try {
            String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
            Uri rootUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootDocId);
            try (Cursor c = context.getContentResolver().query(
                rootUri,
                new String[] { DocumentsContract.Document.COLUMN_DOCUMENT_ID },
                null,
                null,
                null
            )) {
                return c != null;
            }
        } catch (Exception e) {
            return false;
        }
    }

    /** 解析多选文件列表（ACTION_OPEN_DOCUMENT 返回的 URI 集合），返回 { tracks, lrcFiles } */
    public static JSObject inspectPickedDocuments(Context context, List<Uri> uris) {
        List<DocEntry> audioEntries = new ArrayList<>();
        List<DocEntry> lrcEntries = new ArrayList<>();
        Map<String, DocEntry> lrcByStem = new HashMap<>();

        for (Uri uri : uris) {
            DocEntry doc = querySingleDocument(context, uri);
            if (doc == null) continue;
            if (isLrcFile(doc.name)) {
                lrcEntries.add(doc);
                String stem = fileBaseKey(doc.name);
                if (!stem.isEmpty()) lrcByStem.put(stem, doc);
            } else if (isSupportedAudio(doc.name, doc.mimeType)) {
                audioEntries.add(doc);
            }
        }

        JSArray tracks = new JSArray();
        Set<String> pairedStems = new HashSet<>();
        for (DocEntry audio : audioEntries) {
            String stem = fileBaseKey(audio.name);
            DocEntry matchedLrc = !stem.isEmpty() ? lrcByStem.get(stem) : null;
            if (matchedLrc != null) pairedStems.add(stem);
            tracks.put(buildTrackObject(context, audio, matchedLrc));
        }

        JSArray standaloneLrcs = new JSArray();
        for (DocEntry lrcDoc : lrcEntries) {
            if (audioEntries.isEmpty() || !pairedStems.contains(fileBaseKey(lrcDoc.name))) {
                String text = readLrcUri(context, lrcDoc.uri);
                if (text != null && !text.trim().isEmpty()) {
                    JSObject item = new JSObject();
                    item.put("name", lrcDoc.name);
                    item.put("lrc", text);
                    standaloneLrcs.put(item);
                }
            }
        }

        JSObject out = new JSObject();
        out.put("tracks", tracks);
        out.put("lrcFiles", standaloneLrcs);
        return out;
    }

    /** 递归扫描 SAF 文件夹（最大深度 4、最多 500 首），自动匹配同目录同名 .lrc */
    public static JSObject scanTreeUri(Context context, Uri treeUri) {
        JSObject out = new JSObject();
        if (context == null || treeUri == null) {
            out.put("permissionDenied", true);
            out.put("tracks", new JSArray());
            return out;
        }
        try {
            String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
            String folderName = queryTreeDisplayName(context, treeUri, rootDocId);
            List<DocEntry> audioEntries = new ArrayList<>();
            Map<String, DocEntry> lrcByDirAndStem = new HashMap<>();
            walkTree(context, treeUri, rootDocId, "", 0, audioEntries, lrcByDirAndStem);

            JSArray tracks = new JSArray();
            for (DocEntry audio : audioEntries) {
                String key = audio.relDir + "::" + fileBaseKey(audio.name);
                DocEntry lrcDoc = lrcByDirAndStem.get(key);
                tracks.put(buildTrackObject(context, audio, lrcDoc));
            }
            out.put("permissionDenied", false);
            out.put("folderName", folderName);
            out.put("tracks", tracks);
            return out;
        } catch (SecurityException e) {
            out.put("permissionDenied", true);
            out.put("tracks", new JSArray());
            return out;
        } catch (Exception e) {
            out.put("permissionDenied", false);
            out.put("tracks", new JSArray());
            return out;
        }
    }

    /** 读取单个 .lrc 文件内容（手动补导歌词） */
    public static JSObject readSingleLrcDocument(Context context, Uri uri) {
        DocEntry doc = querySingleDocument(context, uri);
        String name = doc != null ? doc.name : "lyrics.lrc";
        String text = readLrcUri(context, uri);
        JSObject out = new JSObject();
        out.put("name", name);
        out.put("lrc", text != null ? text : "");
        return out;
    }

    private static void walkTree(
        Context context,
        Uri treeUri,
        String parentDocId,
        String relDir,
        int depth,
        List<DocEntry> audioOut,
        Map<String, DocEntry> lrcOut
    ) {
        if (depth > MAX_SCAN_DEPTH || audioOut.size() >= MAX_SCAN_FILES) return;
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] projection = new String[] {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        };
        List<String[]> subDirs = new ArrayList<>();
        try (Cursor c = context.getContentResolver().query(childrenUri, projection, null, null, null)) {
            if (c == null) return;
            int idxId = c.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
            int idxName = c.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
            int idxMime = c.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE);
            int idxSize = c.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE);
            int idxMod = c.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED);
            while (c.moveToNext()) {
                String docId = idxId >= 0 ? c.getString(idxId) : null;
                String name = idxName >= 0 ? c.getString(idxName) : null;
                String mime = idxMime >= 0 ? c.getString(idxMime) : "";
                long size = (idxSize >= 0 && !c.isNull(idxSize)) ? c.getLong(idxSize) : 0L;
                long mod = (idxMod >= 0 && !c.isNull(idxMod)) ? c.getLong(idxMod) : 0L;
                if (docId == null || name == null || name.isEmpty()) continue;

                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    if (audioOut.size() < MAX_SCAN_FILES) {
                        String nextRel = relDir.isEmpty() ? name : relDir + "/" + name;
                        subDirs.add(new String[] { docId, nextRel });
                    }
                } else {
                    Uri childUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                    String relPath = relDir.isEmpty() ? name : relDir + "/" + name;
                    if (isLrcFile(name)) {
                        lrcOut.put(relDir + "::" + fileBaseKey(name), new DocEntry(childUri, name, mime, size, mod, relDir, relPath));
                    } else if (audioOut.size() < MAX_SCAN_FILES && isSupportedAudio(name, mime)) {
                        audioOut.add(new DocEntry(childUri, name, mime, size, mod, relDir, relPath));
                    }
                }
            }
        }
        for (String[] dir : subDirs) {
            if (audioOut.size() >= MAX_SCAN_FILES) break;
            walkTree(context, treeUri, dir[0], dir[1], depth + 1, audioOut, lrcOut);
        }
    }

    private static String queryTreeDisplayName(Context context, Uri treeUri, String rootDocId) {
        try {
            Uri rootUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootDocId);
            try (Cursor c = context.getContentResolver().query(
                rootUri,
                new String[] { DocumentsContract.Document.COLUMN_DISPLAY_NAME },
                null,
                null,
                null
            )) {
                if (c != null && c.moveToFirst() && !c.isNull(0)) {
                    String n = c.getString(0);
                    if (n != null && !n.trim().isEmpty()) return n.trim();
                }
            }
        } catch (Exception ignored) {}
        String seg = treeUri.getLastPathSegment();
        if (seg != null && seg.contains(":")) {
            seg = seg.substring(seg.lastIndexOf(':') + 1);
        }
        if (seg != null && seg.contains("/")) {
            seg = seg.substring(seg.lastIndexOf('/') + 1);
        }
        return (seg != null && !seg.isEmpty()) ? seg : "Music";
    }

    private static DocEntry querySingleDocument(Context context, Uri uri) {
        if (context == null || uri == null) return null;
        String name = null;
        long size = 0L;
        long lastModified = 0L;
        String mime = "";
        ContentResolver resolver = context.getContentResolver();
        try {
            String t = resolver.getType(uri);
            if (t != null) mime = t;
        } catch (Exception ignored) {}
        try (Cursor c = resolver.query(uri, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idxName = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int idxSize = c.getColumnIndex(OpenableColumns.SIZE);
                int idxMod = c.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED);
                if (idxName >= 0 && !c.isNull(idxName)) name = c.getString(idxName);
                if (idxSize >= 0 && !c.isNull(idxSize)) size = c.getLong(idxSize);
                if (idxMod >= 0 && !c.isNull(idxMod)) lastModified = c.getLong(idxMod);
            }
        } catch (Exception ignored) {}
        if (name == null || name.isEmpty()) {
            String last = uri.getLastPathSegment();
            if (last != null) {
                int slash = last.lastIndexOf('/');
                name = slash >= 0 ? last.substring(slash + 1) : last;
            } else {
                name = "audio";
            }
        }
        return new DocEntry(uri, name, mime, size, lastModified, "", name);
    }

    private static JSObject buildTrackObject(Context context, DocEntry doc, DocEntry lrcDoc) {
        String title = "";
        String artist = "";
        String album = "";
        double duration = 0;
        String coverBase64 = null;
        String coverMime = null;

        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        try {
            retriever.setDataSource(context, doc.uri);
            String rTitle = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE);
            String rArtist = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST);
            if (rArtist == null || rArtist.trim().isEmpty()) {
                rArtist = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUMARTIST);
            }
            String rAlbum = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM);
            String rDur = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);

            if (rTitle != null && !rTitle.trim().isEmpty()) title = rTitle.trim();
            if (rArtist != null && !rArtist.trim().isEmpty()) artist = rArtist.trim();
            if (rAlbum != null && !rAlbum.trim().isEmpty()) album = rAlbum.trim();
            if (rDur != null && !rDur.trim().isEmpty()) {
                try {
                    long ms = Long.parseLong(rDur.trim());
                    if (ms > 0) duration = ms / 1000.0;
                } catch (NumberFormatException ignored) {}
            }

            byte[] pic = retriever.getEmbeddedPicture();
            if (pic != null && pic.length > 0) {
                byte[] normalized = compressCoverIfNeeded(pic);
                if (normalized != null && normalized.length > 0) {
                    coverBase64 = Base64.encodeToString(normalized, Base64.NO_WRAP);
                    coverMime = detectImageMime(normalized);
                }
            }
        } catch (Exception ignored) {
            // 部分特殊编码或损坏标签文件走文件名兜底，不阻断导入
        } finally {
            try {
                retriever.release();
            } catch (Exception ignored) {}
        }

        FilenameMeta fallback = parseFilenameMeta(doc.name);
        if (title.isEmpty()) title = fallback.title;
        if (artist.isEmpty() && !fallback.artist.isEmpty()) artist = fallback.artist;

        String lrc = null;
        if (lrcDoc != null) {
            String decoded = readLrcUri(context, lrcDoc.uri);
            if (decoded != null && !decoded.trim().isEmpty()) lrc = decoded;
        }

        JSObject item = new JSObject();
        item.put("contentUri", doc.uri.toString());
        item.put("fileName", doc.name);
        item.put("relPath", doc.relPath);
        item.put("fileSize", doc.size);
        item.put("lastModified", doc.lastModified);
        item.put("mimeType", mimeTypeForAudio(doc.name, doc.mimeType));
        item.put("title", title);
        item.put("artist", artist);
        item.put("album", album);
        item.put("duration", duration);
        if (lrc != null) item.put("lrc", lrc);
        if (coverBase64 != null) {
            item.put("coverBase64", coverBase64);
            item.put("coverMime", coverMime != null ? coverMime : "image/jpeg");
        }
        return item;
    }

    private static byte[] compressCoverIfNeeded(byte[] raw) {
        if (raw == null || raw.length == 0) return null;
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(raw, 0, raw.length, bounds);
        int w = bounds.outWidth;
        int h = bounds.outHeight;
        if (w <= 0 || h <= 0) return raw;
        if (raw.length <= MAX_COVER_RAW_BYTES && w <= MAX_COVER_EDGE_PX && h <= MAX_COVER_EDGE_PX) {
            return raw;
        }
        int sample = 1;
        while ((w / (sample * 2)) >= MAX_COVER_EDGE_PX || (h / (sample * 2)) >= MAX_COVER_EDGE_PX) {
            sample *= 2;
        }
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = sample;
        Bitmap bmp = null;
        Bitmap scaled = null;
        try {
            bmp = BitmapFactory.decodeByteArray(raw, 0, raw.length, opts);
            if (bmp == null) return raw;
            int bw = bmp.getWidth();
            int bh = bmp.getHeight();
            Bitmap target = bmp;
            if (bw > MAX_COVER_EDGE_PX || bh > MAX_COVER_EDGE_PX) {
                float ratio = Math.min((float) MAX_COVER_EDGE_PX / bw, (float) MAX_COVER_EDGE_PX / bh);
                scaled = Bitmap.createScaledBitmap(bmp, Math.max(1, Math.round(bw * ratio)), Math.max(1, Math.round(bh * ratio)), true);
                target = scaled;
            }
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            target.compress(Bitmap.CompressFormat.JPEG, 82, baos);
            return baos.toByteArray();
        } catch (Throwable ignored) {
            return raw;
        } finally {
            if (scaled != null && scaled != bmp) scaled.recycle();
            if (bmp != null) bmp.recycle();
        }
    }

    static String detectImageMime(byte[] bytes) {
        if (bytes != null && bytes.length >= 4
            && (bytes[0] & 0xff) == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4e && bytes[3] == 0x47) {
            return "image/png";
        }
        if (bytes != null && bytes.length >= 4
            && bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F') {
            return "image/webp";
        }
        return "image/jpeg";
    }

    private static String readLrcUri(Context context, Uri uri) {
        try (InputStream is = context.getContentResolver().openInputStream(uri)) {
            if (is == null) return null;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = is.read(buf)) != -1) {
                int take = Math.min(n, MAX_LRC_BYTES - total);
                if (take > 0) {
                    out.write(buf, 0, take);
                    total += take;
                }
                if (total >= MAX_LRC_BYTES) break;
            }
            return decodeLrcBytes(out.toByteArray());
        } catch (Exception ignored) {
            return null;
        }
    }

    // ====================== 纯逻辑工具（可直接在 JVM JUnit 单测） ======================

    static String fileExt(String name) {
        if (name == null) return "";
        int i = name.lastIndexOf('.');
        return i > 0 ? name.substring(i + 1).toLowerCase(Locale.ROOT) : "";
    }

    static boolean isSupportedAudio(String name, String mime) {
        if (AUDIO_EXTS.contains(fileExt(name))) return true;
        return mime != null && mime.toLowerCase(Locale.ROOT).startsWith("audio/");
    }

    static boolean isLrcFile(String name) {
        return "lrc".equals(fileExt(name));
    }

    static String fileBaseKey(String name) {
        if (name == null) return "";
        String s = name.trim();
        int slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
        String base = slash >= 0 ? s.substring(slash + 1) : s;
        int dot = base.lastIndexOf('.');
        String stem = dot > 0 ? base.substring(0, dot) : base;
        return stem.trim().toLowerCase(Locale.ROOT);
    }

    static FilenameMeta parseFilenameMeta(String filename) {
        String s = filename != null ? filename.trim() : "";
        int slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
        String base = slash >= 0 ? s.substring(slash + 1) : s;
        int dot = base.lastIndexOf('.');
        String stem = (dot > 0 ? base.substring(0, dot) : base).trim();
        Matcher m = FILENAME_SPLIT.matcher(stem);
        if (m.matches()) {
            return new FilenameMeta(m.group(2).trim(), m.group(1).trim());
        }
        String fallbackTitle = !stem.isEmpty() ? stem : (!base.isEmpty() ? base : "Untitled");
        return new FilenameMeta(fallbackTitle, "");
    }

    static String mimeTypeForAudio(String filename, String reportedMime) {
        switch (fileExt(filename)) {
            case "mp3": return "audio/mpeg";
            case "flac": return "audio/flac";
            case "m4a": return "audio/mp4";
            case "aac": return "audio/aac";
            case "wav": return "audio/wav";
            case "ogg": return "audio/ogg";
            case "opus": return "audio/opus";
            case "webm": return "audio/webm";
            default:
                if (reportedMime != null && reportedMime.toLowerCase(Locale.ROOT).startsWith("audio/")) {
                    return reportedMime;
                }
                return "audio/mpeg";
        }
    }

    static String decodeLrcBytes(byte[] bytes) {
        if (bytes == null || bytes.length == 0) return "";
        if (bytes.length >= 2 && (bytes[0] & 0xff) == 0xff && (bytes[1] & 0xff) == 0xfe) {
            return stripBom(new String(bytes, 2, bytes.length - 2, StandardCharsets.UTF_16LE));
        }
        if (bytes.length >= 2 && (bytes[0] & 0xff) == 0xfe && (bytes[1] & 0xff) == 0xff) {
            return stripBom(new String(bytes, 2, bytes.length - 2, StandardCharsets.UTF_16BE));
        }
        int offset = (bytes.length >= 3
            && (bytes[0] & 0xff) == 0xef
            && (bytes[1] & 0xff) == 0xbb
            && (bytes[2] & 0xff) == 0xbf) ? 3 : 0;
        int len = bytes.length - offset;
        CharsetDecoder utf8 = StandardCharsets.UTF_8
            .newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT);
        try {
            return stripBom(utf8.decode(ByteBuffer.wrap(bytes, offset, len)).toString());
        } catch (CharacterCodingException e) {
            try {
                return stripBom(new String(bytes, offset, len, Charset.forName("GB18030")));
            } catch (Exception ignored) {
                return stripBom(new String(bytes, offset, len, StandardCharsets.UTF_8));
            }
        }
    }

    private static String stripBom(String s) {
        if (s != null && !s.isEmpty() && s.charAt(0) == '\uFEFF') return s.substring(1);
        return s != null ? s : "";
    }

    /** 标准 HTTP Range 头解析：支持 bytes=start-end / bytes=start- / bytes=-suffix */
    static RangeSpec parseRangeHeader(String rangeHeader, long totalSize) {
        if (rangeHeader == null || rangeHeader.trim().isEmpty()) {
            long end = totalSize > 0 ? totalSize - 1 : 0;
            return new RangeSpec(true, false, 0, end, totalSize);
        }
        if (totalSize <= 0) {
            return new RangeSpec(false, false, 0, -1, Math.max(0L, totalSize));
        }
        String trimmed = rangeHeader.trim();
        if (!trimmed.toLowerCase(Locale.ROOT).startsWith("bytes=")) {
            return new RangeSpec(false, false, 0, -1, totalSize);
        }
        String spec = trimmed.substring(6).trim();
        int comma = spec.indexOf(',');
        if (comma >= 0) spec = spec.substring(0, comma).trim();
        int dash = spec.indexOf('-');
        if (dash < 0) {
            return new RangeSpec(false, false, 0, -1, totalSize);
        }
        String startPart = spec.substring(0, dash).trim();
        String endPart = spec.substring(dash + 1).trim();
        try {
            long start;
            long end;
            if (startPart.isEmpty()) {
                if (endPart.isEmpty()) return new RangeSpec(false, false, 0, -1, totalSize);
                long suffix = Long.parseLong(endPart);
                if (suffix <= 0) return new RangeSpec(false, false, 0, -1, totalSize);
                start = Math.max(0L, totalSize - suffix);
                end = totalSize - 1;
            } else {
                start = Long.parseLong(startPart);
                if (start < 0 || start >= totalSize) return new RangeSpec(false, false, 0, -1, totalSize);
                if (endPart.isEmpty()) {
                    end = totalSize - 1;
                } else {
                    end = Long.parseLong(endPart);
                    if (end < start) return new RangeSpec(false, false, 0, -1, totalSize);
                    if (end >= totalSize) end = totalSize - 1;
                }
            }
            return new RangeSpec(true, true, start, end, totalSize);
        } catch (NumberFormatException e) {
            return new RangeSpec(false, false, 0, -1, totalSize);
        }
    }

    private static long resolveAssetSize(Context context, Uri uri, AssetFileDescriptor afd) {
        long len = afd.getDeclaredLength();
        if (len < 0) len = afd.getLength();
        if (len < 0 && afd.getParcelFileDescriptor() != null) {
            long stat = afd.getParcelFileDescriptor().getStatSize();
            if (stat >= 0) len = stat;
        }
        if (len < 0) {
            try (Cursor c = context.getContentResolver().query(uri, new String[] { OpenableColumns.SIZE }, null, null, null)) {
                if (c != null && c.moveToFirst() && !c.isNull(0)) {
                    len = c.getLong(0);
                }
            } catch (Exception ignored) {}
        }
        return len;
    }

    private static void seekStream(FileInputStream fis, long baseOffset, long offset) throws IOException {
        try {
            fis.getChannel().position(baseOffset + offset);
            return;
        } catch (IOException ignored) {
            // 部分虚拟内容提供器不支持 FileChannel 随机定位，退化为顺序跳过
        }
        long remaining = offset;
        byte[] discard = new byte[8192];
        while (remaining > 0) {
            long skipped = fis.skip(remaining);
            if (skipped > 0) {
                remaining -= skipped;
            } else {
                int r = fis.read(discard, 0, (int) Math.min(discard.length, remaining));
                if (r < 0) break;
                remaining -= r;
            }
        }
    }

    private static String findHeaderIgnoreCase(Map<String, String> headers, String name) {
        if (headers == null || name == null) return null;
        for (Map.Entry<String, String> e : headers.entrySet()) {
            if (name.equalsIgnoreCase(e.getKey())) return e.getValue();
        }
        return null;
    }

    private static WebResourceResponse emptyResponse(int statusCode, String reason, Map<String, String> headers) {
        Map<String, String> safeHeaders = headers != null ? headers : new HashMap<>();
        safeHeaders.putIfAbsent("Cache-Control", "no-store");
        return new WebResourceResponse("text/plain", "utf-8", statusCode, reason, safeHeaders, new ByteArrayInputStream(new byte[0]));
    }

    private static void closeQuietly(AutoCloseable c) {
        if (c == null) return;
        try {
            c.close();
        } catch (Exception ignored) {}
    }

    /** 限制底层流最多读取指定字节数，保证 HTTP 206 Content-Length 精确且关闭时释放文件描述符 */
    static final class BoundedInputStream extends InputStream {
        private final InputStream delegate;
        private long remaining;

        BoundedInputStream(InputStream delegate, long maxBytes) {
            this.delegate = delegate;
            this.remaining = Math.max(0L, maxBytes);
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = delegate.read();
            if (b != -1) remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int toRead = (int) Math.min(len, remaining);
            int n = delegate.read(b, off, toRead);
            if (n > 0) remaining -= n;
            return n;
        }

        @Override
        public void close() throws IOException {
            delegate.close();
        }
    }
}
