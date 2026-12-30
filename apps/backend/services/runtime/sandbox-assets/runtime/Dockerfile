FROM node:24-bookworm-slim AS node
FROM python:3.14-slim-bookworm AS sandbox
ARG DEBIAN_MIRROR=deb.debian.org
RUN sed -i "s|deb.debian.org|${DEBIAN_MIRROR}|g; s|http://|https://|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
      bash bubblewrap curl ca-certificates jq git ripgrep file unzip zip poppler-utils ffmpeg \
      chromium fonts-liberation fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 sandbox && useradd --uid 1000 --gid 1000 --no-create-home sandbox
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
RUN npm install -g --ignore-scripts --no-fund --no-audit agent-browser@0.45.1 \
    && agent-browser --version && npm cache clean --force

# Build reviewed CLI distributions separately. Only selected versions are bound into a Bash launch.
FROM sandbox AS plugin-clis
COPY packages/agent-plugins/plugins/doubaowork-i18n/plugin.json /tmp/cli-plugins/doubaowork-i18n.json
COPY packages/agent-plugins/src/cli.ts /tmp/cli.ts
RUN node --input-type=module <<'JS'
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, symlinkSync } from "node:fs";
import { cliDirectory, shellClis } from "/tmp/cli.ts";
const plugins = readdirSync("/tmp/cli-plugins").map((file) =>
  JSON.parse(readFileSync("/tmp/cli-plugins/" + file, "utf8")).extensions["com.comer"]
);
for (const cli of shellClis(...plugins)) {
  const dir = "/opt/plugin-clis/" + cliDirectory(cli);
  execFileSync("npm", ["install", "--prefix", dir, "--no-save", "--no-fund", "--no-audit", cli.identifier + "@" + cli.version], { stdio: "inherit" });
  symlinkSync("node_modules/.bin/" + cli.bin, dir + "/" + cli.bin);
  execFileSync(dir + "/" + cli.bin, ["--version"], { stdio: "inherit" });
}
JS

FROM sandbox
COPY --from=plugin-clis /opt/plugin-clis /opt/plugin-clis
COPY apps/backend/services/runtime/sandbox-assets/runtime/runner.py apps/backend/services/runtime/sandbox-assets/runtime/bwrap.mts apps/backend/services/runtime/sandbox-assets/runtime/browser /opt/sandbox/
RUN chmod 0555 /opt/sandbox/runner.py /opt/sandbox/browser
WORKDIR /workspace
ENTRYPOINT ["python3", "-I", "/opt/sandbox/runner.py"]
