FROM node:22-alpine
WORKDIR /app
COPY server ./server
COPY web ./web
COPY package.json ./
ENV PORT=3000
EXPOSE 3000
USER node
CMD ["node", "server/index.js"]
