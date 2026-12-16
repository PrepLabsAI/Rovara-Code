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
COPY packages/stacks/package.json packages/stacks/package.json
COPY upstream/e2e-0.20.0.tgz upstream/e2e-0.20.0.tgz
COPY infra/package.json infra/package.json
RUN npm ci --ignore-scripts

COPY packages/model-runtime packages/model-runtime
COPY packages/code-api packages/code-api
COPY packages/gateway-client packages/gateway-client
COPY packages/contracts packages/contracts
COPY packages/environment packages/environment
COPY packages/verifier packages/verifier
# The worker imports the stack table (@agentx/stacks) at run time: its source is built here and its folder shipped below, or the workspace link in node_modules points nowhere.
COPY packages/stacks packages/stacks
COPY packages/worker packages/worker
RUN npx tsc -b packages/contracts packages/stacks packages/verifier packages/worker --pretty false
RUN npm prune --omit=dev --workspaces
# The CDK libraries belong to the infra workspace (the deployment code), which the worker never imports, and prune keeps them as that workspace's dependencies: about 165 MB of the image
# (X86 design section 3.2 budget). Nothing under packages/ imports them (tests/contract/worker-image.test.ts keeps it so).
RUN rm -rf node_modules/aws-cdk-lib node_modules/@aws-cdk node_modules/constructs node_modules/aws-cdk

# Everything that is downloaded, in one stage, each by a pinned SHA-256 (vendor-published checksums, read 2026-11-29; none of these is older than two weeks except
# where the vendor ships rarely). Docker publishes none for its static builds, so the Docker CLI and Compose values were computed from the downloads.
FROM public.ecr.aws/docker/library/node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS tools
ARG DOCKER_VERSION=29.10.2
ARG COMPOSE_VERSION=v5.8.1
ARG BUILDX_VERSION=v0.39.1
ARG UV_VERSION=0.12.20
ARG MISE_VERSION=v2026.12.7
ARG TEMURIN_VERSION=21.0.13.1+2
ARG MAVEN_VERSION=3.9.16
ARG GRADLE_VERSION=8.14.9
ARG GRADLE9_VERSION=9.9.4
ARG BUN_VERSION=1.4.5
ARG DOTNET_SDK_VERSION=10.0.405
ARG RUSTUP_VERSION=1.29.3
ARG RUST_VERSION=1.100.1
ARG PHP_VERSION=8.3.37
ARG RUBY_VERSION=3.4.13
ARG RUBY_BUILD_REVISION=3.4.13-1
ARG COMPOSER_VERSION=2.11.4
# xz-utils: Node's archives are .tar.xz (the slim base has no xz); unzip: Gradle's distribution is a zip.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates curl unzip xz-utils \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/docker.tgz "https://download.docker.com/linux/static/stable/x86_64/docker-$DOCKER_VERSION.tgz"; \
    echo "6813af07af22b513006ef8c5a06ce9de8e19342274fdd300999ebd11ef5501d9  /tmp/docker.tgz" | sha256sum -c -; \
    tar -xzf /tmp/docker.tgz -C /tmp docker/docker; \
    install -m 0755 /tmp/docker/docker /usr/local/bin/docker; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/docker-compose "https://github.com/docker/compose/releases/download/$COMPOSE_VERSION/docker-compose-linux-x86_64"; \
    echo "cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359  /tmp/docker-compose" | sha256sum -c -; \
    install -D -m 0755 /tmp/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/docker-buildx "https://github.com/docker/buildx/releases/download/$BUILDX_VERSION/buildx-$BUILDX_VERSION.linux-amd64"; \
    echo "903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4  /tmp/docker-buildx" | sha256sum -c -; \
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
    echo "76af7c63ab8c198f9a3e071839b6b3d1b68697d39e99b9af7d3b3c103abefc1d  /tmp/mise" | sha256sum -c -; \
    install -D -m 0755 /tmp/mise /opt/rovara/bin/mise
# Java 21 (Temurin) with Maven (from Maven Central: the Apache archive host throttles cloud builders; same archive, same SHA-512) and two Gradle majors: `gradle` is 8.14 (the build of an older project still works: 9 removed
# `sourceCompatibility`, `archivesBaseName`, `mainClassName` and `compile`/`testCompile`) and `gradle9` is 9 (for a build that needs it); a project's own wrapper beats both. Kotlin compiles through Gradle. The JDK's own source archive (lib/src.zip, 54 MB, for an IDE) is dropped to stay inside the image size budget.
RUN set -eu; \
    mkdir -p /opt/rovara/java /opt/rovara/maven /opt/rovara/gradle /opt/rovara/gradle9; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/temurin.tgz "https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz"; \
    echo "bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e  /tmp/temurin.tgz" | sha256sum -c -; \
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
    echo "b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b  /tmp/gradle9.zip" | sha256sum -c -; \
    unzip -q /tmp/gradle9.zip -d /tmp/gradle9-unzipped; \
    cp -a "/tmp/gradle9-unzipped/gradle-$GRADLE9_VERSION/." /opt/rovara/gradle9/
# .NET SDK (one current LTS), unpacked in place; its checksum is the SHA-512 Microsoft publishes in the release metadata. The translated message assemblies (*.resources.dll, 96 MB) are
# dropped: .NET falls back to the English messages built into each assembly, and the image stays inside its size budget.
RUN set -eu; \
    mkdir -p /opt/rovara/dotnet; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/dotnet.tgz "https://builds.dotnet.microsoft.com/dotnet/Sdk/$DOTNET_SDK_VERSION/dotnet-sdk-$DOTNET_SDK_VERSION-linux-x64.tar.gz"; \
    echo "04194d97c08e371b9a91fa0617ad23dc6b228d3f7c776201c01af1433d569f95f3f30c88c6617c3bbc70f54eb8b4c4333a8b02bdb3ec80fb684dce54e2a37da5  /tmp/dotnet.tgz" | sha512sum -c -; \
    tar -xzf /tmp/dotnet.tgz -C /opt/rovara/dotnet --no-same-owner; \
    find /opt/rovara/dotnet -name '*.resources.dll' -delete; \
    find /opt/rovara/dotnet -type d -empty -delete
# Rust: the minimal rustup profile (compiler, cargo, standard library). rustup-init is pinned by SHA-256; rustup checks every component against the hashes of the pinned
# release's own manifest. The toolchain folder is kept and its binaries are linked into /usr/local/bin below, so the default Rust needs no rustup proxy or CARGO_HOME at run time. The rustup binary itself is kept too (about 20 MB)
# at /opt/rovara/rustup/bin, with cargo, rustc and the other proxies as links to it: it is put on PATH only for a repository that pins another Rust in rust-toolchain(.toml) (packages/worker/src/runtime-select.ts), which
# rustup then fetches from static.rust-lang.org into the workspace cache.
RUN set -eu; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/x86_64-unknown-linux-gnu/rustup-init"; \
    echo "b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55  /tmp/rustup-init" | sha256sum -c -; \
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
ARG NODE24_VERSION=24.24.0
ARG PYTHON_VERSION=3.12.16
ARG PYTHON_BUILD_TAG=20261211
ARG GO_VERSION=1.26.12
RUN set -eu; \
    install -d /opt/mise/installs/node /opt/mise/installs/python /opt/mise/installs/go; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/node20.txz "https://nodejs.org/dist/v$NODE20_VERSION/node-v$NODE20_VERSION-linux-x64.tar.xz"; \
    echo "df770b2a6f130ed8627c9782c988fda9669fa23898329a61a871e32f965e007d  /tmp/node20.txz" | sha256sum -c -; \
    mkdir "/opt/mise/installs/node/$NODE20_VERSION"; \
    tar -xJf /tmp/node20.txz -C "/opt/mise/installs/node/$NODE20_VERSION" --strip-components=1 --no-same-owner; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/node24.txz "https://nodejs.org/dist/v$NODE24_VERSION/node-v$NODE24_VERSION-linux-x64.tar.xz"; \
    echo "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  /tmp/node24.txz" | sha256sum -c -; \
    mkdir "/opt/mise/installs/node/$NODE24_VERSION"; \
    tar -xJf /tmp/node24.txz -C "/opt/mise/installs/node/$NODE24_VERSION" --strip-components=1 --no-same-owner; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/python.tgz "https://github.com/astral-sh/python-build-standalone/releases/download/$PYTHON_BUILD_TAG/cpython-$PYTHON_VERSION%2B$PYTHON_BUILD_TAG-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz"; \
    echo "cd332a11067f6b347839bc5f88a350b0bc00437a1e1db7629d66e03a7d4fba56  /tmp/python.tgz" | sha256sum -c -; \
    mkdir "/opt/mise/installs/python/$PYTHON_VERSION"; \
    tar -xzf /tmp/python.tgz -C "/opt/mise/installs/python/$PYTHON_VERSION" --strip-components=1 --no-same-owner; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/go.tgz "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz"; \
    echo "625e6b3f7170876645a980a9c5813c1bba8b3182ba2d06f002b8dcbb599b9f1f  /tmp/go.tgz" | sha256sum -c -; \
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
# PHP, Composer and Ruby (P4; owner decision 2026-12-16: PHP, Ruby and .NET through mise, and the default PHP is no longer Debian's 8.2, which turned away a composer.json that asks for 8.3 or later). They sit in the folders mise installs into
# (/opt/mise/installs/<tool>/<version>) and environments/base/mise.toml names the versions, exactly like Node, Python and Go above: mise itself is not run (its core backends take each checksum from the archive's own origin; every archive here is
# pinned by SHA-256 in this file). Ruby is the precompiled build mise's `ruby` installs (jdx/ruby, the release asset's checksum as GitHub publishes it); its ri documentation (63 MB) is dropped to stay inside the image size budget. PHP is built from the
# official source tarball (the SHA-256 php.net publishes) as a command-line PHP with the extensions the common test suites (PHPUnit, Pest, Laravel, Symfony) need; the -dev libraries it is built against exist in this stage only, and the final stage carries
# their shared libraries. Composer is the pinned .phar behind a one-line `composer` launcher that runs it with whichever `php` is first on PATH, so a repository's own PHP (runtime-select.ts) runs its Composer too.
# Rovara's Minitest reporter (environments/base/rovara-ruby) lands at /opt/rovara/ruby/lib, where the proof round's RUBYLIB points: it is read-only like everything under /opt/rovara.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends build-essential pkg-config libxml2-dev libssl-dev libcurl4-openssl-dev libzip-dev libonig-dev libsodium-dev libsqlite3-dev zlib1g-dev libicu-dev \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    install -d /opt/mise/installs/ruby "/opt/mise/installs/ruby/$RUBY_VERSION" /opt/mise/installs/php /opt/rovara/composer/bin; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/ruby.tgz "https://github.com/jdx/ruby/releases/download/$RUBY_BUILD_REVISION/ruby-$RUBY_VERSION.x86_64_linux.tar.gz"; \
    echo "bbe91d035fa17a37cbd481e2fe8c5b9842133bdbdcbe38bde534e7368bf72cb3  /tmp/ruby.tgz" | sha256sum -c -; \
    tar -xzf /tmp/ruby.tgz -C "/opt/mise/installs/ruby/$RUBY_VERSION" --strip-components=1 --no-same-owner; \
    rm -rf "/opt/mise/installs/ruby/$RUBY_VERSION/share/ri"; \
    test -x "/opt/mise/installs/ruby/$RUBY_VERSION/bin/ruby"; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/php.txz "https://www.php.net/distributions/php-$PHP_VERSION.tar.xz"; \
    echo "0237af84478b7a7649d3964153f1b8653d622550b846f56d63062de683fb86bb  /tmp/php.txz" | sha256sum -c -; \
    mkdir /tmp/php-src; \
    tar -xJf /tmp/php.txz -C /tmp/php-src --strip-components=1 --no-same-owner; \
    cd /tmp/php-src; \
    ./configure --prefix="/opt/mise/installs/php/$PHP_VERSION" --with-config-file-path="/opt/mise/installs/php/$PHP_VERSION/etc" --with-config-file-scan-dir="/opt/mise/installs/php/$PHP_VERSION/etc/conf.d" \
      --disable-cgi --disable-phpdbg --without-pear --enable-mbstring --enable-bcmath --enable-intl --enable-pcntl --enable-sockets --enable-exif --enable-calendar --enable-mysqlnd \
      --with-openssl --with-zip --with-zlib --with-sodium --with-mhash --with-mysqli=mysqlnd --with-pdo-mysql=mysqlnd --with-pdo-sqlite --with-sqlite3 --with-curl > /tmp/php-configure.log 2>&1 || { tail -40 /tmp/php-configure.log; exit 1; }; \
    make -j"$(nproc)" > /tmp/php-make.log 2>&1 || { tail -40 /tmp/php-make.log; exit 1; }; \
    make install > /tmp/php-install.log 2>&1 || { tail -40 /tmp/php-install.log; exit 1; }; \
    install -d "/opt/mise/installs/php/$PHP_VERSION/etc/conf.d"; \
    strip --strip-unneeded "/opt/mise/installs/php/$PHP_VERSION/bin/php"; \
    rm -rf "/opt/mise/installs/php/$PHP_VERSION/php/man" /tmp/php-src; \
    cd /; \
    curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/composer.phar "https://getcomposer.org/download/$COMPOSER_VERSION/composer.phar"; \
    echo "564e8ef1c09f08d3e3244b652e61379ee5153a8ea014debce0490ac9f81ec8de  /tmp/composer.phar" | sha256sum -c -; \
    install -m 0644 /tmp/composer.phar /opt/rovara/composer/composer.phar; \
    printf '#!/bin/sh\nexec php /opt/rovara/composer/composer.phar "$@"\n' > /opt/rovara/composer/bin/composer; \
    chmod 0755 /opt/rovara/composer/bin/composer; \
    "/opt/mise/installs/php/$PHP_VERSION/bin/php" -r 'foreach (["mbstring","curl","dom","xml","zip","openssl","sqlite3","pdo_sqlite","intl","tokenizer","xmlwriter","phar","sodium"] as $e) { if (!extension_loaded($e)) { fwrite(STDERR, "missing $e\n"); exit(1); } }'
COPY environments/base/rovara-ruby /opt/rovara/ruby/lib
RUN chmod -R go-w /opt/rovara /opt/mise

FROM public.ecr.aws/docker/library/node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

# What a repository's setup and tests reach for, from Debian: Python 3 with pip and venv, C and C++ (gcc, make, cmake, pkg-config and the common -dev headers), Git LFS,
# and the shared libraries .NET and the image's own PHP need (libcurl4, libzip4, libonig5, libsodium23; the rest of PHP's libraries are among the -dev packages). Ruby, PHP and Composer are the tools stage's (mise's folders, pinned): Debian's Ruby 3.1 and PHP 8.2 are not installed. tini, pinned, runs as PID 1 and reaps the processes a command leaves behind: commands run in their own
# process group (#170). This image is also the task sandbox a project without a devcontainer runs in, so it carries curl, git, python3, bash and a POSIX shell (dash).
# iptables (TS-SEAL-5): the sealed check round starts one short-lived helper container of this image, with NET_ADMIN alone, joined to the check sandbox's network namespace, to drop its traffic to Docker's embedded
# resolver (127.0.0.11) before any command runs (packages/worker/src/check-sandbox.ts `resolverGuardRunArgs`). It is run as `iptables-nft`, which talks netlink and needs no other capability. The sandbox itself has
# no capability, so the binary does nothing there.
# xz-utils (TOOL-STORE): the worker unpacks the tool store's Rust archives (.tar.xz, packages/worker/src/tool-store.ts); the slim base has no xz.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates curl git git-lfs iproute2 iptables openssh-client python3 python3-pip python3-venv tini=0.19.0-1+b3 xz-utils \
      build-essential cmake pkg-config libssl-dev libffi-dev zlib1g-dev libsqlite3-dev libpq-dev libxml2-dev libxslt1-dev libicu72 \
      libcurl4 libzip4 libonig5 libsodium23 unzip zip \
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
# /usr/local/bin/node stays Node 22, and so does the worker. Java, Go, Rust, .NET, Ruby and PHP find their own
# homes from the real path of the binary, so linking the executables is enough (the launcher `composer` is a script that runs the first `php` on PATH).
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
      /opt/rovara/dotnet/dotnet \
      /opt/mise/installs/ruby/*.*.*/bin/ruby /opt/mise/installs/ruby/*.*.*/bin/gem /opt/mise/installs/ruby/*.*.*/bin/bundle /opt/mise/installs/ruby/*.*.*/bin/bundler /opt/mise/installs/ruby/*.*.*/bin/rake /opt/mise/installs/ruby/*.*.*/bin/irb /opt/mise/installs/ruby/*.*.*/bin/erb \
      /opt/mise/installs/php/*.*.*/bin/php /opt/rovara/composer/bin/composer; do \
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
COPY --from=build /opt/agentx/packages/stacks ./packages/stacks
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
# JAVA_HOME and DOTNET_ROOT name the preinstalled SDKs for the tools that read them; neither adds anything to PATH. DOTNET_ROLL_FORWARD=Major (P4): a test project that targets `net8.0` starts its test host on the .NET 8 runtime, which this image's
# SDK 10 does not carry; with this the host runs on the runtime that is there, as a Java 17 build runs on JDK 21. A project that sets its own RollForward keeps it, and a repository that pins .NET 8 or 9 gets that SDK from the tool store
# (packages/worker/src/runtime-select.ts).
# COREPACK_NPM_REGISTRY: corepack fetches a declared pnpm or Yarn (Berry too, as @yarnpkg/cli-dist, signature-checked) from the npm registry the allow-list already has; without it Yarn 2+ comes from repo.yarnpkg.com, which it does not.
ENV AGENTX_WORKSPACE_ROOT=/mnt/workspace \
    COREPACK_NPM_REGISTRY=https://registry.npmjs.org \
    AGENTX_WORKER_PROCESS_SCOPE=container \
    NODE_ENV=production \
    PORT=8080 \
    JAVA_HOME=/opt/rovara/java \
    DOTNET_ROOT=/opt/rovara/dotnet \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1 \
    DOTNET_ROLL_FORWARD=Major
EXPOSE 8080
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "packages/worker/dist/main.js"]
