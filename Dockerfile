FROM node:24.24.0-bookworm-slim AS builder

ENV PNPM_HOME=/pnpm
ENV PATH="${PNPM_HOME}:${PATH}"
ENV CI=true

RUN npm install -g pnpm@11.29.1

WORKDIR /app

COPY . .

RUN pnpm install --frozen-lockfile --filter @browseactra/api... --filter @browseactra/cli...
RUN pnpm build:browseactra

FROM node:24.24.0-bookworm-slim AS runtime

ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV BROWSEACTRA_HOST=0.0.0.0
ENV BROWSEACTRA_PORT=3000
ENV BROWSEACTRA_DATABASE_PATH=/app/data/browseactra.db

WORKDIR /app

# Install the pinned Playwright driver and Chromium binary with OS libraries.
# Keep Playwright unbundled to match apps/api/package.json (--external:playwright).
RUN npm install --no-save --omit=dev playwright@1.56.1 \
  && ./node_modules/.bin/playwright install --with-deps chromium \
  && chmod -R a+rX "${PLAYWRIGHT_BROWSERS_PATH}" \
  && rm -rf /var/lib/apt/lists/* /root/.npm

COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder /app/apps/web ./apps/web
COPY --from=builder /app/packages/browseactra-sdk/dist ./packages/browseactra-sdk/dist
COPY --from=builder /app/packages/browseactra-sdk/package.json ./packages/browseactra-sdk/package.json
COPY --from=builder /app/packages/browseactra-cli/dist ./packages/browseactra-cli/dist
COPY --from=builder /app/packages/browseactra-cli/package.json ./packages/browseactra-cli/package.json
COPY --from=builder /app/docs/fixtures ./docs/fixtures

# apps/api/src/store.ts enforces mode 0700 on the SQLite database directory.
# Link workspace SDK so packages/browseactra-cli/dist/cli.js resolves @browseactra/sdk.
# /ms-playwright is already world-readable/executable via chmod a+rX above.
RUN mkdir -p /app/data /app/node_modules/@browseactra \
  && ln -s /app/packages/browseactra-sdk /app/node_modules/@browseactra/sdk \
  && chown -R node:node /app \
  && chmod 700 /app/data

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.BROWSEACTRA_PORT || '3000') + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "apps/api/dist/main.js"]
