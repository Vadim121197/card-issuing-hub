# One image recipe for every app:  docker build --build-arg APP=api|worker|interlace-mock .
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
ARG APP
# Workspace packages are bundled into the app by tsup; `deploy` installs only the app's
# third-party production dependencies.
RUN pnpm --filter "./apps/${APP}" build \
 && pnpm --filter "./apps/${APP}" deploy --prod --legacy /out

FROM node:22-alpine
ARG APP
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/${APP}/dist ./dist
COPY --from=build /repo/packages/core/drizzle ./drizzle
USER node
CMD ["node", "dist/main.cjs"]
