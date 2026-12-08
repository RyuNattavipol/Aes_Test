FROM node:22-alpine AS assets

WORKDIR /app
RUN npm install chart.js@4.4.7 --no-audit --no-fund --no-package-lock

FROM nginx:1.27-alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY public /usr/share/nginx/html
COPY --from=assets /app/node_modules/chart.js/dist/chart.umd.js /usr/share/nginx/html/vendor/chart.umd.js

EXPOSE 80
