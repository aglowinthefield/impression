# The loop's reviewer: pi with tools that only read. loop-merge.yml runs it with no network and no
# secret. See ops/loop/review.mjs for what it can reach.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
RUN apt-get update \
  && apt-get install -y --no-install-recommends fd-find ripgrep \
  && rm -rf /var/lib/apt/lists/*
RUN npm install --global --ignore-scripts @earendil-works/pi-coding-agent@1.11.0
COPY only-repo.mjs review-prompt.md start.mjs /reviewer/
USER node
WORKDIR /repo
# Exits with 124 when it stops the review.
ENTRYPOINT ["timeout", "--kill-after=10", "1200", "node", "/reviewer/start.mjs"]
