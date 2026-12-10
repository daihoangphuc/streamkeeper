//! End-to-end integration tests for `streamkeeper-transmuxer`.
//!
//! Covers real FFmpeg-generated H.264+AAC FLV & HLS inputs, `ffprobe` validation
//! of produced MPEG-TS segments, concurrent multi-stream daemon multiplexing,
//! graceful mid-stream stop flush, and unsupported-format fallback signaling.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tempfile::tempdir;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

use streamkeeper_transmuxer::error::EXIT_CODE_UNSUPPORTED;
use streamkeeper_transmuxer::fmp4::ContainerFormat;
use streamkeeper_transmuxer::http_client::HttpClientPool;
use streamkeeper_transmuxer::pipeline::{run_probe, run_record, InputProtocol, RecordRequest};

fn find_tool(name: &str) -> Option<PathBuf> {
    let exe = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let cand = dir.join(&exe);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    if cfg!(windows) {
        let fallback = PathBuf::from(r"C:\ffmpeg\bin").join(&exe);
        if fallback.is_file() {
            return Some(fallback);
        }
    }
    None
}

/// Minimal async HTTP/1.1 static file server for loopback E2E testing.
async fn start_fixture_server(files: HashMap<String, Vec<u8>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local_addr");
    let files = Arc::new(files);

    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let map = Arc::clone(&files);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = match sock.read(&mut buf).await {
                    Ok(n) if n > 0 => n,
                    _ => return,
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let raw_path = first_line.split_whitespace().nth(1).unwrap_or("/");
                let path = raw_path.split('?').next().unwrap_or("/");

                if let Some(body) = map.get(path) {
                    let ct = if path.ends_with(".m3u8") {
                        "application/vnd.apple.mpegurl"
                    } else if path.ends_with(".flv") {
                        "video/x-flv"
                    } else {
                        "video/mp2t"
                    };
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(body).await;
                } else {
                    let _ = sock
                        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                }
            });
        }
    });

    format!("http://{addr}")
}

type FixtureFiles = HashMap<String, Vec<u8>>;

fn generate_real_flv_and_hls(dir: &Path) -> Option<(Vec<u8>, FixtureFiles)> {
    let ffmpeg = find_tool("ffmpeg")?;
    let flv_path = dir.join("sample.flv");
    let status = Command::new(&ffmpeg)
        .args([
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=320x240:rate=25",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=44100",
            "-t",
            "5",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-bf",
            "2", // include real B-frames to verify PTS != DTS handling!
            "-g",
            "25",
            "-c:a",
            "aac",
            "-ar",
            "44100",
            "-ac",
            "2",
            "-f",
            "flv",
        ])
        .arg(&flv_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .ok()?;
    assert!(status.success(), "ffmpeg failed generating sample.flv");
    let flv_bytes = std::fs::read(&flv_path).expect("read flv");

    let hls_dir = dir.join("hls_src");
    std::fs::create_dir_all(&hls_dir).expect("mkdir hls_src");
    let m3u8_path = hls_dir.join("live.m3u8");
    let status2 = Command::new(&ffmpeg)
        .args([
            "-y",
            "-i",
        ])
        .arg(&flv_path)
        .args([
            "-c",
            "copy",
            "-f",
            "hls",
            "-hls_time",
            "2",
            "-hls_list_size",
            "0",
        ])
        .arg(&m3u8_path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .ok()?;
    assert!(status2.success(), "ffmpeg failed generating sample HLS");

    let mut hls_files = HashMap::new();
    for entry in std::fs::read_dir(&hls_dir).expect("read hls_src") {
        let entry = entry.expect("dir entry");
        let name = entry.file_name().to_string_lossy().into_owned();
        let data = std::fs::read(entry.path()).expect("read hls file");
        hls_files.insert(format!("/hls/{name}"), data);
    }
    Some((flv_bytes, hls_files))
}

fn ffprobe_codecs(path: &Path) -> Vec<String> {
    let ffprobe = find_tool("ffprobe").expect("ffprobe must exist alongside ffmpeg");
    let out = Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .expect("run ffprobe");
    assert!(
        out.status.success(),
        "ffprobe failed on {}: {}",
        path.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.trim().to_owned())
        .filter(|l| !l.is_empty())
        .collect()
}

fn ffprobe_missing_video_pts_count(path: &Path) -> usize {
    let ffprobe = find_tool("ffprobe").expect("ffprobe");
    let out = Command::new(ffprobe)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "packet=pts_time",
            "-of",
            "csv=p=0",
        ])
        .arg(path)
        .output()
        .expect("ffprobe packets");
    assert!(out.status.success());
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| {
            let t = l.trim();
            t.is_empty() || t == "N/A"
        })
        .count()
}

#[tokio::test]
async fn real_flv_and_hls_transmux_validates_cleanly_with_ffprobe() {
    let tmp = tempdir().expect("tempdir");
    let Some((flv_bytes, mut files)) = generate_real_flv_and_hls(tmp.path()) else {
        eprintln!("skipping real media test: ffmpeg not found");
        return;
    };
    files.insert("/live.flv".to_owned(), flv_bytes);
    files.insert(
        "/encrypted.m3u8".to_owned(),
        b"#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-KEY:METHOD=AES-128,URI=\"https://example.com/k\"\n#EXTINF:2.0,\nseg0.ts\n"
            .to_vec(),
    );

    let base_url = start_fixture_server(files).await;
    let pool = HttpClientPool::new().expect("pool");

    // 1. Probe FLV + HLS
    let flv_probe = run_probe(
        &pool,
        &format!("{base_url}/live.flv"),
        InputProtocol::Flv,
        &[],
        None,
        5_000,
    )
    .await
    .expect("probe flv");
    assert!(flv_probe.has_video);
    assert_eq!(flv_probe.protocol, "flv");

    let hls_probe = run_probe(
        &pool,
        &format!("{base_url}/hls/live.m3u8"),
        InputProtocol::Hls,
        &[],
        None,
        5_000,
    )
    .await
    .expect("probe hls");
    assert!(hls_probe.has_video);
    assert_eq!(hls_probe.protocol, "hls");

    // 2. Encrypted HLS triggers Unsupported error for FFmpeg fallback
    let enc_err = run_probe(
        &pool,
        &format!("{base_url}/encrypted.m3u8"),
        InputProtocol::Hls,
        &[],
        None,
        5_000,
    )
    .await
    .expect_err("encrypted HLS must return Unsupported");
    assert!(enc_err.is_unsupported());
    assert_eq!(enc_err.exit_code(), EXIT_CODE_UNSUPPORTED);

    // 3. Record FLV -> MPEG-TS/HLS segments
    let flv_out = tmp.path().join("out_flv");
    let (_tx1, rx1) = watch::channel(false);
    let flv_res = run_record(
        &pool,
        &RecordRequest {
            url: format!("{base_url}/live.flv"),
            out_dir: flv_out.clone(),
            start_number: 0,
            discontinuity: false,
            segment_seconds: 2,
            headers: vec![("User-Agent".into(), "StreamKeeperTest/1.0".into())],
            proxy: None,
            protocol: InputProtocol::Flv,
            rw_timeout_ms: 10_000,
            container: ContainerFormat::Ts,
        },
        rx1,
    )
    .await
    .expect("record flv");

    assert!(
        flv_res.segments_written >= 2,
        "expected >=2 segments from 5s FLV, got {}",
        flv_res.segments_written
    );
    assert_eq!(flv_res.resolution.as_deref(), Some("320x240"));
    assert_eq!(flv_res.video_codec.as_deref(), Some("h264"));
    assert_eq!(flv_res.audio_codec.as_deref(), Some("aac"));
    let flv_meta: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(flv_out.join("stream_meta.json")).expect("flv stream_meta.json"),
    )
    .expect("parse flv stream_meta");
    assert_eq!(flv_meta["resolution"], "320x240");
    assert_eq!(flv_meta["video_codec"], "h264");
    assert_eq!(flv_meta["audio_codec"], "aac");
    let flv_m3u8 = std::fs::read_to_string(flv_out.join("index.m3u8")).expect("flv m3u8");
    assert!(flv_m3u8.contains("#EXT-X-INDEPENDENT-SEGMENTS"));
    assert!(!flv_m3u8.contains("#EXT-X-ENDLIST"));

    for idx in 0..flv_res.segments_written {
        let seg_path = flv_out.join(format!("seg_{idx:05}.ts"));
        assert!(seg_path.is_file(), "missing {}", seg_path.display());
        let codecs = ffprobe_codecs(&seg_path);
        assert!(codecs.contains(&"h264".to_owned()), "missing h264 in {codecs:?}");
        assert!(codecs.contains(&"aac".to_owned()), "missing aac in {codecs:?}");
        assert_eq!(
            ffprobe_missing_video_pts_count(&seg_path),
            0,
            "segment {} has missing video PTS!",
            seg_path.display()
        );
    }

    // 4. Record HLS -> MPEG-TS/HLS segments
    let hls_out = tmp.path().join("out_hls");
    let (_tx2, rx2) = watch::channel(false);
    let hls_res = run_record(
        &pool,
        &RecordRequest {
            url: format!("{base_url}/hls/live.m3u8"),
            out_dir: hls_out.clone(),
            start_number: 3,
            discontinuity: true,
            segment_seconds: 2,
            headers: vec![],
            proxy: None,
            protocol: InputProtocol::Hls,
            rw_timeout_ms: 10_000,
            container: ContainerFormat::Ts,
        },
        rx2,
    )
    .await
    .expect("record hls");

    assert!(hls_res.segments_written >= 2);
    assert_eq!(hls_res.resolution.as_deref(), Some("320x240"));
    assert_eq!(hls_res.video_codec.as_deref(), Some("h264"));
    assert_eq!(hls_res.audio_codec.as_deref(), Some("aac"));
    let seg3 = hls_out.join("seg_00003.ts");
    assert!(seg3.is_file());
    let codecs_hls = ffprobe_codecs(&seg3);
    assert!(codecs_hls.contains(&"h264".to_owned()));
    assert!(codecs_hls.contains(&"aac".to_owned()));
    assert_eq!(ffprobe_missing_video_pts_count(&seg3), 0);

    // 5. Record FLV -> CMAF / fMP4 (`init.mp4` + `seg_XXXXX.m4s` + `#EXT-X-VERSION:7`)
    let fmp4_out = tmp.path().join("out_fmp4_flv");
    let (_tx3, rx3) = watch::channel(false);
    let fmp4_res = run_record(
        &pool,
        &RecordRequest {
            url: format!("{base_url}/live.flv"),
            out_dir: fmp4_out.clone(),
            start_number: 0,
            discontinuity: false,
            segment_seconds: 2,
            headers: vec![("User-Agent".into(), "StreamKeeperTest/1.0".into())],
            proxy: None,
            protocol: InputProtocol::Flv,
            rw_timeout_ms: 10_000,
            container: ContainerFormat::Fmp4,
        },
        rx3,
    )
    .await
    .expect("record flv fmp4");

    assert!(fmp4_res.segments_written >= 2);
    assert_eq!(fmp4_res.resolution.as_deref(), Some("320x240"));
    assert_eq!(fmp4_res.video_codec.as_deref(), Some("h264"));
    assert_eq!(fmp4_res.audio_codec.as_deref(), Some("aac"));
    assert!(fmp4_out.join("init.mp4").is_file());
    assert!(fmp4_out.join("seg_00000.m4s").is_file());
    let fmp4_m3u8 = std::fs::read_to_string(fmp4_out.join("index.m3u8")).expect("fmp4 m3u8");
    assert!(fmp4_m3u8.contains("#EXT-X-VERSION:7"));
    assert!(fmp4_m3u8.contains("#EXT-X-MAP:URI=\"init.mp4\""));
    assert!(fmp4_m3u8.contains("seg_00000.m4s"));

    // Validate combined `init.mp4 + seg_00000.m4s` and full HLS fMP4 playlist with real ffprobe + ffmpeg export!
    let mut combined_seg = std::fs::read(fmp4_out.join("init.mp4")).expect("read init.mp4");
    combined_seg.extend_from_slice(&std::fs::read(fmp4_out.join("seg_00000.m4s")).expect("read m4s"));
    let combined_path = tmp.path().join("combined_fmp4_seg0.mp4");
    std::fs::write(&combined_path, &combined_seg).expect("write combined");
    let fmp4_codecs = ffprobe_codecs(&combined_path);
    assert!(fmp4_codecs.contains(&"h264".to_owned()), "fmp4 missing h264: {fmp4_codecs:?}");
    assert!(fmp4_codecs.contains(&"aac".to_owned()), "fmp4 missing aac: {fmp4_codecs:?}");
    assert_eq!(ffprobe_missing_video_pts_count(&combined_path), 0);

    // Verify FFmpeg remux of fMP4 HLS playlist -> faststart MP4 succeeds cleanly
    let ffmpeg = find_tool("ffmpeg").expect("ffmpeg");
    let vod_m3u8 = format!("{fmp4_m3u8}#EXT-X-ENDLIST\n");
    let vod_path = fmp4_out.join("vod.m3u8");
    std::fs::write(&vod_path, &vod_m3u8).expect("write vod");
    let exported_mp4 = tmp.path().join("exported_from_fmp4.mp4");
    let exported_mp4_for_task = exported_mp4.clone();
    let export_out = tokio::task::spawn_blocking(move || {
        Command::new(&ffmpeg)
            .args([
                "-y",
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-allowed_extensions",
                "ts,m3u8,m4s,mp4",
                "-protocol_whitelist",
                "file,crypto",
                "-i",
            ])
            .arg(&vod_path)
            .args([
                "-c:v",
                "copy",
                "-c:a",
                "copy",
                "-bsf:a",
                "aac_adtstoasc",
                "-movflags",
                "+faststart",
                "-f",
                "mp4",
            ])
            .arg(&exported_mp4_for_task)
            .output()
    })
    .await
    .expect("join ffmpeg export")
    .expect("ffmpeg export fmp4");
    assert!(
        export_out.status.success(),
        "ffmpeg export from fMP4 failed: {}",
        String::from_utf8_lossy(&export_out.stderr)
    );
    assert!(std::fs::metadata(&exported_mp4).expect("stat mp4").len() > 10_000);

    // 6. Record HLS -> CMAF / fMP4 (synthesizing avcC from inline Annex-B SPS/PPS!)
    let fmp4_hls_out = tmp.path().join("out_fmp4_hls");
    let (_tx4, rx4) = watch::channel(false);
    let fmp4_hls_res = run_record(
        &pool,
        &RecordRequest {
            url: format!("{base_url}/hls/live.m3u8"),
            out_dir: fmp4_hls_out.clone(),
            start_number: 0,
            discontinuity: false,
            segment_seconds: 2,
            headers: vec![],
            proxy: None,
            protocol: InputProtocol::Hls,
            rw_timeout_ms: 10_000,
            container: ContainerFormat::Fmp4,
        },
        rx4,
    )
    .await
    .expect("record hls fmp4");
    assert!(fmp4_hls_res.segments_written >= 2);
    assert_eq!(fmp4_hls_res.resolution.as_deref(), Some("320x240"));
    assert_eq!(fmp4_hls_res.video_codec.as_deref(), Some("h264"));
    assert_eq!(fmp4_hls_res.audio_codec.as_deref(), Some("aac"));
    assert!(fmp4_hls_out.join("init.mp4").is_file());
    assert!(fmp4_hls_out.join("seg_00000.m4s").is_file());

    let mut combined_hls = std::fs::read(fmp4_hls_out.join("init.mp4")).expect("read hls init");
    combined_hls.extend_from_slice(&std::fs::read(fmp4_hls_out.join("seg_00000.m4s")).expect("read hls m4s"));
    let combined_hls_path = tmp.path().join("combined_fmp4_hls_seg0.mp4");
    std::fs::write(&combined_hls_path, &combined_hls).expect("write combined hls");
    let hls_fmp4_codecs = ffprobe_codecs(&combined_hls_path);
    assert!(hls_fmp4_codecs.contains(&"h264".to_owned()));
    assert!(hls_fmp4_codecs.contains(&"aac".to_owned()));
}

#[tokio::test]
async fn daemon_multiplexes_concurrent_streams_and_handles_graceful_stop() {
    let tmp = tempdir().expect("tempdir");
    let Some((flv_bytes, mut files)) = generate_real_flv_and_hls(tmp.path()) else {
        return;
    };
    files.insert("/live.flv".to_owned(), flv_bytes);
    let base_url = start_fixture_server(files).await;

    // Spawn compiled transmuxer binary in daemon mode over loopback TCP
    let bin = env!("CARGO_BIN_EXE_streamkeeper-transmuxer");
    let mut child = Command::new(bin)
        .args(["daemon", "--listen", "127.0.0.1:0"])
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn daemon");

    let stdout = child.stdout.take().expect("daemon stdout");
    let addr = tokio::task::spawn_blocking(move || {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(stdout);
        let mut ready_line = String::new();
        reader.read_line(&mut ready_line).expect("read READY");
        ready_line
            .trim()
            .strip_prefix("READY tcp://")
            .expect("expected READY tcp://<addr>")
            .to_owned()
    })
    .await
    .expect("read READY join");

    async fn rpc_call(addr: &str, payload: serde_json::Value) -> serde_json::Value {
        let mut stream = TcpStream::connect(addr).await.expect("connect daemon");
        let mut msg = serde_json::to_string(&payload).expect("serialize");
        msg.push('\n');
        stream.write_all(msg.as_bytes()).await.expect("write rpc");
        stream.flush().await.expect("flush rpc");
        let mut br = BufReader::new(stream);
        let mut line = String::new();
        br.read_line(&mut line).await.expect("read rpc");
        serde_json::from_str(&line).expect("parse rpc json")
    }

    // Health check
    let health = rpc_call(&addr, serde_json::json!({"cmd": "health"})).await;
    assert_eq!(health["ok"], true);

    // Probe via daemon
    let probe = rpc_call(
        &addr,
        serde_json::json!({
            "cmd": "probe",
            "url": format!("{base_url}/live.flv"),
            "protocol": "flv",
            "timeout_ms": 5000,
        }),
    )
    .await;
    assert_eq!(probe["ok"], true);
    assert_eq!(probe["has_video"], true);
    assert_eq!(probe["codec"], "h264");

    // Start 4 concurrent streams in the single daemon
    let started = Instant::now();
    for i in 0..4 {
        let out_dir = tmp.path().join(format!("daemon_s{i}"));
        let resp = rpc_call(
            &addr,
            serde_json::json!({
                "cmd": "start",
                "id": format!("job-{i}"),
                "url": format!("{base_url}/live.flv"),
                "out_dir": out_dir.to_string_lossy(),
                "start_number": 0,
                "discontinuity": false,
                "segment_seconds": 2,
                "protocol": "flv",
                "rw_timeout_ms": 10000,
            }),
        )
        .await;
        assert_eq!(resp["ok"], true);
    }

    // Wait for all 4 jobs concurrently
    for i in 0..4 {
        let wait_resp = rpc_call(
            &addr,
            serde_json::json!({"cmd": "wait", "id": format!("job-{i}")}),
        )
        .await;
        assert_eq!(wait_resp["ok"], true);
        assert_eq!(wait_resp["exit_code"], 0);
        assert!(
            wait_resp["segments_written"].as_u64().unwrap_or(0) >= 2,
            "job-{i} wrote too few segments: {wait_resp}"
        );
        assert_eq!(wait_resp["resolution"], "320x240");
        assert_eq!(wait_resp["video_codec"], "h264");
        assert_eq!(wait_resp["audio_codec"], "aac");
    }
    assert!(started.elapsed() < Duration::from_secs(15));

    // Also verify fast mid-stream graceful `stop` on a slow/stalled live FLV stream
    let stall_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind stall");
    let stall_addr = stall_listener.local_addr().expect("stall addr");
    let flv_for_stall = std::fs::read(tmp.path().join("sample.flv")).expect("read sample.flv");
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = stall_listener.accept().await {
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf).await;
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: video/x-flv\r\n\r\n")
                .await;
            // Send first half (~2.5s of media), then stall like a live socket waiting on CDN
            let _ = sock.write_all(&flv_for_stall).await;
            let _ = sock.flush().await;
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    });

    let stop_out = tmp.path().join("daemon_stopped");
    let start_stop = rpc_call(
        &addr,
        serde_json::json!({
            "cmd": "start",
            "id": "job-stall-stop",
            "url": format!("http://{stall_addr}/stall.flv"),
            "out_dir": stop_out.to_string_lossy(),
            "start_number": 0,
            "discontinuity": false,
            "segment_seconds": 10,
            "protocol": "flv",
            "rw_timeout_ms": 20000,
        }),
    )
    .await;
    assert_eq!(start_stop["ok"], true);
    tokio::time::sleep(Duration::from_millis(300)).await;

    let t_stop = Instant::now();
    let stop_resp = rpc_call(
        &addr,
        serde_json::json!({"cmd": "stop", "id": "job-stall-stop"}),
    )
    .await;
    assert_eq!(stop_resp["ok"], true);
    let wait_stop = rpc_call(
        &addr,
        serde_json::json!({"cmd": "wait", "id": "job-stall-stop"}),
    )
    .await;
    assert_eq!(wait_stop["ok"], true);
    assert_eq!(wait_stop["reason"], "stopped");
    assert!(
        t_stop.elapsed() < Duration::from_secs(1),
        "graceful stop must finish in <1s even on stalled socket, took {:?}",
        t_stop.elapsed()
    );
    assert!(
        wait_stop["segments_written"].as_u64().unwrap_or(0) >= 1,
        "graceful stop must flush in-flight segment instead of dropping footage: {wait_stop}"
    );
    assert_eq!(wait_stop["resolution"], "320x240");
    assert_eq!(wait_stop["video_codec"], "h264");
    assert_eq!(wait_stop["audio_codec"], "aac");
    assert!(stop_out.join("seg_00000.ts").is_file());
    assert!(stop_out.join("index.m3u8").is_file());

    // Graceful shutdown
    let sd = rpc_call(&addr, serde_json::json!({"cmd": "shutdown"})).await;
    assert_eq!(sd["ok"], true);
    let status = tokio::task::spawn_blocking(move || child.wait())
        .await
        .expect("join wait")
        .expect("daemon wait");
    assert!(status.success());
}
