# CLAUDE.md

Notes for Claude working on this project. See `README.md` for what the project is.

## Git workflow

- **Commit and push directly to `main`.** Don't create feature branches or open pull requests
  unless explicitely asked for by the owner.
- Claude Code setups (the web version especially) may create their own working branch for the
  session. Even then, don't use that branch: commit on `main` and push `main`
  (`git push origin HEAD:main`). Don't push the session branch.
- This is a very small project: branches and PRs add very little here and create unwanted overhead.
