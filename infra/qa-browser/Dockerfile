# Sandbox image for QA: Node, Chromium and the `qa-browser` helper. Built by the worker on first use.
ARG PLAYWRIGHT_VERSION=1.66.1
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble
ARG PLAYWRIGHT_VERSION
# Same Node major version as the image deployments run on (node:22-alpine).
COPY --from=node:22-bookworm-slim /usr/local/bin /usr/local/bin
COPY --from=node:22-bookworm-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
# npm cannot install into `/`, so install elsewhere and move the result. At the filesystem root, tests
# in /workspace/tests can import the packages from both CommonJS and ESM.
WORKDIR /opt/qa
RUN npm init -y >/dev/null \
  && npm install --no-audit --no-fund playwright-core@${PLAYWRIGHT_VERSION} \
  && mv node_modules /node_modules
# `pg` belongs to the helper only: at the root it would hide that a build forgot its own dependency.
COPY index.js probe.js package.json /node_modules/qa-browser/
RUN cd /node_modules/qa-browser && npm install --no-audit --no-fund
WORKDIR /workspace
