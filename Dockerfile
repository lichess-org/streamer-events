# The monitor, for Kubernetes. No dependencies to install: it uses only Bun and Node built-ins.
# Run with the config path as the argument and a writable working directory for the state files:
#   docker run -v $PWD/data:/data -v $PWD/config.json:/etc/streamer-events/config.json:ro \
#     -v $PWD/channels.json:/etc/streamer-events/channels.json:ro <image> /etc/streamer-events/config.json
FROM oven/bun:1.4-slim

WORKDIR /app
COPY package.json tsconfig.json index.ts validate.ts ./
COPY src ./src

# Relative stateFile, twitchStateFile and eventFile land here; mount a volume on it.
WORKDIR /data
# bun in the image; numeric so Kubernetes can check runAsNonRoot
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["bun", "/app/index.ts"]
CMD ["/etc/streamer-events/config.json"]
