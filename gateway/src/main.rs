#![forbid(unsafe_code)]

use env_logger::Env;
use pingora_core::server::configuration::ServerConf;
use pingora_core::server::Server;
use pingora_proxy::http_proxy_service;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::ExitCode;
use std::time::Duration;
use streamkeeper_gateway::config::GatewayConfig;
use streamkeeper_gateway::proxy::StreamKeeperGateway;

fn run_healthcheck() -> ExitCode {
    let listen = std::env::var("GATEWAY_LISTEN").unwrap_or_else(|_| "127.0.0.1:80".to_string());
    let port = listen.rsplit_once(':').map(|(_, p)| p).unwrap_or("80");
    let addr = format!("127.0.0.1:{port}");
    let Ok(mut stream) = TcpStream::connect_timeout(
        &addr
            .parse()
            .unwrap_or_else(|_| "127.0.0.1:80".parse().unwrap()),
        Duration::from_secs(3),
    ) else {
        return ExitCode::FAILURE;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    if stream
        .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return ExitCode::FAILURE;
    }
    let mut buf = [0u8; 64];
    let mut total = 0usize;
    while total < buf.len() {
        match stream.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => {
                total += n;
                if buf[..total].windows(2).any(|w| w == b"\r\n") {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let head = String::from_utf8_lossy(&buf[..total]);
    if head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200") {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn main() -> ExitCode {
    if std::env::args().any(|a| a == "--version" || a == "-V") {
        println!("streamkeeper-gateway {}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    if std::env::args().any(|a| a == "--healthcheck") {
        return run_healthcheck();
    }

    env_logger::Builder::from_env(Env::default().default_filter_or("warn")).init();

    let config = GatewayConfig::from_env();
    if let Err(err) = config.validate() {
        eprintln!("streamkeeper-gateway configuration error: {err}");
        return ExitCode::FAILURE;
    }
    let listen_addr = config.listen_addr.clone();
    let conf = ServerConf {
        threads: config.threads,
        ..Default::default()
    };

    let mut server = Server::new_with_opt_and_conf(None, conf);
    server.bootstrap();

    let gateway = StreamKeeperGateway::new(config);
    let mut proxy_service = http_proxy_service(&server.configuration, gateway);
    proxy_service.add_tcp(&listen_addr);

    log::warn!(
        "streamkeeper-gateway (Pingora HTTP-only) listening on {listen_addr} with {} thread(s)",
        server.configuration.threads
    );
    server.add_service(proxy_service);
    server.run_forever();
}
