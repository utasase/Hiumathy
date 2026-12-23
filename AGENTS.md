# AGENTS.md

Guidance for anyone, human or AI agent, writing code in this repo. Read it before your first change. If a rule here conflicts with an issue, the issue wins for that task; then update this file.

## What this is

**Hiumathy** is the Discord bot for UTA SASE (~1,200 members). It is one bot with one module per feature: AI replies, member registry, points, announcements, meetings. The plan lives in GitHub issues: start at the roadmap (#41) and the glossary (#42).

## Stack

- TypeScript on Bun, discord.js 14, PostgreSQL (Drizzle ORM + migrations in #15), built-in `fetch`, `bun:test`
- PostgreSQL everywhere: on the server, locally (`docker compose`) and in CI
- Docker on one DigitalOcean server; auto-deploy from `main` (#16)
- Lint and format: Biome (`bun run lint`, `bun run format`) and `tsc --noEmit` (`bun run typecheck`)

## Commands

```bash
bun install            # install dependencies
bun start              # run the bot (bun run src/index.ts)
bun test               # run tests
bun run typecheck      # type-check with tsc --noEmit
bun run lint           # check lint and formatting with Biome
bun run format         # format files with Biome
docker compose up -d --wait  # start local Postgres and wait until it is ready
bun run db:generate    # create a SQL migration after editing src/core/schema.ts
bun run db:migrate     # apply migrations to DATABASE_URL
bun run db:check       # check migrations for conflicts
```

## Layout

```
src/
  index.ts         # entrypoint wiring core and enabled feature modules
  core/            # shared: config, client, bot lifecycle, module contract, logger (db #15, permissions #17, scheduler #43)
  ai/              # @Hiumathy replies (#13)
  registry/        # /register, houses, rosters (#37)
  points/          # ledger, quotas, leaderboard, attendance (#38)
  announcements/   # approve & post, scheduled posts, bulletin (#39)
  meetings/        # groups, polls (#40)
migrations/        # SQL migrations (#15)
tests/             # bun:test suites
```

Features never import from each other. Anything two features need goes in `core/`.

## Rules that are not optional

These come from the design review. Each one prevents a real bug or leak.

**Safety**
- The client is created with `allowedMentions: { parse: [], repliedUser: false }`. A message that must ping (announcements, reminders) allows only the specific roles or users it needs on that message. Never ping `@everyone` from AI output.
- The AI answers only in channels `@everyone` can view, checked from Discord permissions at runtime. A thread counts as its parent channel. Never maintain a list of channels to block.
- Never send private-channel or staff-channel messages to an AI provider. When testing with real data, use made-up or public-channel conversations.

**Personal data**
- Student emails are stored only as a keyed hash (HMAC, key from the environment). Raw emails, one-time codes and modal input never appear in logs, exceptions, the database or the action log.
- `/register` never shows in Discord whether someone is a paid member. One-time code problems (wrong, expired, too many tries) may say what went wrong.
- Data is deleted on the schedule in #45. New tables that hold personal data must be added to that cleanup.

**Permissions and approvals**
- Every button, menu and officer command checks permissions server-side through `src/core/permissions.ts`, using role IDs from config, never role names. Discord shows buttons to everyone in the channel.
- Nobody credited by an item (the submitter or anyone tagged) can approve it.
- An approval happens once, even if two officers click at the same time: change the status in one statement (`UPDATE ... WHERE id = ? AND status = 'pending'`) and act only if exactly one row changed. Back it with a unique constraint.
- Every officer action is written to the action log (#17).

**Restarts**
- The bot restarts on every deploy. Nothing that must survive a restart lives in memory.
- Buttons and menus are persistent interactions: `customId` carries the database row ID, handlers re-read state from the database (#44).
- Anything that runs at a set time is a job on the shared scheduler (#43). Never write your own timer loop or `setInterval`/`setTimeout` schedule.
- All times are America/Chicago, handled in the scheduler, never per feature.

**Secrets**
- Secrets come from the environment only (`.env` locally, GitHub Actions secrets in production, copies in the officers' Bitwarden). Never in code, tests, logs, issues or Discord.
- Never use the old analyzer bot's token for anything.

## Coding practices

- Do the smallest change that fully solves the issue. No speculative options, wrappers or "for later" code.
- Validate input once, where it enters (slash command, modal, sheet sync, AI response), then trust it inside.
- Keep Discord out of business logic: put decisions in plain functions that take plain values, and call them from thin module handlers. That keeps tests free of a Discord connection.
- Use strict TypeScript with explicit types on exported function signatures. Use clear names over comments; comment only the *why*.
- Prefer the standard library, Bun built-ins, and existing dependencies. Adding a dependency needs a reason in the PR.
- Every schema change is a SQL migration (#15). Never edit a merged migration. CI fails on conflicting migration heads.

## Tests

Before fixing a bug, add or find a failing test. Run it and observe the expected failure before any implementation edit; do not combine test and implementation edits. A test is not observed until its command exits. While it runs, wait: do not edit implementation or begin other work. Permission for a regression test does not permit implementation changes. 

After implementing a bug fix, confirm that the same test passes.

Every LLM-created PR must include tests and meet the policy's higher testing standard. If the affected code has no test suite, PAUSE and ask whether to design one or abandon the change; do not design it without human input. Never offer or accept untested implementation.

An existing test suite must already be able to observe the affected behavior without changing production structure.

If the first viable test requires any production-code edit, PAUSE before that edit: designing that observation boundary is test-suite design.

If testing requires choosing a new observation or dependency-injection boundary—such as extracting production logic, creating a shared helper or module, exposing internals, introducing a fake subprocess, or registering a new harness or runner—that is test-suite design; PAUSE and ask before making those changes.

Adding a test module is allowed when it exercises existing callable behavior without restructuring production code.

- Every issue has a "Done when". Those cases become tests in the same PR.
- Test behavior a user would see (role given, points recorded, message refused) with literal expected values, not internal calls.
- Tests run without Discord or network access: fake the Discord objects, the AI client and the email sender at their boundary.
- Database tests run against real Postgres (the CI service container), never SQLite.

## Pull requests

Every PR uses [.github/pull_request_template.md](.github/pull_request_template.md). Review happens on the PR, where contributors read it.

- An agent may push a branch and open the PR **as a draft** when the user asks. Never mark it ready for review.
- The human author ticks the **Author confirmation** boxes (understood and tested the change, personally reviewed the complete diff after the latest change) and then marks the PR ready. Agent review does not count. An agent never ticks these boxes or treats them as ticked.
- "What changed" is a plain explanation of what was done and why: no fluff, 150 words or fewer. Count the words before opening or editing a PR.
- An agent that opens or edits a PR fills in the whole template, including the AI Disclosure:
  - **Model**: the exact model name and version, read from the agent's own environment or system prompt (e.g. Claude Opus 5.5). Never guess. If the agent cannot find it, write `[unknown - human to fill in]`.
  - **Platform/Tool**: the agent harness and where it runs (e.g. Claude Code in the VS Code extension, Cursor, GitHub Copilot).
  - **What the LLM did**: one plain sentence in place of the template's comment, saying whether it came up with the idea, wrote the code, or reviewed it.
  - **Human Oversight**: the agent leaves it blank. Only the human knows how much they reviewed.
- The human checks that the disclosure is accurate before marking the PR ready.

LLM-assisted contributions must be disclosed. Lying about or concealing LLM use is a Code of Conduct violation. The disclosure must describe the extent and purpose of LLM involvement, including whether the LLM originated an idea or helped implement or review it. An agent fills in only the facts it can check about itself, as listed above. The human owns Human Oversight and the final accuracy of the disclosure. Do NOT add Co-Authored-By trailers to commits.

### Required Fields

- Model: Set this to your model identifier and version (e.g., Claude Opus 5.5, GPT-4o, Gemini 2.5 Pro). Agents read it from their own environment.
- Platform/Tool: Set this to the tool or platform that orchestrated the generation (e.g., GitHub Copilot, Cursor, Aider, Claude Code, custom script).
- Human Oversight: Set this to fully reviewed, partially reviewed, or unreviewed. Only the human sets this field.

## Workflow

- One issue per PR. Branch from `main`, name it `<issue-number>-<short-name>` (e.g. `19-register`).
- Check the issue's "Depends on" line first. Don't build on work that doesn't exist yet.
- PR description: fill in the template (what changed in 150 words or fewer, how it was tested, `Closes #<n>`, checklist, AI disclosure).
- CI (`bun test`, `bun run typecheck`, `bun run lint`) must pass before merging. Merging to `main` deploys to the live server.
- If you find a gap or contradiction in an issue, comment on the issue instead of guessing.

## Never commit

`.env`, `exports/`, `CONTEXT.md` (local notes with server security details), the analyzer scripts, or any export of server messages. This repo is public. Stage files by name rather than `git add .`.
