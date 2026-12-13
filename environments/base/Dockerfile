# The universal worker image (X86 design section 3): ONE native linux/amd64 image that is the worker, the task sandbox and the setup sandbox
# (packages/worker/ec2/boot.sh sets AGENTX_SANDBOX_IMAGE to the worker image). No per-architecture branches: every download below is one URL with one checksum.
# Base images come from ECR Public by digest: CodeBuild's shared IPs hit Docker Hub pull limits. The digest is a multi-platform index, so on an x86 builder it
# resolves to amd64. The worker's own Node stays 22.24.0 (a security pin: packages/verifier/src/application-collection.ts refuses any other process.version).
FROM public.ecr.aws/docker/library/node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build

WORKDIR /opt/agentx
COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY packages/model-runtime/package.json packages/model-runtime/package.json
COPY packages/code-api/package.json packages/code-api/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/environment/package.json packages/environment/package.json
COPY packages/verifier/package.json packages/verifier/package.json
COPY packages/gateway/package.json packages/gateway/package.json
COPY packages/gateway-client/package.json packages/gateway-client/package.json
COPY packages/model-gateway/package.json packages/model-gateway/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY packages/worker/package.json packages/worker/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/orchestrator/package.json packages/orchestrator/package.json
COPY packages/broker/package.json packages/broker/package.json
COPY packages/aws-adapters/package.json packages/aws-adapters/package.json
COPY packages/testing/package.json packages/testing/package.json
COPY packages/slack-service/package.json packages/slack-service/package.json
COPY upstream/e2e-0.20.0.tgz upstream/e2e-0.20.0.tgz
COPY infra/package.json infra/package.json
RUN npm ci --ignore-scripts

COPY packages/model-runtime packages/model-runtime
COPY packages/code-api packages/code-api
COPY packages/gateway-client packages/gateway-client
COPY packages/contracts packages/contracts
COPY packages/environment packages/environment
COPY packages/verifier packages/verifier
COPY packages/worker packages/worker
RUN npx tsc -b packages/contracts packages/verifier packages/worker --pretty false
RUN npm prune --omit=dev --workspaces
# The CDK libraries belong to the infra workspace (the deployment code), which the worker never imports, and prune keeps them as that workspace's dependencies: about 165 MB of the image
# (X86 design section 3.2 budget). Nothing under packages/ imports them (tests/contract/worker-image.test.ts keeps it so).
RUN rm -rf node_modules/aws-cdk-lib node_modules/@aws-cdk node_modules/constructs node_modules/aws-cdk

# Everything that is downloaded, in one stage, each by a pinned SHA-256 (vendor-published checksums, read 2026-11-29; none of these is older than two weeks except
# where the vendor ships rarely). Docker publishes none for its static builds, so the Docker CLI and Compose values were computed from the downloads.
FROM public.ecr.aws/docker/library/node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS tools
ARG DOCKER_VERSION=29.8.1
ARG COMPOSE_VERSION=v5.5.1
ARG BUILDX_VERSION=v0.38.2
ARG UV_VERSION=0.12.20
ARG MISE_VERSION=v2026.11.8
ARG TEMURIN_VERSION=21.0.13+9
ARG MAVEN_VERSION=3.9.16
ARG GRADLE_VERSION=8.14.9
ARG GRADLE9_VERSION=9.9.1
ARG BUN_VERSION=1.4.5
ARG DOTNET_SDK_VERSION=10.0.404
ARG RUSTUP_VERSION=1.29.2
ARG RUST_VERSION=1.100.0
# xz-utils: Node's archives are .tar.xz (the slim base has no xz); unzip: Gradle's distribution is a zip.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates curl unzip xz-utils \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/docker.tgz "https://download.docker.com/linux/static/stable/x86_64/docker-$DOCKER_VERSION.tgz"; \
    echo "d8db66739d2e28d4933786d73e918d9be643a67fbd835db1bf740d650a259e70  /tmp/docker.tgz" | sha256sum -c -; \
    tar -xzf /tmp/docker.tgz -C /tmp docker/docker; \
    install -m 0755 /tmp/docker/docker /usr/local/bin/docker; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/docker-compose "https://github.com/docker/compose/releases/download/$COMPOSE_VERSION/docker-compose-linux-x86_64"; \
    echo "db1889184726840f75c4f9c001048430d4f25b3be3cb084d3ddd762bc0aed576  /tmp/docker-compose" | sha256sum -c -; \
    install -D -m 0755 /tmp/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/docker-buildx "https://github.com/docker/buildx/releases/download/$BUILDX_VERSION/buildx-$BUILDX_VERSION.linux-amd64"; \
    echo "7992ec09413b80ff57ba4e081f56fc833d7bac1d5e71143c6c809e7e6065f6d6  /tmp/docker-buildx" | sha256sum -c -; \
    install -D -m 0755 /tmp/docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx
# uv, which runs a Python repository's setup and tests.
RUN set -eu; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/uv.tgz "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-x86_64-unknown-linux-gnu.tar.gz"; \
    echo "6590717592ace991ff83a63fef799e3ad9d33ecc8f96c5d6bdd732496e79337f  /tmp/uv.tgz" | sha256sum -c -; \
    tar -xzf /tmp/uv.tgz -C /tmp; \
    install -m 0755 /tmp/uv-x86_64-unknown-linux-gnu/uv /usr/local/bin/uv; \
    install -m 0755 /tmp/uv-x86_64-unknown-linux-gnu/uvx /usr/local/bin/uvx
# mise: (PR-5) the installer of the versions a repository asks for at getting-ready; the default Node, Python and Go are NOT installed through it (see below). The binary lives under /opt/rovara/bin,
# which is on no PATH: a mise shim reads the repository's own version files when it runs, so tasks never go through mise (X86 design section 3.3).
RUN set -eu; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/mise "https://github.com/jdx/mise/releases/download/$MISE_VERSION/mise-$MISE_VERSION-linux-x64"; \
    echo "32b6abe844efa43d37d7ac4ed21d2ec41e9479d66feb19b0db8d2c548cd6e36d  /tmp/mise" | sha256sum -c -; \
    install -D -m 0755 /tmp/mise /opt/rovara/bin/mise
# Java 21 (Temurin) with Maven (from Maven Central: the Apache archive host throttles cloud builders; same archive, same SHA-512) and two Gradle majors: `gradle` is 8.14 (the build of an older project still works: 9 removed
# `sourceCompatibility`, `archivesBaseName`, `mainClassName` and `compile`/`testCompile`) and `gradle9` is 9 (for a build that needs it); a project's own wrapper beats both. Kotlin compiles through Gradle. The JDK's own source archive (lib/src.zip, 54 MB, for an IDE) is dropped to stay inside the image size budget.
RUN set -eu; \
    mkdir -p /opt/rovara/java /opt/rovara/maven /opt/rovara/gradle /opt/rovara/gradle9; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/temurin.tgz "https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13_9.tar.gz"; \
    echo "d7f5d5cf865a2902b70ff549b97586a7d3f234e016f041ab447ea740c7d66d1c  /tmp/temurin.tgz" | sha256sum -c -; \
    tar -xzf /tmp/temurin.tgz -C /opt/rovara/java --strip-components=1 --no-same-owner; \
    rm -f /opt/rovara/java/lib/src.zip; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/maven.tgz "https://repo1.maven.org/maven2/org/apache/maven/apache-maven/$MAVEN_VERSION/apache-maven-$MAVEN_VERSION-bin.tar.gz"; \
    echo "831a8591fe20c8243b1dbe7d71e3244f31d1665b0804b2e825e38cbbe5ce0cafb8338851f90780735568773e0a6cd07bbec107cda0b896b008b861075358b6f6  /tmp/maven.tgz" | sha512sum -c -; \
    tar -xzf /tmp/maven.tgz -C /opt/rovara/maven --strip-components=1 --no-same-owner; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/gradle.zip "https://services.gradle.org/distributions/gradle-$GRADLE_VERSION-bin.zip"; \
    echo "a74b0d619ee5e00f660528209c00d653b176ff2bdd98f449573c5817c74cb8ff  /tmp/gradle.zip" | sha256sum -c -; \
    unzip -q /tmp/gradle.zip -d /tmp/gradle-unzipped; \
    cp -a "/tmp/gradle-unzipped/gradle-$GRADLE_VERSION/." /opt/rovara/gradle/; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/gradle9.zip "https://services.gradle.org/distributions/gradle-$GRADLE9_VERSION-bin.zip"; \
    echo "d8a18a7a841dd5df825d35a685fad6f2d7f12ac0c280e57b67c27b4a520ba228  /tmp/gradle9.zip" | sha256sum -c -; \
    unzip -q /tmp/gradle9.zip -d /tmp/gradle9-unzipped; \
    cp -a "/tmp/gradle9-unzipped/gradle-$GRADLE9_VERSION/." /opt/rovara/gradle9/
# .NET SDK (one current LTS), unpacked in place; its checksum is the SHA-512 Microsoft publishes in the release metadata. The translated message assemblies (*.resources.dll, 96 MB) are
# dropped: .NET falls back to the English messages built into each assembly, and the image stays inside its size budget.
RUN set -eu; \
    mkdir -p /opt/rovara/dotnet; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/dotnet.tgz "https://builds.dotnet.microsoft.com/dotnet/Sdk/$DOTNET_SDK_VERSION/dotnet-sdk-$DOTNET_SDK_VERSION-linux-x64.tar.gz"; \
    echo "577d0eb17fec33d029104c5c63a1ab0accc3e28776274abef2218dbac5af18d2109b5406d26b31d76f5c245215e3ba0926a94c20246c672c41847c9e1eb1dc50  /tmp/dotnet.tgz" | sha512sum -c -; \
    tar -xzf /tmp/dotnet.tgz -C /opt/rovara/dotnet --no-same-owner; \
    find /opt/rovara/dotnet -name '*.resources.dll' -delete; \
    find /opt/rovara/dotnet -type d -empty -delete
# Rust: the minimal rustup profile (compiler, cargo, standard library). rustup-init is pinned by SHA-256; rustup checks every component against the hashes of the pinned
# release's own manifest. The toolchain folder is kept and its binaries are linked into /usr/local/bin below, so the default Rust needs no rustup proxy or CARGO_HOME at run time. The rustup binary itself is kept too (about 20 MB)
# at /opt/rovara/rustup/bin, with cargo, rustc and the other proxies as links to it: it is put on PATH only for a repository that pins another Rust in rust-toolchain(.toml) (packages/worker/src/runtime-select.ts), which
# rustup then fetches from static.rust-lang.org into the workspace cache.
RUN set -eu; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/x86_64-unknown-linux-gnu/rustup-init"; \
    echo "5be191e8c70a5007074254cb74d78dbfdd25cd5a61c27de7b8e5410122ec24f4  /tmp/rustup-init" | sha256sum -c -; \
    chmod +x /tmp/rustup-init; \
    RUSTUP_HOME=/opt/rovara/rust CARGO_HOME=/tmp/cargo-home /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain "$RUST_VERSION"; \
    test -x "/opt/rovara/rust/toolchains/$RUST_VERSION-x86_64-unknown-linux-gnu/bin/cargo"; \
    install -D -m 0755 /tmp/cargo-home/bin/rustup /opt/rovara/rustup/bin/rustup; \
    for proxy in cargo rustc rustdoc rustfmt cargo-fmt cargo-clippy clippy-driver; do ln -s rustup "/opt/rovara/rustup/bin/$proxy"; done; \
    test -x /opt/rovara/rustup/bin/rustup
# The default Node 20 and 24, Python 3.12 and Go: unpacked from vendor archives pinned by SHA-256 in this repository, into the folders mise would use
# (/opt/mise/installs/<tool>/<version>), so nothing here asks a network origin to vouch for itself. The versions are the ones environments/base/mise.toml names (a
# test keeps the two in step); mise stays in the image only for the resolver of PR-5, which will also own the lock file (`mise lock`, MISE_LOCKED=1). The Python archive
# is python-build-standalone's `install_only_stripped` build, the one mise installs.
ARG NODE20_VERSION=20.20.2
ARG NODE24_VERSION=24.22.3
ARG PYTHON_VERSION=3.12.16
ARG PYTHON_BUILD_TAG=20261110
ARG GO_VERSION=1.26.11
RUN set -eu; \
    install -d /opt/mise/installs/node /opt/mise/installs/python /opt/mise/installs/go; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/node20.txz "https://nodejs.org/dist/v$NODE20_VERSION/node-v$NODE20_VERSION-linux-x64.tar.xz"; \
    echo "df770b2a6f130ed8627c9782c988fda9669fa23898329a61a871e32f965e007d  /tmp/node20.txz" | sha256sum -c -; \
    mkdir "/opt/mise/installs/node/$NODE20_VERSION"; \
    tar -xJf /tmp/node20.txz -C "/opt/mise/installs/node/$NODE20_VERSION" --strip-components=1 --no-same-owner; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/node24.txz "https://nodejs.org/dist/v$NODE24_VERSION/node-v$NODE24_VERSION-linux-x64.tar.xz"; \
    echo "4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb  /tmp/node24.txz" | sha256sum -c -; \
    mkdir "/opt/mise/installs/node/$NODE24_VERSION"; \
    tar -xJf /tmp/node24.txz -C "/opt/mise/installs/node/$NODE24_VERSION" --strip-components=1 --no-same-owner; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/python.tgz "https://github.com/astral-sh/python-build-standalone/releases/download/$PYTHON_BUILD_TAG/cpython-$PYTHON_VERSION%2B$PYTHON_BUILD_TAG-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz"; \
    echo "6a9e62dad033790aef722dbd370e0ce76ce17b73627ba3ae679f537049350b39  /tmp/python.tgz" | sha256sum -c -; \
    mkdir "/opt/mise/installs/python/$PYTHON_VERSION"; \
    tar -xzf /tmp/python.tgz -C "/opt/mise/installs/python/$PYTHON_VERSION" --strip-components=1 --no-same-owner; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/go.tgz "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz"; \
    echo "9849f4e04ee35303714e34fbc3ac8ab44ea3e448a95aa182f91e3b9b79c710ec  /tmp/go.tgz" | sha256sum -c -; \
    mkdir "/opt/mise/installs/go/$GO_VERSION"; \
    tar -xzf /tmp/go.tgz -C "/opt/mise/installs/go/$GO_VERSION" --strip-components=1 --no-same-owner; \
    for tool in node/$NODE20_VERSION/bin/node node/$NODE24_VERSION/bin/node python/$PYTHON_VERSION/bin/python3.12 go/$GO_VERSION/bin/go; do test -x "/opt/mise/installs/$tool"; done
# bun, for a repository with bun.lock or bun.lockb (one pinned binary, linked into /usr/local/bin below). Poetry, for poetry.lock: installed from a requirements file that pins every package by hash, into its own
# environment under the image's Python 3.12 (which is then the Python `poetry install` makes a project's environment from); `--only-binary` means no package runs a build script while the image is made.
COPY environments/base/poetry-requirements.txt /tmp/poetry-requirements.txt
RUN set -eu; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip"; \
    echo "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb  /tmp/bun.zip" | sha256sum -c -; \
    unzip -q /tmp/bun.zip -d /tmp/bun-unzipped; \
    install -D -m 0755 /tmp/bun-unzipped/bun-linux-x64/bun /opt/rovara/bun/bin/bun; \
    UV_PYTHON_DOWNLOADS=never uv venv --python "/opt/mise/installs/python/$PYTHON_VERSION/bin/python3.12" /opt/rovara/poetry; \
    UV_PYTHON_DOWNLOADS=never uv pip install --no-cache --python /opt/rovara/poetry/bin/python --require-hashes --only-binary :all: -r /tmp/poetry-requirements.txt; \
    test -x /opt/rovara/poetry/bin/poetry
RUN chmod -R go-w /opt/rovara /opt/mise

FROM public.ecr.aws/docker/library/node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

# What a repository's setup and tests reach for, from Debian: Python 3 with pip and venv, C and C++ (gcc, make, cmake, pkg-config and the common -dev headers), Git LFS,
# Ruby and PHP with Composer, and the shared libraries .NET needs. tini, pinned, runs as PID 1 and reaps the processes a command leaves behind: commands run in their own
# process group (#170). This image is also the task sandbox a project without a devcontainer runs in, so it carries curl, git, python3, bash and a POSIX shell (dash).
# iptables (TS-SEAL-5): the sealed check round starts one short-lived helper container of this image, with NET_ADMIN alone, joined to the check sandbox's network namespace, to drop its traffic to Docker's embedded
# resolver (127.0.0.11) before any command runs (packages/worker/src/check-sandbox.ts `resolverGuardRunArgs`). It is run as `iptables-nft`, which talks netlink and needs no other capability. The sandbox itself has
# no capability, so the binary does nothing there.
# xz-utils (TOOL-STORE): the worker unpacks the tool store's Rust archives (.tar.xz, packages/worker/src/tool-store.ts); the slim base has no xz.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates curl git git-lfs iproute2 iptables openssh-client python3 python3-pip python3-venv tini=0.19.0-1+b3 xz-utils \
      build-essential cmake pkg-config libssl-dev libffi-dev zlib1g-dev libsqlite3-dev libpq-dev libxml2-dev libxslt1-dev libicu72 \
      ruby ruby-dev php-cli php-curl php-mbstring php-xml php-zip composer unzip zip \
    && rm -rf /var/lib/apt/lists/*
COPY --from=tools /usr/local/bin/docker /usr/local/bin/docker
COPY --from=tools /usr/local/lib/docker/cli-plugins/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose
COPY --from=tools /usr/local/lib/docker/cli-plugins/docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx
COPY --from=tools /usr/local/bin/uv /usr/local/bin/uv
COPY --from=tools /usr/local/bin/uvx /usr/local/bin/uvx
COPY --from=tools /opt/mise /opt/mise
COPY --from=tools /opt/rovara /opt/rovara
# The default toolchain on the ordinary PATH. Python 3.12 is `python3.12`: `python3` stays Debian's, so a Python repository's commands do not change under it. Node 20 and 24 sit at
# /opt/rovara/node/20 and /opt/rovara/node/24 (links into mise's install; packages/worker/src/runtime-select.ts puts one on PATH for a repository that asks for it) and are NOT on the default PATH:
# /usr/local/bin/node stays Node 22, and so does the worker. Java, Go, Rust and .NET find their own
# homes from the real path of the binary, so linking the executables is enough.
RUN set -eu; \
    install -d /opt/rovara/node; \
    ln -s "$(ls -d /opt/mise/installs/node/20.*.*)" /opt/rovara/node/20; \
    ln -s "$(ls -d /opt/mise/installs/node/24.*.*)" /opt/rovara/node/24; \
    rust_bin="$(ls -d /opt/rovara/rust/toolchains/*)/bin"; \
    for link in \
      /opt/mise/installs/python/3.12.*/bin/python3.12 \
      /opt/mise/installs/go/*.*.*/bin/go /opt/mise/installs/go/*.*.*/bin/gofmt \
      /opt/rovara/java/bin/java /opt/rovara/java/bin/javac /opt/rovara/java/bin/jar \
      /opt/rovara/maven/bin/mvn /opt/rovara/gradle/bin/gradle \
      /opt/rovara/bun/bin/bun /opt/rovara/poetry/bin/poetry \
      "$rust_bin/cargo" "$rust_bin/rustc" "$rust_bin/rustdoc" \
      /opt/rovara/dotnet/dotnet; do \
      test -x "$link"; \
      ln -s "$link" "/usr/local/bin/$(basename "$link")"; \
    done; \
    ln -s /opt/rovara/gradle9/bin/gradle /usr/local/bin/gradle9; \
    /opt/rovara/node/20/bin/node --version | grep -x 'v20\..*'; \
    /opt/rovara/node/24/bin/node --version | grep -x 'v24\..*'
WORKDIR /opt/agentx
COPY --from=build /opt/agentx/package-lock.json ./package-lock.json
COPY --from=build /opt/agentx/node_modules ./node_modules
COPY --from=build /opt/agentx/packages/model-runtime ./packages/model-runtime
COPY --from=build /opt/agentx/packages/code-api ./packages/code-api
COPY --from=build /opt/agentx/packages/gateway-client ./packages/gateway-client
COPY --from=build /opt/agentx/packages/contracts ./packages/contracts
COPY --from=build /opt/agentx/packages/environment ./packages/environment
COPY --from=build /opt/agentx/packages/verifier ./packages/verifier
COPY --from=build /opt/agentx/packages/worker ./packages/worker

# Empty, read-only git directories (one per object format) for the worker's verified base read (packages/worker/src/trusted-base-objects.ts).
# Git runs in one of these with GIT_OBJECT_DIRECTORY pointed at a scratch objects directory, so no process that can write the workspace can give
# Git a config to read. Root-owned, nothing writable, outside the workspace and every mount a dev container is given.
RUN set -eu; \
    install -d -o root -g root -m 0755 /usr/share/agentx; \
    for format in sha1 sha256; do \
      git init --bare --quiet --template= "--object-format=$format" "/usr/share/agentx/empty-$format.git"; \
    done; \
    chown -R root:root /usr/share/agentx; \
    find /usr/share/agentx -type d -exec chmod 0555 {} +; \
    find /usr/share/agentx -type f -exec chmod 0444 {} +

# AGENTX_WORKER_PROCESS_SCOPE: this container is the worker's own process namespace, so before a push every other
# process of the worker's user in it is stopped (packages/worker/src/workspace-processes.ts).
# JAVA_HOME and DOTNET_ROOT name the preinstalled SDKs for the tools that read them; neither adds anything to PATH.
# COREPACK_NPM_REGISTRY: corepack fetches a declared pnpm or Yarn (Berry too, as @yarnpkg/cli-dist, signature-checked) from the npm registry the allow-list already has; without it Yarn 2+ comes from repo.yarnpkg.com, which it does not.
ENV AGENTX_WORKSPACE_ROOT=/mnt/workspace \
    COREPACK_NPM_REGISTRY=https://registry.npmjs.org \
    AGENTX_WORKER_PROCESS_SCOPE=container \
    NODE_ENV=production \
    PORT=8080 \
    JAVA_HOME=/opt/rovara/java \
    DOTNET_ROOT=/opt/rovara/dotnet \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1
EXPOSE 8080
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "packages/worker/dist/main.js"]
