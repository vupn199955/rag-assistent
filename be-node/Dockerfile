FROM node:26.15.0-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run db:generate
CMD ["npm", "run", "start:dev"]
