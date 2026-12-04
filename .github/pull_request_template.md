<!-- Title: `ON-<number>: what this delivers` (see CONTRIBUTING.md). -->

## What this changes and why

<!-- One or two sentences on what changed, and why it was needed. -->

**Jira ticket:** <!-- link, or "none" for work outside the board -->

## How it was tested

<!-- Tests added or changed, and anything checked by hand. -->

- [ ] `cd backend && pytest && ruff check . && ruff format --check .`
- [ ] `cd frontend && npm test && npm run lint`
- [ ] CI is green on this pull request

## Checks

- [ ] **Contracts:** no endpoint, field or error format was added or changed
      beyond `docs/OnboardAI-Interface-Contracts.docx`, or the change was agreed
      and the docs are updated in this pull request.
- [ ] **Technical debt:** any shortcut taken here has an entry in
      `TECHNICAL-DEBT.md`, added in this pull request.
- [ ] **Docs:** the README and `docs/` still describe how things work.
- [ ] **Secrets:** no keys, passwords or `.env` files are committed.

## AI assistance

- [ ] No AI tools were used.
- [ ] AI tools were used. Tool: ______ Used for: ______

If AI was used:

- [ ] I read every AI-generated line and can explain it in review.
- [ ] I checked that any libraries, functions and facts it suggested really exist and behave as claimed.
- [ ] No API keys, passwords or real company or employee data went into the AI tool.
