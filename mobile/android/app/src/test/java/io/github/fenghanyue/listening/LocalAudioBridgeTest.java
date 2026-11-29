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
}
