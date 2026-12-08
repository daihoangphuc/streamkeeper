//! StreamKeeper Edge Worker binary entrypoint.
//!
//! Uses a bounded Tokio multi-thread runtime (`worker_threads = 2`, `max_blocking_threads = 8`)
//! to keep idle RAM footprint under ~15 MiB on constrained edge VPS and ARM nodes.

#![forbid(unsafe_code)]
#![warn(clippy::all, clippy::perf)]

use std::env;
use std::process::ExitCode;

use tokio_util::sync::CancellationToken;
use tracing::{error, info};
use tracing_subscriber::EnvFilter;

use streamkeeper_edge_worker::config::{EdgeConfig, AGENT_VERSION};
use streamkeeper_edge_worker::node::EdgeWorkerNode;

fn print_help() {
    println!(
        "streamkeeper-edge-worker {AGENT_VERSION}\n\
         Standalone Rust Edge Worker agent for StreamKeeper\n\n\
         USAGE:\n\
           streamkeeper-edge-worker [OPTIONS]\n\n\
         OPTIONS:\n\
           -V, --version    Print version information and exit\n\
           -h, --help       Print help information and exit\n\n\
         ENVIRONMENT VARIABLES:\n\
           MASTER_API_URL              Master API base URL (default: http://localhost:9000)\n\
           WORKER_AUTH_TOKEN           Per-node bearer token issued by Master Control Plane\n\
           NODE_NAME                   Provisioned node name (default: edge-<host>-<hex>)\n\
           NODE_REGION                 Node region code (default: default)\n\
           MAX_CONCURRENT_SLOTS        Concurrent recording slots (default: auto by RAM; raise to 30+ with Rust engine)\n\
           RECORDER_ENGINE             Capture engine: auto (default, native Rust + FFmpeg fallback), rust, or ffmpeg\n\
           SCRATCH_DIR                 Temporary HLS scratch directory\n\
           HEARTBEAT_INTERVAL          Heartbeat interval in seconds (default: 10)\n\
           CLAIM_POLL_INTERVAL         Job claim poll interval in seconds (default: 1.5)\n\
           HLS_SEGMENT_SECONDS         HLS segment length in seconds, 2..30 (default: 10)\n\
           HLS_CONTAINER               HLS container format: ts (default) or fmp4 (CMAF .m4s + init.mp4)\n\
           TIKTOK_WORKER_RESOLVER_URL  Optional Cloudflare Worker resolver URL(s), comma-separated\n\
           TIKTOK_WORKER_RESOLVER_KEY  Optional X-Resolver-Key for Cloudflare Worker resolver\n\
           ENABLE_DISTRIBUTED_EXPORT   Enable distributed MP4 remux exports (default: false)\n\
           LOG_FORMAT                  Log output format: json (default) or pretty\n\
           RUST_LOG                    Tracing filter level (default: info)"
    );
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,reqwest=warn,hyper_util=warn"));
    let is_pretty = env::var("LOG_FORMAT")
        .map(|v| v.trim().eq_ignore_ascii_case("pretty"))
        .unwrap_or(false);

    if is_pretty {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_target(false)
            .try_init();
    } else {
        let _ = tracing_subscriber::fmt()
            .json()
            .with_env_filter(filter)
            .with_current_span(false)
            .try_init();
    }
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                info!("received_sigint");
            }
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                info!("received_sigterm");
            }
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
        info!("received_ctrl_c");
    }
}

fn main() -> ExitCode {
    if let Some(arg) = env::args().nth(1) {
        match arg.as_str() {
            "-V" | "--version" => {
                println!("streamkeeper-edge-worker {AGENT_VERSION}");
                return ExitCode::SUCCESS;
            }
            "-h" | "--help" => {
                print_help();
                return ExitCode::SUCCESS;
            }
            other => {
                eprintln!("Unknown argument: {other}\nRun with --help for usage.");
                return ExitCode::FAILURE;
            }
        }
    }

    init_tracing();

    // Bounded worker pool minimizes idle virtual/resident RAM on 1 GB VPS & ARM SBCs.
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(8)
        .thread_stack_size(2 * 1024 * 1024)
        .thread_name("sk-edge")
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            error!(error = %err, "failed_to_build_tokio_runtime");
            return ExitCode::FAILURE;
        }
    };

    runtime.block_on(async {
        let config = EdgeConfig::from_env();
        let node = match EdgeWorkerNode::new(config) {
            Ok(n) => n,
            Err(err) => {
                error!(error = %err, "edge_worker_init_failed");
                return ExitCode::FAILURE;
            }
        };

        let shutdown = CancellationToken::new();
        let signal_token = shutdown.clone();
        tokio::spawn(async move {
            wait_for_shutdown_signal().await;
            signal_token.cancel();
        });

        node.run(shutdown).await;
        ExitCode::SUCCESS
    })
}
