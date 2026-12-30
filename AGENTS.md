# AI Agent Guidance

## Skills Maintenance

This repo ships a Claude Code skill at `skills/vocdoni-integrator-sdk/` (and its `references/` and `recipes/` subdirs). The skill is consumed by the `@vocdoni/skills` marketplace — users install it from there and Claude Code loads it as live guidance.

**Rule: any PR that adds or changes public API surface must either update the skill or include a brief note in the PR explaining why it's not worth documenting (e.g. internal, unstable, trivial).**

This covers:
- New classes, methods, options, or return shapes
- Changed auth flows, vote steps, or polling behaviour
- New packages or clients added to the SDK
- Deprecated APIs removed or replaced

When updating skills:
- Keep `SKILL.md` accurate: class names, method signatures, step-by-step flows.
- Update the relevant `references/*.md` file for detailed API docs.
- Update or add a `recipes/*.ts` file when the change affects a runnable example.

## Integration Tests Against Unmerged Upstream Changes

The integration suite (`.github/workflows/integration.yml`) runs on every PR against the published `:main` images of `vocdoni/vocdoni-sequencer` and `vocdoni/saas-backend`. When a change here depends on upstream work that is not merged yet, that run fails or proves nothing.

**Rule: when a PR depends on an unmerged `saas-backend` or `vocdoni-sequencer` change, open the PR with its usual description (linking the upstream PR), then post a separate PR comment with the `/integration` command pointing at that upstream PR, e.g. `/integration saas-backend=#760`.** The command does nothing in the PR description; only a comment triggers it. That comment holds the command alone, with no signature or other text.

- Each key (`vocdoni-sequencer=`, `saas-backend=`) is optional. A ref is a SHA, branch, tag or `#PR` (a bare PR number such as `saas-backend=760` works too; a branch named only with 1-6 digits can't be pinned by name). The images are built from source, so the run takes longer.
- A comment whose refs are all branches, tags or PRs is **sticky**: every later push to the PR re-runs against those refs at their current heads. Any SHA makes the comment a one-shot run. `/integration reset` goes back to the `:main` images.
- Only users with write access can trigger it. The result is posted back as a PR comment, not as a PR check.
- Pushes to the upstream PR do not re-run anything here. Push to this PR or comment again.
- Do not treat a green pinned run as ready to merge: the SDK PR should merge only after the upstream change it needs is merged and deployed.

See `integration/README.md` ("Pinning upstream commits") for the details.

## Downstream Repositories

The SDK has consumers outside this repo that do not update themselves. Changing public API surface here leaves them stale until someone tells them, so suggest the follow-up to the user. Do not open issues or PRs in other repos without asking: suggest them, and let the user decide.

### Developer docs (`vocdoni/vocdoni.io`)

The public developer documentation lives in [vocdoni/vocdoni.io](https://github.com/vocdoni/vocdoni.io), under `content/developers/docs/en/` (e.g. `sdk-quickstart.md`, `sdks-and-tools.md`, `casting-votes.md`), served at `vocdoni.io/developers`. It is not generated from this repo, and the skill in `skills/` does not replace it.

**Rule: when a change adds, changes, renames or removes public API surface (the same list as in Skills Maintenance), or renames the plugin or skill (the docs quote `vocdoni-integrator-sdk` in their install commands), suggest opening an issue or a PR in `vocdoni/vocdoni.io` to update the docs.** Name the affected pages if you can, and describe what changed: the old and new signatures, the removed method and its replacement, the new step in the flow.

Mind the timing: the docs describe what is on npm, and merging a feature PR to `main` does not publish anything. A new version reaches npm (along with its package READMEs) only when the `chore(release): version packages` PR is merged and CI runs `changeset publish`. An issue can be opened at any point, but a docs PR should not merge before that release PR does, or it documents APIs nobody can install yet (or drops methods the published version still exports).

### Vocdoni App (`vocdoni/vocdoni-app`)

[vocdoni/vocdoni-app](https://github.com/vocdoni/vocdoni-app) consumes the published `@vocdoni/*` packages from npm.

**Rule: when a release with API changes is about to be published (you are working on or reviewing the `chore(release): version packages` PR, or the user is preparing a release), suggest opening an issue in `vocdoni/vocdoni-app` to adopt the new version.** Point at the changeset entries that need action: breaking changes, removed or replaced APIs, new required options. Check for an existing issue first so the same release is not reported twice. Suggest a PR only once the new versions are published (the release PR is merged and CI has published): before that, bumping vocdoni-app's ranges cannot install.

Other known consumers depend on the packages too (`vocdoni/saas-integrator-demo`, `vocdoni/decidim-secure_elections`). When a release removes or replaces APIs, mention them as well so the user can decide whether they need the same follow-up.

## Changesets / Release Workflow

This repo uses [Changesets](https://github.com/changesets/changesets) for versioning and publishing. The release workflow is automated via GitHub Actions using npm's **trusted publishing** (OIDC/trust token). No `NPM_TOKEN` is required or should be configured.

### Quick Rules

- **Use Changesets:** For any change to a publishable package, run `changeset add` and describe the change (major/minor/patch).
- **Do not edit versions/changelogs manually:** Changesets manages version bumps and changelog generation via `changeset version`.
- **Publish flow:** CI owns publishing. When a release PR is merged with changesets, GitHub Actions runs `changeset publish` automatically. If there are no pending changesets after merge, you may run `pnpm release` directly.
- **Release check:** `pnpm release` first runs `scripts/check-client-header.sh`. It stops the release of a new `api-client` while LTS, STG or TRY do not allow `X-Vocdoni-Client` in CORS. Once they do, run the failed Release job again; no new commit is needed.
- **Private package:** `packages/tsconfig` is private and must never be published. Changesets respects this via its `package.json` `"private": true`.
- **Downstream follow-up:** Before a release with API changes, suggest the `vocdoni/vocdoni-app` issue described in [Downstream Repositories](#downstream-repositories).
- **Workflow filename matters:** The workflow file is `.github/workflows/release.yml`. Keep this name for npm trusted publishing.

### Typical Workflow

1. Make changes to publishable packages under `packages/*`.
2. Run `pnpm changeset` (or `changeset add`) to create a changeset describing your change.
3. Commit the changeset files.
4. Open/submit a PR. CI will verify and prepare release artifacts.
5. Merge the release PR → GitHub Actions publishes the packages using OIDC.

### npm Trusted Publishing Setup

- Configure trusted publisher on npmjs.com for each publishable package: go to the package page → Settings → Trusted publishing → Add GitHub Actions (select this repo and `.github/workflows/release.yml` workflow).
- Set the trusted publisher's environment to `npm`. That GitHub environment only accepts `main`, so npm refuses a publish from any other branch.
- Workflow filename must be `.github/workflows/release.yml`. It's the standard name npm's OIDC templates expect.
