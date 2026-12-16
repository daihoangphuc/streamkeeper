// Unit tests for zero-dependency client-side HLS (MPEG-TS) -> standard seekable MP4 remuxer.
// Run with: npm test (from frontend/)
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

class BitWriter {
  constructor() {
    this.bits = [];
  }
  writeBit(b) {
    this.bits.push(b ? 1 : 0);
  }
  writeBits(val, count) {
    for (let i = count - 1; i >= 0; i--) {
      this.writeBit((val >>> i) & 1);
    }
  }
  writeUE(val) {
    const codeNum = val + 1;
    const bitLen = Math.floor(Math.log2(codeNum)) + 1;
    for (let i = 0; i < bitLen - 1; i++) this.writeBit(0);
    this.writeBits(codeNum, bitLen);
  }
  toBytes() {
    while (this.bits.length % 8 !== 0) this.bits.push(0);
    const out = new Uint8Array(this.bits.length / 8);
    for (let i = 0; i < out.length; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | this.bits[i * 8 + j];
      out[i] = b;
    }
    return out;
  }
}

function buildBaselineSps(width, height) {
  const bw = new BitWriter();
  bw.writeBits(0x67, 8); // NAL header (SPS)
  bw.writeBits(66, 8); // Baseline profile_idc
  bw.writeBits(0xc0, 8); // profile_compat
  bw.writeBits(31, 8); // level_idc 3.1
  bw.writeUE(0); // seq_parameter_set_id
  bw.writeUE(0); // log2_max_frame_num_minus4
  bw.writeUE(0); // pic_order_cnt_type
  bw.writeUE(0); // log2_max_pic_order_cnt_lsb_minus4
  bw.writeUE(1); // max_num_ref_frames
  bw.writeBit(0); // gaps_in_frame_num_value_allowed_flag
  bw.writeUE(width / 16 - 1);
  bw.writeUE(height / 16 - 1);
  bw.writeBit(1); // frame_mbs_only_flag
  bw.writeBit(1); // direct_8x8_inference_flag
  bw.writeBit(0); // frame_cropping_flag
  bw.writeBit(0); // vui_parameters_present_flag
  return bw.toBytes();
}

function concatBytes(parts) {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function encodePesTs33(prefixBits4, ts33) {
  const wrapped = ((ts33 % 0x200000000) + 0x200000000) % 0x200000000;
  const hi3 = Math.floor(wrapped / 0x40000000) & 0x07;
  const rem = wrapped - hi3 * 0x40000000;
  const b0 = ((prefixBits4 & 0x0f) << 4) | (hi3 << 1) | 0x01;
  const b1 = (rem >>> 22) & 0xff;
  const b2 = (((rem >>> 15) & 0x7f) << 1) | 0x01;
  const b3 = (rem >>> 7) & 0xff;
  const b4 = ((rem & 0x7f) << 1) | 0x01;
  return new Uint8Array([b0, b1, b2, b3, b4]);
}

function buildPes(streamId, pts, dts, payload) {
  const hasDts = dts !== null && dts !== undefined && dts !== pts;
  const headerData = hasDts
    ? concatBytes([encodePesTs33(0x03, pts), encodePesTs33(0x01, dts)])
    : encodePesTs33(0x02, pts);
  const header = new Uint8Array(9);
  header[0] = 0x00;
  header[1] = 0x00;
  header[2] = 0x01;
  header[3] = streamId & 0xff;
  header[4] = 0x00; // unbounded video PES
  header[5] = 0x00;
  header[6] = 0x80;
  header[7] = hasDts ? 0xc0 : 0x80;
  header[8] = headerData.byteLength;
  return concatBytes([header, headerData, payload]);
}

function packetizeTs(pid, data, ccState) {
  const packets = [];
  let offset = 0;
  let first = true;
  while (offset < data.byteLength) {
    const pkt = new Uint8Array(188);
    pkt.fill(0xff);
    pkt[0] = 0x47;
    const remaining = data.byteLength - offset;
    const chunkLen = Math.min(184, remaining);
    const padLen = 184 - chunkLen;
    const cc = (ccState[pid] ?? 0) & 0x0f;
    ccState[pid] = (cc + 1) & 0x0f;
    pkt[1] = (first ? 0x40 : 0x00) | ((pid >>> 8) & 0x1f);
    pkt[2] = pid & 0xff;
    if (padLen === 0) {
      pkt[3] = 0x10 | cc;
      pkt.set(data.subarray(offset, offset + chunkLen), 4);
    } else if (padLen === 1) {
      pkt[3] = 0x30 | cc;
      pkt[4] = 0;
      pkt.set(data.subarray(offset, offset + chunkLen), 5);
    } else {
      pkt[3] = 0x30 | cc;
      pkt[4] = padLen - 1;
      pkt[5] = 0x00;
      pkt.set(data.subarray(offset, offset + chunkLen), 4 + padLen);
    }
    packets.push(pkt);
    offset += chunkLen;
    first = false;
  }
  return concatBytes(packets);
}

function buildPatPacket(pmtPid, ccState) {
  const sec = new Uint8Array([
    0x00, // pointer_field
    0x00, // table_id PAT
    0xb0,
    0x0d, // section_length = 13 (5 header + 4 prog + 4 crc)
    0x00,
    0x01, // transport_stream_id
    0xc1,
    0x00,
    0x00,
    0x00,
    0x01, // program 1
    0xe0 | ((pmtPid >>> 8) & 0x1f),
    pmtPid & 0xff,
    0x00,
    0x00,
    0x00,
    0x00, // dummy CRC
  ]);
  return packetizeTs(0x0000, sec, ccState);
}

function buildPmtPacket(pmtPid, streams, ccState) {
  const entries = [];
  for (const s of streams) {
    entries.push(s.type, 0xe0 | ((s.pid >>> 8) & 0x1f), s.pid & 0xff, 0xf0, 0x00);
  }
  const sectionLen = 9 + entries.length + 4;
  const sec = new Uint8Array([
    0x00, // pointer_field
    0x02, // table_id PMT
    0xb0 | ((sectionLen >>> 8) & 0x0f),
    sectionLen & 0xff,
    0x00,
    0x01, // program 1
    0xc1,
    0x00,
    0x00,
    0xe1,
    0x00, // PCR PID
    0xf0,
    0x00, // program_info_length = 0
    ...entries,
    0x00,
    0x00,
    0x00,
    0x00, // dummy CRC
  ]);
  return packetizeTs(pmtPid, sec, ccState);
}

function buildAdtsFrame(rawPayload, sampleRateIdx = 3, channelConfig = 2) {
  const frameLen = 7 + rawPayload.byteLength;
  const hdr = new Uint8Array(7);
  hdr[0] = 0xff;
  hdr[1] = 0xf1; // MPEG-4, Layer 0, no CRC
  hdr[2] = (1 << 6) | ((sampleRateIdx & 0x0f) << 2) | ((channelConfig >>> 2) & 0x01);
  hdr[3] = ((channelConfig & 0x03) << 6) | ((frameLen >>> 11) & 0x03);
  hdr[4] = (frameLen >>> 3) & 0xff;
  hdr[5] = ((frameLen & 0x07) << 5) | 0x1f;
  hdr[6] = 0xfc;
  return concatBytes([hdr, rawPayload]);
}

function buildSyntheticTsSegment({
  baseDts,
  videoStreamType = 0x1b,
  includeAudio = true,
  width = 1280,
  height = 720,
}) {
  const ccState = {};
  const pmtPid = 0x1000;
  const videoPid = 0x0100;
  const audioPid = 0x0101;

  const streams = [{ type: videoStreamType, pid: videoPid }];
  if (includeAudio) streams.push({ type: 0x0f, pid: audioPid });

  const startCode = new Uint8Array([0x00, 0x00, 0x00, 0x01]);
  const sps = buildBaselineSps(width, height);
  const pps = new Uint8Array([0x68, 0xce, 0x3c, 0x80]);
  const idr = new Uint8Array([0x65, 0x88, 0x84, 0x00, 0x33, 0xff, 0xaa, 0xbb]);
  const pFrame = new Uint8Array([0x41, 0x9a, 0x24, 0x00, 0x11, 0x22, 0x33, 0x44]);

  const videoPes1 = buildPes(
    0xe0,
    baseDts,
    baseDts,
    concatBytes([startCode, sps, startCode, pps, startCode, idr]),
  );
  // Second frame exercises signed CTS (pts = dts + 3000)
  const videoPes2 = buildPes(
    0xe0,
    baseDts + 6000,
    baseDts + 3000,
    concatBytes([startCode, pFrame]),
  );

  const parts = [
    buildPatPacket(pmtPid, ccState),
    buildPmtPacket(pmtPid, streams, ccState),
    packetizeTs(videoPid, videoPes1, ccState),
    packetizeTs(videoPid, videoPes2, ccState),
  ];

  if (includeAudio) {
    const aac1 = buildAdtsFrame(new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]));
    const aac2 = buildAdtsFrame(new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1d]));
    const audioPes = buildPes(0xc0, baseDts, null, concatBytes([aac1, aac2]));
    parts.push(packetizeTs(audioPid, audioPes, ccState));
  }

  return concatBytes(parts);
}

function listTopLevelBoxes(bytes) {
  const boxes = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  while (pos + 8 <= bytes.byteLength) {
    let size = view.getUint32(pos, false);
    const type = String.fromCharCode(
      bytes[pos + 4],
      bytes[pos + 5],
      bytes[pos + 6],
      bytes[pos + 7],
    );
    let headerSize = 8;
    if (size === 1) {
      assert.ok(pos + 16 <= bytes.byteLength, `64-bit box header ${type} fits within buffer`);
      size = Number(view.getBigUint64(pos + 8, false));
      headerSize = 16;
    }
    assert.ok(
      size >= headerSize && pos + size <= bytes.byteLength,
      `valid ISO-BMFF box ${type} size=${size}`,
    );
    boxes.push({ type, offset: pos, size, headerSize });
    pos += size;
  }
  assert.equal(pos, bytes.byteLength, "MP4 byte stream must terminate cleanly on box boundary");
  return boxes;
}

function findBoxOffset(bytes, fourcc, start = 0) {
  const target = [...fourcc].map((c) => c.charCodeAt(0));
  outer: for (let i = start; i <= bytes.byteLength - 4; i++) {
    for (let j = 0; j < 4; j++) {
      if (bytes[i + j] !== target[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function readMvhdDuration(bytes) {
  const fourccPos = findBoxOffset(bytes, "mvhd");
  assert.ok(fourccPos >= 4, "mvhd box must exist");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[fourccPos + 4];
  if (version === 1) {
    const timescale = view.getUint32(fourccPos + 4 + 4 + 16, false);
    const duration = Number(view.getBigUint64(fourccPos + 4 + 4 + 20, false));
    return { version, timescale, duration };
  }
  const timescale = view.getUint32(fourccPos + 4 + 4 + 8, false);
  const duration = view.getUint32(fourccPos + 4 + 4 + 12, false);
  return { version, timescale, duration };
}

function readStssEntries(bytes) {
  const fourccPos = findBoxOffset(bytes, "stss");
  assert.ok(fourccPos >= 4, "stss sync-sample table must exist");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(fourccPos + 8, false);
  const entries = [];
  for (let i = 0; i < count; i++) {
    entries.push(view.getUint32(fourccPos + 12 + i * 4, false));
  }
  return entries;
}

function readAllStcoOffsets(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offsets = [];
  let cursor = 0;
  while (true) {
    const pos = findBoxOffset(bytes, "stco", cursor);
    if (pos < 0) break;
    const count = view.getUint32(pos + 8, false);
    for (let i = 0; i < count; i++) {
      offsets.push(view.getUint32(pos + 12 + i * 4, false));
    }
    cursor = pos + 4;
  }
  return offsets;
}

function createSeekableSink() {
  let buf = new Uint8Array(0);
  let cursor = 0;
  const seekCalls = [];
  let closed = false;
  let aborted = false;

  return {
    sink: {
      write(chunk) {
        const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        const end = cursor + u8.byteLength;
        if (end > buf.byteLength) {
          const grown = new Uint8Array(end);
          grown.set(buf, 0);
          buf = grown;
        }
        buf.set(u8, cursor);
        cursor = end;
      },
      seek(position) {
        seekCalls.push(position);
        cursor = position;
      },
      close() {
        closed = true;
      },
      abort() {
        aborted = true;
      },
    },
    getBytes: () => buf,
    getSeekCalls: () => seekCalls,
    isClosed: () => closed,
    isAborted: () => aborted,
  };
}

await test("client-side HLS -> standard seekable MP4 remuxer", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, "..");
  const srcPath = path.resolve(root, "src/lib/client-mp4-remuxer.ts");
  const source = fs.readFileSync(srcPath, "utf8");

  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const probeDir = path.resolve(root, "node_modules/.cache/sk-test-probes");
  fs.mkdirSync(probeDir, { recursive: true });
  const probeFile = path.resolve(probeDir, "__client_mp4_remuxer_probe.mjs");
  fs.writeFileSync(probeFile, js);

  try {
    const mod = await import(pathToFileURL(probeFile).href);
    const {
      CLIENT_REMUX_MAX_BLOB_BYTES,
      UnsupportedClientRemuxError,
      isAbortError,
      parseHlsMediaPlaylist,
      remuxHlsToMp4,
    } = mod;

    // 1) Multi-segment H.264 + AAC remux (Blob mode)
    const seg1 = buildSyntheticTsSegment({ baseDts: 90000, width: 1280, height: 720 });
    const seg2 = buildSyntheticTsSegment({ baseDts: 96000, width: 1280, height: 720 });
    const playlist = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:4",
      "#EXTINF:2.0,",
      "seg_00001.ts?exp=9999&sig=abc",
      "#EXTINF:2.0,",
      "seg_00002.ts?exp=9999&sig=def",
      "#EXT-X-ENDLIST",
    ].join("\n");

    const mockFetch = async (url) => {
      const s = String(url);
      if (s.includes("manifest.m3u8")) {
        return new Response(playlist, { status: 200 });
      }
      if (s.includes("seg_00001.ts")) {
        return new Response(seg1, { status: 200 });
      }
      if (s.includes("seg_00002.ts")) {
        return new Response(seg2, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const progressEvents = [];
    const result = await remuxHlsToMp4({
      playlistUrl: "/media/rec1/manifest.m3u8?exp=9999&sig=xyz",
      fetchImpl: mockFetch,
      onProgress: (p) => progressEvents.push(p),
    });

    assert.equal(result.width, 1280);
    assert.equal(result.height, 720);
    assert.equal(result.hasAudio, true);
    assert.equal(result.segmentCount, 2);
    assert.equal(result.streamedToDisk, false);
    assert.ok(result.blob instanceof Blob);
    assert.ok(progressEvents.some((p) => p.phase === "done" && p.percent === 100));

    const mp4Bytes = new Uint8Array(await result.blob.arrayBuffer());
    const topBoxes = listTopLevelBoxes(mp4Bytes);
    // Faststart Blob layout: ftyp -> moov -> mdat (non-fragmented, universally seekable)
    assert.deepEqual(
      topBoxes.map((b) => b.type),
      ["ftyp", "moov", "mdat"],
    );
    for (const requiredFourCc of [
      "mvhd",
      "tkhd",
      "mdhd",
      "avc1",
      "avcC",
      "mp4a",
      "esds",
      "stts",
      "ctts",
      "stss",
      "stsc",
      "stsz",
      "stco",
    ]) {
      assert.ok(
        findBoxOffset(mp4Bytes, requiredFourCc) >= 0,
        `output MP4 must contain ${requiredFourCc} box`,
      );
    }
    for (const liveFragmentFourCc of ["mvex", "moof", "tfdt", "trun"]) {
      assert.equal(
        findBoxOffset(mp4Bytes, liveFragmentFourCc),
        -1,
        `output MP4 must not emit live-style fMP4 box ${liveFragmentFourCc}`,
      );
    }

    const blobMvhd = readMvhdDuration(mp4Bytes);
    assert.equal(blobMvhd.timescale, 90000);
    assert.equal(blobMvhd.duration, 12000, "mvhd duration must equal total 4 frames * 3000 ticks");
    assert.deepEqual(
      readStssEntries(mp4Bytes),
      [1, 3],
      "stss must index both IDR keyframes (samples 1 and 3)",
    );
    const blobMdat = topBoxes[2];
    const blobMdatPayloadStart = blobMdat.offset + blobMdat.headerSize;
    const blobMdatPayloadEnd = blobMdat.offset + blobMdat.size;
    const blobChunkOffsets = readAllStcoOffsets(mp4Bytes);
    assert.equal(blobChunkOffsets.length, 4, "2 video chunks + 2 audio chunks");
    for (const off of blobChunkOffsets) {
      assert.ok(
        off >= blobMdatPayloadStart && off < blobMdatPayloadEnd,
        `stco offset ${off} must lie within mdat [${blobMdatPayloadStart}, ${blobMdatPayloadEnd})`,
      );
    }

    // 2) Streaming seekable writableSink mode emits valid ftyp -> mdat(64-bit) -> moov
    const diskSink = createSeekableSink();
    const streamRes = await remuxHlsToMp4({
      playlistUrl: "/media/rec1/manifest.m3u8?exp=9999&sig=xyz",
      fetchImpl: mockFetch,
      writableSink: diskSink.sink,
    });
    assert.equal(streamRes.blob, null);
    assert.equal(streamRes.streamedToDisk, true);
    assert.equal(diskSink.isClosed(), true);
    assert.deepEqual(diskSink.getSeekCalls(), [32 + 8], "must seek back to patch 64-bit mdat size");

    const diskBytes = diskSink.getBytes();
    const diskBoxes = listTopLevelBoxes(diskBytes);
    assert.deepEqual(
      diskBoxes.map((b) => b.type),
      ["ftyp", "mdat", "moov"],
    );
    assert.equal(diskBoxes[1].headerSize, 16, "disk streaming mdat uses 64-bit extended size");
    assert.deepEqual(
      diskBytes.subarray(
        diskBoxes[1].offset + diskBoxes[1].headerSize,
        diskBoxes[1].offset + diskBoxes[1].size,
      ),
      mp4Bytes.subarray(blobMdatPayloadStart, blobMdatPayloadEnd),
      "disk-streamed mdat media payload must be byte-identical to Blob mode",
    );
    assert.equal(readMvhdDuration(diskBytes).duration, 12000);
    assert.deepEqual(readStssEntries(diskBytes), [1, 3]);
    const diskMdatStart = diskBoxes[1].offset + diskBoxes[1].headerSize;
    const diskMdatEnd = diskBoxes[1].offset + diskBoxes[1].size;
    for (const off of readAllStcoOffsets(diskBytes)) {
      assert.ok(
        off >= diskMdatStart && off < diskMdatEnd,
        `disk stco offset ${off} must lie within mdat [${diskMdatStart}, ${diskMdatEnd})`,
      );
    }

    // 2b) Non-seekable writableSink rejects immediately and aborts sink so no handle leaks
    let nonSeekableAborted = false;
    await assert.rejects(
      () =>
        remuxHlsToMp4({
          playlistUrl: "/media/rec1/manifest.m3u8?exp=9999&sig=xyz",
          fetchImpl: mockFetch,
          writableSink: {
            write() {},
            close() {},
            abort() {
              nonSeekableAborted = true;
            },
          },
        }),
      UnsupportedClientRemuxError,
    );
    assert.equal(nonSeekableAborted, true);

    // 3) 33-bit PTS/DTS wraparound across 2^33 boundary
    const nearWrap = 0x200000000 - 3000;
    const afterWrap = 3000;
    const wrapSeg1 = buildSyntheticTsSegment({ baseDts: nearWrap, includeAudio: false });
    const wrapSeg2 = buildSyntheticTsSegment({ baseDts: afterWrap, includeAudio: false });
    const wrapResult = await remuxHlsToMp4({
      playlistUrl: "https://example.test/wrap/manifest.m3u8",
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.endsWith(".m3u8")) {
          return new Response("#EXTM3U\n#EXTINF:2.0,\na.ts\n#EXTINF:2.0,\nb.ts\n#EXT-X-ENDLIST", {
            status: 200,
          });
        }
        return new Response(s.endsWith("a.ts") ? wrapSeg1 : wrapSeg2, { status: 200 });
      },
    });
    const wrapBytes = new Uint8Array(await wrapResult.blob.arrayBuffer());
    assert.deepEqual(
      listTopLevelBoxes(wrapBytes).map((b) => b.type),
      ["ftyp", "moov", "mdat"],
    );
    assert.equal(readMvhdDuration(wrapBytes).duration, 12000);
    assert.deepEqual(readStssEntries(wrapBytes), [1, 3]);

    // 4) Unsupported playlist features throw UnsupportedClientRemuxError
    assert.throws(
      () =>
        parseHlsMediaPlaylist(
          '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:2.0,\na.ts',
          "/m.m3u8",
        ),
      UnsupportedClientRemuxError,
    );
    assert.throws(
      () => parseHlsMediaPlaylist("#EXTM3U\n#EXT-X-DISCONTINUITY\n#EXTINF:2.0,\na.ts", "/m.m3u8"),
      UnsupportedClientRemuxError,
    );
    assert.throws(
      () =>
        parseHlsMediaPlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.0,\na.ts', "/m.m3u8"),
      UnsupportedClientRemuxError,
    );

    // 5) HEVC (0x24) throws UnsupportedClientRemuxError for server fallback
    const hevcSeg = buildSyntheticTsSegment({ baseDts: 90000, videoStreamType: 0x24 });
    await assert.rejects(
      () =>
        remuxHlsToMp4({
          playlistUrl: "/hevc/manifest.m3u8",
          fetchImpl: async (url) =>
            String(url).endsWith(".m3u8")
              ? new Response("#EXTM3U\n#EXTINF:2.0,\nh.ts\n#EXT-X-ENDLIST", { status: 200 })
              : new Response(hevcSeg, { status: 200 }),
        }),
      UnsupportedClientRemuxError,
    );

    // 6) Oversized estimatedBytes without writableSink rejects immediately
    await assert.rejects(
      () =>
        remuxHlsToMp4({
          playlistUrl: "/huge/manifest.m3u8",
          estimatedBytes: CLIENT_REMUX_MAX_BLOB_BYTES + 1,
          fetchImpl: mockFetch,
        }),
      UnsupportedClientRemuxError,
    );

    // 7) AbortController cancellation stops immediately and aborts sink
    const ctrl = new AbortController();
    let sinkAborted = false;
    await assert.rejects(
      () =>
        remuxHlsToMp4({
          playlistUrl: "/media/rec1/manifest.m3u8",
          signal: ctrl.signal,
          writableSink: {
            write() {
              ctrl.abort();
            },
            seek() {},
            close() {},
            abort() {
              sinkAborted = true;
            },
          },
          fetchImpl: mockFetch,
          prefetchCount: 1,
        }),
      (err) => isAbortError(err),
    );
    assert.equal(sinkAborted, true);

    console.log("client-side HLS -> standard seekable MP4 remuxer: OK");
  } finally {
    fs.rmSync(probeFile, { force: true });
  }
});
