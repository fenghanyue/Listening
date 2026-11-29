package io.github.fenghanyue.listening;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import org.junit.Test;

public class LocalAudioBridgeTest {

    @Test
    public void parsesHttpRangeHeadersIncludingLarge64BitOffsets() {
        long size = 3_000_000_000L; // > 2GB to verify 64-bit long range handling

        LocalAudioBridge.RangeSpec full = LocalAudioBridge.parseRangeHeader(null, size);
        assertTrue(full.valid);
        assertFalse(full.partial);
        assertEquals(0L, full.start);
        assertEquals(size - 1, full.end);
        assertEquals(size, full.length());

        LocalAudioBridge.RangeSpec openEnd = LocalAudioBridge.parseRangeHeader("bytes=2500000000-", size);
        assertTrue(openEnd.valid);
        assertTrue(openEnd.partial);
        assertEquals(2_500_000_000L, openEnd.start);
        assertEquals(size - 1, openEnd.end);
        assertEquals(500_000_000L, openEnd.length());

        LocalAudioBridge.RangeSpec closed = LocalAudioBridge.parseRangeHeader("bytes=100-199", 1000L);
        assertTrue(closed.valid);
        assertTrue(closed.partial);
        assertEquals(100L, closed.start);
        assertEquals(199L, closed.end);
        assertEquals(100L, closed.length());

        LocalAudioBridge.RangeSpec clamped = LocalAudioBridge.parseRangeHeader("bytes=900-5000", 1000L);
        assertTrue(clamped.valid);
        assertEquals(900L, clamped.start);
        assertEquals(999L, clamped.end);
        assertEquals(100L, clamped.length());

        LocalAudioBridge.RangeSpec suffix = LocalAudioBridge.parseRangeHeader("bytes=-250", 1000L);
        assertTrue(suffix.valid);
        assertEquals(750L, suffix.start);
        assertEquals(999L, suffix.end);
        assertEquals(250L, suffix.length());

        assertFalse(LocalAudioBridge.parseRangeHeader("bytes=1000-", 1000L).valid);
        assertFalse(LocalAudioBridge.parseRangeHeader("bytes=500-400", 1000L).valid);
        assertFalse(LocalAudioBridge.parseRangeHeader("bytes=-0", 1000L).valid);
        assertFalse(LocalAudioBridge.parseRangeHeader("items=0-10", 1000L).valid);
        assertFalse(LocalAudioBridge.parseRangeHeader("bytes=0-10", 0L).valid);
    }

    @Test
    public void boundedInputStreamStopsExactlyAtRangeLength() throws Exception {
        byte[] source = "0123456789ABCDEF".getBytes(StandardCharsets.US_ASCII);
        ByteArrayInputStream bais = new ByteArrayInputStream(source);
        bais.skip(4);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (LocalAudioBridge.BoundedInputStream bounded = new LocalAudioBridge.BoundedInputStream(bais, 6)) {
            byte[] buf = new byte[4];
            int n;
            while ((n = bounded.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            assertEquals(-1, bounded.read());
        }
        assertArrayEquals("456789".getBytes(StandardCharsets.US_ASCII), out.toByteArray());
    }

    @Test
    public void decodesLrcInUtf8BomUtf16AndGb18030() {
        String sample = "[00:01.00]晴天";
        assertEquals(sample, LocalAudioBridge.decodeLrcBytes(sample.getBytes(StandardCharsets.UTF_8)));

        byte[] utf8 = sample.getBytes(StandardCharsets.UTF_8);
        byte[] withBom = new byte[utf8.length + 3];
        withBom[0] = (byte) 0xef;
        withBom[1] = (byte) 0xbb;
        withBom[2] = (byte) 0xbf;
        System.arraycopy(utf8, 0, withBom, 3, utf8.length);
        assertEquals(sample, LocalAudioBridge.decodeLrcBytes(withBom));

        byte[] u16leBody = sample.getBytes(StandardCharsets.UTF_16LE);
        byte[] u16le = new byte[u16leBody.length + 2];
        u16le[0] = (byte) 0xff;
        u16le[1] = (byte) 0xfe;
        System.arraycopy(u16leBody, 0, u16le, 2, u16leBody.length);
        assertEquals(sample, LocalAudioBridge.decodeLrcBytes(u16le));

        // GB18030 bytes for "[00:01.00]周杰伦"
        byte[] gbk = new byte[] {
            '[', '0', '0', ':', '0', '1', '.', '0', '0', ']',
            (byte) 0xd6, (byte) 0xdc, (byte) 0xbd, (byte) 0xdc, (byte) 0xc2, (byte) 0xd7
        };
        assertEquals("[00:01.00]周杰伦", LocalAudioBridge.decodeLrcBytes(gbk));
    }

    @Test
    public void identifiesAudioMimeAndFilenameMetadata() {
        assertTrue(LocalAudioBridge.isSupportedAudio("Track.FLAC", "application/octet-stream"));
        assertTrue(LocalAudioBridge.isSupportedAudio("voice.opus", ""));
        assertFalse(LocalAudioBridge.isSupportedAudio("notes.txt", "text/plain"));
        assertTrue(LocalAudioBridge.isLrcFile("Song.LRC"));
        assertEquals("audio/flac", LocalAudioBridge.mimeTypeForAudio("a.flac", "application/octet-stream"));
        assertEquals("audio/mp4", LocalAudioBridge.mimeTypeForAudio("a.m4a", ""));
        assertEquals("hello world", LocalAudioBridge.fileBaseKey("Sub/Hello World.MP3"));

        LocalAudioBridge.FilenameMeta m1 = LocalAudioBridge.parseFilenameMeta("周杰伦 - 晴天.flac");
        assertEquals("周杰伦", m1.artist);
        assertEquals("晴天", m1.title);

        LocalAudioBridge.FilenameMeta m2 = LocalAudioBridge.parseFilenameMeta("Podcast Ep01.mp3");
        assertEquals("", m2.artist);
        assertEquals("Podcast Ep01", m2.title);

        assertEquals("image/png", LocalAudioBridge.detectImageMime(new byte[] { (byte) 0x89, 0x50, 0x4e, 0x47 }));
        assertEquals("image/jpeg", LocalAudioBridge.detectImageMime(new byte[] { (byte) 0xff, (byte) 0xd8, (byte) 0xff, (byte) 0xe0 }));
    }

    @Test
    public void extractsStableDocumentKeyAcrossFileAndTreeUris() {
        String fileUri = "content://com.android.externalstorage.documents/document/primary%3AMusic%2FC%2B%2B%20%E6%99%B4%E5%A4%A9.mp3";
        String treeUri = "content://com.android.externalstorage.documents/tree/primary%3AMusic/document/primary%3AMusic%2FC%2B%2B%20%E6%99%B4%E5%A4%A9.mp3";
        String parentTreeUri = "content://com.android.externalstorage.documents/tree/primary%3A/document/primary%3AMusic%2FC%2B%2B%20%E6%99%B4%E5%A4%A9.mp3";

        String k1 = LocalAudioBridge.extractDocumentKeyFromString(fileUri);
        String k2 = LocalAudioBridge.extractDocumentKeyFromString(treeUri);
        String k3 = LocalAudioBridge.extractDocumentKeyFromString(parentTreeUri);
        assertEquals("com.android.externalstorage.documents::primary:Music/C++ 晴天.mp3", k1);
        assertEquals(k1, k2);
        assertEquals(k1, k3);
        assertEquals("", LocalAudioBridge.extractDocumentKeyFromString("content://media/external/audio/media/42"));
    }

    @Test
    public void extractsEmbeddedLyricsFromMp3FlacOggAndMp4HeadAndTail() throws Exception {
        // 1. MP3 ID3v2.3 UTF-8 USLT
        byte[] usltUtf8 = buildUsltFrame(3, 3, "zho", "", "[00:01.00]窗外的麻雀");
        byte[] mp3Utf8 = buildId3Tag(3, usltUtf8);
        assertEquals("[00:01.00]窗外的麻雀", LocalAudioBridge.extractEmbeddedLyricsFromBytes(mp3Utf8, null, "a.mp3", "audio/mpeg"));

        // 2. MP3 ID3v2.3 UTF-16LE BOM USLT
        byte[] usltU16 = buildUsltFrame(3, 1, "zho", "desc", "[00:02.00]电线杆上多嘴");
        byte[] mp3U16 = buildId3Tag(3, usltU16);
        assertEquals("[00:02.00]电线杆上多嘴", LocalAudioBridge.extractEmbeddedLyricsFromBytes(mp3U16, null, "b.mp3", "audio/mpeg"));

        // 3. MP3 ID3v2.3 legacy GB18030 (enc=0) USLT
        byte[] gbkBody = new byte[] {
            0x00, 'z', 'h', 'o', 0x00,
            '[', '0', '0', ':', '0', '3', '.', '0', '0', ']',
            (byte) 0xd6, (byte) 0xdc, (byte) 0xbd, (byte) 0xdc, (byte) 0xc2, (byte) 0xd7
        };
        byte[] mp3Gbk = buildId3Tag(3, buildId3Frame(3, "USLT", gbkBody));
        assertEquals("[00:03.00]周杰伦", LocalAudioBridge.extractEmbeddedLyricsFromBytes(mp3Gbk, null, "c.mp3", "audio/mpeg"));

        // 4. MP3 ID3v2.4 synchsafe USLT
        byte[] usltV24 = buildUsltFrame(4, 3, "eng", "", "[00:04.00]Synchsafe line");
        byte[] mp3V24 = buildId3Tag(4, usltV24);
        assertEquals("[00:04.00]Synchsafe line", LocalAudioBridge.extractEmbeddedLyricsFromBytes(mp3V24, null, "d.mp3", "audio/mpeg"));

        // 5. FLAC Vorbis Comment LYRICS
        byte[] flac = buildFlacWithVorbisComments("TITLE=高山流水", "LYRICS=[00:05.00]清风徐来");
        assertEquals("[00:05.00]清风徐来", LocalAudioBridge.extractEmbeddedLyricsFromBytes(flac, null, "e.flac", "audio/flac"));

        // 6. OGG OpusTags LYRICS (skipping METADATA_BLOCK_PICTURE)
        byte[] ogg = buildOggOpusWithComments("METADATA_BLOCK_PICTURE=AAAA", "UNSYNCEDLYRICS=[00:06.00]凌晨电台");
        assertEquals("[00:06.00]凌晨电台", LocalAudioBridge.extractEmbeddedLyricsFromBytes(ogg, null, "f.opus", "audio/opus"));

        // 7. M4A head moov ©lyr
        byte[] moov = buildMp4MoovWithLyrics("[00:07.00]秋日来信");
        byte[] ftyp = buildMp4Box("ftyp", "M4A \0\0\0\0M4A isom".getBytes(StandardCharsets.ISO_8859_1));
        byte[] m4aHead = concat(ftyp, moov);
        assertEquals("[00:07.00]秋日来信", LocalAudioBridge.extractEmbeddedLyricsFromBytes(m4aHead, null, "g.m4a", "audio/mp4"));

        // 8. M4A tail moov with decoy 'moov' bytes inside mdat slice
        byte[] decoy = new byte[] { 0x7f, (byte) 0xff, (byte) 0xff, (byte) 0xff, 'm', 'o', 'o', 'v', 0, 0, 0, 0 };
        byte[] tail = concat(decoy, moov);
        assertEquals("[00:07.00]秋日来信", LocalAudioBridge.extractEmbeddedLyricsFromBytes(ftyp, tail, "h.m4a", "audio/mp4"));
    }

    private static byte[] buildId3Tag(int ver, byte[] frames) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(new byte[] { 'I', 'D', '3', (byte) ver, 0, 0 });
        int n = frames.length;
        out.write((n >>> 21) & 0x7f);
        out.write((n >>> 14) & 0x7f);
        out.write((n >>> 7) & 0x7f);
        out.write(n & 0x7f);
        out.write(frames);
        return out.toByteArray();
    }

    private static byte[] buildId3Frame(int ver, String id, byte[] payload) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(id.getBytes(StandardCharsets.ISO_8859_1));
        int n = payload.length;
        if (ver == 4) {
            out.write((n >>> 21) & 0x7f);
            out.write((n >>> 14) & 0x7f);
            out.write((n >>> 7) & 0x7f);
            out.write(n & 0x7f);
        } else {
            out.write((n >>> 24) & 0xff);
            out.write((n >>> 16) & 0xff);
            out.write((n >>> 8) & 0xff);
            out.write(n & 0xff);
        }
        out.write(0);
        out.write(0);
        out.write(payload);
        return out.toByteArray();
    }

    private static byte[] buildUsltFrame(int ver, int enc, String lang, String desc, String text) throws Exception {
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        body.write(enc);
        body.write(lang.getBytes(StandardCharsets.ISO_8859_1));
        if (enc == 1) {
            body.write(new byte[] { (byte) 0xff, (byte) 0xfe });
            body.write(desc.getBytes(StandardCharsets.UTF_16LE));
            body.write(new byte[] { 0, 0 });
            body.write(new byte[] { (byte) 0xff, (byte) 0xfe });
            body.write(text.getBytes(StandardCharsets.UTF_16LE));
        } else {
            body.write(desc.getBytes(StandardCharsets.UTF_8));
            body.write(0);
            body.write(text.getBytes(StandardCharsets.UTF_8));
        }
        return buildId3Frame(ver, "USLT", body.toByteArray());
    }

    private static byte[] buildVorbisCommentBlock(String... entries) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] vendor = "test".getBytes(StandardCharsets.UTF_8);
        writeU32LE(out, vendor.length);
        out.write(vendor);
        writeU32LE(out, entries.length);
        for (String e : entries) {
            byte[] b = e.getBytes(StandardCharsets.UTF_8);
            writeU32LE(out, b.length);
            out.write(b);
        }
        return out.toByteArray();
    }

    private static byte[] buildFlacWithVorbisComments(String... entries) throws Exception {
        byte[] vc = buildVorbisCommentBlock(entries);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write("fLaC".getBytes(StandardCharsets.ISO_8859_1));
        out.write(0x80 | 4); // last block + VORBIS_COMMENT
        out.write((vc.length >>> 16) & 0xff);
        out.write((vc.length >>> 8) & 0xff);
        out.write(vc.length & 0xff);
        out.write(vc);
        return out.toByteArray();
    }

    private static byte[] buildOggOpusWithComments(String... entries) throws Exception {
        byte[] vc = buildVorbisCommentBlock(entries);
        byte[] payload = concat("OpusTags".getBytes(StandardCharsets.ISO_8859_1), vc);
        ByteArrayOutputStream page = new ByteArrayOutputStream();
        page.write("OggS".getBytes(StandardCharsets.ISO_8859_1));
        page.write(new byte[22]);
        page.write(1); // 1 segment
        page.write(payload.length);
        page.write(payload);
        return page.toByteArray();
    }

    private static byte[] buildMp4MoovWithLyrics(String lyrics) throws Exception {
        byte[] lyrBytes = lyrics.getBytes(StandardCharsets.UTF_8);
        byte[] dataPayload = concat(new byte[] { 0, 0, 0, 1, 0, 0, 0, 0 }, lyrBytes);
        byte[] dataBox = buildMp4Box("data", dataPayload);
        ByteArrayOutputStream lyrAtom = new ByteArrayOutputStream();
        int lyrSize = 8 + dataBox.length;
        writeU32BE(lyrAtom, lyrSize);
        lyrAtom.write(new byte[] { (byte) 0xa9, 'l', 'y', 'r' });
        lyrAtom.write(dataBox);
        byte[] ilst = buildMp4Box("ilst", lyrAtom.toByteArray());
        byte[] meta = buildMp4Box("meta", concat(new byte[4], ilst));
        byte[] udta = buildMp4Box("udta", meta);
        return buildMp4Box("moov", udta);
    }

    private static byte[] buildMp4Box(String type, byte[] payload) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        writeU32BE(out, 8 + payload.length);
        out.write(type.getBytes(StandardCharsets.ISO_8859_1));
        out.write(payload);
        return out.toByteArray();
    }

    private static void writeU32LE(ByteArrayOutputStream out, int v) {
        out.write(v & 0xff);
        out.write((v >>> 8) & 0xff);
        out.write((v >>> 16) & 0xff);
        out.write((v >>> 24) & 0xff);
    }

    private static void writeU32BE(ByteArrayOutputStream out, int v) {
        out.write((v >>> 24) & 0xff);
        out.write((v >>> 16) & 0xff);
        out.write((v >>> 8) & 0xff);
        out.write(v & 0xff);
    }

    private static byte[] concat(byte[] a, byte[] b) {
        byte[] out = new byte[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }
}
