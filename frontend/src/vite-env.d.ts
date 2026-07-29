/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Base URL of the StreamKeeper backend, no trailing slash. See .env.example. */
  readonly VITE_API_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
