FROM node:22-trixie-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir -U "yt-dlp[default]" "bgutil-ytdlp-pot-provider==2.0.2"

ENV PATH="/opt/venv/bin:$PATH"
ENV HOME="/tmp"
ENV PORT=3001

WORKDIR /app
COPY server.js ./

EXPOSE 3001
CMD ["node", "server.js"]