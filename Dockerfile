FROM mcr.microsoft.com/playwright:v1.49.1-jammy
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --ignore-scripts
COPY server.js ./
ENV PORT=7860
EXPOSE 7860
USER pwuser
CMD ["node", "server.js"]
