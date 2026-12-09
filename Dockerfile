# The app's image: agent.cloud's default Node build (packages/runner/src/build.ts defaultDockerfile), plus the pinned
# toolchain the worker generates SDKs with. Every tool is the version buf.build's remote plugins used when they were
# pinned, so the code in the packages we serve matches buf.build's byte for byte (tools/README.md):
#   buf v1.75.0                compiles modules into an image (buf's compiler sets json_name, as buf.build's does)
#   protoc v36.2               protocolbuffers/python and protocolbuffers/pyi (built into protoc)
#   grpc_python_plugin v1.85.2 grpc/python, built once from bufbuild/plugins' Dockerfile (tools/README.md), an [[asset]]
#   protoc v33.5 and grpc_python_plugin_1_78_1 v1.78.1: the protobuf-6 set (registry/toolchain.ts SETS), same sources
#   protoc-gen-es v2.17.0      bufbuild/es (tools/es)
# Debian 13 (trixie), not agent.cloud's default Debian 12 image: bufbuild/plugins builds its binaries on trixie.
FROM node:24.22.1-trixie-slim@sha256:89c5244bc22a9bc3287d89ebc7e49b9cb5bb84cd40e6175ac3421d5a9f68b95a

RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates curl unzip >/dev/null && rm -rf /var/lib/apt/lists/*

# The toolchain, each download checked against its published SHA-256.
WORKDIR /opt/toolchain
RUN curl -fsSLo protoc.zip https://github.com/protocolbuffers/protobuf/releases/download/v36.2/protoc-36.2-linux-x86_64.zip \
 && echo '121f6c7afe1d4d0e3ea6aab9432038599250134cbf4474cb1167d2c7decd4278  protoc.zip' | sha256sum -c - \
 && unzip -q protoc.zip -d protoc && rm protoc.zip \
 && curl -fsSLo protoc.zip https://github.com/protocolbuffers/protobuf/releases/download/v33.5/protoc-33.5-linux-x86_64.zip \
 && echo '24e58fb231d50306ee28491f33a170301e99540f7e29ca461e0e80fd1239f8d1  protoc.zip' | sha256sum -c - \
 && unzip -q protoc.zip -d protoc-33.5 && rm protoc.zip \
 && curl -fsSLo buf https://github.com/bufbuild/buf/releases/download/v1.75.0/buf-Linux-x86_64 \
 && echo 'fad1e38d6909bbb583a4da81d8c02a01046e2cd663bde7e337dd24277393764b  buf' | sha256sum -c - \
 && chmod 755 buf
COPY tools/es/package.json tools/es/package-lock.json es/
RUN cd es && npm ci --omit=dev --no-audit --no-fund
COPY tools/bin/grpc_python_plugin tools/bin/grpc_python_plugin.sha256 tools/bin/grpc_python_plugin_1_78_1 tools/bin/grpc_python_plugin_1_78_1.sha256 ./
RUN sha256sum -c grpc_python_plugin.sha256 grpc_python_plugin_1_78_1.sha256 && chmod 755 grpc_python_plugin grpc_python_plugin_1_78_1
ENV BSR_TOOLCHAIN=/opt/toolchain

WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build --if-present && npm prune --omit=dev
ENV NODE_ENV=production
# The node user, by number: Pod Security "restricted" can verify a non-root user only by its uid.
USER 1000:1000
CMD ["node", "server/main.ts"]
