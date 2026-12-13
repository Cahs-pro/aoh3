# API + WebSocket server (and the static frontend). Build from the repository root:
#   docker build -f backend/Dockerfile -t aoh3-backend .
#
# This image does NOT contain an Android emulator. Emulation needs hardware virtualization (KVM)
# and is a separate component (see emulator/README.md).
FROM node:22-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    UPLOAD_DIR=/tmp/aoh3-uploads

WORKDIR /app

# Dependencies first for layer caching. If backend/package-lock.json exists it is copied too:
# commit it, then switch the line below to "npm ci --omit=dev".
COPY backend/package*.json ./backend/
RUN cd backend && npm install --omit=dev --no-audit --no-fund

COPY backend ./backend
COPY frontend ./frontend
COPY config ./config

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "backend/server.js"]
