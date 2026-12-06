//! Standalone ultra-lightweight Rust Edge Worker daemon for StreamKeeper.
//!
//! Enforces `#![forbid(unsafe_code)]` across the entire crate and strictly
//! isolates Master Control Plane credentials (`MasterClient`) from external
//! TikTok / Cloudflare Worker Resolver / Geo-IP requests (`public_client`).

#![forbid(unsafe_code)]
#![warn(clippy::all, clippy::perf)]

pub mod api_types;
pub mod config;
pub mod error;
pub mod exporter;
pub mod hls;
pub mod master_client;
pub mod node;
pub mod recorder;
pub mod retained;
pub mod telemetry;
pub mod tiktok_resolver;

pub use config::{EdgeConfig, AGENT_VERSION};
pub use node::EdgeWorkerNode;
