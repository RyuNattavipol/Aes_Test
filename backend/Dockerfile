FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev

COPY backend/db ./db
COPY backend/src ./src
COPY frontend/public ./public
COPY sample_meter_data.csv /data/sample_meter_data.csv

USER node
EXPOSE 3000

CMD ["node", "src/server.js"]
