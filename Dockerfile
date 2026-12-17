# The monitor, for Kubernetes. Its one dependency is the NATS client.
# Configured by environment variables (see .env.example); needs a writable working directory for
# the state files:
#   docker run -v $PWD/data:/data --env-file .env -e CHANNELS="$(cat channels.json)" <image>
# The `validate` and `check-keys` commands are on the PATH and read the same environment, e.g.
#   kubectl exec <pod> -- validate
FROM oven/bun:1.4-slim

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY tsconfig.json index.ts validate.ts check-keys.ts ./
COPY src ./src
COPY --chmod=0755 bin/ /usr/local/bin/

# Relative STATE_FILE, TWITCH_STATE_FILE and EVENT_FILE land here; mount a volume on it.
WORKDIR /data
# bun in the image; numeric so Kubernetes can check runAsNonRoot
USER 1000:1000
EXPOSE 8080 9102
ENTRYPOINT ["bun", "/app/index.ts"]
