FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PROMO_HOST=0.0.0.0
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY promo-mail/server.mjs promo-mail/campaign.mjs promo-mail/privacy.mjs promo-mail/admin.mjs promo-mail/admin.css promo-mail/promo-code.txt promo-mail/promo-code.html ./promo-mail/
RUN install -d -o node -g node /app/data
USER node
EXPOSE 8787
CMD ["node", "promo-mail/server.mjs"]
