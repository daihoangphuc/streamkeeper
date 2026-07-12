# NOTICE

StreamKeeper is an **unofficial** tool and is **not affiliated with, endorsed by,
or sponsored by** TikTok or any other platform it may support.

It belongs to the same category as several existing open-source projects and
commercial products that record public live broadcasts for personal archival and
backup purposes. Nothing in this project is designed to access private,
restricted, or non-consented content, nor to circumvent access controls for such
content.

Two design consequences are baked into the architecture:

1. **Isolation.** All platform-specific access (e.g. TikTok) lives behind the
   adapter interface in `packages/adapters/<platform>/`. It can be patched or
   swapped for a managed provider without touching the rest of the system.
2. **Optional managed fallback.** Anti-bot/signing concerns can be delegated to
   an optional, config-driven managed provider; nothing covert is required for
   the system to function.

## Operator responsibility

TikTok's Terms of Service restrict non-official automated access, and the
platform runs active anti-bot defenses. **Operators are solely responsible** for
complying with the terms of service of each target platform and with all
applicable laws in their own jurisdiction, including copyright, privacy, and data
protection law. Only record content you are permitted to record.

## Third-party references

This project studied the *mechanics* of the following open-source projects but
ships its own first-party, typed, tested client. Verify each project's license
before reusing any code verbatim.

- isaackogan/TikTokLive (Python)
- Michele0303/tiktok-live-recorder (Python)
- zerodytrash/TikTok-Live-Connector (Node.js)
- Euler Stream (managed provider example)
