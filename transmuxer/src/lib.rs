//! Low-memory multi-stream native Rust FLV/HLS -> MPEG-TS/HLS transmuxer for StreamKeeper.
//!
//! Designed for fixed 2 vCPU / 1 GiB RAM VPS deployments: replaces ~35–45 MiB per-stream
//! FFmpeg processes with a single shared Tokio/rustls daemon averaging ~2–4 MiB per live stream.

#![forbid(unsafe_code)]

pub mod daemon;
pub mod error;
pub mod flv;
pub mod fmp4;
pub mod hls_in;
pub mod http_client;
pub mod mpegts;
pub mod pipeline;
pub mod segmenter;
pub mod sps;
pub mod ts_demux;
