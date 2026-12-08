//! CLI & multiplexed daemon entrypoint for `streamkeeper-transmuxer`.

#![forbid(unsafe_code)]

use std::path::PathBuf;
use std::process::ExitCode;

use tokio::sync::watch;

use streamkeeper_transmuxer::daemon::run_daemon;
use streamkeeper_transmuxer::error::{TransmuxError, EXIT_CODE_UNSUPPORTED};
use streamkeeper_transmuxer::fmp4::ContainerFormat;
use streamkeeper_transmuxer::http_client::HttpClientPool;
use streamkeeper_transmuxer::pipeline::{run_probe, run_record, InputProtocol, RecordRequest};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || matches!(args[0].as_str(), "--help" | "-h") {
        print_usage();
        return ExitCode::SUCCESS;
    }
    if matches!(args[0].as_str(), "--version" | "-V") {
        println!("streamkeeper-transmuxer {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }

    // Bound Tokio threads strictly for 2 vCPU / 1 GiB VPS cgroups.
    let worker_threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 2))
        .unwrap_or(2);
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(worker_threads)
        .max_blocking_threads(4)
        .thread_stack_size(1024 * 1024)
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("failed to initialize runtime: {err}");
            return ExitCode::from(1);
        }
    };

    rt.block_on(async_main(&args))
}

async fn async_main(args: &[String]) -> ExitCode {
    match args[0].as_str() {
        "daemon" => run_daemon_cmd(&args[1..]).await,
        "probe" => run_probe_cmd(&args[1..]).await,
        "record" => run_record_cmd(&args[1..]).await,
        other => {
            eprintln!("unknown subcommand '{other}'");
            print_usage();
            ExitCode::from(2)
        }
    }
}

async fn run_daemon_cmd(args: &[String]) -> ExitCode {
    let mut listen: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--listen" if i + 1 < args.len() => {
                listen = Some(args[i + 1].clone());
                i += 2;
            }
            other => {
                eprintln!("unknown daemon flag '{other}'");
                return ExitCode::from(2);
            }
        }
    }
    let listen_addr = listen.unwrap_or_else(|| "127.0.0.1:0".to_owned());
    match run_daemon(&listen_addr).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("daemon error: {err}");
            ExitCode::from(err.exit_code() as u8)
        }
    }
}

async fn run_probe_cmd(args: &[String]) -> ExitCode {
    let mut url: Option<String> = None;
    let mut protocol: Option<String> = None;
    let mut proxy: Option<String> = None;
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut timeout_ms: u64 = 8_000;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--url" if i + 1 < args.len() => {
                url = Some(args[i + 1].clone());
                i += 2;
            }
            "--protocol" if i + 1 < args.len() => {
                protocol = Some(args[i + 1].clone());
                i += 2;
            }
            "--proxy" if i + 1 < args.len() => {
                proxy = Some(args[i + 1].clone());
                i += 2;
            }
            "--header" if i + 1 < args.len() => {
                if let Some((k, v)) = args[i + 1].split_once(':') {
                    headers.push((k.trim().to_owned(), v.trim().to_owned()));
                }
                i += 2;
            }
            "--timeout-ms" if i + 1 < args.len() => {
                if let Ok(ms) = args[i + 1].parse::<u64>() {
                    timeout_ms = ms;
                }
                i += 2;
            }
            other => {
                eprintln!("unknown probe flag '{other}'");
                return ExitCode::from(2);
            }
        }
    }

    let Some(target_url) = url else {
        eprintln!("--url is required");
        return ExitCode::from(2);
    };

    let pool = match HttpClientPool::new() {
        Ok(p) => p,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(1);
        }
    };

    match run_probe(
        &pool,
        &target_url,
        InputProtocol::from_opt_str(protocol.as_deref()),
        &headers,
        proxy.as_deref(),
        timeout_ms,
    )
    .await
    {
        Ok(outcome) => {
            let json = serde_json::json!({
                "ok": true,
                "has_video": outcome.has_video,
                "codec": outcome.codec.map(streamkeeper_transmuxer::mpegts::VideoCodec::as_str),
                "protocol": outcome.protocol,
            });
            println!("{json}");
            if outcome.has_video {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(1)
            }
        }
        Err(err) => {
            eprintln!("{err}");
            ExitCode::from(err.exit_code() as u8)
        }
    }
}

async fn run_record_cmd(args: &[String]) -> ExitCode {
    let mut url: Option<String> = None;
    let mut out_dir: Option<PathBuf> = None;
    let mut start_number: u32 = 0;
    let mut discontinuity = false;
    let mut segment_seconds: u32 = 20;
    let mut protocol: Option<String> = None;
    let mut container: Option<String> = None;
    let mut proxy: Option<String> = None;
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut rw_timeout_ms: u64 = 20_000;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--url" if i + 1 < args.len() => {
                url = Some(args[i + 1].clone());
                i += 2;
            }
            "--out-dir" if i + 1 < args.len() => {
                out_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--start-number" if i + 1 < args.len() => {
                if let Ok(n) = args[i + 1].parse::<u32>() {
                    start_number = n;
                }
                i += 2;
            }
            "--discontinuity" => {
                discontinuity = true;
                i += 1;
            }
            "--segment-seconds" if i + 1 < args.len() => {
                if let Ok(s) = args[i + 1].parse::<u32>() {
                    segment_seconds = s;
                }
                i += 2;
            }
            "--protocol" if i + 1 < args.len() => {
                protocol = Some(args[i + 1].clone());
                i += 2;
            }
            "--container" if i + 1 < args.len() => {
                container = Some(args[i + 1].clone());
                i += 2;
            }
            "--proxy" if i + 1 < args.len() => {
                proxy = Some(args[i + 1].clone());
                i += 2;
            }
            "--header" if i + 1 < args.len() => {
                if let Some((k, v)) = args[i + 1].split_once(':') {
                    headers.push((k.trim().to_owned(), v.trim().to_owned()));
                }
                i += 2;
            }
            "--rw-timeout-ms" if i + 1 < args.len() => {
                if let Ok(ms) = args[i + 1].parse::<u64>() {
                    rw_timeout_ms = ms;
                }
                i += 2;
            }
            other => {
                eprintln!("unknown record flag '{other}'");
                return ExitCode::from(2);
            }
        }
    }

    let (Some(target_url), Some(target_dir)) = (url, out_dir) else {
        eprintln!("--url and --out-dir are required");
        return ExitCode::from(2);
    };

    let pool = match HttpClientPool::new() {
        Ok(p) => p,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(1);
        }
    };

    let (stop_tx, stop_rx) = watch::channel(false);
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            if let Ok(mut term) = signal(SignalKind::terminate()) {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = term.recv() => {}
                }
                let _ = stop_tx.send(true);
                return;
            }
        }
        let _ = tokio::signal::ctrl_c().await;
        let _ = stop_tx.send(true);
    });

    let req = RecordRequest {
        url: target_url,
        out_dir: target_dir,
        start_number,
        discontinuity,
        segment_seconds,
        headers,
        proxy,
        protocol: InputProtocol::from_opt_str(protocol.as_deref()),
        rw_timeout_ms,
        container: ContainerFormat::from_opt_str(container.as_deref()),
    };

    match run_record(&pool, &req, stop_rx).await {
        Ok(_outcome) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err}");
            if matches!(err, TransmuxError::Unsupported(_)) {
                ExitCode::from(EXIT_CODE_UNSUPPORTED as u8)
            } else {
                ExitCode::from(err.exit_code() as u8)
            }
        }
    }
}

fn print_usage() {
    println!(
        "streamkeeper-transmuxer {}\n\n\
         USAGE:\n\
           streamkeeper-transmuxer --version\n\
           streamkeeper-transmuxer daemon --listen <unix_path|127.0.0.1:port>\n\
           streamkeeper-transmuxer probe --url <url> [--protocol flv|hls|auto] [--header 'K: V'] [--proxy <url>] [--timeout-ms 8000]\n\
           streamkeeper-transmuxer record --url <url> --out-dir <dir> [--start-number 0] [--discontinuity] [--segment-seconds 20] [--protocol flv|hls|auto] [--container ts|fmp4] [--header 'K: V'] [--proxy <url>] [--rw-timeout-ms 20000]",
        env!("CARGO_PKG_VERSION")
    );
}
