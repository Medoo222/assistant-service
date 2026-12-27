FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates tar openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && git config --global url."https://github.com/".insteadOf "ssh://git@github.com/" \
    && git config --global url."https://github.com/".insteadOf "git@github.com:"
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY index.js ./
ENV PORT=7860
EXPOSE 7860
CMD ["node", "index.js"]
