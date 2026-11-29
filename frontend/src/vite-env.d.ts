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
  /** Optional Auth0 OIDC SPA configuration. */
  readonly VITE_AUTH0_DOMAIN?: string;
  readonly VITE_AUTH0_CLIENT_ID?: string;
  readonly VITE_AUTH0_AUDIENCE?: string;
  readonly VITE_AUTH0_REDIRECT_URI?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
