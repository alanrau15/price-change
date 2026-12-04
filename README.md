# Price Change

手機唯讀版投資總表（GitHub Pages）。

- 持股資料 `portfolio-state.enc.json` 在本機電腦用 AES-256-GCM 加密後才上傳，網頁輸入密碼後在手機上解密。
- 密碼不會上傳；金鑰只存在本機 Portfolio Tracker 的 data/mobile-view-key.json。
- `quotes.json` 只有股票代號與公開股價（GitHub Actions 每 5 分鐘更新），沒有股數或金額。
