# Hiumathy

Discord bot for UTA SASE, built with TypeScript, Bun, and `discord.js`.

## Requirements

- [Bun](https://bun.sh/) 1.4+

## Local setup

1. Install dependencies:
   ```bash
   bun install
   ```
2. Copy `.env.example` to `.env` and fill in the Hiumathy bot token and Discord IDs. Never commit `.env`, and never use the old CollectionDataPeter analyzer bot token.
3. Run the bot:
   ```bash
   bun start
   ```

## Checks

```bash
bun test
bun run typecheck
bun run lint
```

## Layout

- `src/index.ts`: Entrypoint that loads config, creates the Discord client, and starts enabled modules.
- `src/core/`: Shared config, Discord client factory, bot lifecycle, module contract, and logger.
- `src/ai/`, `src/registry/`, `src/points/`, `src/announcements/`, `src/meetings/`: Independent feature modules that never import from each other.
- `tests/`: Automated `bun:test` suites that run without Discord or network access.
