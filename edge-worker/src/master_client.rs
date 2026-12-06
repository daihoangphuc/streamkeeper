//! Dedicated authenticated HTTP client for Master Control Plane (`/api/v1/nodes/*`).
//!
//! Security boundary: ONLY this client carries `x-node-auth`. External endpoints
//! (TikTok, Cloudflare Worker Resolver, Geo-IP) MUST use the separate unauthenticated
//! `public_client` from `tiktok_resolver::build_public_client`.

use std::path::Path;
use std::sync::RwLock;
use std::time::Duration;

use reqwest::header::{HeaderValue, USER_AGENT};
use reqwest::multipart::{Form, Part};
use serde::Serialize;
use tokio::fs::File;
use tokio_util::io::ReaderStream;

use crate::error::{EdgeError, Result};

const UPLOAD_STREAM_BUFFER_BYTES: usize = 64 * 1024;

/// Metadata for an authenticated multipart upload to Master Control Plane.
pub struct MultipartUpload<'a> {
    pub path: &'a str,
    pub text_fields: &'a [(&'a str, &'a str)],
    pub file_field: &'a str,
    pub filename: &'a str,
    pub mime_type: &'a str,
    pub timeout: Duration,
}

/// Authenticated HTTP client talking exclusively to Master Control Plane.
pub struct MasterClient {
    base_url: String,
    http: reqwest::Client,
    token: RwLock<String>,
    user_agent: HeaderValue,
}

impl MasterClient {
    /// Construct a new pooled HTTP/2 client targeting `base_url`.
    pub fn new(base_url: String, node_name: &str, initial_token: String) -> Result<Self> {
        let clean_base = base_url.trim().trim_end_matches('/').to_owned();
        let ua_str = format!("StreamKeeper-EdgeWorker/{node_name}");
        let user_agent = HeaderValue::from_str(&ua_str)
            .unwrap_or_else(|_| HeaderValue::from_static("StreamKeeper-EdgeWorker"));

        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(20))
            .pool_max_idle_per_host(8)
            .pool_idle_timeout(Duration::from_secs(60))
            .tcp_keepalive(Duration::from_secs(30))
            .build()
            .map_err(|source| EdgeError::Http {
                context: "build_master_client",
                source,
            })?;

        Ok(Self {
            base_url: clean_base,
            http,
            token: RwLock::new(initial_token),
            user_agent,
        })
    }

    /// Return the normalized Master Control Plane base URL.
    #[inline]
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// Snapshot the current node auth token (sync lock, never held across `.await`).
    pub fn current_token(&self) -> String {
        self.token
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// Rotate the node auth token when Master issues a refreshed `worker_token`.
    pub fn update_token(&self, new_token: String) {
        if let Ok(mut guard) = self.token.write() {
            *guard = new_token;
        }
    }

    fn build_post(&self, path: &str, timeout: Duration) -> reqwest::RequestBuilder {
        let url = format!("{}{}", self.base_url, path);
        let mut req = self
            .http
            .post(url)
            .header(USER_AGENT, self.user_agent.clone())
            .timeout(timeout);

        let tok = self.current_token();
        if !tok.is_empty() {
            req = req.header("x-node-auth", tok);
        }
        req
    }

    /// Send a JSON `POST` request to Master with custom timeout.
    pub async fn post_json<T: Serialize + ?Sized>(
        &self,
        path: &str,
        body: &T,
        timeout: Duration,
    ) -> std::result::Result<reqwest::Response, reqwest::Error> {
        self.build_post(path, timeout).json(body).send().await
    }

    /// Send an `application/x-www-form-urlencoded` `POST` request (e.g. `/upload-manifest`).
    pub async fn post_form<T: Serialize + ?Sized>(
        &self,
        path: &str,
        form: &T,
        timeout: Duration,
    ) -> std::result::Result<reqwest::Response, reqwest::Error> {
        self.build_post(path, timeout).form(form).send().await
    }

    /// Zero-copy stream a local file inside a multipart upload (`64 KiB` chunk buffer).
    ///
    /// Uses `Part::stream_with_length` so proxies and FastAPI receive an exact
    /// Content-Length without loading 64 MiB `.ts` segments or 1 GiB `.mp4` exports into RAM.
    pub async fn post_multipart_file(
        &self,
        spec: &MultipartUpload<'_>,
        file_path: &Path,
    ) -> Result<reqwest::Response> {
        let file = File::open(file_path)
            .await
            .map_err(|source| EdgeError::Io {
                context: "open_multipart_upload_file",
                source,
            })?;
        let file_len = file
            .metadata()
            .await
            .map_err(|source| EdgeError::Io {
                context: "stat_multipart_upload_file",
                source,
            })?
            .len();

        let stream = ReaderStream::with_capacity(file, UPLOAD_STREAM_BUFFER_BYTES);
        let body = reqwest::Body::wrap_stream(stream);
        let file_part = Part::stream_with_length(body, file_len)
            .file_name(spec.filename.to_owned())
            .mime_str(spec.mime_type)
            .map_err(|source| EdgeError::Http {
                context: "multipart_mime_type",
                source,
            })?;

        let mut form = Form::new();
        for &(k, v) in spec.text_fields {
            form = form.text(k.to_owned(), v.to_owned());
        }
        form = form.part(spec.file_field.to_owned(), file_part);

        self.build_post(spec.path, spec.timeout)
            .multipart(form)
            .send()
            .await
            .map_err(|source| EdgeError::Http {
                context: "post_multipart_file",
                source,
            })
    }

    /// Upload small in-memory bytes (e.g. `thumb.jpg`) as a multipart file part.
    pub async fn post_multipart_bytes(
        &self,
        spec: &MultipartUpload<'_>,
        bytes: Vec<u8>,
    ) -> Result<reqwest::Response> {
        let file_part = Part::bytes(bytes)
            .file_name(spec.filename.to_owned())
            .mime_str(spec.mime_type)
            .map_err(|source| EdgeError::Http {
                context: "multipart_bytes_mime_type",
                source,
            })?;

        let mut form = Form::new();
        for &(k, v) in spec.text_fields {
            form = form.text(k.to_owned(), v.to_owned());
        }
        form = form.part(spec.file_field.to_owned(), file_part);

        self.build_post(spec.path, spec.timeout)
            .multipart(form)
            .send()
            .await
            .map_err(|source| EdgeError::Http {
                context: "post_multipart_bytes",
                source,
            })
    }
}
