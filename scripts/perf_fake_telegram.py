"""Fake Telegram Bot API that accepts multipart uploads without buffering in RAM.

Only for local performance simulation. Returns the exact document byte count
so TelegramClient's size verification runs unchanged.
"""
from __future__ import annotations

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("FAKE_TG_PORT", "8901"))


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def do_GET(self):
        body = json.dumps({"ok": True, "result": {"id": 1, "is_bot": True}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        content_type = self.headers.get("Content-Type", "")
        boundary = ""
        for part in content_type.split(";"):
            if part.strip().startswith("boundary="):
                boundary = part.strip().split("=", 1)[1].strip('"')
        if not boundary:
            self.send_error(400, "no boundary")
            return
        end_marker = b"\r\n--" + boundary.encode()
        doc_marker = b'name="document"'
        state = 0
        buf = b""
        doc_size = 0
        remaining = int(self.headers.get("Content-Length", "0"))
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            buf += chunk
            if state == 0:
                idx = buf.find(doc_marker)
                if idx >= 0:
                    hdr_end = buf.find(b"\r\n\r\n", idx)
                    if hdr_end >= 0:
                        buf = buf[hdr_end + 4 :]
                        state = 1
                    else:
                        buf = buf[idx:]
                else:
                    buf = buf[-len(doc_marker) :]
            elif state == 1:
                idx = buf.find(end_marker)
                if idx >= 0:
                    doc_size += idx
                    state = 2
                    break
                keep = len(end_marker) - 1
                doc_size += len(buf) - keep
                buf = buf[-keep:]
        payload = json.dumps({
            "ok": True,
            "result": {
                "message_id": 1,
                "chat_id": "-100",
                "document": {"file_id": "fake-file-id", "file_size": doc_size},
            },
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
