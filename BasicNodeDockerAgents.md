# Basic Node + Docker Agent Requirements

Baseline requirements for future Node.js + Docker projects in this workspace.
These are the conventions agents must follow unless a project explicitly
overrides them.

The target deployment is an **Ubuntu AMD64 / x86_64 server** running Docker.
Builds are single-platform: **`linux/amd64` only** — not multi-arch.

---

## 1. Non-negotiables

- `build.sh` lives in the **repository root**.
- `run.sh` lives in the **`build/` folder only**. Do **not** put a `run.sh` in
  the repository root.
- The Docker image is built for **`linux/amd64`** only.
- Application source lives under `app/`.
- `app/package-lock.json` is committed and used with `npm ci`.
- The image runs as a **non-root user**.
- The server exposes a **`/healthz`** endpoint.
- Deployment artifacts go into `build/`:
  - `<project>-image.tar.gz`
  - `run.sh`
  - `README.md`
- The generated image archive is never committed; `build/run.sh` and
  `build/README.md` are maintained source files and remain in place.
- Every project has a root `README.md`. Use `TECHNICAL.md` for deeper design
  notes when relevant.

---

## 2. Required folder structure

```
project/
├── build.sh                     # root build script
├── README.md                    # usage + deployment
├── TECHNICAL.md                 # optional technical/architecture doc
├── BasicNodeDockerAgents.md     # this standards document
├── .gitignore
├── app/
│   ├── server.js                # Node entry point
│   ├── package.json
│   ├── package-lock.json        # required
│   ├── Dockerfile
│   ├── .dockerignore
│   └── public/                  # static assets, UI, vendor files
│       └── ...
└── build/
    ├── run.sh                   # maintained launcher (committed)
    ├── README.md                # deploy/usage guide (committed)
    └── <project>-image.tar.gz   # generated, ignored
```

Rules:

- Do not place application source code inside `build/`.
- Do not create `run.sh` at the repository root.
- Keep `build/run.sh` and `build/README.md` versioned, even though the rest of
  `build/` is generated.
- Generated archives must be replaceable by running `./build.sh`.

Suggested `.gitignore`:

```gitignore
app/node_modules/
build/*
!build/run.sh
!build/README.md
*.log
.DS_Store
```

---

## 3. `build.sh` requirements

Location: **repository root**, executable.

Must:

1. Use bash (`set -euo pipefail`).
2. Re-exec under bash if started with `sh`/dash, because the script uses
   bash-only features.
3. `cd` to its own directory before doing anything.
4. Verify Docker and the Docker daemon are available.
5. Require:
   - `app/package-lock.json`
   - `build/run.sh`
   - `build/README.md`
6. Build only for `linux/amd64` with buildx:
   ```bash
   docker buildx build --platform linux/amd64 --tag IMAGE --load app
   ```
   Fall back to `docker build --platform linux/amd64` only if buildx is absent.
7. Export the image with `docker save | gzip -9` into a temp file, then move it
   into place, so an interrupted build never leaves a corrupt archive.
8. Never overwrite `build/run.sh` or `build/README.md`. If `OUT_DIR` is changed,
   copy the maintained launcher/docs into that directory instead.
9. Print the deployment paths and artifact sizes.

Supported environment overrides:

| Variable | Default | Meaning |
| --- | --- | --- |
| `IMAGE` | `<project>:latest` | Docker image tag |
| `PLATFORM` | `linux/amd64` | Target platform |
| `OUT_DIR` | `build` | Output directory |

Reference skeleton:

```bash
#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

IMAGE="${IMAGE:-myapp:latest}"
PLATFORM="${PLATFORM:-linux/amd64}"
OUT_DIR="${OUT_DIR:-build}"
OUT="$OUT_DIR/myapp-image.tar.gz"

docker buildx build --platform "$PLATFORM" --tag "$IMAGE" --load app
mkdir -p "$OUT_DIR"
docker save "$IMAGE" | gzip -9 > "$OUT.tmp"
mv "$OUT.tmp" "$OUT"

# Never copy the maintained launcher/docs over themselves.
if [ "$OUT_DIR" != "build" ]; then
  install -m 0755 build/run.sh "$OUT_DIR/run.sh"
  install -m 0644 build/README.md "$OUT_DIR/README.md"
fi
```

Avoid handling multi-arch manifests. The server target is AMD64 Ubuntu.

---

## 4. `build/run.sh` requirements

Location: **`build/run.sh`**, executable. This is the launcher shipped to the
Ubuntu server next to the image archive.

Must:

1. Use bash and re-exec under bash if invoked as `sh run.sh`.
2. `cd` into its own directory.
3. Find the newest image archive next to it automatically
   (`<project>*.tar.gz`), with an optional `TARBALL` override.
4. Run `docker load --input <archive>`.
5. Remove any existing container with the same name.
6. Start the container **detached** and exit:
   ```bash
   docker run -d \
     --name <container> \
     --restart unless-stopped \
     -p <host-port>:<container-port> \
     <image>
   ```
   This is the "run and forget" model; no foreground process or SSH session is
   required.
7. Print the container name, image, port mapping, and public URL.
8. Handle an already-running container safely.
9. Do not take a base-path CLI flag; serve from `/` inside the container. For a
   reverse-proxy subpath, trust `X-Forwarded-Prefix` (e.g. `/voicemesh`):
   - normalize it per request (path-only, no `.`/`..` segments);
   - use it for canonical/OG/sitemap URLs and `/api/config`;
   - accept both prefixed and unprefixed routes.
10. Pass through standard env vars such as:
    - `PORT` (host port, default **6102** unless documented otherwise)
    - `PUBLIC_ORIGIN`
    - `ALLOW_ANY_ORIGIN`
    - project-specific settings
11. Support optional TLS by mounting a `CERT_DIR` containing
    `fullchain.pem` + `privkey.pem` and setting `TLS_CERT_FILE` /
    `TLS_KEY_FILE`.
12. Reject unknown arguments and provide `-h/--help`.

Reference skeleton:

```bash
#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then exec bash "$0" "$@"; fi
set -euo pipefail
cd -- "$(dirname -- "$0")"

PORT="${PORT:-6102}"
IMAGE="${IMAGE:-myapp:latest}"
NAME="${CONTAINER_NAME:-myapp}"

TARBALL="$(ls -1t myapp*.tar.gz | head -n 1)"
docker load -i "$TARBALL"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --restart unless-stopped \
  -p "${PORT}:6102" --env "PORT=6102" "$IMAGE"
```

---

## 5. Node.js application requirements

- Node.js **20+**.
- Entry point at `app/server.js` (or equivalent documented entry).
- Bind to `0.0.0.0` and read `PORT` from the environment.
- Do not hardcode hostnames, origins, or public URLs.
- Serve static assets from `public/`.
- Keep runtime dependencies minimal and production-only.
- Commit `package-lock.json`; use `npm ci --omit=dev` in Docker.
- Add a `/healthz` JSON endpoint at the root path. It must remain available
  regardless of the public base path so Docker health checks work.
- Add graceful shutdown for `SIGTERM` and `SIGINT`.
- Handle basic request validation and errors.
- If a subpath is supported:
  - read/normalize `X-Forwarded-Prefix` per request;
  - use it for public URLs and `/api/config`;
  - accept unprefixed paths as a fallback for prefix-stripping proxies;
  - redirect `/base` → `/base/`.
- If SEO is relevant, generate canonical/OG/sitemap URLs from request headers or
  a `PUBLIC_ORIGIN` env var.

Default workspace port convention: **6102** host and container, unless a
project explicitly documents another port.

---

## 6. Dockerfile requirements

- Multi-stage build.
- Base image: `node:20-alpine` unless a project needs otherwise.
- Install production dependencies in a builder stage with `npm ci --omit=dev`.
- Copy only the runtime files and `node_modules` into the final stage.
- Create and use a non-root user.
- Set `ENV NODE_ENV=production` and `PORT`.
- `EXPOSE` the internal port.
- Add a `HEALTHCHECK` that calls `/healthz` with Node's `fetch`.
- Use `CMD ["node", "server.js"]` (exec form).
- Do not include source maps, dev dependencies, tests, or secrets.

Example health check:

```dockerfile
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||6102)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
```

`.dockerignore` should exclude at least:

```
node_modules
npm-debug.log*
.git
```

---

## 7. Deployment conventions

- Target: **Ubuntu AMD64 (x86_64)** with Docker.
- Image platform: **`linux/amd64`**.
- Build from this workspace (possibly on Apple Silicon) using buildx emulation;
  never assume the host architecture is the target.
- Copy the entire `build/` directory to the server.
- Start with `./run.sh`.
- For a subpath mount, have the reverse proxy send
  `X-Forwarded-Prefix: /subpath` (for example in nginx:
  `proxy_set_header X-Forwarded-Prefix /voicemesh;`).
- The server keeps running detached with `--restart unless-stopped`.
- Default public URL pattern:
  - `http://<server-ip>:6102/`
  - `http://<server-ip>:6102/<base>/`
- For HTTPS behind a proxy, pass `PUBLIC_ORIGIN=https://<domain>` so canonical
  and sitemap URLs are correct.
- Do not store persistent application state inside the container unless a
  volume is explicitly configured and documented.

---

## 8. Security requirements

- Run the container as a non-root user.
- Never bake secrets into the image or repository.
- Use `HttpOnly`, `SameSite=Lax` cookies for identity where applicable.
- Validate all user input and payload sizes.
- Rate-limit public join/attempt endpoints.
- Restrict WebSocket upgrades by origin/Host where possible; provide an explicit
  opt-out env (`ALLOW_ANY_ORIGIN=1`) only for proxies that rewrite `Host`.
- Do not enable privileged mode, host networking, or Docker socket mounts for a
  basic web app.

---

## 9. Documentation requirements

Each project must include:

- `README.md` — setup, local development, build/deploy, usage, configuration,
  troubleshooting.
- `build/README.md` — server-focused deployment and operations guide
  (maintained, copied with the bundle).
- `TECHNICAL.md` — architecture and internals if the app has non-trivial
  signaling, networking, persistence, or security behavior.
- This document remains the baseline for future projects.

Keep docs updated when ports, env vars, file paths, or behavior change.

---

## 10. Verification checklist for agents

### Before building

- [ ] Inspect existing files; do not overwrite user work.
- [ ] Follow the folder structure above.
- [ ] Ensure there is no root `run.sh`.
- [ ] Ensure `build/run.sh`, `build/README.md`, and `app/package-lock.json`
      exist.
- [ ] Confirm the target platform is `linux/amd64`.

### Before deploying

- [ ] `bash -n build.sh`
- [ ] `bash -n build/run.sh`
- [ ] `node --check app/server.js`
- [ ] Build succeeds with buildx.
- [ ] `docker image inspect <image> --format '{{.Os}}/{{.Architecture}}'`
      returns `linux/amd64`.
- [ ] `build.sh` produced one image archive and preserved `build/run.sh` /
      `build/README.md`.
- [ ] Start with `(cd build && PORT=... ./run.sh)` — not from the repo root.
- [ ] `curl http://127.0.0.1:<port>/healthz` returns OK.
- [ ] Verify the public base path and static assets.
- [ ] Remove test containers (`docker rm -f <name>`).

### After deploying

- [ ] Check container health: `docker ps` / `docker inspect`.
- [ ] Test HTTPS/reverse proxy if applicable.
- [ ] Test the app's critical flows.
- [ ] Confirm no debug servers or test containers remain.
- [ ] Report the exact deploy command, port, base path, and env vars.

---

## 11. Common mistakes to avoid

- ❌ Adding `run.sh` to the repository root.
- ❌ Building a multi-arch or ARM image for an AMD64 Ubuntu server.
- ❌ Running `sh run.sh` without a bash re-exec guard.
- ❌ Letting `build.sh` overwrite the maintained `build/run.sh`.
- ❌ Committing the image tarball.
- ❌ Forgetting `package-lock.json` or using `npm install` in the image.
- ❌ Running the container as root.
- ❌ Omitting `/healthz` or putting it behind the public base path.
- ❌ Hardcoding the public origin behind a TLS proxy.
- ❌ Forgetting to support or test a subpath deployment.
- ❌ Leaving test containers or dev servers running.
- ❌ Rebuilding without verifying the image architecture.

---

## 12. Recommended project command summary

```bash
# local development
cd app
npm install
npm start

# build deployment bundle (AMD64)
./build.sh

# deploy on Ubuntu AMD64
scp -r build ubuntu@server:~/
ssh ubuntu@server 'cd ~/build && PUBLIC_ORIGIN=https://example.com ./run.sh'
```
