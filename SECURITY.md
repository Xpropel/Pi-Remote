# Security Policy

## Reporting a Vulnerability

If you discover a security issue in Pi-Remote, please report it privately instead of opening a public issue:

- Use **GitHub Private Vulnerability Reporting** under the repository's **Security** tab (**Report a vulnerability**).
- Include the affected version or commit, reproduction steps, impact, and a suggested fix if you have one.

We aim to review reports promptly and coordinate disclosure after a fix is available.

## Scope & Security Model

Pi-Remote is primarily designed for personal, self-hosted use. Server-side hardening options—including loopback/Tailscale mode (`deploymentMode: "tailscale"`), `requireAdminForCommands`, `requireAdminForStt`, `allowLegacyLocal: false`, and remote execution toggles—are documented in [relay/config.example.json](relay/config.example.json), [team/config.example.json](team/config.example.json), and [README.md](README.md).
