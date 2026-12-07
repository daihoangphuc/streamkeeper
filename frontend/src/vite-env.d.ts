/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Base URL of the StreamKeeper backend, no trailing slash. See .env.example. */
  readonly VITE_API_BASE_URL?: string;
  /**
   * Origin backend cho edge node điền vào MASTER_API_URL khi FE chạy trên Cloudflare.
   * Giúp edge node không đốt quota Worker Free; lưu ý traffic qua Cloudflare Tunnel
   * (Free/Pro) vẫn bị giới hạn 100 MB/request.
   */
  readonly VITE_NODE_API_URL?: string;
  /** Optional default billing visibility mode ("hidden" | "beta" | "enabled"). Defaults to "hidden". */
  readonly VITE_BILLING_MODE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
