FROM node:24-alpine

WORKDIR /app
COPY src/server.ts ./src/server.ts

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080
CMD ["node", "src/server.ts"]
