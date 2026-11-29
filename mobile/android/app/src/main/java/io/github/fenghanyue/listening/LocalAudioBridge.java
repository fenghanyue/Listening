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
import java.net.URLDecoder;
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
 *    MP3/FLAC/OGG/M4A 有界内嵌歌词解析，以及同目录同名 .lrc 多编码（UTF-8 / BOM / UTF-16 / GB18030）自动配对。
 */
public final class LocalAudioBridge {

    static final String AUDIO_PATH_PREFIX = "/__local_audio__/";
    private static final int MAX_SCAN_DEPTH = 4;
    private static final int MAX_SCAN_FILES = 500;
    private static final int MAX_LRC_BYTES = 512 * 1024;
    private static final int MAX_TAG_HEAD_BYTES = 512 * 1024;
    private static final int MAX_TAG_EXTENDED_BYTES = 4 * 1024 * 1024;
    private static final int MAX_TAG_TAIL_BYTES = 2 * 1024 * 1024;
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
        if (lrc == null) {
            String embedded = extractEmbeddedLyrics(context, doc.uri, doc.name, doc.mimeType);
            if (embedded != null && !embedded.trim().isEmpty()) lrc = embedded;
        }

        String docKey = extractDocumentKey(doc.uri);

        JSObject item = new JSObject();
        item.put("contentUri", doc.uri.toString());
        if (!docKey.isEmpty()) item.put("docKey", docKey);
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

    /** 提取 SAF 文档稳定身份标识（authority::documentId），统一单选文件与目录扫描的同一文件 */
    static String extractDocumentKey(Uri uri) {
        if (uri == null) return "";
        String authority = uri.getAuthority();
        if (authority != null && !authority.isEmpty()) {
            try {
                String docId = DocumentsContract.getDocumentId(uri);
                if (docId != null && !docId.isEmpty()) {
                    return authority.toLowerCase(Locale.ROOT) + "::" + docId;
                }
            } catch (IllegalArgumentException ignored) {}
        }
        return extractDocumentKeyFromString(uri.toString());
    }

    static String extractDocumentKeyFromString(String uriStr) {
        if (uriStr == null || !uriStr.startsWith("content://")) return "";
        int restStart = "content://".length();
        int pathStart = uriStr.indexOf('/', restStart);
        if (pathStart <= restStart) return "";
        String authority = uriStr.substring(restStart, pathStart).toLowerCase(Locale.ROOT);
        String path = uriStr.substring(pathStart);
        int q = path.indexOf('?');
        if (q >= 0) path = path.substring(0, q);
        int h = path.indexOf('#');
        if (h >= 0) path = path.substring(0, h);
        String[] segs = path.split("/");
        for (int i = 0; i < segs.length - 1; i++) {
            if ("document".equals(segs[i]) && !segs[i + 1].isEmpty()) {
                return authority + "::" + percentDecode(segs[i + 1]);
            }
        }
        return "";
    }

    private static String percentDecode(String s) {
        try {
            return URLDecoder.decode(s.replace("+", "%2B"), "UTF-8");
        } catch (Exception e) {
            return s;
        }
    }

    /** 有界读取文件头/尾字节解析内嵌歌词（MP3 USLT / FLAC & OGG Vorbis LYRICS / M4A ©lyr），不把整首音频载入内存 */
    private static String extractEmbeddedLyrics(Context context, Uri uri, String fileName, String mimeType) {
        if (context == null || uri == null) return null;
        String ext = fileExt(fileName);
        if ("wav".equals(ext) || "aac".equals(ext) || "webm".equals(ext)) return null;
        AssetFileDescriptor afd = null;
        FileInputStream fis = null;
        try {
            afd = context.getContentResolver().openAssetFileDescriptor(uri, "r");
            if (afd == null) return null;
            long totalSize = resolveAssetSize(context, uri, afd);
            long baseOffset = Math.max(0L, afd.getStartOffset());
            fis = afd.createInputStream();
            afd = null;

            byte[] head = readUpTo(fis, MAX_TAG_HEAD_BYTES);
            if (head.length == 0) return null;

            // 若 ID3v2 标签含超大封面导致 USLT 在 512KB 之后，按标签声明长度补读（最高 4MB）
            if (head.length == MAX_TAG_HEAD_BYTES && head.length >= 10 && head[0] == 'I' && head[1] == 'D' && head[2] == '3') {
                int declaredEnd = 10 + synchsafe32(head, 6);
                if (declaredEnd > head.length) {
                    int cap = Math.min(declaredEnd, MAX_TAG_EXTENDED_BYTES);
                    byte[] more = readUpTo(fis, cap - head.length);
                    if (more.length > 0) head = concatBytes(head, more);
                }
            } else if (head.length == MAX_TAG_HEAD_BYTES && head.length >= 8 && head[0] == 'f' && head[1] == 'L' && head[2] == 'a' && head[3] == 'C') {
                if (extractFlacLyrics(head) == null && !flacMetadataFinished(head)) {
                    byte[] more = readUpTo(fis, MAX_TAG_EXTENDED_BYTES - head.length);
                    if (more.length > 0) head = concatBytes(head, more);
                }
            }

            String direct = extractEmbeddedLyricsFromBytes(head, null, fileName, mimeType);
            if (direct != null) return direct;

            // M4A/MP4 的 moov 位于文件尾部时，仅定位读取尾部 512KB
            boolean isMp4Like = "m4a".equals(ext) || "mp4".equals(ext)
                || (head.length >= 8 && head[4] == 'f' && head[5] == 't' && head[6] == 'y' && head[7] == 'p');
            if (isMp4Like && totalSize > head.length) {
                long tailStart = Math.max((long) head.length, totalSize - MAX_TAG_TAIL_BYTES);
                int tailLen = (int) Math.min(MAX_TAG_TAIL_BYTES, totalSize - tailStart);
                if (tailLen > 16) {
                    boolean positioned = false;
                    try {
                        fis.getChannel().position(baseOffset + tailStart);
                        positioned = true;
                    } catch (IOException ignored) {
                        long delta = tailStart - head.length;
                        if (delta >= 0) {
                            skipExact(fis, delta);
                            positioned = true;
                        }
                    }
                    if (positioned) {
                        byte[] tail = readUpTo(fis, tailLen);
                        return extractEmbeddedLyricsFromBytes(head, tail, fileName, mimeType);
                    }
                }
            }
            return null;
        } catch (Exception ignored) {
            return null;
        } finally {
            closeQuietly(fis);
            closeQuietly(afd);
        }
    }

    private static byte[] readUpTo(InputStream is, int maxBytes) throws IOException {
        if (maxBytes <= 0) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream(Math.min(maxBytes, 65536));
        byte[] buf = new byte[16384];
        int remaining = maxBytes;
        while (remaining > 0) {
            int n = is.read(buf, 0, Math.min(buf.length, remaining));
            if (n < 0) break;
            if (n > 0) {
                out.write(buf, 0, n);
                remaining -= n;
            }
        }
        return out.toByteArray();
    }

    private static byte[] concatBytes(byte[] a, byte[] b) {
        byte[] out = new byte[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    private static void skipExact(InputStream is, long bytes) throws IOException {
        long rem = bytes;
        byte[] discard = new byte[8192];
        while (rem > 0) {
            long s = is.skip(rem);
            if (s > 0) {
                rem -= s;
            } else {
                int r = is.read(discard, 0, (int) Math.min(discard.length, rem));
                if (r < 0) break;
                rem -= r;
            }
        }
    }

    /** 纯字节内嵌歌词解析入口（JVM 单测可直接调用），支持 ID3v2 USLT / FLAC / OGG / MP4(含尾部 moov) */
    static String extractEmbeddedLyricsFromBytes(byte[] head, byte[] tail, String fileName, String mimeType) {
        if (head == null || head.length < 4) return null;
        String ext = fileExt(fileName);
        if (head.length >= 10 && head[0] == 'I' && head[1] == 'D' && head[2] == '3') {
            String lrc = extractId3Uslt(head);
            if (lrc != null) return lrc;
        }
        if (head[0] == 'f' && head[1] == 'L' && head[2] == 'a' && head[3] == 'C') {
            String lrc = extractFlacLyrics(head);
            if (lrc != null) return lrc;
        }
        if (head[0] == 'O' && head[1] == 'g' && head[2] == 'g' && head[3] == 'S') {
            String lrc = extractOggLyrics(head);
            if (lrc != null) return lrc;
        }
        boolean isMp4 = (head.length >= 8 && head[4] == 'f' && head[5] == 't' && head[6] == 'y' && head[7] == 'p')
            || "m4a".equals(ext) || "mp4".equals(ext)
            || (mimeType != null && mimeType.toLowerCase(Locale.ROOT).contains("mp4"));
        if (isMp4) {
            String lrc = extractMp4Lyrics(head, false);
            if (lrc != null) return lrc;
            if (tail != null && tail.length >= 16) {
                return extractMp4Lyrics(tail, true);
            }
        }
        return null;
    }

    static String extractId3Uslt(byte[] buf) {
        if (buf == null || buf.length < 10 || buf[0] != 'I' || buf[1] != 'D' || buf[2] != '3') return null;
        int ver = buf[3] & 0xff;
        if (ver != 3 && ver != 4) return null;
        int flags = buf[5] & 0xff;
        boolean globalUnsync = (flags & 0x80) != 0;
        int tagSize = synchsafe32(buf, 6);
        int rawEnd = Math.min(buf.length, 10 + tagSize);

        byte[] data = buf;
        int pos = 10;
        int end = rawEnd;
        if (ver == 3 && globalUnsync) {
            data = deunsync(buf, 10, rawEnd);
            pos = 0;
            end = data.length;
        }
        if ((flags & 0x40) != 0 && pos + 4 <= end) {
            int extSize = (ver == 4) ? synchsafe32(data, pos) : readU32BE(data, pos);
            pos += (ver == 4) ? Math.max(6, extSize) : (4 + Math.max(0, extSize));
        }

        String fallback = null;
        while (pos + 10 <= end) {
            if (data[pos] == 0) break;
            int frameSize = (ver == 4) ? synchsafe32(data, pos + 4) : readU32BE(data, pos + 4);
            if (frameSize <= 0 || pos + 10 + frameSize > end) break;
            if (data[pos] == 'U' && data[pos + 1] == 'S' && data[pos + 2] == 'L' && data[pos + 3] == 'T') {
                int fFlags2 = data[pos + 9] & 0xff;
                int pStart = pos + 10;
                int pEnd = pStart + frameSize;
                byte[] frameData = data;
                if (ver == 4 && ((fFlags2 & 0x02) != 0 || globalUnsync)) {
                    frameData = deunsync(data, pStart, pEnd);
                    pStart = 0;
                    pEnd = frameData.length;
                }
                if (ver == 4 && (fFlags2 & 0x01) != 0) {
                    pStart += 4;
                }
                String text = parseUsltPayload(frameData, pStart, pEnd);
                if (text != null && !text.isEmpty()) {
                    if (text.indexOf('[') >= 0) return text;
                    if (fallback == null) fallback = text;
                }
            }
            pos += 10 + frameSize;
        }
        return fallback;
    }

    private static String parseUsltPayload(byte[] data, int start, int end) {
        if (end - start < 5) return null;
        int enc = data[start] & 0xff;
        int p = start + 4; // 1B encoding + 3B language
        if (enc == 1 || enc == 2) {
            while (p + 1 < end) {
                if (data[p] == 0 && data[p + 1] == 0) {
                    p += 2;
                    break;
                }
                p += 2;
            }
        } else {
            while (p < end && data[p] != 0) p++;
            if (p < end) p++;
        }
        if (p >= end) return null;
        String decoded = decodeId3Text(enc, data, p, end);
        return cleanLyricsText(decoded);
    }

    private static String decodeId3Text(int enc, byte[] data, int start, int end) {
        int len = Math.max(0, end - start);
        if (len == 0) return "";
        if (enc == 3) {
            return stripBom(new String(data, start, len, StandardCharsets.UTF_8));
        }
        if (enc == 2) {
            return stripBom(new String(data, start, len, StandardCharsets.UTF_16BE));
        }
        if (enc == 1) {
            if (len >= 2 && (data[start] & 0xff) == 0xff && (data[start + 1] & 0xff) == 0xfe) {
                return stripBom(new String(data, start + 2, len - 2, StandardCharsets.UTF_16LE));
            }
            if (len >= 2 && (data[start] & 0xff) == 0xfe && (data[start + 1] & 0xff) == 0xff) {
                return stripBom(new String(data, start + 2, len - 2, StandardCharsets.UTF_16BE));
            }
            return stripBom(new String(data, start, len, StandardCharsets.UTF_16LE));
        }
        // enc == 0：优先严格 UTF-8，回退 GB18030，最后 ISO-8859-1
        CharsetDecoder utf8 = StandardCharsets.UTF_8
            .newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT);
        try {
            return stripBom(utf8.decode(ByteBuffer.wrap(data, start, len)).toString());
        } catch (CharacterCodingException e) {
            try {
                return stripBom(new String(data, start, len, Charset.forName("GB18030")));
            } catch (Exception ignored) {
                return stripBom(new String(data, start, len, StandardCharsets.ISO_8859_1));
            }
        }
    }

    private static byte[] deunsync(byte[] src, int start, int end) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(Math.max(0, end - start));
        for (int i = start; i < end; i++) {
            out.write(src[i]);
            if ((src[i] & 0xff) == 0xff && i + 1 < end && src[i + 1] == 0x00) {
                i++;
            }
        }
        return out.toByteArray();
    }

    private static boolean flacMetadataFinished(byte[] buf) {
        int pos = 4;
        while (pos + 4 <= buf.length) {
            int hdr = buf[pos] & 0xff;
            boolean isLast = (hdr & 0x80) != 0;
            int len = ((buf[pos + 1] & 0xff) << 16) | ((buf[pos + 2] & 0xff) << 8) | (buf[pos + 3] & 0xff);
            pos += 4 + len;
            if (pos > buf.length) return false;
            if (isLast) return true;
        }
        return false;
    }

    static String extractFlacLyrics(byte[] buf) {
        if (buf == null || buf.length < 8 || buf[0] != 'f' || buf[1] != 'L' || buf[2] != 'a' || buf[3] != 'C') return null;
        int pos = 4;
        while (pos + 4 <= buf.length) {
            int hdr = buf[pos] & 0xff;
            boolean isLast = (hdr & 0x80) != 0;
            int type = hdr & 0x7f;
            int len = ((buf[pos + 1] & 0xff) << 16) | ((buf[pos + 2] & 0xff) << 8) | (buf[pos + 3] & 0xff);
            pos += 4;
            if (pos + len > buf.length) break;
            if (type == 4) {
                return parseVorbisCommentsForLyrics(buf, pos, pos + len);
            }
            pos += len;
            if (isLast) break;
        }
        return null;
    }

    static String extractOggLyrics(byte[] buf) {
        if (buf == null || buf.length < 27 || buf[0] != 'O' || buf[1] != 'g' || buf[2] != 'g' || buf[3] != 'S') return null;
        ByteArrayOutputStream payload = new ByteArrayOutputStream();
        int pos = 0;
        int pages = 0;
        while (pos + 27 <= buf.length && pages < 64 && payload.size() < MAX_TAG_HEAD_BYTES) {
            if (buf[pos] != 'O' || buf[pos + 1] != 'g' || buf[pos + 2] != 'g' || buf[pos + 3] != 'S') break;
            int numSegs = buf[pos + 26] & 0xff;
            if (pos + 27 + numSegs > buf.length) break;
            int bodyLen = 0;
            for (int i = 0; i < numSegs; i++) bodyLen += (buf[pos + 27 + i] & 0xff);
            int bodyStart = pos + 27 + numSegs;
            if (bodyStart + bodyLen > buf.length) break;
            payload.write(buf, bodyStart, bodyLen);
            pos = bodyStart + bodyLen;
            pages++;
        }
        byte[] joined = payload.toByteArray();
        int opusIdx = indexOfBytes(joined, new byte[] { 'O', 'p', 'u', 's', 'T', 'a', 'g', 's' });
        if (opusIdx >= 0) {
            return parseVorbisCommentsForLyrics(joined, opusIdx + 8, joined.length);
        }
        int vorbisIdx = indexOfBytes(joined, new byte[] { 0x03, 'v', 'o', 'r', 'b', 'i', 's' });
        if (vorbisIdx >= 0) {
            return parseVorbisCommentsForLyrics(joined, vorbisIdx + 7, joined.length);
        }
        return null;
    }

    private static String parseVorbisCommentsForLyrics(byte[] buf, int off, int end) {
        if (off + 8 > end) return null;
        int vendorLen = readU32LE(buf, off);
        if (vendorLen < 0 || off + 4L + vendorLen + 4L > end) return null;
        int p = off + 4 + vendorLen;
        int count = readU32LE(buf, p);
        p += 4;
        if (count <= 0) return null;
        int limit = Math.min(count, 2048);
        String fallback = null;
        for (int i = 0; i < limit && p + 4 <= end; i++) {
            int len = readU32LE(buf, p);
            p += 4;
            if (len < 0 || p + len > end) break;
            int eqOff = matchVorbisLyricsPrefix(buf, p, len);
            if (eqOff > 0) {
                String text = cleanLyricsText(new String(buf, p + eqOff, len - eqOff, StandardCharsets.UTF_8));
                if (text != null && !text.isEmpty()) {
                    if (text.indexOf('[') >= 0) return text;
                    if (fallback == null) fallback = text;
                }
            }
            p += len;
        }
        return fallback;
    }

    private static int matchVorbisLyricsPrefix(byte[] buf, int off, int len) {
        if (matchesAsciiIgnoreCase(buf, off, len, "LYRICS=")) return 7;
        if (matchesAsciiIgnoreCase(buf, off, len, "UNSYNCEDLYRICS=")) return 15;
        return -1;
    }

    private static boolean matchesAsciiIgnoreCase(byte[] buf, int off, int len, String prefix) {
        int plen = prefix.length();
        if (len < plen) return false;
        for (int i = 0; i < plen; i++) {
            char c = (char) (buf[off + i] & 0xff);
            if (Character.toUpperCase(c) != prefix.charAt(i)) return false;
        }
        return true;
    }

    static String extractMp4Lyrics(byte[] buf, boolean scanForMoov) {
        if (buf == null || buf.length < 16) return null;
        if (!scanForMoov) {
            return walkMp4BoxesForLyrics(buf, 0, buf.length, 0);
        }
        for (int i = 4; i + 4 <= buf.length; i++) {
            if (buf[i] == 'm' && buf[i + 1] == 'o' && buf[i + 2] == 'o' && buf[i + 3] == 'v') {
                int boxStart = i - 4;
                long size = readU32BEUnsigned(buf, boxStart);
                if (size >= 8 && boxStart + size <= buf.length) {
                    String found = walkMp4BoxesForLyrics(buf, boxStart + 8, (int) (boxStart + size), 1);
                    if (found != null) return found;
                }
            }
        }
        return null;
    }

    private static String walkMp4BoxesForLyrics(byte[] buf, int start, int end, int depth) {
        if (depth > 8 || start < 0 || end > buf.length) return null;
        int pos = start;
        while (pos + 8 <= end) {
            long size = readU32BEUnsigned(buf, pos);
            int hdrLen = 8;
            if (size == 1) {
                if (pos + 16 > end) break;
                size = readU64BE(buf, pos + 8);
                hdrLen = 16;
            } else if (size == 0) {
                size = end - pos;
            }
            if (size < hdrLen || pos + size > end) break;
            int boxEnd = (int) (pos + size);
            int t0 = buf[pos + 4] & 0xff;
            int t1 = buf[pos + 5] & 0xff;
            int t2 = buf[pos + 6] & 0xff;
            int t3 = buf[pos + 7] & 0xff;

            if (isFourCc(t0, t1, t2, t3, 'm', 'o', 'o', 'v')
                || isFourCc(t0, t1, t2, t3, 'u', 'd', 't', 'a')
                || isFourCc(t0, t1, t2, t3, 'i', 'l', 's', 't')) {
                String found = walkMp4BoxesForLyrics(buf, pos + hdrLen, boxEnd, depth + 1);
                if (found != null) return found;
            } else if (isFourCc(t0, t1, t2, t3, 'm', 'e', 't', 'a')) {
                // 标准 ISO FullBox meta 跳过 4 字节 version/flags；少数编码器省略该 4 字节时回退直接扫
                String found = (pos + hdrLen + 4 < boxEnd)
                    ? walkMp4BoxesForLyrics(buf, pos + hdrLen + 4, boxEnd, depth + 1)
                    : null;
                if (found != null) return found;
                found = walkMp4BoxesForLyrics(buf, pos + hdrLen, boxEnd, depth + 1);
                if (found != null) return found;
            } else if (t0 == 0xa9 && t1 == 'l' && t2 == 'y' && t3 == 'r') {
                String found = extractMp4DataAtomText(buf, pos + hdrLen, boxEnd);
                if (found != null) return found;
            }
            pos = boxEnd;
        }
        return null;
    }

    private static String extractMp4DataAtomText(byte[] buf, int start, int end) {
        int pos = start;
        while (pos + 8 <= end) {
            long size = readU32BEUnsigned(buf, pos);
            int hdrLen = 8;
            if (size == 1) {
                if (pos + 16 > end) break;
                size = readU64BE(buf, pos + 8);
                hdrLen = 16;
            } else if (size == 0) {
                size = end - pos;
            }
            if (size < hdrLen || pos + size > end) break;
            int boxEnd = (int) (pos + size);
            if (buf[pos + 4] == 'd' && buf[pos + 5] == 'a' && buf[pos + 6] == 't' && buf[pos + 7] == 'a') {
                int payloadStart = pos + hdrLen + 8; // 4B type indicator + 4B locale
                if (payloadStart < boxEnd) {
                    int typeInd = readU32BE(buf, pos + hdrLen);
                    Charset cs = (typeInd == 2) ? StandardCharsets.UTF_16BE : StandardCharsets.UTF_8;
                    String text = cleanLyricsText(new String(buf, payloadStart, boxEnd - payloadStart, cs));
                    if (text != null && !text.isEmpty()) return text;
                }
            }
            pos = boxEnd;
        }
        return null;
    }

    private static boolean isFourCc(int a, int b, int c, int d, char c0, char c1, char c2, char c3) {
        return a == c0 && b == c1 && c == c2 && d == c3;
    }

    private static String cleanLyricsText(String s) {
        if (s == null) return null;
        String cleaned = stripBom(s).replace("\0", "").trim();
        return cleaned.isEmpty() ? null : cleaned;
    }

    private static int synchsafe32(byte[] b, int off) {
        return ((b[off] & 0x7f) << 21)
            | ((b[off + 1] & 0x7f) << 14)
            | ((b[off + 2] & 0x7f) << 7)
            | (b[off + 3] & 0x7f);
    }

    private static int readU32BE(byte[] b, int off) {
        return ((b[off] & 0xff) << 24)
            | ((b[off + 1] & 0xff) << 16)
            | ((b[off + 2] & 0xff) << 8)
            | (b[off + 3] & 0xff);
    }

    private static long readU32BEUnsigned(byte[] b, int off) {
        return readU32BE(b, off) & 0xffffffffL;
    }

    private static long readU64BE(byte[] b, int off) {
        return ((readU32BEUnsigned(b, off)) << 32) | readU32BEUnsigned(b, off + 4);
    }

    private static int readU32LE(byte[] b, int off) {
        return (b[off] & 0xff)
            | ((b[off + 1] & 0xff) << 8)
            | ((b[off + 2] & 0xff) << 16)
            | ((b[off + 3] & 0xff) << 24);
    }

    private static int indexOfBytes(byte[] haystack, byte[] needle) {
        if (haystack == null || needle == null || needle.length == 0 || haystack.length < needle.length) return -1;
        outer:
        for (int i = 0; i <= haystack.length - needle.length; i++) {
            for (int j = 0; j < needle.length; j++) {
                if (haystack[i + j] != needle[j]) continue outer;
            }
            return i;
        }
        return -1;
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
