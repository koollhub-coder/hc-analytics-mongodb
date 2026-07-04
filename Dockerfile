FROM node:18-slim

WORKDIR /app

COPY package*.json ./
RUN npm install
RUN npx playwright install chromium --with-deps

COPY . .

EXPOSE 3000

# MONGODB_URI must be provided as an environment variable at runtime.
# Example:  docker run -e MONGODB_URI="mongodb+srv://..." ...
CMD ["node", "src/server.js"]
