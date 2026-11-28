# CI: what runs today, and the three ways to get it back

GitHub Actions minutes for this repository are exhausted, so `.github/workflows/ci.yml` is not
executing anything right now. That file is still the reference definition of the gates —
typecheck, the Vitest suite against Postgres, `forge test`, and the production build — but until
something runs it, "CI passed" means nothing. Three options exist, from zero infrastructure to a
full self-hosted server. They are not equivalent: only option 2 replaces hosted minutes.

## 1. Local harness — works today, zero infrastructure

`scripts/ci-local.mjs` is a dependency-free Node ESM script that runs the release gates in order
and reports each one. No accounts, no server, no Docker.

```bash
npm ci                          # once, or whenever package-lock.json changes
node scripts/ci-local.mjs       # all gates
```

| Gate | Command | Blocking |
|------|---------|----------|
| `typecheck` | `npx tsc --noEmit` | yes |
| `tests` | `npx vitest run` | yes |
| `contracts` | `forge test` (see below) | yes |
| `build` | `npm run build` | yes |
| `audit` | `npm audit --audit-level=high` | no |

Flags: `--fast` skips `build` (fastest useful pre-push gate), `--no-audit` skips the audit,
`--only=<gate>` runs exactly one gate, `--help` lists them. The run writes
`artifacts/ci-local.json` as `[{gate,status,durationMs,exitCode}]` and exits non-zero if any
*executed* blocking gate failed. `status` is one of `PASS`, `FAIL`, `WARN` (a non-blocking gate
that failed — audit findings above `high`), or `SKIP`.

Forty lines of detail that matter in practice:

- **Foundry is optional and never fails the run.** The script tries `forge` on `PATH`, then
  `$FORGE_BIN`, then the known install paths (`D:\programs\foundry\forge.exe` on Windows,
  `~/.foundry/bin/forge` elsewhere). If none work, `contracts` reports `SKIP` with an install hint
  instead of failing, so the harness is still useful on a machine without Foundry — but a `SKIP`
  on `contracts` means the Solidity tests did not run, and you should not read it as green.
- **`node_modules` missing is a hard preflight failure**, with the `npm ci` command to fix it,
  rather than a cascade of confusing module-resolution errors from each gate.
- **Gates run to completion even after a failure**, so one invocation shows every problem at once.
- **The audit gate reports but cannot fail the run** (`npm audit` needs the network and advisory
  noise is not a release blocker); it exits non-zero on high/critical, and that lands as `WARN`.

What it does **not** do: start a Postgres service (the suite runs without `DATABASE_URL`, as it
does in the GitHub `lint` and `foundry` jobs), run Slither, or enforce anything. It is a gate you
choose to run — hence the habit: run `node scripts/ci-local.mjs --fast` before every push and the
full run before tagging a release.

Slither has its own job (`contracts-static` in `.github/workflows/ci.yml`) so a static-analysis
finding cannot be mistaken for a slow unit test. It runs `slither 0.11.6` on solc 0.8.24 with
`--fail-medium` and `slither.config.json`, which excludes the seven detectors triaged as false
positives in [`security/SLITHER_REPORT.md`](security/SLITHER_REPORT.md). To run it by hand:

```
pip install slither-analyzer==0.11.6 && solc-select install 0.8.24 && solc-select use 0.8.24
slither . --config-file slither.config.json --fail-medium
```

## 2. Self-hosted GitHub runner — the actual replacement for hosted minutes

GitHub-hosted minutes are billed; self-hosted runners are **not metered at all**. A runner is a
small machine you own that registers with the repository and picks up jobs, so `.github/workflows/ci.yml`
keeps working with a one-line change and stops costing minutes. A 2 vCPU / 4 GB / 40 GB VPS is
plenty for this repo (`npm ci`, Vitest, Foundry, Vite build).

Install and register on a fresh Ubuntu 22.04/24.04 box, as a non-root user:

```bash
# 1. Docker, because the `test` job declares a postgres service container
sudo apt-get update && sudo apt-get install -y docker.io git curl jq
sudo usermod -aG docker "$USER" && newgrp docker

# 2. The runner itself (check https://github.com/actions/runner/releases for the current version)
mkdir -p ~/actions-runner && cd ~/actions-runner
RUNNER_VERSION=2.320.0
curl -o actions-runner-linux-x64.tar.gz -L \
  "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz"
tar xzf actions-runner-linux-x64.tar.gz

# 3. A registration token (expires in one hour; the UI path is
#    Settings -> Actions -> Runners -> New self-hosted runner)
TOKEN=$(gh api -X POST repos/salikshah/abundance-2.0/actions/runners/registration-token --jq .token)

./config.sh --url https://github.com/salikshah/abundance-2.0 \
  --token "$TOKEN" --labels self-hosted,linux --name abundance-vps --unattended

# 4. Run it as a service
sudo ./svc.sh install "$USER"
sudo ./svc.sh start
sudo ./svc.sh status
```

Then change every job in `.github/workflows/ci.yml` from

```yaml
    runs-on: ubuntu-latest
```

to

```yaml
    runs-on: [self-hosted, linux]
```

That is the whole migration: `lint`, `test`, and `foundry` are otherwise unchanged, and the
`test` job's `postgres:18-alpine` service works because the runner host has Docker.

Install the toolchains the workflow expects on the runner once — Node 20 (`nvm install 20`) and
Foundry (`curl -L https://foundry.paradigm.xyz | bash && foundryup`) — or let the workflows'
`setup-node` and `foundry-toolchain` steps do it per job (slower, but no drift).

**The caveat that matters more than the setup: a self-hosted runner executes whatever the
triggering branch contains, on a machine that holds your repository and its secrets.** Never let
it pick up untrusted code:

- Keep the repository private, and keep the runner attached to *this* repository only (do not add
  it at the organisation level where other repos, or forks, can queue jobs to it).
- In Settings → Actions → General, set **Fork pull request workflows** to require approval, and
  require approval for all outside collaborators. A fork PR that reaches a self-hosted runner can
  run arbitrary shell on the host, read the runner's environment, and pivot to other jobs.
- Do not add `pull_request_target` workflows that check out and build untrusted PR code.
- Prefer ephemeral runners (`./config.sh --ephemeral`, re-registered per job, or
  [Actions Runner Controller](https://github.com/actions/actions-runner-controller) on Kubernetes):
  a fresh runner per job cannot inherit state from a previous one.
- Keep the host patched and give the runner user nothing beyond Docker and the checkout.

If the organization ever makes this repository public, remove the self-hosted runner first and use
GitHub-hosted runners for public jobs.

## 3. Forgejo — a full replacement for the CI *system*, not for the minutes

Be clear about what this is: **`forgejo-runner` is an agent that registers against a running
Forgejo server** and needs an execution backend (Docker, or host execution) to run job
containers. It is not a drop-in that consumes `.github/workflows/*` from GitHub. Installing
forgejo-runner alone changes nothing about GitHub Actions minutes; you have to move the
repository onto the Forgejo server, and that server and its runner live somewhere you pay for
(or already own). Once they do, minutes stop existing as a concept — the pipeline runs on your
hardware, unmetered.

For this repository, `.forgejo/workflows/ci.yml` is already written: checkout, Node 20, `npm ci`,
typecheck, Vitest with a `postgres` service, Foundry via `foundryup`, and `npm run build`. It is
unused until a server exists.

Docker Compose sketch for a single VPS (Forgejo + runner, runner using the host's Docker daemon):

```yaml
services:
  forgejo:
    image: codeberg.org/forgejo/forgejo:11
    restart: unless-stopped
    environment:
      USER_UID: "1000"
      USER_GID: "1000"
      FORGEJO__server__ROOT_URL: "https://git.example.com/"
      FORGEJO__actions__ENABLED: "true"
      FORGEJO__database__DB_TYPE: "sqlite3"
    volumes:
      - forgejo-data:/data
    ports:
      - "3000:3000"
      - "2222:22"

  runner:
    image: code.forgejo.org/forgejo/runner:6
    restart: unless-stopped
    depends_on:
      - forgejo
    environment:
      FORGEJO_RUNNER_CONFIG: /data/config.yml
    volumes:
      - runner-data:/data
      - /var/run/docker.sock:/var/run/docker.sock
    command: sh -c "forgejo-runner daemon --config /data/config.yml"

volumes:
  forgejo-data:
  runner-data:
```

`config.yml` (written into the `runner-data` volume by `forgejo-runner generate-config`) needs the
`docker` backend enabled — the default generated config already maps `docker:` / `ubuntu-latest:`
labels onto it:

```yaml
log:
  level: info
runner:
  capacity: 2
cache:
  enabled: true
container:
  network: ""
  privileged: false
  options: ""
host:
  workdir_parent: ""
```

Registration, once the server is up (create the repository and enable Actions; the registration
token is shown in the repository's Settings → Actions → Runners page):

```bash
docker compose exec runner forgejo-runner register --no-interactive \
  --instance https://git.example.com \
  --token "<REGISTRATION_TOKEN>" \
  --name abundance-runner \
  --labels docker,ubuntu-latest

docker compose exec runner forgejo-runner daemon --config /data/config.yml
```

Notes that will bite otherwise:

- `FORGEJO__server__ROOT_URL` must match the URL the runner registers against, or the runner's
  token is rejected as belonging to another instance.
- Mounting `/var/run/docker.sock` gives the runner root-equivalent control of the host — the same
  trusted-code caveat as §2 applies to whoever can push to the repository. `privileged: false`
  keeps job containers unprivileged.
- The workflow uses `actions/checkout@v4` and `actions/setup-node@v4`. Forgejo resolves those from
  GitHub through its actions proxy; on an air-gapped instance, mirror them and point
  `FORGEJO__actions__DEFAULT_ACTIONS_URL` at your mirror.
- The `postgres` service in the test job uses Forgejo's `jobs.<id>.services` support, which
  requires the runner's Docker backend.
