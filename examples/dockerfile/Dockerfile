# 1行ごとにレイヤーが積まれる例。
# 「ブラウザ」のターミナルで build -t hello と打ち、このフォルダーを選ぶ。
FROM base
WORKDIR /app

# package.json が変わらなければ、次の npm install はキャッシュが使われる
COPY package.json .
RUN npm install

# よく変わるソースは、後からコピーする
COPY src ./src

ENV GREETING=こんにちは
EXPOSE 3000
CMD ["node", "src/server.js"]
