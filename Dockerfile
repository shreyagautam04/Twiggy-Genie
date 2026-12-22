FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY data ./data
COPY public ./public
EXPOSE 8080
# DB_PATH can point at a mounted volume for persistence; by default it is re-seeded on each deploy.
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server.js"]
