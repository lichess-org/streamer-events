# The monitor, for Kubernetes. No dependencies to install: it uses only Bun and Node built-ins.
# Reads /etc/streamer-events/config.json (or the path given as the argument) and needs a writable
# working directory for the state files:
#   docker run -v $PWD/data:/data -v $PWD/config.json:/etc/streamer-events/config.json:ro \
#     -v $PWD/channels.json:/etc/streamer-events/channels.json:ro <image>
# The `validate` and `check-keys` commands are on the PATH and read the same config, e.g.
#   kubectl exec <pod> -- validate
FROM oven/bun:1.4-slim

WORKDIR /app
COPY package.json tsconfig.json index.ts validate.ts check-keys.ts ./
COPY src ./src
COPY --chmod=0755 bin/ /usr/local/bin/
ENV STREAMER_EVENTS_CONFIG=/etc/streamer-events/config.json

# Relative stateFile, twitchStateFile and eventFile land here; mount a volume on it.
WORKDIR /data
# bun in the image; numeric so Kubernetes can check runAsNonRoot
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["bun", "/app/index.ts"]
CMD ["/etc/streamer-events/config.json"]
