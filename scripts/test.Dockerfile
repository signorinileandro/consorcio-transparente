# Toolchain image for running `just test` (devnet included) on Linux.
# Built once by scripts/docker-test.sh and reused.
FROM node:22-bookworm
RUN apt-get update -qq && apt-get install -y -qq rsync procps curl >/dev/null \
 && rm -rf /var/lib/apt/lists/*
RUN curl -sSfL https://github.com/casey/just/releases/download/1.59.0/just-1.59.0-x86_64-unknown-linux-musl.tar.gz \
    | tar -xz -C /usr/local/bin just
RUN npm install -g --silent --no-fund @aiken-lang/aikup @bloxbean/yaci-devkit@0.12 \
 && aikup install v1.1.24
ENV PATH="/root/.aiken/bin:${PATH}"
