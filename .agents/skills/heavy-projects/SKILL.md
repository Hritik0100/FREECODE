---
name: heavy-projects
description: "Build a large app or multi-service project in milestones — scaffold, install, vertical slices, background jobs, parallel reconnaissance, and verification. Use for 'build a heavy/full project' or work that spans many files and checks."
---

# Heavy projects

Big builds fail when everything is attempted in one pass. Work in milestones
and keep every milestone runnable.

## 1. Scope the build

- Read the repo instructions (AGENTS.md / CLAUDE.md), manifests and existing structure.
- Write the milestone list with todo_write: scaffold → data layer → API → UI → checks → packaging. One item in_progress at a time.
- Decide the stack from the repo (or the user's request). State the choice in one line.

## 2. Reconnaissance in parallel

If the work has independent areas (frontend, API, schema, tests, docs), call
`spawn_agents` once with one task per area. Each agent is read-only and returns
paths, symbols, contracts and risks. Then write the shared code yourself.

## 3. Scaffold and install

- Create the folder structure and the minimal runnable entry point first.
- Install dependencies with the repo's package manager. Long installs/builds run as
  `bash { command: "...", background: true }`; read with `jobs { action: "log" }`
  instead of blocking the turn.
- Verify the scaffold runs before adding features.

## 4. Vertical slices

For each slice (for example "auth", "projects list", "billing"):
1. Define the types/contract first.
2. Build the data/API path.
3. Build the UI against real data (loading, empty, error, permission states).
4. Run the smallest relevant typecheck/test/build and fix failures.
5. Mark the milestone complete, then start the next.

## 5. Keep it coherent

- Shared types and validation live in one module per domain.
- No duplicated business rules between client and server.
- Environment variables documented in `.env.example`; never commit secrets.
- Database migrations are explicit and reversible.
- Add indexes and pagination for list endpoints; validate all input.
- Accessibility and keyboard behavior are part of "done", not polish.

## 6. Verify and report

- Run the project's own typecheck, lint, test and build. Report exactly what ran and what failed.
- Start the app and check the main flows. For UI work, compare against the reference if one exists.
- Finish with: what was built, key files, how to run it, what is not done yet.
